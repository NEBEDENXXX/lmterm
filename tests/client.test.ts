import test from "node:test";
import assert from "node:assert/strict";
import { LmStudioClient } from "../dist/api/client.js";
import { ApiError, AuthError, IncompatibleApiError, ConnectionError, NotFoundError } from "../dist/api/errors.js";
import { MockLmStudio, json, nativeChatEvents, openAiChunkEvents, sampleModels, writeSse } from "./helpers.ts";

function makeClient(url: string, extra: Record<string, unknown> = {}) {
  return new LmStudioClient({ endpoint: url, retryDelaysMs: [5, 5], ...extra });
}

test("listModels sends the API token and parses the documented payload", async () => {
  const mock = new MockLmStudio((req, res) => {
    assert.equal(req.path, "/api/v1/models");
    assert.equal(req.headers.authorization, "Bearer secret-token");
    json(res, 200, sampleModels());
  });
  await mock.start();
  try {
    const client = makeClient(mock.url, { apiToken: "secret-token" });
    const models = await client.listModels();
    assert.equal(models.models.length, 3);
    assert.equal(models.models[0]!.key, "test/chat-model");
    const health = await client.health();
    assert.equal(health.reachable, true);
    assert.equal(health.apiV1, true);
    assert.equal(health.authenticated, true);
    assert.equal(health.modelCount, 3);
  } finally {
    await mock.close();
  }
});

test("auth failures and missing v1 API produce clear, distinct errors", async () => {
  const mock = new MockLmStudio();
  await mock.start();
  try {
    mock.setHandler((_req, res) => json(res, 401, { error: { type: "auth_error", message: "Invalid API token" } }));
    await assert.rejects(makeClient(mock.url, { apiToken: "bad" }).listModels(), (err: unknown) => {
      assert.ok(err instanceof AuthError);
      assert.match(err.message, /401/);
      assert.match(err.message, /config set-api-token-stdin/);
      return true;
    });
    const health = await makeClient(mock.url).health();
    assert.equal(health.reachable, true);
    assert.equal(health.authenticated, false);

    mock.setHandler((_req, res) => json(res, 404, { error: { type: "not_found", message: "Not found" } }));
    await assert.rejects(makeClient(mock.url).listModels(), (err: unknown) => {
      assert.ok(err instanceof IncompatibleApiError);
      assert.match(err.message, /Native REST API v1/);
      return true;
    });

    mock.setHandler((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html>LM Studio UI</html>");
    });
    await assert.rejects(makeClient(mock.url).listModels(), (err: unknown) => {
      assert.ok(err instanceof IncompatibleApiError);
      assert.match(err.message, /HTML/);
      return true;
    });
  } finally {
    await mock.close();
  }
});

test("transient GET failures are retried, connection refusal is reported with guidance", async () => {
  const mock = new MockLmStudio();
  let calls = 0;
  mock.setHandler((_req, res) => {
    calls++;
    if (calls < 3) json(res, 503, { error: { message: "warming up" } });
    else json(res, 200, sampleModels());
  });
  await mock.start();
  try {
    const models = await makeClient(mock.url).listModels();
    assert.equal(models.models.length, 3);
    assert.equal(calls, 3);
  } finally {
    await mock.close();
  }
  const closedUrl = mock.url;
  await assert.rejects(makeClient(closedUrl).listModels(), (err: unknown) => {
    assert.ok(err instanceof ConnectionError);
    assert.match(err.message, /Cannot reach LM Studio/);
    return true;
  });
});

test("load/unload/download send only documented fields and omit unset options", async () => {
  const mock = new MockLmStudio();
  mock.setHandler((req, res) => {
    if (req.path === "/api/v1/models/load") {
      json(res, 200, { type: "llm", instance_id: "inst-1", load_time_seconds: 1.5, status: "loaded", load_config: { context_length: 8192 } });
    } else if (req.path === "/api/v1/models/unload") {
      json(res, 200, { instance_id: "inst-1" });
    } else if (req.path === "/api/v1/models/download") {
      json(res, 200, { job_id: "job-1", status: "downloading", total_size_bytes: 100, downloaded_bytes: 0 });
    } else if (req.path === "/api/v1/models/download/status/job-1") {
      json(res, 200, { job_id: "job-1", status: "completed", total_size_bytes: 100, downloaded_bytes: 100 });
    } else json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  await mock.start();
  try {
    const client = makeClient(mock.url);
    const loaded = await client.loadModel("test/chat-model", { contextLength: 4096, flashAttention: true, numExperts: 4, maxParallelPredictions: 2, ttlSeconds: 60 });
    assert.equal(loaded.instance_id, "inst-1");
    const loadBody = mock.requests.find((r) => r.path === "/api/v1/models/load")!.body as Record<string, unknown>;
    assert.deepEqual(loadBody, {
      model: "test/chat-model",
      context_length: 4096,
      flash_attention: true,
      num_experts: 4,
      parallel: 2,
      ttl_seconds: 60,
    });
    assert.equal("gpu_offload" in loadBody, false);

    const unloaded = await client.unloadModel("inst-1");
    assert.equal(unloaded.instance_id, "inst-1");
    assert.deepEqual(mock.requests.find((r) => r.path === "/api/v1/models/unload")!.body, { instance_id: "inst-1" });

    const job = await client.downloadModel("publisher/model", "Q4_K_M");
    assert.equal(job.job_id, "job-1");
    assert.deepEqual(mock.requests.find((r) => r.path === "/api/v1/models/download")!.body, { model: "publisher/model", quantization: "Q4_K_M" });
    const seen: string[] = [];
    const done = await client.waitForDownload("job-1", (s) => seen.push(s.status), { intervalMs: 5 });
    assert.equal(done.status, "completed");
    assert.deepEqual(seen, ["completed"]);
  } finally {
    await mock.close();
  }
});

test("errors from LM Studio keep status, type and code", async () => {
  const mock = new MockLmStudio((_req, res) =>
    json(res, 400, { error: { type: "invalid_request", message: "Bad context length", code: "context_length", param: "context_length" } }),
  );
  await mock.start();
  try {
    await assert.rejects(makeClient(mock.url).loadModel("test/chat-model"), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 400);
      assert.equal(err.type, "invalid_request");
      assert.equal(err.detailCode, "context_length");
      assert.equal(err.param, "context_length");
      return true;
    });
  } finally {
    await mock.close();
  }
});

test("streamNativeChat emits incremental signals and returns the chat.end result", async () => {
  const mock = new MockLmStudio((req, res) => {
    if (req.path === "/api/v1/chat") {
      writeSse(res, nativeChatEvents({ reasoning: "Think carefully", text: "Final answer", responseId: "resp_abc" }));
    } else json(res, 404, { error: { type: "not_found", message: "nope" } });
  });
  await mock.start();
  try {
    const client = makeClient(mock.url);
    const kinds: string[] = [];
    const deltas: string[] = [];
    const result = await client.streamNativeChat(
      { model: "test/chat-model", input: "Hello", stream: true, store: true, temperature: 0.2 },
      (sig) => {
        kinds.push(sig.kind);
        if (sig.kind === "message-delta" && sig.content) deltas.push(sig.content);
      },
    );
    assert.equal(result.response_id, "resp_abc");
    assert.equal(result.output.map((o) => o.type).join(","), "reasoning,message");
    assert.equal(result.stats?.tokens_per_second, 42.5);
    assert.deepEqual(deltas, ["Final ", "answer"]);
    assert.ok(kinds.includes("reasoning-delta"));
    assert.equal(kinds[kinds.length - 1], "done");
    const req = mock.requests[0]!;
    assert.equal((req.body as Record<string, unknown>).stream, true);
    assert.equal((req.body as Record<string, unknown>).store, true);
    assert.equal((req.body as Record<string, unknown>).temperature, 0.2);
  } finally {
    await mock.close();
  }
});

test("streamNativeChat surfaces SSE error events as ApiError", async () => {
  const mock = new MockLmStudio((_req, res) => {
    writeSse(res, [
      { event: "chat.start", data: { type: "chat.start", model_instance_id: "test/chat-model" } },
      { event: "error", data: { type: "error", error: { type: "invalid_request", message: "Model not loaded", code: "model_not_found" } } },
    ]);
  });
  await mock.start();
  try {
    await assert.rejects(makeClient(mock.url).streamNativeChat({ model: "test/chat-model", input: "hi" }), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.detailCode, "model_not_found");
      assert.match(err.message, /Model not loaded/);
      return true;
    });
  } finally {
    await mock.close();
  }
});

test("streamChatCompletions parses OpenAI-compatible deltas and usage", async () => {
  const mock = new MockLmStudio((req, res) => {
    assert.equal(req.path, "/v1/chat/completions");
    writeSse(res, openAiChunkEvents([{ reasoning: "R1" }, { content: "Hel" }, { content: "lo" }]));
  });
  await mock.start();
  try {
    const client = makeClient(mock.url);
    const deltas: string[] = [];
    const result = await client.streamChatCompletions(
      {
        model: "test/chat-model",
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        temperature: 0.5,
      },
      (sig) => {
        if (sig.kind === "message-delta") deltas.push(sig.content);
      },
    );
    assert.deepEqual(deltas, ["Hel", "lo"]);
    const msg = result.output.find((o) => o.type === "message");
    assert.equal(msg?.type === "message" ? msg.content : "", "Hello");
    const reasoning = result.output.find((o) => o.type === "reasoning");
    assert.equal(reasoning?.type === "reasoning" ? reasoning.content : "", "R1");
    assert.equal(result.stats?.total_output_tokens, 3);
    const body = mock.requests[0]!.body as Record<string, unknown>;
    assert.equal(body.temperature, 0.5);
    assert.equal("top_k" in body, false);
  } finally {
    await mock.close();
  }
});

test("cancelling an in-flight stream rejects with CancelledError quickly", async () => {
  const mock = new MockLmStudio((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('event: message.delta\ndata: {"type":"message.delta","content":"partial"}\n\n');
  });
  await mock.start();
  try {
    const client = makeClient(mock.url);
    const controller = new AbortController();
    const seen: string[] = [];
    const promise = client.streamNativeChat({ model: "test/chat-model", input: "hi" }, (sig) => {
      if (sig.kind === "message-delta") {
        seen.push(sig.content);
        setTimeout(() => controller.abort(), 5);
      }
    }, controller.signal);
    await assert.rejects(promise, (err: unknown) => (err as { code?: string }).code === "cancelled");
    assert.deepEqual(seen, ["partial"]);
  } finally {
    await mock.close();
  }
});
