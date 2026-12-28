import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempEnv, MockLmStudio, json, sampleModels } from "./helpers.ts";
import { resolvePaths } from "../dist/config/paths.js";
import { Library } from "../dist/core/library.js";
import { LmStudioClient } from "../dist/api/client.js";
import { ModelManager, loadCapabilities, looksLikeMoE, resolveModel } from "../dist/core/models.js";
import {
  aggregateVram,
  cpuPercentBetween,
  parseMeminfo,
  parseNvidiaSmiCsv,
  parseProcStatCpu,
  primaryGpu,
} from "../dist/core/monitor.js";
import { NotFoundError, UsageError } from "../dist/api/errors.js";

function model(overrides: Record<string, unknown> = {}) {
  return {
    type: "llm",
    publisher: "test",
    key: "test/model",
    display_name: "Test Model",
    architecture: "llama",
    quantization: { name: "Q4_K_M", bits_per_weight: 4.5 },
    size_bytes: 1,
    params_string: "8B",
    loaded_instances: [],
    max_context_length: 4096,
    format: "gguf",
    ...overrides,
  } as ReturnType<typeof sampleModels>["models"][number];
}

test("monitor parsers handle meminfo, proc stat, nvidia-smi CSV and GPU aggregation", () => {
  const mem = parseMeminfo("MemTotal:       16384 kB\nMemFree:         1024 kB\nMemAvailable:    6144 kB\n");
  assert.deepEqual(mem, {
    totalBytes: 16384 * 1024,
    availableBytes: 6144 * 1024,
    usedBytes: (16384 - 6144) * 1024,
  });
  assert.equal(parseMeminfo("nothing"), null);
  assert.equal(parseMeminfo("MemTotal: 100 kB")?.availableBytes, 0);

  const a = parseProcStatCpu("cpu  100 0 50 200 10 0 0 0\ncpu0 1 2 3 4");
  const b = parseProcStatCpu("cpu  200 0 100 500 20 0 0 0\ncpu0 1 2 3 4");
  assert.deepEqual(a, { idle: 210, total: 360 });
  assert.deepEqual(b, { idle: 520, total: 820 });
  assert.equal(Math.round(cpuPercentBetween(a!, b!) ?? 0), 33);
  assert.equal(cpuPercentBetween(a!, a!), null);
  assert.equal(parseProcStatCpu("no cpu line"), null);
  assert.equal(parseProcStatCpu("cpu 1 2 x 4"), null);

  const csv = [
    "NVIDIA RTX 5060 Ti, 16384, 2048, 35, 45",
    "NVIDIA A100, 81920, 1024, [N/A], 40",
    "not supported",
    "",
    "too,few",
  ].join("\n");
  const gpus = parseNvidiaSmiCsv(csv);
  assert.equal(gpus.length, 2);
  assert.equal(gpus[0]!.name, "NVIDIA RTX 5060 Ti");
  assert.equal(gpus[0]!.vramTotalBytes, 16384 * 1024 * 1024);
  assert.equal(gpus[0]!.vramUsedBytes, 2048 * 1024 * 1024);
  assert.equal(gpus[0]!.utilizationPercent, 35);
  assert.equal(gpus[0]!.temperatureC, 45);
  assert.equal(gpus[0]!.source, "nvidia-smi");
  assert.equal(gpus[1]!.utilizationPercent, null);

  assert.deepEqual(aggregateVram(gpus), { total: (81920 + 16384) * 1024 * 1024, used: (2048 + 1024) * 1024 * 1024 });
  assert.deepEqual(aggregateVram([]), { total: null, used: null });
  assert.equal(primaryGpu(gpus)?.name, "NVIDIA RTX 5060 Ti");
  assert.equal(primaryGpu(gpus.slice(1))?.name, "NVIDIA A100");
  assert.equal(primaryGpu([]), null);
});

test("model helpers classify MoE, MLX, embedding capabilities and resolve identifiers", () => {
  assert.equal(looksLikeMoE(model({ params_string: "30B-A3B" })), true);
  assert.equal(looksLikeMoE(model({ architecture: "qwen3moe" })), true);
  assert.equal(looksLikeMoE(model({ params_string: "8B", architecture: "llama" })), false);
  assert.equal(looksLikeMoE(model({ loaded_instances: [{ id: "x", config: { num_experts: 4 } }] })), true);

  const embedCap = loadCapabilities(model({ type: "embedding" }), true);
  assert.deepEqual(embedCap, { llamaLoadOptions: false, numExperts: false, gpuOffloadViaLms: false });
  const mlxCap = loadCapabilities(model({ format: "mlx" }), true);
  assert.deepEqual(mlxCap, { llamaLoadOptions: false, numExperts: false, gpuOffloadViaLms: true });
  const moeCap = loadCapabilities(model({ params_string: "30B-A3B" }), false);
  assert.deepEqual(moeCap, { llamaLoadOptions: true, numExperts: true, gpuOffloadViaLms: false });

  const list = [
    model({ key: "pub/alpha", display_name: "Alpha" }),
    model({ key: "pub/beta", display_name: "Beta", loaded_instances: [{ id: "inst-9", config: {} }] }),
    model({ key: "other/alpha-pro", display_name: "Alpha Pro" }),
  ];
  assert.equal(resolveModel(list, "pub/alpha").key, "pub/alpha");
  assert.equal(resolveModel(list, "ALPHA").display_name, "Alpha");
  assert.equal(resolveModel(list, "BETA").key, "pub/beta");
  assert.equal(resolveModel(list, "inst-9").key, "pub/beta");
  assert.equal(resolveModel(list, "alpha-p").key, "other/alpha-pro");
  assert.throws(() => resolveModel(list, "al"), (err: unknown) => err instanceof UsageError && /ambiguous/.test(err.message));
  assert.throws(() => resolveModel(list, "nope"), NotFoundError);
  assert.throws(() => resolveModel(list, "  "), UsageError);
});

test("ModelManager validates load options against model capabilities and lms availability", async () => {
  const tmp = makeTempEnv();
  const mock = await new MockLmStudio((_req, res) => json(res, 200, sampleModels())).start();
  try {
    const paths = resolvePaths();
    const library = new Library(paths);
    const manager = new ModelManager(new LmStudioClient({ endpoint: mock.url }), library, paths, null);

    const embed = model({ type: "embedding", key: "test/embed" }) as never;
    const mlx = model({ format: "mlx", key: "test/mlx" }) as never;
    const dense = model({ key: "test/dense" }) as never;
    const moe = model({ key: "test/moe", params_string: "30B-A3B" }) as never;

    assert.throws(() => manager.validateLoadOptions(embed, { flashAttention: true }), /embedding models/);
    assert.doesNotThrow(() => manager.validateLoadOptions(embed, { contextLength: 2048 }));
    assert.throws(() => manager.validateLoadOptions(mlx, { evalBatchSize: 512 }), /MLX/);
    assert.throws(() => manager.validateLoadOptions(dense, { numExperts: 4 }), /Mixture-of-Experts/);
    assert.throws(() => manager.validateLoadOptions(moe, { numExperts: 0 }), /positive integer/);
    assert.throws(() => manager.validateLoadOptions(dense, { gpuOffload: "max" }), /official lms CLI/);
    assert.throws(() => manager.validateLoadOptions(dense, { contextLength: 8192 }), /exceeds this model's maximum/);
    assert.throws(() => manager.validateLoadOptions(dense, { contextLength: 1.5 }), /positive integer/);
    assert.throws(() => manager.validateLoadOptions(dense, { evalBatchSize: 0 }), /positive integer/);
    assert.throws(() => manager.validateLoadOptions(dense, { maxParallelPredictions: 0 }), /positive integer/);
    assert.throws(() => manager.validateLoadOptions(dense, { maxParallelPredictions: 1.5 }), /positive integer/);
    assert.throws(() => manager.validateLoadOptions(dense, { ttlSeconds: 0 }), /positive integer/);
    assert.doesNotThrow(() => manager.validateLoadOptions(embed, { maxParallelPredictions: 2, ttlSeconds: 30 }));
    assert.doesNotThrow(() => manager.validateLoadOptions(dense, { contextLength: 4096, flashAttention: true, offloadKvCacheToGpu: true, evalBatchSize: 256 }));
    assert.doesNotThrow(() => manager.validateLoadOptions(moe, { numExperts: 4 }));

    const fakeLms = path.join(tmp.root, "lms");
    fs.writeFileSync(fakeLms, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const withLms = new ModelManager(new LmStudioClient({ endpoint: mock.url }), library, paths, fakeLms);
    assert.throws(() => withLms.validateLoadOptions(dense, { gpuOffload: "1.5" }), /between 0 and 1/);
    assert.throws(() => withLms.validateLoadOptions(dense, { gpuOffload: "0.5", flashAttention: true }), /cannot be combined/);
    assert.doesNotThrow(() => withLms.validateLoadOptions(dense, { gpuOffload: "0.5", contextLength: 2048 }));
    assert.doesNotThrow(() => withLms.validateLoadOptions(dense, { gpuOffload: "off" }));
    assert.doesNotThrow(() => withLms.validateLoadOptions(dense, { gpuOffload: "MAX" }));
    assert.throws(() => withLms.validateLoadOptions(embed, { gpuOffload: "max" }), /official lms CLI|embedding|not available/);
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("ModelManager loads via REST with echo_load_config and unloads instances", async () => {
  const tmp = makeTempEnv();
  const mock = await new MockLmStudio();
  mock.setHandler((req, res) => {
    if (req.path === "/api/v1/models") json(res, 200, sampleModels());
    else if (req.path === "/api/v1/models/load") json(res, 200, { type: "llm", instance_id: "new-inst", load_time_seconds: 2, status: "loaded", load_config: { context_length: 4096 } });
    else if (req.path === "/api/v1/models/unload") json(res, 200, { instance_id: "loaded-123" });
    else json(res, 404, { error: { type: "not_found", message: "unexpected path" } });
  });
  await mock.start();
  try {
    const paths = resolvePaths();
    const library = new Library(paths);
    const client = new LmStudioClient({ endpoint: mock.url });
    const manager = new ModelManager(client, library, paths, null);

    const loaded = await manager.load("test/chat-model", { contextLength: 4096, flashAttention: true });
    assert.equal(loaded.via, "api");
    assert.equal(loaded.instance_id, "new-inst");
    const loadReq = mock.requests.find((r) => r.path === "/api/v1/models/load")!;
    assert.deepEqual(loadReq.body, { model: "test/chat-model", context_length: 4096, flash_attention: true, echo_load_config: true });

    const byInstance = await manager.unload("loaded-123");
    assert.deepEqual(byInstance, { instanceId: "loaded-123", modelKey: "test/loaded-model" });
    const byModel = await manager.unload("test/loaded-model");
    assert.equal(byModel.instanceId, "loaded-123");
    await assert.rejects(manager.unload("test/chat-model"), (err: unknown) => err instanceof NotFoundError);

    mock.setHandler((_req, res) => json(res, 200, { models: [] }));
    await assert.rejects(manager.unload("anything"), (err: unknown) => err instanceof NotFoundError && /No models/.test(err.message));
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("ModelManager applies GPU offload through the official lms CLI and reloads models through REST", { skip: process.platform === "win32" ? "POSIX shell stub" : false }, async () => {
  const tmp = makeTempEnv();
  let modelFetches = 0;
  const mock = await new MockLmStudio();
  mock.setHandler((req, res) => {
    if (req.path === "/api/v1/models") {
      modelFetches++;
      const base = sampleModels();
      const chat = base.models[0]!;
      chat.loaded_instances = modelFetches >= 2 ? [{ id: "lms-inst-1", config: { context_length: 2048 } }] : [];
      json(res, 200, base);
    } else json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  await mock.start();
  try {
    const paths = resolvePaths();
    fs.mkdirSync(path.dirname(paths.lmsBinary), { recursive: true });
    const argsFile = path.join(tmp.root, "lms-args.txt");
    fs.writeFileSync(paths.lmsBinary, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\necho ok\n`, { mode: 0o755 });
    const library = new Library(paths);
    const manager = new ModelManager(new LmStudioClient({ endpoint: mock.url }), library, paths, null);
    assert.equal(manager.capabilities(sampleModels().models[0] as never).gpuOffloadViaLms, true);

    const outcome = await manager.load("Test Chat Model", { gpuOffload: "max", contextLength: 2048, maxParallelPredictions: 2, ttlSeconds: 30 });
    assert.equal(outcome.via, "lms-cli");
    assert.equal(outcome.instance_id, "lms-inst-1");
    assert.equal(outcome.status, "loaded");
    assert.equal(outcome.load_config?.context_length, 2048);
    assert.deepEqual(fs.readFileSync(argsFile, "utf8").trim().split("\n"), [
      "load",
      "test/chat-model",
      "--gpu",
      "max",
      "--yes",
      "--context-length",
      "2048",
      "--parallel",
      "2",
      "--ttl",
      "30",
    ]);
    assert.equal(mock.requests.some((r) => r.path === "/api/v1/models/load"), false, "GPU offload uses lms, not REST load");
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("ModelManager.download polls job status and records progress in the library", async () => {
  const tmp = makeTempEnv();
  let polls = 0;
  const mock = await new MockLmStudio();
  mock.setHandler((req, res) => {
    if (req.path === "/api/v1/models/download" && req.method === "POST") {
      json(res, 200, { job_id: "job-42", status: "downloading", total_size_bytes: 1000, downloaded_bytes: 0 });
    } else if (req.path === "/api/v1/models/download/status/job-42") {
      polls++;
      if (polls === 1) json(res, 200, { job_id: "job-42", status: "downloading", total_size_bytes: 1000, downloaded_bytes: 500, bytes_per_second: 250 });
      else json(res, 200, { job_id: "job-42", status: "completed", total_size_bytes: 1000, downloaded_bytes: 1000 });
    } else json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  await mock.start();
  try {
    const paths = resolvePaths();
    const library = new Library(paths);
    const manager = new ModelManager(new LmStudioClient({ endpoint: mock.url }), library, paths, null);
    const updates: string[] = [];
    const done = await manager.download("publisher/model", {
      quantization: "Q4_K_M",
      pollIntervalMs: 5,
      onUpdate: (s) => updates.push(`${s.status}:${s.downloaded_bytes ?? "-"}`),
    });
    assert.equal(done.status, "completed");
    assert.deepEqual(updates, ["downloading:0", "downloading:500", "completed:1000"]);
    const records = library.listDownloads(10);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.jobId, "job-42");
    assert.equal(records[0]!.status, "completed");
    assert.equal(records[0]!.downloadedBytes, 1000);
    assert.equal(records[0]!.bytesPerSecond, 250);

    mock.setHandler((_req, res) => json(res, 200, { status: "already_downloaded" }));
    const already = await manager.download("publisher/other");
    assert.equal(already.status, "already_downloaded");
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});
