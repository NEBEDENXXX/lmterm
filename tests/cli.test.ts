import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  CLI_PATH,
  makeTempEnv,
  MockLmStudio,
  json,
  writeSse,
  sampleModels,
  nativeChatEvents,
  runCli,
  type MockHandler,
  type TempEnv,
} from "./helpers.ts";

const NO_LMS_ENV = { PATH: "/nonexistent-lmterm-bin", Path: "/nonexistent-lmterm-bin" };

function cli(env: TempEnv, args: string[], extra: { stdin?: string; env?: NodeJS.ProcessEnv } = {}) {
  return runCli(args, { env: { ...env.env, ...extra.env }, stdin: extra.stdin });
}

function parseJson<T = Record<string, unknown>>(stdout: string): T {
  try {
    return JSON.parse(stdout) as T;
  } catch (err) {
    throw new Error(`Expected JSON on stdout, got:\n${stdout}\n(${(err as Error).message})`);
  }
}

function modelsOnlyHandler(requests?: { count: number }): MockHandler {
  return (req, res) => {
    if (requests) requests.count++;
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  };
}

function chatHandler(counters: { chat: number }): MockHandler {
  return (req, res) => {
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    if (req.path === "/api/v1/chat") {
      counters.chat++;
      const turn = counters.chat;
      writeSse(
        res,
        nativeChatEvents({
          responseId: `resp_${turn}`,
          reasoning: "Thinking through the answer",
          text: turn === 1 ? "Hello from the CLI mock!" : `Follow-up answer ${turn}`,
        }),
      );
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  };
}

test("CLI help, version and non-TTY guidance follow the exit code contract", async () => {
  const env = makeTempEnv();
  try {
    const version = await cli(env, ["--version"]);
    assert.equal(version.code, 0);
    assert.equal(version.stdout.trim(), "0.1.0");

    const help = await cli(env, ["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /LM Terminal/);
    assert.match(help.stdout, /lmterm doctor/);

    const sub = await cli(env, ["models", "--help"]);
    assert.equal(sub.code, 0);
    assert.match(sub.stdout, /download \[options\] <model>/);

    const tui = await cli(env, []);
    assert.equal(tui.code, 2);
    assert.match(tui.stderr, /interactive terminal/);

    const start = await cli(env, ["start"]);
    assert.equal(start.code, 2);
    assert.match(start.stderr, /interactive terminal/);

    const tuiJson = await cli(env, ["--json"]);
    assert.equal(tuiJson.code, 2);
    const payload = parseJson<{ ok: boolean; error: { code: string; usage: boolean } }>(tuiJson.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "usage_error");
    assert.equal(payload.error.usage, true);

    const bogus = await cli(env, ["--definitely-not-an-option"]);
    assert.equal(bogus.code, 2);
    assert.match(bogus.stderr, /unknown option/);

    const missingArg = await cli(env, ["models", "load"]);
    assert.equal(missingArg.code, 2);
    assert.match(missingArg.stderr, /missing required argument/);
  } finally {
    env.cleanup();
  }
});

test("CLI exits quietly when its stdout pipe closes early", { skip: process.platform === "win32" }, async () => {
  const env = makeTempEnv();
  try {
    const command = `set -o pipefail; ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_PATH)} config list | head -n 1`;
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn("bash", ["-c", command], { env: env.env, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.stdout.resume();
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stderr }));
    });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
  } finally {
    env.cleanup();
  }
});

test("CLI config get, set, list, path and init validate input and keep private modes", async () => {
  const env = makeTempEnv();
  try {
    const init = await cli(env, ["--json", "config", "init"]);
    assert.equal(init.code, 0);
    const initJson = parseJson<{ ok: boolean; path: string }>(init.stdout);
    assert.equal(initJson.ok, true);
    assert.equal(initJson.path, path.join(env.root, "config", "config.json"));
    assert.ok(fs.existsSync(initJson.path));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(initJson.path).mode & 0o777, 0o600);
    }

    const again = await cli(env, ["--json", "config", "init"]);
    assert.equal(again.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(again.stdout).error.code, "config_error");

    const set = await cli(env, ["--json", "config", "set", "endpoint", "http://127.0.0.1:9999/v1"]);
    assert.equal(set.code, 0);
    assert.equal(parseJson<{ value: string }>(set.stdout).value, "http://127.0.0.1:9999");

    const get = await cli(env, ["--json", "config", "get", "endpoint"]);
    assert.equal(get.code, 0);
    assert.equal(parseJson<{ value: string }>(get.stdout).value, "http://127.0.0.1:9999");

    const num = await cli(env, ["config", "set", "defaults.temperature", "0.3"]);
    assert.equal(num.code, 0);
    assert.equal(num.stdout.trim(), "defaults.temperature = 0.3");

    const list = await cli(env, ["--json", "config", "list"]);
    assert.equal(list.code, 0);
    const cfg = parseJson<{ config: { defaults: { temperature: number }; mcpPolicy: string } }>(list.stdout).config;
    assert.equal(cfg.defaults.temperature, 0.3);
    assert.equal(cfg.mcpPolicy, "confirm");

    const badKey = await cli(env, ["--json", "config", "get", "not.a.key"]);
    assert.equal(badKey.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(badKey.stdout).error.code, "config_error");

    const rosewood = await cli(env, ["--json", "config", "set", "theme", "rosewood"]);
    assert.equal(rosewood.code, 0);
    assert.equal(parseJson<{ value: string }>(rosewood.stdout).value, "rosewood");

    const badTheme = await cli(env, ["--json", "config", "set", "theme", "nope"]);
    assert.equal(badTheme.code, 1);
    assert.match(parseJson<{ error: { message: string } }>(badTheme.stdout).error.message, /Unknown theme/);

    const badEndpoint = await cli(env, ["--json", "config", "set", "endpoint", "ftp://example.com"]);
    assert.equal(badEndpoint.code, 1);

    const badValue = await cli(env, ["--json", "config", "set", "defaults.temperature", "99"]);
    assert.equal(badValue.code, 1);
    assert.match(parseJson<{ error: { message: string } }>(badValue.stdout).error.message, /invalid config/i);

    const paths = await cli(env, ["--json", "config", "path"]);
    assert.equal(paths.code, 0);
    const pathJson = parseJson<Record<string, string>>(paths.stdout);
    assert.equal(pathJson.credentialsFile, path.join(env.root, "config", "credentials.json"));
    assert.equal(pathJson.databaseFile, path.join(env.root, "data", "library.sqlite"));
  } finally {
    env.cleanup();
  }
});

test("CLI tokens are stored privately, never echoed and sent as Authorization", async () => {
  const env = makeTempEnv();
  const token = "lm-studio-secret-token-abc123";
  const mock = new MockLmStudio((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      json(res, 401, { error: { type: "unauthorized", message: "Invalid API token" } });
      return;
    }
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  await mock.start();
  try {
    const stored = await cli(env, ["--json", "config", "set-api-token-stdin"], { stdin: `${token}\n` });
    assert.equal(stored.code, 0);
    assert.equal(stored.stdout.includes(token), false);
    assert.equal(stored.stderr.includes(token), false);
    const storedJson = parseJson<{ stored: boolean; path: string }>(stored.stdout);
    assert.equal(storedJson.stored, true);
    const credentials = fs.readFileSync(storedJson.path, "utf8");
    assert.match(credentials, new RegExp(token));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(storedJson.path).mode & 0o777, 0o600);
    }

    const doctor = await cli(env, ["--endpoint", mock.url, "--json", "doctor"], { env: NO_LMS_ENV });
    assert.equal(doctor.code, 0);
    assert.equal(doctor.stdout.includes(token), false);
    const authCheck = parseJson<{ checks: Array<{ id: string; status: string }> }>(doctor.stdout).checks.find((c) => c.id === "auth");
    assert.equal(authCheck?.status, "ok");
    assert.match(doctor.stdout, /credentials file/);
    assert.equal(mock.requests.at(-1)?.headers.authorization, `Bearer ${token}`);

    const list = await cli(env, ["--endpoint", mock.url, "--json", "models", "list"]);
    assert.equal(list.code, 0);
    assert.equal(list.stdout.includes(token), false);
    assert.equal(list.stderr.includes(token), false);
    assert.equal(parseJson<{ models: unknown[] }>(list.stdout).models.length, 3);

    const configList = await cli(env, ["--json", "config", "list"]);
    assert.equal(configList.stdout.includes(token), false);

    const empty = await cli(env, ["--json", "config", "set-api-token-stdin"], { stdin: "" });
    assert.equal(empty.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(empty.stdout).error.code, "usage_error");

    const cleared = await cli(env, ["--json", "config", "clear-api-token"]);
    assert.equal(cleared.code, 0);
    assert.equal(parseJson<{ removed: boolean }>(cleared.stdout).removed, true);

    const denied = await cli(env, ["--endpoint", mock.url, "--json", "models", "list"]);
    assert.equal(denied.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(denied.stdout).error.code, "auth_error");
    assert.equal(denied.stdout.includes(token), false);

    const ephemeral = await cli(env, ["--endpoint", mock.url, "--json", "--token-stdin", "models", "list"], { stdin: token });
    assert.equal(ephemeral.code, 0);
    assert.equal(ephemeral.stdout.includes(token), false);
    assert.equal(mock.requests.at(-1)?.headers.authorization, `Bearer ${token}`);
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("CLI models list, loaded, info and resolution handle JSON and text output", async () => {
  const env = makeTempEnv();
  const mock = new MockLmStudio(modelsOnlyHandler());
  await mock.start();
  try {
    const list = await cli(env, ["--endpoint", mock.url, "--json", "models", "list"]);
    assert.equal(list.code, 0);
    const listJson = parseJson<{ ok: boolean; models: Array<{ key: string; displayName: string; path: string; loadedInstances: unknown[] }> }>(list.stdout);
    assert.equal(listJson.ok, true);
    assert.equal(listJson.models.length, 3);
    const chatModel = listJson.models.find((m) => m.key === "test/chat-model")!;
    assert.equal(chatModel.displayName, "Test Chat Model");
    assert.equal(chatModel.path, "test/test/chat-model");

    const loadedOnly = await cli(env, ["--endpoint", mock.url, "--json", "models", "list", "--loaded"]);
    assert.equal(loadedOnly.code, 0);
    const loadedJson = parseJson<{ models: Array<{ key: string }> }>(loadedOnly.stdout);
    assert.deepEqual(loadedJson.models.map((m) => m.key), ["test/loaded-model"]);

    const embed = await cli(env, ["--endpoint", mock.url, "--json", "models", "list", "--type", "embedding"]);
    assert.equal(embed.code, 0);
    assert.deepEqual(parseJson<{ models: Array<{ key: string }> }>(embed.stdout).models.map((m) => m.key), ["test/embed-model"]);

    const text = await cli(env, ["--endpoint", mock.url, "models", "list"]);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /Test Chat Model/);
    assert.match(text.stdout, /Test Loaded Model/);
    assert.match(text.stdout, /Q4_K_M/);

    const loaded = await cli(env, ["--endpoint", mock.url, "--json", "models", "loaded"]);
    assert.equal(loaded.code, 0);
    const loadedList = parseJson<{ loaded: Array<{ instanceId: string; config: { context_length: number } }> }>(loaded.stdout).loaded;
    assert.equal(loadedList.length, 1);
    assert.equal(loadedList[0]!.instanceId, "loaded-123");
    assert.equal(loadedList[0]!.config.context_length, 8192);

    const info = await cli(env, ["--endpoint", mock.url, "--json", "models", "info", "Test Chat Model"]);
    assert.equal(info.code, 0);
    const infoModel = parseJson<{ model: { key: string; maxContextLength: number; capabilities: { vision: boolean } } }>(info.stdout).model;
    assert.equal(infoModel.key, "test/chat-model");
    assert.equal(infoModel.maxContextLength, 32768);
    assert.equal(infoModel.capabilities.vision, false);

    const infoText = await cli(env, ["--endpoint", mock.url, "models", "info", "test/embed-model"]);
    assert.equal(infoText.code, 0);
    assert.match(infoText.stdout, /Embedding|embedding/);
    assert.match(infoText.stdout, /137M/);

    const missing = await cli(env, ["--endpoint", mock.url, "--json", "models", "info", "does-not-exist"]);
    assert.equal(missing.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(missing.stdout).error.code, "not_found");

    const ambiguous = await cli(env, ["--endpoint", mock.url, "--json", "models", "info", "Test"]);
    assert.equal(ambiguous.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(ambiguous.stdout).error.code, "usage_error");
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("CLI models load and unload use the REST API and reject invalid option combinations", async () => {
  const env = makeTempEnv();
  const loadBodies: unknown[] = [];
  const mock = new MockLmStudio((req, res) => {
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    if (req.path === "/api/v1/models/load") {
      loadBodies.push(req.body);
      json(res, 200, { instance_id: "inst-new", load_time_seconds: 1.25, status: "loaded" });
      return;
    }
    if (req.path === "/api/v1/models/unload") {
      json(res, 200, { instance_id: (req.body as { instance_id: string }).instance_id });
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  await mock.start();
  try {
    const load = await cli(env, [
      "--endpoint",
      mock.url,
      "--json",
      "models",
      "load",
      "Test Chat Model",
      "--context-length",
      "8192",
      "--flash-attention",
      "on",
      "--kv-cache-gpu",
      "yes",
      "--eval-batch-size",
      "512",
    ]);
    assert.equal(load.code, 0);
    const loadJson = parseJson<{ ok: boolean; instance_id: string; via: string }>(load.stdout);
    assert.equal(loadJson.instance_id, "inst-new");
    assert.equal(loadJson.via, "api");
    assert.deepEqual(loadBodies[0], {
      model: "test/chat-model",
      context_length: 8192,
      eval_batch_size: 512,
      flash_attention: true,
      offload_kv_cache_to_gpu: true,
      echo_load_config: true,
    });

    const noEcho = await cli(env, ["--endpoint", mock.url, "--json", "models", "load", "test/chat-model", "--no-echo-config"]);
    assert.equal(noEcho.code, 0);
    assert.deepEqual(loadBodies[1], { model: "test/chat-model", echo_load_config: false });

    const gpuNoLms = await cli(env, ["--endpoint", mock.url, "--json", "models", "load", "test/chat-model", "--gpu", "max"], { env: NO_LMS_ENV });
    assert.equal(gpuNoLms.code, 1);
    const gpuJson = parseJson<{ error: { code: string; message: string } }>(gpuNoLms.stdout);
    assert.equal(gpuJson.error.code, "not_found");
    assert.match(gpuJson.error.message, /lms/);

    const fakeLms = path.join(env.root, process.platform === "win32" ? "lms.cmd" : "lms");
    fs.writeFileSync(fakeLms, process.platform === "win32" ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
    if (process.platform !== "win32") fs.chmodSync(fakeLms, 0o755);
    const gpuCombo = await cli(env, ["--endpoint", mock.url, "--json", "models", "load", "test/chat-model", "--gpu", "max", "--flash-attention", "on"], {
      env: { LMTERM_LMS_BIN: fakeLms },
    });
    assert.equal(gpuCombo.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(gpuCombo.stdout).error.code, "usage_error");

    const gpuBadRatio = await cli(env, ["--endpoint", mock.url, "--json", "models", "load", "test/chat-model", "--gpu", "1.5"], {
      env: { LMTERM_LMS_BIN: fakeLms },
    });
    assert.equal(gpuBadRatio.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(gpuBadRatio.stdout).error.code, "usage_error");

    const badNumber = await cli(env, ["--endpoint", mock.url, "--json", "models", "load", "test/chat-model", "--context-length", "lots"]);
    assert.equal(badNumber.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(badNumber.stdout).error.code, "usage_error");

    const unload = await cli(env, ["--endpoint", mock.url, "--json", "models", "unload", "loaded-123"]);
    assert.equal(unload.code, 0);
    assert.deepEqual(parseJson<{ instanceId: string; modelKey: string }>(unload.stdout), {
      ok: true,
      instanceId: "loaded-123",
      modelKey: "test/loaded-model",
    });

    const unloadAll = await cli(env, ["--endpoint", mock.url, "--json", "models", "unload", "--all"]);
    assert.equal(unloadAll.code, 0);
    assert.equal(parseJson<{ unloaded: unknown[] }>(unloadAll.stdout).unloaded.length, 1);

    const noTarget = await cli(env, ["--endpoint", mock.url, "--json", "models", "unload"]);
    assert.equal(noTarget.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(noTarget.stdout).error.code, "usage_error");

    const unloaded = await cli(env, ["--endpoint", mock.url, "--json", "models", "unload", "Test Chat Model"]);
    assert.equal(unloaded.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(unloaded.stdout).error.code, "not_found");
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("CLI models download, wait and status track jobs", async () => {
  const env = makeTempEnv();
  let pollCount = 0;
  const downloadBodies: unknown[] = [];
  const mock = new MockLmStudio((req, res) => {
    if (req.path === "/api/v1/models/download" && req.method === "POST") {
      downloadBodies.push(req.body);
      json(res, 200, {
        job_id: "job-1",
        status: "downloading",
        total_size_bytes: 1000,
        downloaded_bytes: 0,
        bytes_per_second: 100,
      });
      return;
    }
    if (req.path === "/api/v1/models/download/status/job-1") {
      pollCount++;
      if (pollCount === 1) {
        json(res, 200, { job_id: "job-1", status: "downloading", total_size_bytes: 1000, downloaded_bytes: 400, bytes_per_second: 120 });
      } else {
        json(res, 200, { job_id: "job-1", status: "completed", total_size_bytes: 1000, downloaded_bytes: 1000, bytes_per_second: 0 });
      }
      return;
    }
    if (req.path === "/api/v1/models/download/status/job-2") {
      json(res, 200, { job_id: "job-2", status: "downloading", total_size_bytes: 2000, downloaded_bytes: 500, bytes_per_second: 250 });
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  await mock.start();
  try {
    const started = await cli(env, ["--endpoint", mock.url, "--json", "models", "download", "hf/user/model", "--quantization", "Q4_K_M", "--no-wait"]);
    assert.equal(started.code, 0);
    const startedJson = parseJson<{ ok: boolean; wait: boolean; job_id: string; status: string }>(started.stdout);
    assert.equal(startedJson.wait, false);
    assert.equal(startedJson.job_id, "job-1");
    assert.equal(startedJson.status, "downloading");
    assert.deepEqual(downloadBodies[0], { model: "hf/user/model", quantization: "Q4_K_M" });

    const waited = await cli(env, ["--endpoint", mock.url, "--json", "models", "download", "hf/user/model"]);
    assert.equal(waited.code, 0);
    const waitedJson = parseJson<{ ok: boolean; status: string; total_size_bytes: number; bytes_per_second: number }>(waited.stdout);
    assert.equal(waitedJson.ok, true);
    assert.equal(waitedJson.status, "completed");
    assert.equal(waitedJson.total_size_bytes, 1000);
    assert.equal(waitedJson.bytes_per_second, 0);
    assert.deepEqual(downloadBodies[1], { model: "hf/user/model" });

    const textStart = await cli(env, ["--endpoint", mock.url, "models", "download", "hf/user/model", "--no-wait"]);
    assert.equal(textStart.code, 0);
    assert.match(textStart.stdout, /Started download job job-1/);

    const status = await cli(env, ["--endpoint", mock.url, "--json", "models", "status", "job-2"]);
    assert.equal(status.code, 0);
    const statusJson = parseJson<{ job: { status: string; downloaded_bytes: number } }>(status.stdout);
    assert.equal(statusJson.job.status, "downloading");
    assert.equal(statusJson.job.downloaded_bytes, 500);

    const jobs = await cli(env, ["--endpoint", mock.url, "--json", "models", "status"]);
    assert.equal(jobs.code, 0);
    const jobsJson = parseJson<{ jobs: Array<{ jobId: string; status: string }> }>(jobs.stdout);
    assert.ok(jobsJson.jobs.some((j) => j.jobId === "job-1" && j.status === "completed"));
    assert.ok(jobsJson.jobs.some((j) => j.jobId === "job-2" && j.status === "downloading"));
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("CLI chat runs one-shot turns, resumes sessions and keeps history in sync", async () => {
  const env = makeTempEnv();
  const counters = { chat: 0 };
  const mock = new MockLmStudio(chatHandler(counters));
  await mock.start();
  try {
    const first = await cli(env, [
      "--endpoint",
      mock.url,
      "--json",
      "chat",
      "-m",
      "Test Chat Model",
      "--title",
      "CLI test",
      "--temperature",
      "0.3",
      "Hello CLI",
    ]);
    assert.equal(first.code, 0, first.stderr);
    const firstJson = parseJson<{
      ok: boolean;
      sessionId: string;
      sessionTitle: string;
      model: string;
      text: string;
      reasoning?: string;
      responseId: string;
      fallback: boolean;
      stats: { tokens_per_second: number };
    }>(first.stdout);
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.sessionTitle, "CLI test");
    assert.equal(firstJson.model, "Test Chat Model");
    assert.equal(firstJson.text, "Hello from the CLI mock!");
    assert.equal(firstJson.reasoning, "Thinking through the answer");
    assert.equal(firstJson.responseId, "resp_1");
    assert.equal(firstJson.fallback, false);
    assert.equal(firstJson.stats.tokens_per_second, 42.5);

    const firstReq = mock.requests.find((r) => r.path === "/api/v1/chat")!;
    const firstBody = firstReq.body as Record<string, unknown>;
    assert.equal(firstBody.model, "test/chat-model");
    assert.equal(firstBody.input, "Hello CLI");
    assert.equal(firstBody.stream, true);
    assert.equal(firstBody.store, true);
    assert.equal(firstBody.temperature, 0.3);
    assert.equal("previous_response_id" in firstBody, false);

    const sessionId = firstJson.sessionId;
    const second = await cli(env, ["--endpoint", mock.url, "--json", "chat", "--session", sessionId, "Follow up question"]);
    assert.equal(second.code, 0, second.stderr);
    const secondJson = parseJson<{ text: string; responseId: string; sessionId: string }>(second.stdout);
    assert.equal(secondJson.sessionId, sessionId);
    assert.equal(secondJson.text, "Follow-up answer 2");
    assert.equal(secondJson.responseId, "resp_2");
    const secondBody = mock.requests.filter((r) => r.path === "/api/v1/chat")[1]!.body as Record<string, unknown>;
    assert.equal(secondBody.previous_response_id, "resp_1");
    assert.equal(secondBody.input, "Follow up question");

    const third = await cli(env, ["--endpoint", mock.url, "chat", "--session", sessionId, "Third turn"]);
    assert.equal(third.code, 0, third.stderr);
    assert.match(third.stdout, /Follow-up answer 3/);
    assert.doesNotMatch(third.stdout, /^\s*\{/);

    const list = await cli(env, ["--json", "history", "list"]);
    assert.equal(list.code, 0);
    const sessions = parseJson<{ sessions: Array<{ id: string; title: string; model: string; messageCount: number }> }>(list.stdout).sessions;
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.id, sessionId);
    assert.equal(sessions[0]!.title, "CLI test");
    assert.equal(sessions[0]!.model, "Test Chat Model");
    assert.equal(sessions[0]!.messageCount, 6);

    const shown = await cli(env, ["--json", "history", "show", sessionId]);
    assert.equal(shown.code, 0);
    const shownMessages = parseJson<{ messages: Array<{ role: string; content: string; meta: { cancelled?: boolean } }> }>(shown.stdout).messages;
    assert.deepEqual(shownMessages.map((m) => m.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
    assert.equal(shownMessages[0]!.content, "Hello CLI");
    assert.equal(shownMessages[1]!.content, "Hello from the CLI mock!");

    const search = await cli(env, ["--json", "history", "search", "Follow"]);
    assert.equal(search.code, 0);
    assert.equal(parseJson<{ results: Array<{ session: { id: string } }> }>(search.stdout).results[0]!.session.id, sessionId);

    const exported = await cli(env, ["--json", "history", "export", sessionId]);
    assert.equal(exported.code, 0);
    const markdown = parseJson<{ markdown: string }>(exported.stdout).markdown;
    assert.match(markdown, /^# CLI test/m);
    assert.match(markdown, /Hello from the CLI mock!/);

    const outFile = path.join(env.root, "session.md");
    const exportedFile = await cli(env, ["--json", "history", "export", sessionId, "-o", outFile]);
    assert.equal(exportedFile.code, 0);
    assert.equal(fs.readFileSync(outFile, "utf8"), markdown);
    if (process.platform !== "win32") assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);

    const renamed = await cli(env, ["--json", "history", "rename", sessionId, "Renamed CLI"]);
    assert.equal(renamed.code, 0);
    assert.equal(parseJson<{ session: { title: string } }>(renamed.stdout).session.title, "Renamed CLI");
    const byTitle = await cli(env, ["--json", "history", "show", "Renamed CLI"]);
    assert.equal(byTitle.code, 0);

    const refused = await cli(env, ["--json", "history", "delete", sessionId]);
    assert.equal(refused.code, 2);
    const refusedJson = parseJson<{ error: { code: string; message: string } }>(refused.stdout);
    assert.equal(refusedJson.error.code, "usage_error");
    assert.match(refusedJson.error.message, /--yes/);
    assert.equal(parseJson<{ sessions: unknown[] }>((await cli(env, ["--json", "history", "list"])).stdout).sessions.length, 1);

    const deleted = await cli(env, ["--json", "history", "delete", sessionId, "--yes"]);
    assert.equal(deleted.code, 0);
    assert.equal(parseJson<{ ok: boolean }>(deleted.stdout).ok, true);
    assert.equal(parseJson<{ sessions: unknown[] }>((await cli(env, ["--json", "history", "list"])).stdout).sessions.length, 0);

    const gone = await cli(env, ["--json", "history", "show", sessionId]);
    assert.equal(gone.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(gone.stdout).error.code, "not_found");

    const missingModel = await cli(env, ["--endpoint", mock.url, "--json", "chat", "-m", "no-such-model", "Hello"]);
    assert.equal(missingModel.code, 1);
    const missingJson = parseJson<{ ok: boolean; error: { code: string } }>(missingModel.stdout);
    assert.equal(missingJson.ok, false);
    assert.equal(missingJson.error.code, "usage_error");
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("CLI chat handles empty stdin, usage errors and non-JSON output paths", async () => {
  const env = makeTempEnv();
  try {
    const emptyNonJson = await cli(env, ["chat"], { stdin: "" });
    assert.equal(emptyNonJson.code, 0);
    assert.equal(emptyNonJson.stdout, "");
    assert.match(emptyNonJson.stderr, /No prompt received on stdin/);

    const emptyJson = await cli(env, ["--json", "chat"], { stdin: "" });
    assert.equal(emptyJson.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(emptyJson.stdout).error.code, "usage_error");

    const badTemperature = await cli(env, ["--json", "chat", "--temperature", "5", "Hello"]);
    assert.equal(badTemperature.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(badTemperature.stdout).error.code, "usage_error");

    const badReasoning = await cli(env, ["--json", "chat", "--reasoning", "extreme", "Hello"]);
    assert.equal(badReasoning.code, 2);
  } finally {
    env.cleanup();
  }
});

test("CLI presets create, update, export, import, apply and delete", async () => {
  const env = makeTempEnv();
  const counters = { chat: 0 };
  const mock = new MockLmStudio(chatHandler(counters));
  await mock.start();
  try {
    const created = await cli(env, [
      "--json",
      "presets",
      "create",
      "fast",
      "--model",
      "test/chat-model",
      "--system",
      "Be brief",
      "--temperature",
      "0.2",
      "--top-k",
      "40",
    ]);
    assert.equal(created.code, 0, created.stderr);
    const preset = parseJson<{ preset: { id: string; name: string; model: string; systemPrompt: string; generation: Record<string, unknown> } }>(created.stdout).preset;
    assert.equal(preset.name, "fast");
    assert.equal(preset.model, "test/chat-model");
    assert.equal(preset.systemPrompt, "Be brief");
    assert.equal(preset.generation.temperature, 0.2);
    assert.equal(preset.generation.topK, 40);

    const badCreate = await cli(env, ["--json", "presets", "create", "  "]);
    assert.equal(badCreate.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(badCreate.stdout).error.code, "usage_error");

    const duplicate = await cli(env, ["--json", "presets", "create", "fast"]);
    assert.equal(duplicate.code, 2);

    const list = await cli(env, ["--json", "presets", "list"]);
    assert.equal(list.code, 0);
    assert.equal(parseJson<{ presets: unknown[] }>(list.stdout).presets.length, 1);

    const shown = await cli(env, ["--json", "presets", "show", "fast"]);
    assert.equal(shown.code, 0);
    assert.equal(parseJson<{ preset: { id: string } }>(shown.stdout).preset.id, preset.id);

    const updated = await cli(env, ["--json", "presets", "update", "fast", "--name", "quick", "--temperature", "0.5"]);
    assert.equal(updated.code, 0);
    const updatedPreset = parseJson<{ preset: { name: string; generation: Record<string, unknown>; systemPrompt: string } }>(updated.stdout).preset;
    assert.equal(updatedPreset.name, "quick");
    assert.equal(updatedPreset.generation.temperature, 0.5);
    assert.equal(updatedPreset.generation.topK, 40);
    assert.equal(updatedPreset.systemPrompt, "Be brief");

    const exportFile = path.join(env.root, "presets.json");
    const exported = await cli(env, ["--json", "presets", "export", exportFile]);
    assert.equal(exported.code, 0);
    const exportedJson = parseJson<{ ok: boolean; path: string; count: number }>(exported.stdout);
    assert.equal(exportedJson.count, 1);
    const exportedPayload = JSON.parse(fs.readFileSync(exportFile, "utf8")) as { format: string; version: number; presets: Array<{ name: string }> };
    assert.equal(exportedPayload.format, "lmterm-presets");
    assert.equal(exportedPayload.version, 1);
    assert.equal(exportedPayload.presets[0]!.name, "quick");

    const stdoutExport = await cli(env, ["presets", "export"]);
    assert.equal(stdoutExport.code, 0);
    assert.equal(parseJson<{ format: string }>(stdoutExport.stdout).format, "lmterm-presets");

    const imported = await cli(env, ["--json", "presets", "import", exportFile]);
    assert.equal(imported.code, 0);
    const importJson = parseJson<{ created: string[]; updated: string[]; skipped: string[] }>(imported.stdout);
    assert.deepEqual(importJson.created, []);
    assert.deepEqual(importJson.skipped, ["quick"]);

    const replaced = await cli(env, ["--json", "presets", "import", exportFile, "--replace"]);
    assert.equal(replaced.code, 0);
    assert.deepEqual(parseJson<{ updated: string[] }>(replaced.stdout).updated, ["quick"]);

    const chat = await cli(env, ["--endpoint", mock.url, "--json", "chat", "--title", "Preset target", "Hello"]);
    assert.equal(chat.code, 0, chat.stderr);
    const sessionId = parseJson<{ sessionId: string }>(chat.stdout).sessionId;

    const applied = await cli(env, ["--json", "presets", "apply", "quick", "-s", sessionId]);
    assert.equal(applied.code, 0);
    const appliedSession = parseJson<{ session: { model: string; systemPrompt: string; generation: Record<string, unknown>; presetId: string | null } }>(applied.stdout).session;
    assert.equal(appliedSession.model, "test/chat-model");
    assert.equal(appliedSession.systemPrompt, "Be brief");
    assert.equal(appliedSession.generation.temperature, 0.5);
    assert.equal(appliedSession.presetId, preset.id);

    const refused = await cli(env, ["--json", "presets", "delete", "quick"]);
    assert.equal(refused.code, 2);
    const deleted = await cli(env, ["--json", "presets", "delete", "quick", "--yes"]);
    assert.equal(deleted.code, 0);
    assert.equal(parseJson<{ ok: boolean }>(deleted.stdout).ok, true);
    assert.equal(parseJson<{ presets: unknown[] }>((await cli(env, ["--json", "presets", "list"])).stdout).presets.length, 0);

    const gone = await cli(env, ["--json", "presets", "show", "quick"]);
    assert.equal(gone.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(gone.stdout).error.code, "not_found");

    const badImport = await cli(env, ["--json", "presets", "import", path.join(env.root, "missing.json")]);
    assert.equal(badImport.code, 1);
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("CLI mcp manages ephemeral servers, secrets, policies and session integrations", async () => {
  const env = makeTempEnv();
  const counters = { chat: 0 };
  const mock = new MockLmStudio(chatHandler(counters));
  await mock.start();
  try {
    const lmStudioHome = env.env.LMSTUDIO_HOME!;
    fs.mkdirSync(lmStudioHome, { recursive: true });
    fs.writeFileSync(path.join(lmStudioHome, "mcp.json"), JSON.stringify({ mcpServers: { github: { url: "https://example.invalid/mcp" } } }));

    const secretValue = "super-secret-header-value-987";
    const mcpEnv = { ...env.env, DOCS_TOKEN: secretValue, TRACE_ID: "trace-value" };
    const run = (args: string[]) => runCli(args, { env: mcpEnv });

    const list = await run(["--json", "mcp", "list"]);
    assert.equal(list.code, 0);
    const listJson = parseJson<{
      policy: string;
      configuredPlugins: Array<{ id: string; label: string; transport: string }>;
      ephemeralServers: unknown[];
    }>(list.stdout);
    assert.equal(listJson.policy, "confirm");
    assert.deepEqual(listJson.configuredPlugins.map((p) => `${p.id}:${p.transport}`), ["mcp/github:http"]);
    assert.equal(listJson.ephemeralServers.length, 0);

    const added = await run([
      "--json",
      "mcp",
      "add",
      "docs",
      "https://mcp.example/docs",
      "--allowed-tools",
      "search,fetch",
      "--header-env",
      "Authorization=DOCS_TOKEN",
      "--header-env",
      "X-Trace=TRACE_ID",
    ]);
    assert.equal(added.code, 0, added.stderr);
    assert.equal(added.stdout.includes(secretValue), false);
    const addedJson = parseJson<{ server: { id: string; label: string; url: string; allowedTools: string[]; headerEnv: Record<string, string> } }>(added.stdout);
    const server = addedJson.server;
    assert.equal(server.label, "docs");
    assert.deepEqual(server.allowedTools, ["search", "fetch"]);
    assert.deepEqual(server.headerEnv, { Authorization: "DOCS_TOKEN", "X-Trace": "TRACE_ID" });

    const databaseFile = path.join(env.root, "data", "library.sqlite");
    assert.equal(fs.readFileSync(databaseFile).includes(Buffer.from(secretValue)), false);

    const badHeader = await run(["--json", "mcp", "add", "bad", "https://bad.example", "--header-env", "missing-equals"]);
    assert.equal(badHeader.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(badHeader.stdout).error.code, "usage_error");

    const chat = await run(["--endpoint", mock.url, "--json", "chat", "--title", "MCP target", "Hello"]);
    assert.equal(chat.code, 0, chat.stderr);
    const sessionId = parseJson<{ sessionId: string }>(chat.stdout).sessionId;

    const enabled = await run(["--json", "mcp", "enable", "docs", "-s", sessionId]);
    assert.equal(enabled.code, 0, enabled.stderr);
    assert.equal(enabled.stdout.includes(secretValue), false);
    const enabledSession = parseJson<{ session: { integrations: Array<{ type: string; serverId?: string; allowed_tools?: string[] }> } }>(enabled.stdout).session;
    assert.deepEqual(enabledSession.integrations, [{ type: "ephemeral_mcp", serverId: server.id, allowed_tools: ["search", "fetch"] }]);

    const pluginEnabled = await run(["--json", "mcp", "enable", "github", "-s", sessionId]);
    assert.equal(pluginEnabled.code, 0, pluginEnabled.stderr);
    const pluginSession = parseJson<{ session: { integrations: Array<{ type: string; id?: string }> } }>(pluginEnabled.stdout).session;
    assert.equal(pluginSession.integrations.length, 2);
    assert.deepEqual(pluginSession.integrations[1], { type: "plugin", id: "mcp/github" });

    const sessionInfo = await run(["--json", "mcp", "session", sessionId]);
    assert.equal(sessionInfo.code, 0);
    const sessionJson = parseJson<{ integrations: unknown[]; described: string[]; policy: string }>(sessionInfo.stdout);
    assert.equal(sessionJson.integrations.length, 2);
    assert.equal(sessionJson.policy, "confirm");
    assert.ok(sessionJson.described.some((d) => d.includes("docs") && d.includes("https://mcp.example/docs")));
    assert.ok(sessionJson.described.some((d) => d.includes("mcp/github")));

    const disabled = await run(["--json", "mcp", "disable", "github", "-s", sessionId]);
    assert.equal(disabled.code, 0);
    const afterDisable = parseJson<{ session: { integrations: unknown[] } }>(disabled.stdout).session;
    assert.equal(afterDisable.integrations.length, 1);

    const disableAgain = await run(["--json", "mcp", "disable", "github", "-s", sessionId]);
    assert.equal(disableAgain.code, 2);

    const unknownEnable = await run(["--json", "mcp", "enable", "nope", "-s", sessionId]);
    assert.equal(unknownEnable.code, 2);

    const policyGet = await run(["--json", "mcp", "policy"]);
    assert.equal(policyGet.code, 0);
    assert.equal(parseJson<{ policy: string }>(policyGet.stdout).policy, "confirm");
    const policySet = await run(["--json", "mcp", "policy", "configured"]);
    assert.equal(policySet.code, 0);
    assert.equal(parseJson<{ policy: string }>(policySet.stdout).policy, "configured");
    const policyBad = await run(["--json", "mcp", "policy", "sometimes"]);
    assert.equal(policyBad.code, 2);

    const refused = await run(["--json", "mcp", "remove", "docs"]);
    assert.equal(refused.code, 2);
    const removed = await run(["--json", "mcp", "remove", "docs", "--yes"]);
    assert.equal(removed.code, 0);
    assert.equal(parseJson<{ ok: boolean }>(removed.stdout).ok, true);

    const emptySession = await run(["--json", "mcp", "session", sessionId]);
    assert.equal(emptySession.code, 0);
    assert.equal(parseJson<{ integrations: unknown[] }>(emptySession.stdout).integrations.length, 0);

    const removeMissing = await run(["--json", "mcp", "remove", "docs", "--yes"]);
    assert.equal(removeMissing.code, 2);
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("CLI server status, doctor, monitor and logs behave with or without LM Studio", async () => {
  const env = makeTempEnv();
  const mock = new MockLmStudio(modelsOnlyHandler());
  await mock.start();
  try {
    const status = await cli(env, ["--endpoint", mock.url, "--json", "server", "status"], { env: NO_LMS_ENV });
    assert.equal(status.code, 0);
    const statusJson = parseJson<{
      ok: boolean;
      endpoint: string;
      api: { reachable: boolean; apiV1: boolean; authenticated: boolean; modelCount: number };
      lms: { available: boolean };
    }>(status.stdout);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.endpoint, mock.url);
    assert.equal(statusJson.api.reachable, true);
    assert.equal(statusJson.api.apiV1, true);
    assert.equal(statusJson.api.authenticated, true);
    assert.equal(statusJson.api.modelCount, 3);
    assert.equal(statusJson.lms.available, false);

    const start = await cli(env, ["--endpoint", mock.url, "--json", "server", "start"], { env: NO_LMS_ENV });
    assert.equal(start.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(start.stdout).error.code, "not_found");

    const badPort = await cli(env, ["--json", "server", "start", "--port", "99999"], { env: NO_LMS_ENV });
    assert.equal(badPort.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(badPort.stdout).error.code, "usage_error");

    const stop = await cli(env, ["--endpoint", mock.url, "--json", "server", "stop"], { env: NO_LMS_ENV });
    assert.equal(stop.code, 1);

    const doctor = await cli(env, ["--endpoint", mock.url, "--json", "doctor"], { env: NO_LMS_ENV });
    assert.equal(doctor.code, 0, doctor.stdout);
    const doctorJson = parseJson<{ ok: boolean; checks: Array<{ id: string; status: string; detail: string }> }>(doctor.stdout);
    assert.equal(doctorJson.ok, true);
    assert.equal(doctorJson.checks.find((c) => c.id === "api")?.status, "ok");
    assert.equal(doctorJson.checks.find((c) => c.id === "models")?.status, "ok");
    assert.equal(doctorJson.checks.find((c) => c.id === "auth")?.status, "ok");
    assert.equal(doctorJson.checks.find((c) => c.id === "terminal")?.status, "warn");
    assert.equal(doctorJson.checks.find((c) => c.id === "lms")?.status, "warn");

    const offlineDoctor = await cli(env, ["--endpoint", "http://127.0.0.1:1", "--json", "doctor"], { env: NO_LMS_ENV });
    assert.equal(offlineDoctor.code, 1);
    const offlineJson = parseJson<{ ok: boolean; checks: Array<{ id: string; status: string }> }>(offlineDoctor.stdout);
    assert.equal(offlineJson.ok, false);
    assert.equal(offlineJson.checks.find((c) => c.id === "api")?.status, "fail");

    const doctorText = await cli(env, ["--endpoint", mock.url, "doctor"], { env: NO_LMS_ENV });
    assert.equal(doctorText.code, 0);
    assert.match(doctorText.stdout, /lmterm doctor/);
    assert.match(doctorText.stdout, /LM Studio API/);

    const monitor = await cli(env, ["--json", "monitor", "--count", "1"], { env: NO_LMS_ENV });
    assert.equal(monitor.code, 0, monitor.stderr);
    const monitorJson = parseJson<{ ok: boolean; cpuPercent: number | null; ownRssBytes: number; timestamp: number; gpus: unknown[] }>(monitor.stdout);
    assert.equal(monitorJson.ok, true);
    assert.equal(typeof monitorJson.ownRssBytes, "number");
    assert.ok(monitorJson.ownRssBytes > 0);
    assert.equal(typeof monitorJson.timestamp, "number");
    assert.ok(Array.isArray(monitorJson.gpus));

    const badInterval = await cli(env, ["--json", "monitor", "--interval", "10"], { env: NO_LMS_ENV });
    assert.equal(badInterval.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(badInterval.stdout).error.code, "usage_error");

    const noLogsList = await cli(env, ["--json", "logs", "--list"]);
    assert.equal(noLogsList.code, 0);
    assert.deepEqual(parseJson<{ files: unknown[] }>(noLogsList.stdout).files, []);

    const noLogs = await cli(env, ["--json", "logs"]);
    assert.equal(noLogs.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(noLogs.stdout).error.code, "not_found");

    const logsDir = path.join(env.env.LMSTUDIO_HOME!, "server-logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const secretToken = "sk-verysecret1234567890";
    const secretHeader = "plain-secret-header-value";
    const logFile = path.join(logsDir, "2026-01-01.log");
    fs.writeFileSync(logFile, ["line one ok", `Authorization: Bearer ${secretToken}`, `hdr api_key=${secretHeader}`].join("\n") + "\n");

    const listedLogs = await cli(env, ["--json", "logs", "--list"]);
    assert.equal(listedLogs.code, 0);
    const files = parseJson<{ files: Array<{ name: string; path: string }> }>(listedLogs.stdout).files;
    assert.equal(files[0]!.name, "2026-01-01.log");
    assert.equal(files[0]!.path, logFile);

    const tail = await cli(env, ["--json", "logs"]);
    assert.equal(tail.code, 0);
    const tailJson = parseJson<{ ok: boolean; lines: string[] }>(tail.stdout);
    assert.equal(tailJson.ok, true);
    assert.equal(tailJson.lines.filter(Boolean).length, 3);
    assert.equal(tail.stdout.includes(secretToken), false);
    assert.equal(tail.stdout.includes(secretHeader), false);
    assert.match(tail.stdout, /\[REDACTED\]/);

    const tailTwo = await cli(env, ["logs", "--lines", "2"]);
    assert.equal(tailTwo.code, 0);
    assert.equal(tailTwo.stdout.trim().split("\n").length, 2);
    assert.equal(tailTwo.stdout.includes(secretToken), false);
    assert.equal(tailTwo.stdout.includes(secretHeader), false);

    const jsonLines = await cli(env, ["--json", "logs", "--lines", "1"]);
    assert.equal(jsonLines.code, 0);
    assert.equal(parseJson<{ lines: string[] }>(jsonLines.stdout).lines.filter(Boolean).length, 1);

    const missingFile = await cli(env, ["--json", "logs", "--file", path.join(env.root, "nope.log")]);
    assert.equal(missingFile.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(missingFile.stdout).error.code, "not_found");

    const badSource = await cli(env, ["--json", "logs", "--source", "bogus"]);
    assert.equal(badSource.code, 2);
    assert.equal(parseJson<{ error: { code: string } }>(badSource.stdout).error.code, "usage_error");

    const sourceNoLms = await cli(env, ["--json", "logs", "--source", "server"], { env: NO_LMS_ENV });
    assert.equal(sourceNoLms.code, 1);
    assert.equal(parseJson<{ error: { code: string } }>(sourceNoLms.stdout).error.code, "not_found");
  } finally {
    await mock.close();
    env.cleanup();
  }
});
