import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempEnv } from "./helpers.ts";
import { resolvePaths } from "../dist/config/paths.js";
import {
  DEFAULT_CONFIG,
  DEFAULT_GENERATION,
  DEFAULT_TUI_KEYBINDINGS,
  normalizeKeybinding,
  normalizeEndpoint,
  readConfigFile,
  readCredentials,
  resolveRuntimeSettings,
  resolveTheme,
  writeConfigFile,
  writeCredentials,
} from "../dist/config/config.js";
import { ConfigError, NotFoundError, UsageError } from "../dist/api/errors.js";
import { Library } from "../dist/core/library.js";
import { createSessionWithDefaults } from "../dist/core/session.js";

test("paths follow XDG variables and LMTERM overrides", () => {
  const tmp = makeTempEnv();
  try {
    const paths = resolvePaths("/home/tester");
    assert.equal(paths.configDir, path.join(tmp.root, "config"));
    assert.equal(paths.databaseFile, path.join(tmp.root, "data", "library.sqlite"));
    assert.equal(paths.lmsConfigFile, path.join(tmp.root, "lmstudio", "mcp.json"));
    assert.equal(paths.lmsBinary, path.join(tmp.root, "lmstudio", "bin", "lms"));
  } finally {
    delete process.env.LMTERM_CONFIG_DIR;
    delete process.env.LMTERM_DATA_DIR;
    tmp.cleanup();
  }
});

test("config files are validated, round-tripped and private", () => {
  const tmp = makeTempEnv();
  try {
    const paths = resolvePaths();
    assert.deepEqual(readConfigFile(paths), DEFAULT_CONFIG);

    const custom = {
      ...DEFAULT_CONFIG,
      endpoint: "http://127.0.0.1:4321",
      theme: "rosewood",
      defaults: { ...DEFAULT_GENERATION, temperature: 0.3, maxOutputTokens: 2048 },
      tui: {
        ...DEFAULT_CONFIG.tui,
        monitorPanel: false,
        sidebarWidth: 28,
        keybindings: { ...DEFAULT_TUI_KEYBINDINGS, help: "ctrl+alt+h" },
      },
    };
    writeConfigFile(paths, custom);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(paths.configFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(paths.configDir).mode & 0o777, 0o700);
    }
    const loaded = readConfigFile(paths);
    assert.equal(loaded.endpoint, "http://127.0.0.1:4321");
    assert.equal(loaded.defaults.temperature, 0.3);
    assert.equal(loaded.defaults.maxOutputTokens, 2048);
    assert.equal(loaded.tui.monitorPanel, false);

    fs.writeFileSync(paths.configFile, "{not json");
    assert.throws(() => readConfigFile(paths), (err: unknown) => err instanceof ConfigError && /Cannot parse/.test(err.message));

    fs.writeFileSync(paths.configFile, JSON.stringify({ endpoint: 42 }));
    assert.throws(() => readConfigFile(paths), ConfigError);

    fs.writeFileSync(paths.configFile, JSON.stringify({ endpoint: "http://localhost:1234", tui: { targetFps: 999 } }));
    assert.throws(() => readConfigFile(paths), (err: unknown) => err instanceof ConfigError && /tui\.targetFps/.test(err.message));

    assert.throws(() => writeConfigFile(paths, { ...DEFAULT_CONFIG, requestTimeoutMs: -5 }), ConfigError);
  } finally {
    tmp.cleanup();
  }
});

test("keybinding values normalize modifiers and reject reserved, invalid, or duplicate keys", () => {
  assert.equal(normalizeKeybinding("CTRL+SHIFT+H"), "ctrl+shift+h");
  assert.equal(normalizeKeybinding("F10"), "f10");
  assert.throws(() => normalizeKeybinding("ctrl+escape"), ConfigError);
  assert.throws(() => normalizeKeybinding("ctrl+tab"), ConfigError);
  assert.throws(() => normalizeKeybinding("ctrl+ctrl+h"), ConfigError);
  assert.throws(() => normalizeKeybinding("ctrl+shift"), ConfigError);
  assert.throws(() => normalizeKeybinding("h"), ConfigError);

  const tmp = makeTempEnv();
  try {
    const paths = resolvePaths();
    const config = structuredClone(DEFAULT_CONFIG);
    config.tui.keybindings = { ...config.tui.keybindings, help: "ctrl+alt+h" };
    writeConfigFile(paths, config);
    assert.equal(readConfigFile(paths).tui.keybindings.help, "ctrl+alt+h");

    fs.writeFileSync(paths.configFile, JSON.stringify({ tui: { keybindings: { help: "f10" } } }));
    const migrated = readConfigFile(paths);
    assert.equal(migrated.tui.keybindings.help, "f10");
    assert.equal(migrated.tui.keybindings.modelPicker, DEFAULT_TUI_KEYBINDINGS.modelPicker);

    fs.writeFileSync(paths.configFile, JSON.stringify({ tui: { keybindings: { help: "ctrl+escape" } } }));
    assert.throws(() => readConfigFile(paths), ConfigError);
    fs.writeFileSync(paths.configFile, JSON.stringify({ tui: { keybindings: { help: "ctrl+h", newSession: "CTRL+H" } } }));
    assert.throws(() => readConfigFile(paths), ConfigError);
  } finally {
    tmp.cleanup();
  }
});

test("normalizeEndpoint strips API suffixes and adds http:// when missing", () => {
  assert.equal(normalizeEndpoint("localhost:1234"), "http://localhost:1234");
  assert.equal(normalizeEndpoint("http://localhost:1234/api/v1/"), "http://localhost:1234");
  assert.equal(normalizeEndpoint("https://box.local:8443/v1"), "https://box.local:8443");
  assert.equal(normalizeEndpoint("http://host:1234/proxy/"), "http://host:1234/proxy");
  assert.throws(() => normalizeEndpoint("   "), ConfigError);
  assert.equal(normalizeEndpoint("https://host"), "https://host");
});

test("runtime settings prefer CLI token, then env, then stored credentials", () => {
  const tmp = makeTempEnv();
  try {
    const paths = resolvePaths();
    const config = { ...DEFAULT_CONFIG, endpoint: "http://localhost:1234" };

    let settings = resolveRuntimeSettings(paths, config);
    assert.equal(settings.tokenSource, "none");
    assert.equal(settings.apiToken, null);

    writeCredentials(paths, { apiToken: "stored-token" });
    if (process.platform !== "win32") assert.equal(fs.statSync(paths.credentialsFile).mode & 0o777, 0o600);
    assert.deepEqual(readCredentials(paths), { apiToken: "stored-token" });
    settings = resolveRuntimeSettings(paths, config);
    assert.equal(settings.tokenSource, "credentials");
    assert.equal(settings.apiToken, "stored-token");

    process.env.LM_API_TOKEN = "env-token";
    settings = resolveRuntimeSettings(paths, config);
    assert.equal(settings.tokenSource, "env");
    assert.equal(settings.apiToken, "env-token");

    settings = resolveRuntimeSettings(paths, config, { apiToken: "stdin-token", endpoint: "http://other:1234/v1" });
    assert.equal(settings.tokenSource, "cli-stdin");
    assert.equal(settings.apiToken, "stdin-token");
    assert.equal(settings.endpoint, "http://other:1234");

    process.env.LMTERM_ENDPOINT = "http://env-host:4321/v1/";
    settings = resolveRuntimeSettings(paths, config);
    assert.equal(settings.endpoint, "http://env-host:4321");
    settings = resolveRuntimeSettings(paths, config, { endpoint: "http://cli-host:1234" });
    assert.equal(settings.endpoint, "http://cli-host:1234");
    delete process.env.LMTERM_ENDPOINT;
    delete process.env.LM_API_TOKEN;
  } finally {
    delete process.env.LMTERM_ENDPOINT;
    tmp.cleanup();
  }
});

test("resolveTheme uses built-in themes and falls back to rosewood for unknown custom themes", () => {
  const config = structuredClone(DEFAULT_CONFIG);
  assert.equal(resolveTheme(config, "graphite").colors.accent, "#e05252");
  assert.equal(resolveTheme(config, "missing").name, "rosewood");
  const custom = { ...resolveTheme(config, "graphite").colors, accent: "#00ff00" };
  config.customThemes = { custom };
  assert.equal(resolveTheme(config, "custom").colors.accent, "#00ff00");
});

test("library persists sessions, messages, context state and presets", () => {
  const tmp = makeTempEnv();
  try {
    const paths = resolvePaths();
    const library = new Library(paths);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(paths.databaseFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(paths.dataDir).mode & 0o777, 0o700);
    }

    const preset = library.createPreset({
      name: "coding",
      model: "test/model",
      systemPrompt: "Be terse.",
      generation: { temperature: 0.1, topK: 40 },
    });
    const config = { ...DEFAULT_CONFIG, defaultPresetId: preset.id };
    const session = createSessionWithDefaults(library, config);
    assert.equal(session.model, "test/model");
    assert.equal(session.systemPrompt, "Be terse.");
    assert.equal(session.generation.temperature, 0.1);
    assert.equal(session.presetId, preset.id);

    const first = library.addExchange(
      session.id,
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer", meta: { responseId: "resp_1", model: "test/model" } },
    );
    assert.deepEqual(library.deriveContextState(session.id), { responseId: "resp_1", contextDirty: false });

    library.addMessage(session.id, {
      role: "assistant",
      content: "",
      meta: { error: "boom", model: "test/model" },
    });
    assert.deepEqual(library.deriveContextState(session.id), { responseId: "resp_1", contextDirty: true });

    const second = library.addExchange(
      session.id,
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer", meta: { responseId: "resp_2", model: "test/model" } },
    );
    assert.deepEqual(library.deriveContextState(session.id), { responseId: "resp_1", contextDirty: true });

    library.addMessage(session.id, {
      role: "assistant",
      content: "fallback answer",
      meta: { fallback: true, model: "test/model" },
    });
    const dirty = library.deriveContextState(session.id);
    assert.equal(dirty.contextDirty, true);
    assert.equal(dirty.responseId, null);

    assert.throws(() => library.updateSession(session.id, { generation: { topP: 5 } }), UsageError);
    const updated = library.updateSession(session.id, { title: "Renamed chat", generation: { temperature: 2, topP: 1 } });
    assert.equal(updated.title, "Renamed chat");
    assert.equal(updated.generation.temperature, 2);
    assert.equal(updated.generation.topP, 1);
    assert.equal(library.requireSession(session.id).title, "Renamed chat");

    const messages = library.listMessages(session.id);
    assert.equal(messages.length, 6);
    const removed = library.deleteMessagesFrom(session.id, second.user.id);
    assert.equal(removed, 3);
    assert.deepEqual(library.listMessages(session.id).map((m) => m.content), ["first question", "first answer", ""]);

    const last = library.removeLastExchange(session.id);
    assert.equal(last?.id, first.user.id);
    assert.equal(library.listMessages(session.id).length, 0);

    assert.throws(() => library.createPreset({ name: "CODING" }), UsageError);
    assert.throws(() => library.createPreset({ name: "  " }), UsageError);
    const renamed = library.updatePreset("coding", { name: "fast-coding", generation: { maxOutputTokens: 512 } });
    assert.equal(renamed.name, "fast-coding");
    assert.equal(library.getPreset("FAST-CODING")?.id, preset.id);
    assert.equal(library.deletePreset(preset.id), true);
    assert.equal(library.deletePreset(preset.id), false);
    assert.equal(library.getSession(session.id)?.presetId, null);

    assert.throws(() => library.requireSession("missing"), NotFoundError);
    assert.throws(() => library.requirePreset("missing"), NotFoundError);
    library.close();
  } finally {
    tmp.cleanup();
  }
});

test("session search matches titles and message content, with LIKE escaping", () => {
  const tmp = makeTempEnv();
  try {
    const library = new Library(resolvePaths());
    const a = library.createSession({ title: "SQLite tuning" });
    const b = library.createSession({ title: "Cooking notes" });
    library.addMessage(a.id, { role: "user", content: "how do I VACUUM the database?" });
    library.addMessage(b.id, { role: "assistant", content: "100%_match literal" });

    const byTitle = library.searchSessions("tuning");
    assert.deepEqual(byTitle.map((r) => r.session.id), [a.id]);
    const byMessage = library.searchSessions("vacuum");
    assert.equal(byMessage.length, 1);
    assert.match(byMessage[0]!.snippet ?? "", /VACUUM/);
    const literal = library.searchSessions("100%_");
    assert.deepEqual(literal.map((r) => r.session.id), [b.id]);
    assert.equal(library.searchSessions("%").length, 1, "a bare wildcard is treated as literal text");
    assert.equal(library.searchSessions("").length, 2);
    library.close();
  } finally {
    tmp.cleanup();
  }
});
