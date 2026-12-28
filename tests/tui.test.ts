import test from "node:test";
import assert from "node:assert/strict";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { makeTempEnv, MockLmStudio, json, writeSse, sampleModels, nativeChatEvents, waitFor, sleep, type MockHandler } from "./helpers.ts";
import { buildContext, closeContext, type AppContext } from "../dist/cli/context.js";
import { TuiApp } from "../dist/tui/app.js";

interface Harness {
  setup: TestRendererSetup;
  app: TuiApp;
  ctx: AppContext;
  close: () => Promise<void>;
}

async function waitFrame(
  setup: TestRendererSetup,
  predicate: (frame: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const start = Date.now();
  let frame = "";
  for (;;) {
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    if (predicate(frame)) return frame;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for TUI frame. Last frame:\n${frame}`);
    }
    await sleep(10);
  }
}

function modelsRoute(extra?: MockHandler): MockHandler {
  return (req, res) => {
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    if (extra) {
      extra(req, res);
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  };
}

async function openTui(
  width: number,
  height: number,
  handler: MockHandler,
): Promise<Harness> {
  const mock = new MockLmStudio(handler);
  await mock.start();
  const env = makeTempEnv();
  const ctx = buildContext({ endpoint: mock.url, noColor: true }, { noColor: true });
  const setup = await createTestRenderer({ width, height, exitOnCtrlC: false, autoFocus: false });
  const app = new TuiApp(setup.renderer, ctx, { ownsRenderer: false });
  await app.init();
  await setup.renderOnce();
  return {
    setup,
    app,
    ctx,
    close: async () => {
      await app.dispose();
      closeContext(ctx);
      await setup.dispose();
      await mock.close();
      env.cleanup();
    },
  };
}

test("TUI renders the graphite chrome, sessions and models down to 80x24", async () => {
  let mockRequests = 0;
  const h = await openTui(100, 30, (req, res) => {
    mockRequests++;
    modelsRoute()(req, res);
  });
  try {
    const frame = await waitFrame(h.setup, (f) => f.includes("LM TERMINAL") && f.includes("Test Chat Model") && f.includes("online"));
    assert.match(frame, /SESSIONS/);
    assert.match(frame, /MODELS/);
    assert.match(frame, /New chat/);
    assert.match(frame, /Message — Enter to send, Shift\+Enter for newline/);
    assert.match(frame, /1\/3 loaded/);
    assert.ok(mockRequests >= 1);

    h.setup.resize(80, 24);
    await h.setup.flush();
    const compact = await waitFrame(h.setup, (f) => f.includes("SESSIONS") && f.includes("LM TERMINAL"));
    assert.match(compact, /Test Chat Model/);
    assert.doesNotMatch(compact, /LM Terminal monitor/);

    h.setup.resize(120, 30);
    await h.setup.flush();
    await sleep(30);
    const wide = await waitFrame(h.setup, (f) => f.includes("SESSIONS") && f.includes("CPU"));
    assert.match(wide, /Test Chat Model/);
  } finally {
    await h.close();
  }
});

test("TUI assigns a model from the sidebar and sends a message with Enter", async () => {
  let chatCalls = 0;
  const h = await openTui(110, 32, (req, res) => {
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    if (req.path === "/api/v1/chat") {
      chatCalls++;
      writeSse(
        res,
        nativeChatEvents({
          responseId: `resp_${chatCalls}`,
          reasoning: "Thinking about the greeting",
          text: chatCalls === 1 ? "Hello from the mock model!" : "Second reply to Again",
        }),
      );
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  try {
    await waitFrame(h.setup, (f) => f.includes("Test Chat Model") && f.includes("online"));

    h.setup.mockInput.pressTab();
    h.setup.mockInput.pressTab();
    h.setup.mockInput.pressEnter();
    await h.setup.flush();
    await waitFrame(h.setup, (f) => f.includes("Model set to Test Chat Model"));

    h.setup.mockInput.typeText("Hello TUI");
    h.setup.mockInput.pressEnter();
    const first = await waitFrame(h.setup, (f) => f.includes("Hello from the mock model!"));
    assert.match(first, /Hello TUI/);
    assert.match(first, /Thinking about the greeting/);
    assert.match(first, /test\/chat-model/);

    await waitFor(() => {
      const current = h.ctx.library.listSessions(10);
      return current.length === 1 && h.ctx.library.listMessages(current[0]!.id).length === 2 && !h.ctx.chat.isGenerating;
    });
    const sessions = h.ctx.library.listSessions(10);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.title, "Hello TUI");
    assert.equal(sessions[0]!.model, "test/chat-model");
    const messages = h.ctx.library.listMessages(sessions[0]!.id);
    assert.equal(messages.length, 2);
    assert.equal(messages[1]!.content, "Hello from the mock model!");


    h.setup.mockInput.typeText("Again");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Second reply to Again"));
    await waitFor(() => h.ctx.library.listMessages(sessions[0]!.id).length === 4 && !h.ctx.chat.isGenerating);

    const after = h.ctx.library.listMessages(sessions[0]!.id);
    assert.equal(after.length, 4);
    assert.equal(h.ctx.library.requireSession(sessions[0]!.id).responseId, "resp_2");
    assert.equal(chatCalls, 2);
  } finally {
    await h.close();
  }
});

test("TUI F1 opens help and Escape closes it; F2 lists models", async () => {
  const h = await openTui(110, 32, modelsRoute());
  try {
    await waitFrame(h.setup, (f) => f.includes("Test Chat Model"));
    h.setup.mockInput.pressKey("F1");
    const help = await waitFrame(h.setup, (f) => f.includes("Help — LM Terminal"));
    assert.match(help, /Enter\s+Send the message/);
    assert.match(help, /Ctrl\+C/);
    h.setup.mockInput.pressEscape();
    await h.setup.flush();
    await waitFrame(h.setup, (f) => !f.includes("Help — LM Terminal"));

    h.setup.mockInput.pressKey("F2");
    const manager = await waitFrame(h.setup, (f) => f.includes("Model manager"));
    assert.match(manager, /Test Chat Model/);
    assert.match(manager, /Test Loaded Model/);
    assert.match(manager, /loaded/);
    h.setup.mockInput.pressEscape();
    await h.setup.flush();
    await waitFrame(h.setup, (f) => !f.includes("Model manager"));
  } finally {
    await h.close();
  }
});

test("TUI submits the context length input with Enter and advances the model load flow", async () => {
  const h = await openTui(110, 32, modelsRoute());
  try {
    await waitFrame(h.setup, (f) => f.includes("Test Chat Model") && f.includes("online"));
    h.setup.mockInput.pressKey("F2");
    await waitFrame(h.setup, (f) => f.includes("Model manager"));
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Load Test Chat Model"));

    await h.setup.mockInput.typeText("8192");
    h.setup.mockInput.pressEnter();
    const next = await waitFrame(h.setup, (f) => f.includes("Evaluation batch size"));
    assert.match(next, /Evaluation batch size/);
  } finally {
    await h.close();
  }
});

test("TUI slash palette completes a command and slash commands manage the active session", async () => {
  let chatCalls = 0;
  const h = await openTui(110, 32, (req, res) => {
    if (req.path === "/api/v1/chat") {
      chatCalls++;
      writeSse(res, nativeChatEvents({ responseId: `slash-${chatCalls}`, text: "Slash literal received" }));
      return;
    }
    modelsRoute()(req, res);
  });
  try {
    await waitFrame(h.setup, (f) => f.includes("Test Chat Model") && f.includes("online"));

    await h.setup.mockInput.typeText("/mo");
    const palette = await waitFrame(h.setup, (f) => f.includes("model") && f.includes("models"));
    assert.match(palette, /Slash commands|\/model/);
    h.setup.mockInput.pressTab();
    await h.setup.flush();
    await h.setup.mockInput.typeText("Test Chat Model");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Model set to Test Chat Model"));
    assert.equal(h.ctx.library.listSessions(10)[0]!.model, "test/chat-model");

    await h.setup.mockInput.typeText("//literal message");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Slash literal received"));
    await waitFor(() => h.ctx.library.listMessages(h.ctx.library.listSessions(10)[0]!.id).length === 2 && !h.ctx.chat.isGenerating);
    assert.equal(h.ctx.library.listMessages(h.ctx.library.listSessions(10)[0]!.id)[0]!.content, "/literal message");

    await h.setup.mockInput.typeText("/new");
    h.setup.mockInput.pressEnter();
    await waitFor(() => h.ctx.library.listSessions(10).length === 2);
    await h.setup.mockInput.typeText('/system "Keep answers brief"');
    h.setup.mockInput.pressEnter();
    await waitFor(() => h.ctx.library.listSessions(10)[0]!.systemPrompt === "Keep answers brief");

    await h.setup.mockInput.typeText("/reasoning low");
    h.setup.mockInput.pressEnter();
    await waitFor(() => h.ctx.library.listSessions(10)[0]!.generation.reasoning === "low");

    await h.setup.mockInput.typeText("/server status");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("API online") && f.includes("lms server stoppe"));

    await h.setup.mockInput.typeText("/help");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Help — LM Terminal"));
    h.setup.mockInput.pressEscape();
    await h.setup.flush();
    await h.setup.mockInput.typeText("/serv");
    const serverPalette = await waitFrame(h.setup, (f) => f.includes("/server"));
    assert.match(serverPalette, /start/);
    assert.match(serverPalette, /stop/);
  } finally {
    await h.close();
  }
});

test("TUI Ctrl+C needs a second press to quit while idle", async () => {
  const h = await openTui(100, 30, modelsRoute());
  try {
    await waitFrame(h.setup, (f) => f.includes("LM TERMINAL") && f.includes("Test Chat Model") && f.includes("online"));
    let exited = false;
    void h.app.waitForExit().then(() => {
      exited = true;
    });
    h.setup.mockInput.pressCtrlC();
    await h.setup.flush();
    await waitFrame(h.setup, (f) => f.includes("Press Ctrl+C again to quit."));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(exited, false);

    h.setup.mockInput.pressCtrlC();
    const code = await Promise.race([
      h.app.waitForExit(),
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 1000)),
    ]);
    assert.equal(code, 0);
    await waitFor(() => exited);
  } finally {
    await h.close();
  }
});

test("TUI Ctrl+C during generation cancels it and keeps the partial answer", async () => {
  const h = await openTui(110, 32, (req, res) => {
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    if (req.path === "/api/v1/chat") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write('event: chat.start\ndata: {"type":"chat.start","model_instance_id":"test/chat-model","response_id":"resp_slow"}\n\n');
      res.write('event: message.start\ndata: {"type":"message.start","index":0}\n\n');
      res.write('event: message.delta\ndata: {"type":"message.delta","index":0,"content":"Partial TUI answer"}\n\n');
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  try {
    await waitFrame(h.setup, (f) => f.includes("Test Chat Model") && f.includes("online"));
    h.setup.mockInput.pressTab();
    h.setup.mockInput.pressTab();
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Model set to Test Chat Model"));

    h.setup.mockInput.typeText("Slow question");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Partial TUI answer"));

    h.setup.mockInput.pressCtrlC();
    await waitFrame(h.setup, (f) => f.includes("Cancelling generation"));

    const session = h.ctx.library.listSessions(10)[0]!;
    await waitFor(() => h.ctx.library.listMessages(session.id).length === 2 && !h.ctx.chat.isGenerating);

    h.setup.mockInput.pressCtrlC();
    const code = await Promise.race([
      h.app.waitForExit(),
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 1500)),
    ]);
    assert.equal(code, 0);

    const assistant = h.ctx.library.listMessages(session.id)[1]!;
    assert.equal(assistant.content, "Partial TUI answer");
    assert.equal(assistant.meta.cancelled, true);
  } finally {
    await h.close();
  }
});
