import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  const setup = await createTestRenderer({ width, height, exitOnCtrlC: false, autoFocus: false, useMouse: true });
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

test("TUI renders the minimal rosewood layout and right-side drawer down to 80x24", async () => {
  let mockRequests = 0;
  const h = await openTui(100, 30, (req, res) => {
    mockRequests++;
    modelsRoute()(req, res);
  });
  try {
    let frame = await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("chats") && f.includes("settings") && f.includes("online"));
    assert.match(frame, /\+ new/);
    assert.match(frame, /models/);
    assert.match(frame, /menu/);
    assert.match(frame, /New chat/);
    assert.match(frame, /1\/3/);
    assert.doesNotMatch(frame, /LM TERMINAL/);
    assert.doesNotMatch(frame, /Shift\+Enter newline/);
    assert.doesNotMatch(frame, /F1 help/);
    assert.doesNotMatch(frame, /Test Chat Model/);
    assert.ok(mockRequests >= 1);

    const headerLine = frame.split("\n").findIndex((line) => line.includes("models") && line.includes("settings"));
    assert.ok(headerLine >= 0);
    await h.setup.mockMouse.click(frame.split("\n")[headerLine]!.indexOf("models") + 1, headerLine);
    frame = await waitFrame(h.setup, (f) => f.includes("models 1/3") && f.includes("Test Chat Model") && f.includes("Test Loaded Model"));
    assert.match(frame, /manage/);
    assert.match(frame, /refresh/);

    const tabLine = frame.split("\n").findIndex((line) => line.includes("models 1/3"));
    assert.ok(tabLine >= 0);
    for (let i = 0; i < 5; i++) h.setup.mockInput.pressArrow("right");
    frame = await waitFrame(h.setup, (f) => f.includes("lm studio") && f.includes("CPU"));
    assert.match(frame, /RAM/);
    assert.match(frame, /online/);

    h.setup.resize(80, 24);
    await h.setup.flush();
    const compact = await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));
    assert.match(compact, /chats/);
    assert.match(compact, /models/);
    assert.doesNotMatch(compact, /LM Terminal monitor/);

    h.setup.resize(120, 30);
    await h.setup.flush();
    await sleep(30);
    const wide = await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("system"));
    assert.match(wide, /CPU/);
  } finally {
    await h.close();
  }
});

test("TUI assigns a model from the drawer and sends a message with Enter", async () => {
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
    let frame = await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online") && f.includes("models"));
    const headerLine = frame.split("\n").findIndex((line) => line.includes("models") && line.includes("settings"));
    await h.setup.mockMouse.click(frame.split("\n")[headerLine]!.indexOf("models") + 1, headerLine);
    frame = await waitFrame(h.setup, (f) => f.includes("models 1/3") && f.includes("Test Chat Model"));
    const modelLine = frame.split("\n").findIndex((line) => line.includes("Test Chat Model"));
    assert.ok(modelLine >= 0);
    await h.setup.mockMouse.click(frame.split("\n")[modelLine]!.indexOf("Test Chat Model") + 1, modelLine);
    await waitFrame(h.setup, (f) => f.includes("Model set to Test Chat Model"));

    h.setup.mockInput.typeText("Hello TUI");
    h.setup.mockInput.pressEnter();
    const first = await waitFrame(h.setup, (f) => f.includes("Hello from the mock model!"));
    assert.match(first, /Hello TUI/);
    assert.match(first, /Thinking ·/);
    assert.doesNotMatch(first, /Thinking about the greeting/);
    assert.match(first, /test\/chat-model/);
    const thinkingLine = first.split("\n").findIndex((line) => line.includes("Thinking ·"));
    assert.ok(thinkingLine >= 0);
    await h.setup.mockMouse.click(first.split("\n")[thinkingLine]!.indexOf("Thinking") + 1, thinkingLine);
    const expanded = await waitFrame(h.setup, (f) => f.includes("Thinking about the greeting"));
    assert.match(expanded, /▾ Thinking/);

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

test("TUI F1 opens help and Escape closes it; the models command lists models", async () => {
  const h = await openTui(110, 32, modelsRoute());
  try {
    await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));
    h.setup.mockInput.pressKey("F1");
    const help = await waitFrame(h.setup, (f) => f.includes("Help — LM Terminal"));
    assert.match(help, /Enter\s+Send the message/);
    assert.match(help, /Ctrl\+C/);
    h.setup.mockInput.pressEscape();
    await h.setup.flush();
    await waitFrame(h.setup, (f) => !f.includes("Help — LM Terminal"));

    await h.setup.mockInput.typeText("/models");
    h.setup.mockInput.pressEnter();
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

test("TUI uses the mouse and the sidebar to switch and delete sessions", async () => {
  const h = await openTui(110, 32, modelsRoute());
  try {
    await waitFrame(h.setup, (f) => f.includes("chats") && f.includes("settings"));
    await h.setup.mockInput.typeText("/rename First");
    h.setup.mockInput.pressEnter();
    await waitFor(() => h.ctx.library.listSessions(10)[0]!.title === "First");
    await h.setup.mockInput.typeText("/new");
    h.setup.mockInput.pressEnter();
    await waitFor(() => h.ctx.library.listSessions(10).length === 2);

    let frame = await waitFrame(h.setup, (f) => f.includes("chats") && f.includes("settings") && f.includes("First"));
    const sessionLine = frame.split("\n").findIndex((line) => line.includes("First"));
    assert.ok(sessionLine >= 0);
    const sessionX = frame.split("\n")[sessionLine]!.indexOf("First") + 1;
    await h.setup.flush();
    await h.setup.mockMouse.click(sessionX, sessionLine, undefined, { delayMs: 30 });
    frame = await waitFrame(h.setup, (f) => f.split("\n")[0]?.includes("First") === true);

    await h.setup.mockInput.typeText("/delete");
    h.setup.mockInput.pressEnter();
    frame = await waitFrame(h.setup, (f) => f.includes("Delete session"));
    const confirmationRow = frame.split("\n").findIndex((line) => line.includes("Cancel") && line.includes("Delete"));
    assert.ok(confirmationRow >= 0);
    const deleteX = frame.split("\n")[confirmationRow]!.lastIndexOf("Delete") + 1;
    await h.setup.mockMouse.click(deleteX, confirmationRow);
    await waitFor(() => !h.ctx.library.listSessions(10).some((session) => session.title === "First"));
  } finally {
    await h.close();
  }
});

test("TUI hides, shows and resizes the chat sidebar with keys and clicks", async () => {
  const h = await openTui(110, 34, modelsRoute());
  try {
    await waitFrame(h.setup, (f) => f.includes("chats · updated") && f.includes("New chat"));
    await h.setup.mockInput.typeText("/sidebar");
    h.setup.mockInput.pressEnter();
    let frame = await waitFrame(h.setup, (f) => f.includes("»") && !f.includes("chats · updated"));
    assert.equal(h.ctx.config.tui.leftCollapsed, true);

    const expandLine = frame.split("\n").findIndex((line) => line.includes("»"));
    assert.ok(expandLine >= 0);
    const expandX = frame.split("\n")[expandLine]!.indexOf("»") + 1;
    await h.setup.flush();
    await h.setup.mockMouse.click(expandX, expandLine, undefined, { delayMs: 30 });
    frame = await waitFrame(h.setup, (f) => f.includes("chats · updated"));
    assert.equal(h.ctx.config.tui.leftCollapsed, false);

    const before = h.ctx.config.tui.leftWidth;
    const widerLine = frame.split("\n").findIndex((line) => line.includes("‹") && line.includes("›"));
    const widerX = frame.split("\n")[widerLine]!.lastIndexOf("›");
    await h.setup.flush();
    await h.setup.mockMouse.click(widerX, widerLine, undefined, { delayMs: 30 });
    await waitFor(() => h.ctx.config.tui.leftWidth === before + 4);
    frame = await waitFrame(h.setup, (f) => f.includes("chats · updated"));
    const narrowLine = frame.split("\n").findIndex((line) => line.includes("‹") && line.includes("›"));
    const narrowX = frame.split("\n")[narrowLine]!.indexOf("‹");
    await h.setup.mockMouse.click(narrowX, narrowLine, undefined, { delayMs: 30 });
    await waitFor(() => h.ctx.config.tui.leftWidth === before);

    h.setup.mockInput.pressEscape();
    await h.setup.flush();
    await h.setup.mockMouse.click(h.ctx.config.tui.leftWidth + 6, 30, undefined, { delayMs: 30 });
    await h.setup.mockInput.typeText("/folder Work");
    h.setup.mockInput.pressEnter();
    frame = await waitFrame(h.setup, (f) => /[▾▸] Work/.test(f));
    assert.equal(h.ctx.library.listFolders()[0]!.name, "Work");

    await h.setup.mockInput.typeText("/move Work");
    h.setup.mockInput.pressEnter();
    await waitFor(() => h.ctx.library.listSessions(10)[0]!.folderId !== null);
    frame = await waitFrame(h.setup, (f) => f.includes("▾ Work"));
    const folderLine = frame.split("\n").findIndex((line) => line.includes("▾ Work"));
    assert.ok(folderLine >= 0);

    await h.setup.mockInput.typeText("/sort title");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("chats · title"));
    assert.equal(h.ctx.config.tui.sortMode, "title");
  } finally {
    await h.close();
  }
});

test("TUI switches right panel tabs and toggles skills with clicks and keys", async () => {
  const h = await openTui(120, 34, modelsRoute());
  try {
    const frame = await waitFrame(h.setup, (f) => f.includes("+ new") && f.includes("settings"));
    const headerLine = frame.split("\n").findIndex((line) => line.includes("models") && line.includes("settings"));
    await h.setup.mockMouse.click(frame.split("\n")[headerLine]!.indexOf("models") + 1, headerLine);
    let drawer = await waitFrame(h.setup, (f) => f.includes("models 1/3"));

    h.setup.mockInput.pressArrow("right");
    drawer = await waitFrame(h.setup, (f) => f.includes("system prompt"));

    h.ctx.library.saveSkill({ name: "Terse", description: "short answers", body: "Answer in one short paragraph." });
    h.setup.mockInput.pressArrow("right");
    h.setup.mockInput.pressArrow("right");
    h.setup.mockInput.pressArrow("right");
    drawer = await waitFrame(h.setup, (f) => f.includes("Terse") && f.includes("skills"));
    const skillLine = drawer.split("\n").findIndex((line) => line.includes("Terse"));
    assert.ok(skillLine >= 0);
    await h.setup.flush();
    await h.setup.mockMouse.click(drawer.split("\n")[skillLine]!.indexOf("Terse") + 1, skillLine, undefined, { delayMs: 30 });
    await waitFor(() => h.ctx.library.listSessions(10)[0]!.skillIds.length === 1);
    h.setup.mockInput.pressEnter();
    await waitFor(() => h.ctx.library.listSessions(10)[0]!.skillIds.length === 0);

    h.setup.mockInput.pressArrow("right");
    await waitFrame(h.setup, (f) => f.includes("system") && f.includes("CPU"));
  } finally {
    await h.close();
  }
});

test("TUI Ctrl+K searches chats and the menu opens the command list", async () => {
  const h = await openTui(110, 32, modelsRoute());
  try {
    await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));
    h.setup.mockInput.pressKey("k", { ctrl: true });
    let frame = await waitFrame(h.setup, (f) => f.includes("Search sessions"));
    assert.match(frame, /Search session titles and message text/);
    h.setup.mockInput.pressEscape();
    await h.setup.flush();
    await waitFrame(h.setup, (f) => !f.includes("Search sessions"));

    frame = await waitFrame(h.setup, (f) => f.includes("menu"));
    const headerLine = frame.split("\n").findIndex((line) => line.includes("menu"));
    await h.setup.mockMouse.click(frame.split("\n")[headerLine]!.indexOf("menu") + 1, headerLine);
    frame = await waitFrame(h.setup, (f) => f.includes("Commands") && f.includes("Search chats"));
    assert.match(frame, /New chat/);
    assert.match(frame, /Message actions/);
  } finally {
    await h.close();
  }
});

test("TUI keeps the layout usable in small windows", async () => {
  const h = await openTui(90, 28, modelsRoute());
  try {
    await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));
    h.setup.resize(52, 16);
    await h.setup.flush();
    let frame = await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));
    assert.ok(frame.split("\n").length <= 17, `got ${frame.split("\n").length} lines`);

    for (let i = 0; i < 3; i++) h.setup.mockInput.pressTab();
    frame = await waitFrame(h.setup, (f) => f.includes("models 1/3"));
    h.setup.mockInput.pressArrow("right");
    frame = await waitFrame(h.setup, (f) => f.includes("system prompt"));

    h.setup.resize(38, 12);
    await h.setup.flush();
    await h.setup.mockInput.pressArrow("right");
    frame = await waitFrame(h.setup, (f) => f.includes("presets"));
    assert.ok(frame.split("\n").length <= 13, `got ${frame.split("\n").length} lines`);
    h.setup.mockInput.pressEscape();
    await h.setup.flush();
  } finally {
    await h.close();
  }
});

test("TUI searches Hugging Face and shows started downloads", async () => {
  const downloads: string[] = [];
  const h = await openTui(120, 34, (req, res) => {
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    if (req.path === "/api/v1/models/download") {
      downloads.push(String((req.body as { model?: string } | undefined)?.model ?? ""));
      json(res, 200, { job_id: "hf-job-1", status: "downloading", total_size_bytes: 1000, downloaded_bytes: 250 });
      return;
    }
    if (req.path.startsWith("/api/v1/models/download/status/")) {
      json(res, 200, { job_id: "hf-job-1", status: "downloading", total_size_bytes: 1000, downloaded_bytes: 400 });
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify([
          { id: "acme/tiny-gguf", downloads: 12345, likes: 42, tags: ["gguf"], pipeline_tag: "text-generation", gated: false },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));
    await h.setup.mockInput.typeText("/hf");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Search Hugging Face"));
    await h.setup.mockInput.typeText("tiny");
    h.setup.mockInput.pressEnter();
    let frame = await waitFrame(h.setup, (f) => f.includes("acme/tiny-gguf"));
    assert.match(frame, /12\.3k downloads/);

    const resultLine = frame.split("\n").findIndex((line) => line.includes("acme/tiny-gguf"));
    assert.ok(resultLine >= 0);
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Download model") && f.includes("no cancel endpoint"));
    h.setup.mockInput.pressEnter();
    await waitFor(() => downloads.length === 1);
    assert.equal(downloads[0], "acme/tiny-gguf");
    await waitFor(() => h.ctx.library.listDownloads().some((record) => record.model === "acme/tiny-gguf"));
  } finally {
    globalThis.fetch = realFetch;
    await h.close();
  }
});

test("TUI lists recorded downloads and opens the model manager from there", async () => {
  const h = await openTui(120, 34, modelsRoute());
  try {
    await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));
    h.ctx.library.upsertDownload({
      jobId: "old-job",
      model: "acme/older-gguf",
      quantization: null,
      status: "completed",
      totalBytes: 2048,
      downloadedBytes: 2048,
      bytesPerSecond: null,
      error: null,
      startedAt: Date.now() - 60_000,
      updatedAt: Date.now() - 30_000,
    });
    await h.setup.mockInput.typeText("/downloads");
    h.setup.mockInput.pressEnter();
    const frame = await waitFrame(h.setup, (f) => f.includes("Downloads") && f.includes("acme/older-gguf"));
    assert.match(frame, /completed/);
    const row = frame.split("\n").findIndex((line) => line.includes("acme/older-gguf"));
    assert.ok(row >= 0);
    await h.setup.flush();
    await h.setup.mockMouse.click(frame.split("\n")[row]!.indexOf("acme/older-gguf") + 1, row, undefined, { delayMs: 30 });
    await waitFrame(h.setup, (f) => f.includes("Model manager"));
  } finally {
    await h.close();
  }
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmterm-attach-"));

test("TUI attaches a text file and sends its content", async () => {
  const h = await openTui(120, 34, (req, res) => {
    if (req.path === "/api/v1/models") {
      json(res, 200, sampleModels());
      return;
    }
    if (req.path === "/api/v1/chat") {
      writeSse(res, nativeChatEvents({ responseId: "file-1", text: "I read the file." }));
      return;
    }
    json(res, 404, { error: { type: "not_found", message: req.path } });
  });
  try {
    await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));
    const file = path.join(tmpDir, `attachment-${Date.now()}.md`);
    fs.writeFileSync(file, "hello from the attached note", "utf8");
    await h.setup.mockInput.typeText(`/attach ${file}`);
    h.setup.mockInput.pressEnter();
    let frame = await waitFrame(h.setup, (f) => f.includes(path.basename(file)));
    assert.match(frame, /txt .*attachment-/);
    await h.setup.mockInput.typeText("read this please");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("I read the file."));
    await waitFor(() => {
      const sessions = h.ctx.library.listSessions(10);
      return sessions.length === 1 && h.ctx.library.listMessages(sessions[0]!.id).length === 2;
    });
    const session = h.ctx.library.listSessions(10)[0]!;
    const user = h.ctx.library.listMessages(session.id)[0]!;
    assert.equal(user.meta.attachments?.[0]?.name, path.basename(file));
    assert.match(user.content, /hello from the attached note/);
    assert.equal(fs.existsSync(user.meta.attachments![0]!.path), true);
    frame = await waitFrame(h.setup, (f) => f.includes("txt attachment-"));
    assert.match(frame, /I read the file\./);
  } finally {
    await h.close();
  }
});

test("TUI opens settings with the mouse and saves a custom shortcut", async () => {
  const h = await openTui(110, 32, modelsRoute());
  try {
    const frame = await waitFrame(h.setup, (f) => f.includes("+ new") && f.includes("settings"));
    const toolbarLine = frame.split("\n").findIndex((line) => line.includes("settings") && line.includes("models"));
    assert.ok(toolbarLine >= 0);
    const settingsX = frame.split("\n")[toolbarLine]!.indexOf("settings") + 1;
    await h.setup.mockMouse.click(settingsX, toolbarLine);
    let settings = await waitFrame(h.setup, (f) => f.includes("Keyboard shortcuts") && f.includes("Appearance"));
    const shortcutsLine = settings.split("\n").findIndex((line) => line.includes("Keyboard shortcuts"));
    await h.setup.mockMouse.click(settings.split("\n")[shortcutsLine]!.indexOf("Keyboard shortcuts") + 1, shortcutsLine);

    settings = await waitFrame(h.setup, (f) => f.includes("Shortcut for Help") || (f.includes("Keyboard shortcuts") && f.includes("F1")));
    if (!settings.includes("Shortcut for Help")) {
      const helpLine = settings.split("\n").findIndex((line) => line.includes("Help") && line.includes("F1"));
      assert.ok(helpLine >= 0);
      await h.setup.mockMouse.click(settings.split("\n")[helpLine]!.indexOf("Help") + 1, helpLine);
      await waitFrame(h.setup, (f) => f.includes("Shortcut for Help"));
    }
    h.setup.mockInput.pressBackspace();
    h.setup.mockInput.pressBackspace();
    await h.setup.mockInput.typeText("f10");
    h.setup.mockInput.pressEnter();
    await waitFor(() => h.ctx.config.tui.keybindings.help === "f10");
    h.setup.mockInput.pressEscape();
    await h.setup.flush();
    await waitFrame(h.setup, (f) => !f.includes("Keyboard shortcuts"));

    h.setup.mockInput.pressKey("F10");
    await waitFrame(h.setup, (f) => f.includes("Help — LM Terminal"));
  } finally {
    await h.close();
  }
});

test("TUI creates a custom theme and saves edited color values", async () => {
  const h = await openTui(110, 32, modelsRoute());
  try {
    let frame = await waitFrame(h.setup, (f) => f.includes("settings") && f.includes("chats"));
    const toolbarLine = frame.split("\n").findIndex((line) => line.includes("settings") && line.includes("models"));
    await h.setup.mockMouse.click(frame.split("\n")[toolbarLine]!.indexOf("settings") + 1, toolbarLine);

    frame = await waitFrame(h.setup, (f) => f.includes("Appearance") && f.includes("Keyboard shortcuts"));
    const appearanceLine = frame.split("\n").findIndex((line) => line.includes("Appearance") && line.includes("theme:"));
    await h.setup.mockMouse.click(frame.split("\n")[appearanceLine]!.indexOf("Appearance") + 1, appearanceLine);

    frame = await waitFrame(h.setup, (f) => f.includes("Create a custom theme"));
    const createLine = frame.split("\n").findIndex((line) => line.includes("Create a custom theme"));
    await h.setup.mockMouse.click(frame.split("\n")[createLine]!.indexOf("Create a custom theme") + 1, createLine);
    await waitFrame(h.setup, (f) => f.includes("Create a custom theme"));
    await h.setup.mockInput.typeText("soft-red");
    h.setup.mockInput.pressEnter();
    await waitFor(() => h.ctx.config.theme === "soft-red" && Boolean(h.ctx.config.customThemes["soft-red"]));

    frame = await waitFrame(h.setup, (f) => f.includes("Colors · soft-red") && f.includes("accent"));
    const accentLine = frame.split("\n").findIndex((line) => line.includes("accent") && line.includes("#"));
    assert.ok(accentLine >= 0);
    await h.setup.mockMouse.click(frame.split("\n")[accentLine]!.indexOf("accent") + 1, accentLine);
    await waitFrame(h.setup, (f) => f.includes("Edit accent · soft-red"));
    for (let i = 0; i < 7; i++) h.setup.mockInput.pressBackspace();
    await h.setup.mockInput.typeText("#cc8899");
    h.setup.mockInput.pressEnter();
    await waitFor(() => h.ctx.config.customThemes["soft-red"]!.accent === "#cc8899");
  } finally {
    await h.close();
  }
});

test("TUI model load form shows all settings on one page and submits values", async () => {
  let loadBody: Record<string, unknown> | null = null;
  const h = await openTui(110, 34, (req, res) => {
    if (req.path === "/api/v1/models/load") {
      loadBody = req.body as Record<string, unknown>;
      json(res, 200, { type: "llm", instance_id: "inst-42", load_time_seconds: 1.2, status: "loaded", load_config: {} });
      return;
    }
    modelsRoute()(req, res);
  });
  try {
    await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));
    await h.setup.mockInput.typeText("/models");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Model manager") && f.includes("Test Chat Model"));
    h.setup.mockInput.pressEnter();
    let frame = await waitFrame(h.setup, (f) => f.includes("Load Test Chat Model") && f.includes("CPU Thread Pool Size"));
    assert.match(frame, /Context Length/);
    assert.match(frame, /set in LM Studio desktop; not in its API/);
    assert.match(frame, /Evaluation Batch Size/);
    assert.match(frame, /Max Concurrent Predictions/);
    assert.match(frame, /Flash Attention/);
    assert.match(frame, /Offload KV Cache to GPU/);
    assert.match(frame, /TTL Seconds/);
    assert.match(frame, /Cancel/);
    assert.match(frame, /Load Model/);

    await h.setup.mockInput.typeText("999999");
    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Load Test Chat Model") && f.includes("cannot exceed this model's maximum"));
    for (let i = 0; i < 6; i++) h.setup.mockInput.pressBackspace();
    await h.setup.mockInput.typeText("8192");
    await h.setup.flush();

    await h.setup.mockInput.pressArrow("down");
    await h.setup.flush();
    await h.setup.mockInput.pressArrow("down");
    await h.setup.flush();
    await h.setup.mockInput.typeText("2");
    await h.setup.flush();
    await h.setup.mockInput.pressArrow("down");
    await h.setup.flush();
    await h.setup.mockInput.pressArrow("right");
    await h.setup.flush();
    frame = await waitFrame(h.setup, (f) => f.includes("Flash Attention") && f.includes("‹ on ›"));

    const kvLine = frame.split("\n").findIndex((line) => line.includes("Offload KV Cache to GPU"));
    assert.ok(kvLine >= 0);
    await h.setup.mockMouse.click(frame.split("\n")[kvLine]!.indexOf("Offload KV Cache") + 1, kvLine);
    await waitFrame(h.setup, (f) => {
      const line = f.split("\n").find((row) => row.includes("Offload KV Cache to GPU"));
      return line !== undefined && line.includes("‹ on ›");
    });

    h.setup.mockInput.pressEnter();
    await waitFrame(h.setup, (f) => f.includes("Loaded Test Chat Model"));
    assert.deepEqual(loadBody, {
      model: "test/chat-model",
      context_length: 8192,
      parallel: 2,
      flash_attention: true,
      offload_kv_cache_to_gpu: true,
      echo_load_config: true,
    });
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
    await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));

    await h.setup.mockInput.typeText("/");
    let all = await waitFrame(h.setup, (f) => /of \d+/.test(f) && f.includes("/help"));
    assert.match(all, /1-\d+ of \d+/);
    assert.doesNotMatch(all, /\/quit/);
    const helpLine = all.split("\n").findIndex((line) => line.includes("/help"));
    const newLine = all.split("\n").findIndex((line) => line.includes("/new "));
    assert.equal(newLine, helpLine + 2);
    h.setup.mockInput.pressArrow("up");
    all = await waitFrame(h.setup, (f) => f.includes("/quit"));
    assert.match(all, /of \d+/);
    h.setup.mockInput.pressEscape();
    await h.setup.flush();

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
    await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online") && f.includes("chats"));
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
    await waitFrame(h.setup, (f) => f.includes("lmterm") && f.includes("online"));
    h.setup.mockInput.pressTab();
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
