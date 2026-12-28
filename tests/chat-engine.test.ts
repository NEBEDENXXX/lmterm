import test from "node:test";
import assert from "node:assert/strict";
import { makeTempEnv, MockLmStudio, json, writeSse, sampleModels, nativeChatEvents, openAiChunkEvents, waitFor, type RecordedRequest } from "./helpers.ts";
import { resolvePaths } from "../dist/config/paths.js";
import { Library } from "../dist/core/library.js";
import { LmStudioClient } from "../dist/api/client.js";
import { ChatEngine, setSessionModel, setSessionSystemPrompt, titleFromPrompt, buildFallbackMessages } from "../dist/core/chat-engine.js";
import { ApiError, CancelledError, UsageError } from "../dist/api/errors.js";
import type { ChatDraft } from "../dist/core/chat-engine.js";

function clientFor(url: string): LmStudioClient {
  return new LmStudioClient({ endpoint: url, retryDelaysMs: [], chatIdleTimeoutMs: 5_000 });
}

function modelRoutes(extra: (body: Record<string, unknown>, res: import("node:http").ServerResponse) => boolean) {
  return (req: RecordedRequest, res: import("node:http").ServerResponse) => {
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    if (req.path === "/api/v1/chat") {
      if (!extra((req.body ?? {}) as Record<string, unknown>, res)) json(res, 404, { error: { type: "not_found", message: "unhandled chat" } });
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  };
}

test("ChatEngine sends a stateful native request, streams callbacks and persists the result", async () => {
  const tmp = makeTempEnv();
  const mock = new MockLmStudio(
    modelRoutes((_body, res) => {
      writeSse(res, nativeChatEvents({ responseId: "resp_1", reasoning: "Need to answer", text: "Hello world" }));
      return true;
    }),
  );
  await mock.start();
  try {
    const library = new Library(resolvePaths());
    const engine = new ChatEngine(clientFor(mock.url), library);
    const session = library.createSession({
      model: "test/chat-model",
      systemPrompt: "Be concise.",
      generation: {
        temperature: 0.2,
        topP: 0.9,
        topK: 40,
        minP: 0.05,
        repeatPenalty: 1.1,
        maxOutputTokens: 128,
        contextLength: 8192,
        reasoning: "on",
      },
    });
    library.updateSession(session.id, {
      integrations: [{ type: "plugin", id: "mcp/web-tools", allowed_tools: ["fetch_page"] }],
    });

    const notices: string[] = [];
    const drafts: ChatDraft[] = [];
    let userMessageSeen = false;
    let completed = 0;
    const outcome = await engine.send({
      sessionId: session.id,
      input: "  Hello there  ",
      callbacks: {
        onUserMessage: () => {
          userMessageSeen = true;
        },
        onDraft: (draft) => drafts.push(draft),
        onNotice: (message) => notices.push(message),
        onComplete: () => {
          completed++;
        },
      },
    });

    assert.equal(outcome.fallback, false);
    assert.equal(outcome.session.title, "Hello there");
    assert.equal(outcome.user.content, "Hello there");
    assert.equal(outcome.assistant.content, "Hello world");
    assert.equal(outcome.assistant.reasoning, "Need to answer");
    assert.deepEqual(outcome.assistant.output.map((item) => item.type), ["reasoning", "message"]);
    assert.equal(outcome.assistant.meta.responseId, "resp_1");
    assert.equal(outcome.assistant.meta.model, "test/chat-model");
    assert.equal(outcome.assistant.meta.modelInstanceId, "test/chat-model");
    assert.equal(outcome.assistant.meta.fallback, undefined);
    assert.equal(outcome.assistant.meta.error, undefined);
    assert.deepEqual(outcome.result.stats, outcome.assistant.meta.stats);
    assert.equal(userMessageSeen, true);
    assert.equal(completed, 1);
    assert.deepEqual(notices, []);
    assert.ok(drafts.some((d) => d.content.includes("Hello world")));
    assert.equal(drafts.at(-1)?.phase, "done");

    const sessionAfter = library.requireSession(session.id);
    assert.equal(sessionAfter.responseId, "resp_1");
    assert.equal(sessionAfter.contextDirty, false);
    assert.equal(library.listMessages(session.id).length, 2);

    const chatReq = mock.requests.find((r) => r.path === "/api/v1/chat")!;
    const body = chatReq.body as Record<string, unknown>;
    assert.equal(body.model, "test/chat-model");
    assert.equal(body.input, "Hello there");
    assert.equal(body.stream, true);
    assert.equal(body.store, true);
    assert.equal(body.system_prompt, "Be concise.");
    assert.equal(body.temperature, 0.2);
    assert.equal(body.top_p, 0.9);
    assert.equal(body.top_k, 40);
    assert.equal(body.min_p, 0.05);
    assert.equal(body.repeat_penalty, 1.1);
    assert.equal(body.max_output_tokens, 128);
    assert.equal(body.context_length, 8192);
    assert.equal(body.reasoning, "on");
    assert.deepEqual(body.integrations, [{ type: "plugin", id: "mcp/web-tools", allowed_tools: ["fetch_page"] }]);
    assert.equal("previous_response_id" in body, false);
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("ChatEngine chains stateful turns with previous_response_id", async () => {
  const tmp = makeTempEnv();
  let calls = 0;
  const mock = new MockLmStudio(
    modelRoutes((_body, res) => {
      calls++;
      writeSse(res, nativeChatEvents({
        responseId: calls === 1 ? "resp_1" : "resp_2",
        text: calls === 1 ? "first answer" : "second answer",
      }));
      return true;
    }),
  );
  await mock.start();
  try {
    const library = new Library(resolvePaths());
    const engine = new ChatEngine(clientFor(mock.url), library);
    const session = library.createSession({ model: "test/chat-model" });

    const first = await engine.send({ sessionId: session.id, input: "first question" });
    assert.equal(first.session.responseId, "resp_1");
    const second = await engine.send({ sessionId: session.id, input: "second question" });
    assert.equal(second.assistant.content, "second answer");
    assert.equal(second.session.responseId, "resp_2");
    assert.equal(second.fallback, false);
    assert.equal(library.listMessages(session.id).length, 4);

    const bodies = mock.requests.filter((r) => r.path === "/api/v1/chat").map((r) => r.body as Record<string, unknown>);
    assert.equal(bodies.length, 2);
    assert.equal("previous_response_id" in bodies[0]!, false);
    assert.equal(bodies[1]!.previous_response_id, "resp_1");
    assert.equal(bodies[1]!.model, "test/chat-model");
    assert.equal("system_prompt" in bodies[1]!, false);
    assert.equal(second.session.title, "first question");
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("ChatEngine falls back to the transcript endpoint when a stored response_id is rejected", async () => {
  const tmp = makeTempEnv();
  const mock = new MockLmStudio((req, res) => {
    if (req.path === "/api/v1/models") json(res, 200, sampleModels());
    else if (req.path === "/api/v1/chat") {
      json(res, 404, { error: { type: "invalid_request", message: "Unknown previous_response_id resp_stale" } });
    } else if (req.path === "/v1/chat/completions") {
      writeSse(res, openAiChunkEvents([{ content: "Fallback " }, { content: "reply" }]));
    } else json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  await mock.start();
  try {
    const library = new Library(resolvePaths());
    const engine = new ChatEngine(clientFor(mock.url), library);
    const session = library.createSession({
      title: "Existing chat",
      model: "test/chat-model",
      systemPrompt: "Sys",
      generation: { temperature: 0.4, topP: 0.8, maxOutputTokens: 64 },
    });
    library.addExchange(
      session.id,
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer", meta: { responseId: "resp_stale", model: "test/chat-model" } },
    );
    library.setSessionContext(session.id, { responseId: "resp_stale", contextDirty: false });

    const notices: string[] = [];
    const outcome = await engine.send({
      sessionId: session.id,
      input: "new question",
      callbacks: { onNotice: (message) => notices.push(message) },
    });

    assert.equal(outcome.fallback, true);
    assert.equal(outcome.assistant.content, "Fallback reply");
    assert.equal(outcome.assistant.meta.fallback, true);
    assert.equal(outcome.assistant.meta.responseId, undefined);
    assert.equal(outcome.session.responseId, null);
    assert.equal(outcome.session.contextDirty, true);
    assert.ok(notices.some((n) => /stateful response_id was not accepted/.test(n)));
    assert.equal(mock.requests.filter((r) => r.path === "/api/v1/chat").length, 1);
    assert.equal(mock.requests.filter((r) => r.path === "/v1/chat/completions").length, 1);

    const fallbackBody = mock.requests.find((r) => r.path === "/v1/chat/completions")!.body as Record<string, unknown>;
    assert.equal(fallbackBody.model, "test/chat-model");
    assert.deepEqual(fallbackBody.messages, [
      { role: "system", content: "Sys" },
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "new question" },
    ]);
    assert.equal(fallbackBody.temperature, 0.4);
    assert.equal(fallbackBody.top_p, 0.8);
    assert.equal(fallbackBody.max_tokens, 64);
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("switching model or system prompt forces the transcript fallback and marks context dirty", async () => {
  const tmp = makeTempEnv();
  const mock = new MockLmStudio((req, res) => {
    if (req.path === "/api/v1/models") json(res, 200, sampleModels());
    else if (req.path === "/v1/chat/completions") {
      writeSse(res, openAiChunkEvents([{ content: "Switched reply" }]));
    } else json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  await mock.start();
  try {
    const library = new Library(resolvePaths());
    const engine = new ChatEngine(clientFor(mock.url), library);
    const session = library.createSession({ model: "test/chat-model", systemPrompt: "old prompt" });
    library.addExchange(
      session.id,
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer", meta: { responseId: "resp_1", model: "test/chat-model" } },
    );
    library.setSessionContext(session.id, { responseId: "resp_1", contextDirty: false });

    const switchedModel = setSessionModel(library, session.id, "test/loaded-model");
    assert.equal(switchedModel.model, "test/loaded-model");
    assert.equal(switchedModel.contextDirty, true);
    assert.equal(switchedModel.responseId, null);
    const switchedPrompt = setSessionSystemPrompt(library, session.id, "new prompt");
    assert.equal(switchedPrompt.systemPrompt, "new prompt");
    assert.equal(switchedPrompt.contextDirty, true);

    const outcome = await engine.send({ sessionId: session.id, input: "new question" });
    assert.equal(outcome.fallback, true);
    assert.equal(outcome.assistant.content, "Switched reply");
    assert.equal(mock.requests.some((r) => r.path === "/api/v1/chat"), false);
    const fallbackBody = mock.requests.find((r) => r.path === "/v1/chat/completions")!.body as Record<string, unknown>;
    assert.equal(fallbackBody.model, "test/loaded-model");
    assert.deepEqual(fallbackBody.messages, [
      { role: "system", content: "new prompt" },
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "new question" },
    ]);
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("cancelling a stream saves partial output with meta.cancelled", async () => {
  const tmp = makeTempEnv();
  const mock = new MockLmStudio((req, res) => {
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    if (req.path === "/api/v1/chat") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write('event: chat.start\ndata: {"type":"chat.start","model_instance_id":"test/chat-model","response_id":"resp_cancel"}\n\n');
      res.write('event: message.start\ndata: {"type":"message.start","index":0}\n\n');
      res.write('event: message.delta\ndata: {"type":"message.delta","index":0,"content":"partial answer"}\n\n');
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  await mock.start();
  try {
    const library = new Library(resolvePaths());
    const engine = new ChatEngine(clientFor(mock.url), library);
    const session = library.createSession({ model: "test/chat-model" });
    let cancelledMessage: string | null = null;
    let cancelledDraftPhase: string | null = null;
    let cancelRequested = false;

    const pending = engine.send({
      sessionId: session.id,
      input: "cancel me",
      callbacks: {
        onDraft: (draft) => {
          if (!cancelRequested && draft.content.includes("partial")) {
            cancelRequested = true;
            setTimeout(() => engine.cancel(), 5);
          }
        },
        onCancelled: (assistant, draft) => {
          cancelledMessage = assistant?.content ?? null;
          cancelledDraftPhase = draft.phase;
        },
      },
    });
    await assert.rejects(pending, (err: unknown) => err instanceof CancelledError);

    assert.equal(engine.isGenerating, false);
    assert.equal(cancelledMessage, "partial answer");
    assert.equal(cancelledDraftPhase, "cancelled");
    const messages = library.listMessages(session.id);
    assert.equal(messages.length, 2);
    assert.equal(messages[0]!.role, "user");
    assert.equal(messages[1]!.role, "assistant");
    assert.equal(messages[1]!.content, "partial answer");
    assert.equal(messages[1]!.meta.cancelled, true);
    assert.equal(messages[1]!.meta.responseId, undefined);
    const sessionAfter = library.requireSession(session.id);
    assert.equal(sessionAfter.responseId, null);
    assert.equal(sessionAfter.contextDirty, true);
    assert.equal(cancelRequested, true);
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("failed generations persist an assistant message with meta.error", async () => {
  const tmp = makeTempEnv();
  const mock = new MockLmStudio(
    modelRoutes((_body, res) => {
      json(res, 400, { error: { type: "invalid_request", message: "kaboom" } });
      return true;
    }),
  );
  await mock.start();
  try {
    const library = new Library(resolvePaths());
    const engine = new ChatEngine(clientFor(mock.url), library);
    const session = library.createSession({ model: "test/chat-model" });
    const drafts: ChatDraft[] = [];
    await assert.rejects(
      engine.send({ sessionId: session.id, input: "fail please", callbacks: { onDraft: (d) => drafts.push(d) } }),
      (err: unknown) => err instanceof ApiError && err.status === 400 && /kaboom/.test(err.message),
    );

    assert.equal(engine.isGenerating, false);
    assert.equal(drafts.at(-1)?.phase, "error");
    const messages = library.listMessages(session.id);
    assert.equal(messages.length, 2);
    assert.equal(messages[1]!.role, "assistant");
    assert.equal(messages[1]!.content, "");
    assert.match(messages[1]!.meta.error ?? "", /kaboom/);
    assert.equal(messages[1]!.meta.model, "test/chat-model");
    const sessionAfter = library.requireSession(session.id);
    assert.equal(sessionAfter.responseId, null);
    assert.equal(sessionAfter.contextDirty, true);
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("editing a message branches the conversation from the edited turn", async () => {
  const tmp = makeTempEnv();
  let calls = 0;
  const mock = new MockLmStudio(
    modelRoutes((_body, res) => {
      calls++;
      writeSse(res, nativeChatEvents({
        responseId: `resp_${calls}`,
        text: calls === 1 ? "first answer" : calls === 2 ? "second answer" : "edited answer",
      }));
      return true;
    }),
  );
  await mock.start();
  try {
    const library = new Library(resolvePaths());
    const engine = new ChatEngine(clientFor(mock.url), library);
    const session = library.createSession({ model: "test/chat-model" });

    await engine.send({ sessionId: session.id, input: "first question" });
    const second = await engine.send({ sessionId: session.id, input: "second question" });
    const edited = await engine.send({
      sessionId: session.id,
      input: "edited question",
      branchFromMessageId: second.user.id,
    });

    assert.equal(edited.fallback, false);
    assert.equal(edited.assistant.content, "edited answer");
    assert.equal(edited.session.responseId, "resp_3");
    assert.deepEqual(
      library.listMessages(session.id).map((m) => `${m.role}:${m.content}`),
      ["user:first question", "assistant:first answer", "user:edited question", "assistant:edited answer"],
    );
    const bodies = mock.requests.filter((r) => r.path === "/api/v1/chat").map((r) => r.body as Record<string, unknown>);
    assert.equal(bodies.length, 3);
    assert.equal(bodies[2]!.input, "edited question");
    assert.equal(bodies[2]!.previous_response_id, "resp_1");
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("ChatEngine clamps context length and reports an unsupported reasoning mode", async () => {
  const tmp = makeTempEnv();
  const mock = new MockLmStudio(
    modelRoutes((_body, res) => {
      writeSse(res, nativeChatEvents({ text: "clamped" }));
      return true;
    }),
  );
  await mock.start();
  try {
    const library = new Library(resolvePaths());
    const engine = new ChatEngine(clientFor(mock.url), library);
    const session = library.createSession({ model: "test/chat-model" });
    library.updateSession(session.id, { generation: { contextLength: 50_000, reasoning: "high" } });
    const notices: string[] = [];
    const outcome = await engine.send({
      sessionId: session.id,
      input: "hello",
      callbacks: { onNotice: (message) => notices.push(message) },
    });
    assert.equal(outcome.assistant.content, "clamped");
    assert.ok(notices.some((n) => /Context length 50000 exceeds Test Chat Model's maximum of 32768/.test(n)));
    assert.ok(notices.some((n) => /Reasoning mode "high" is not supported/.test(n)));
    const body = mock.requests.find((r) => r.path === "/api/v1/chat")!.body as Record<string, unknown>;
    assert.equal(body.context_length, 32768);
    assert.equal("reasoning" in body, false);
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("ChatEngine rejects empty input, unavailable or non-chat models, and concurrent sends", async () => {
  const tmp = makeTempEnv();
  let release: (() => void) | null = null;
  const mock = new MockLmStudio((req, res) => {
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
    } else if (req.path === "/api/v1/chat") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('event: chat.start\ndata: {"type":"chat.start","model_instance_id":"test/chat-model","response_id":"resp_slow"}\n\n');
      release = () => res.end();
    } else json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  await mock.start();
  try {
    const library = new Library(resolvePaths());
    const engine = new ChatEngine(clientFor(mock.url), library);
    const session = library.createSession({ model: "test/chat-model" });
    await assert.rejects(engine.send({ sessionId: session.id, input: "   " }), UsageError);
    assert.equal(library.listMessages(session.id).length, 0);

    const embedSession = library.createSession({ model: "test/embed-model" });
    await assert.rejects(engine.send({ sessionId: embedSession.id, input: "hi" }), /not a chat \(LLM\) model/);
    const missingSession = library.createSession({ model: "gone/model" });
    await assert.rejects(engine.send({ sessionId: missingSession.id, input: "hi" }), /no longer available/);

    const pending = engine.send({ sessionId: session.id, input: "first" });
    await waitFor(() => engine.isGenerating);
    await assert.rejects(engine.send({ sessionId: session.id, input: "second" }), /already running/);
    const rejected = assert.rejects(pending, (err: unknown) => err instanceof CancelledError);
    engine.cancel();
    await rejected;
    release?.();
    assert.equal(engine.isGenerating, false);

    mock.setHandler((req, res) => {
      if (req.path === "/api/v1/models") json(res, 200, { models: sampleModels().models.filter((m) => m.type === "embedding") });
      else json(res, 404, { error: { type: "not_found", message: req.path } });
    });
    const autoSession = library.createSession({ model: null });
    await assert.rejects(engine.send({ sessionId: autoSession.id, input: "hello" }), /no chat \(LLM\) models/);
    library.close();
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("chat-engine helpers build titles and fallback transcripts", () => {
  assert.equal(titleFromPrompt("  hello   world \n"), "hello world");
  assert.equal(titleFromPrompt("   "), "New chat");
  assert.equal(titleFromPrompt("x".repeat(60)).length, 48);
  const messages = buildFallbackMessages(
    {
      id: "s",
      title: "t",
      model: null,
      systemPrompt: "Be useful",
      presetId: null,
      generation: {},
      responseId: null,
      contextDirty: false,
      integrations: [],
      createdAt: 0,
      updatedAt: 0,
    },
    [
      { id: 1, sessionId: "s", role: "user", content: "hi", reasoning: "", output: null, meta: {}, createdAt: 0 },
      { id: 2, sessionId: "s", role: "assistant", content: "", reasoning: "", output: [{ type: "message", content: "hello" }], meta: {}, createdAt: 0 },
      { id: 3, sessionId: "s", role: "assistant", content: "plain", reasoning: "", output: null, meta: {}, createdAt: 0 },
    ],
  );
  assert.deepEqual(messages, [
    { role: "system", content: "Be useful" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
    { role: "assistant", content: "plain" },
  ]);
});
