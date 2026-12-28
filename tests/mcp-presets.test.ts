import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTempEnv } from "./helpers.ts";
import { resolvePaths } from "../dist/config/paths.js";
import { Library } from "../dist/core/library.js";
import {
  describeIntegrationPolicy,
  readConfiguredMcpPlugins,
  resolveSessionIntegrations,
} from "../dist/core/mcp.js";
import { UsageError, ConfigError } from "../dist/api/errors.js";
import {
  applyPresetToSession,
  buildPresetExport,
  exportPresetsToFile,
  importPresets,
  parsePresetImport,
  presetFromSession,
} from "../dist/core/presets.js";

test("readConfiguredMcpPlugins reads LM Studio's mcp.json without modifying it", () => {
  const tmp = makeTempEnv();
  try {
    const paths = resolvePaths();
    assert.deepEqual(readConfiguredMcpPlugins(paths), { path: paths.lmsConfigFile, plugins: [] });

    fs.mkdirSync(path.dirname(paths.lmsConfigFile), { recursive: true });
    fs.writeFileSync(
      paths.lmsConfigFile,
      JSON.stringify({
        mcpServers: {
          "web-tools": { command: "uv", args: ["run", "server.py"] },
          docs: { url: "https://mcp.example.com/sse" },
        },
      }),
    );
    const before = fs.readFileSync(paths.lmsConfigFile, "utf8");
    const catalog = readConfiguredMcpPlugins(paths);
    assert.equal(catalog.error, undefined);
    assert.deepEqual(catalog.plugins, [
      { id: "mcp/docs", label: "docs", transport: "http", command: null },
      { id: "mcp/web-tools", label: "web-tools", transport: "stdio", command: "uv" },
    ]);
    assert.equal(fs.readFileSync(paths.lmsConfigFile, "utf8"), before);

    fs.writeFileSync(paths.lmsConfigFile, "{broken");
    const broken = readConfiguredMcpPlugins(paths);
    assert.equal(broken.plugins.length, 0);
    assert.match(broken.error ?? "", /Cannot parse/);
  } finally {
    tmp.cleanup();
  }
});

test("ephemeral MCP servers validate input, keep only env references and detach on delete", () => {
  const tmp = makeTempEnv();
  try {
    const library = new Library(resolvePaths());
    assert.throws(() => library.saveMcpServer({ label: "", url: "https://x.test/mcp" }), UsageError);
    assert.throws(() => library.saveMcpServer({ label: "x", url: "not a url" }), UsageError);
    assert.throws(() => library.saveMcpServer({ label: "x", url: "ftp://x.test/mcp" }), UsageError);
    assert.throws(() => library.saveMcpServer({ label: "x", url: "https://user:pass@x.test/mcp" }), /Do not embed credentials/);
    assert.throws(() => library.saveMcpServer({ label: "x", url: "https://x.test/mcp", headerEnv: { "Bad Header": "TOKEN" } }), UsageError);

    const server = library.saveMcpServer({
      label: "Docs",
      url: "https://x.test/mcp",
      allowedTools: [" search ", "fetch", ""],
      headerEnv: { Authorization: "DOCS_TOKEN" },
    });
    assert.equal(server.url, "https://x.test/mcp");
    assert.deepEqual(server.allowedTools, ["search", "fetch"]);
    assert.deepEqual(server.headerEnv, { Authorization: "DOCS_TOKEN" });
    assert.equal(JSON.stringify(server).includes("Bearer"), false);
    const sameLabel = library.saveMcpServer({
      label: "docs",
      url: "https://y.test/mcp",
      allowedTools: ["search", "fetch"],
      headerEnv: { Authorization: "DOCS_TOKEN" },
    });
    assert.equal(sameLabel.id, server.id);
    assert.equal(sameLabel.url, "https://y.test/mcp");
    assert.deepEqual(sameLabel.allowedTools, ["search", "fetch"]);

    const session = library.createSession({ title: "MCP chat" });
    library.updateSession(session.id, {
      integrations: [
        { type: "plugin", id: "mcp/web-tools", allowed_tools: ["fetch_page"] },
        { type: "ephemeral_mcp", serverId: server.id },
      ],
    });
    const updated = library.requireSession(session.id);
    assert.deepEqual(describeIntegrationPolicy(library, updated.integrations), [
      "mcp/web-tools: fetch_page",
      "docs (https://y.test/mcp): search, fetch",
    ]);

    assert.equal(library.deleteMcpServer(server.id), true);
    assert.equal(library.getMcpServer("Docs"), null);
    assert.deepEqual(library.requireSession(session.id).integrations, [{ type: "plugin", id: "mcp/web-tools", allowed_tools: ["fetch_page"] }]);
    library.close();
  } finally {
    tmp.cleanup();
  }
});

test("resolveSessionIntegrations maps documented payloads and resolves header secrets only from env", () => {
  const tmp = makeTempEnv();
  try {
    const library = new Library(resolvePaths());
    const server = library.saveMcpServer({
      label: "docs",
      url: "https://docs.test/mcp",
      allowedTools: ["search"],
      headerEnv: { Authorization: "DOCS_TOKEN", "X-Key": "DOCS_KEY" },
    });
    const selections = [
      { type: "plugin" as const, id: "mcp/web-tools", allowed_tools: ["fetch_page"] },
      { type: "ephemeral_mcp" as const, serverId: server.id },
      { type: "ephemeral_mcp" as const, serverId: "gone-server" },
    ];
    assert.throws(
      () => resolveSessionIntegrations(library, selections, {}),
      (err: unknown) => err instanceof UsageError && /DOCS_TOKEN/.test(err.message) && /Authorization/.test(err.message),
    );

    const resolved = resolveSessionIntegrations(library, selections, { DOCS_TOKEN: "s3cr3t", DOCS_KEY: "other" });
    assert.deepEqual(resolved.integrations, [
      { type: "plugin", id: "mcp/web-tools", allowed_tools: ["fetch_page"] },
      {
        type: "ephemeral_mcp",
        server_label: "docs",
        server_url: "https://docs.test/mcp",
        allowed_tools: ["search"],
        headers: { Authorization: "s3cr3t", "X-Key": "other" },
      },
    ]);
    assert.deepEqual(resolved.headerEnvUsed.sort(), ["DOCS_KEY", "DOCS_TOKEN"]);
    assert.equal(resolved.warnings.length, 1);
    assert.match(resolved.warnings[0]!, /gone-server/);

    const override = resolveSessionIntegrations(
      library,
      [{ type: "ephemeral_mcp", serverId: server.id, allowed_tools: ["only_this"] }],
      { DOCS_TOKEN: "t", DOCS_KEY: "k" },
    );
    assert.deepEqual(override.integrations[0]?.type === "ephemeral_mcp" ? override.integrations[0].allowed_tools : [], ["only_this"]);
    library.close();
  } finally {
    tmp.cleanup();
  }
});

test("presets export/import validates format, skips duplicates and can replace", () => {
  const tmp = makeTempEnv();
  try {
    const library = new Library(resolvePaths());
    const a = library.createPreset({
      name: "fast",
      model: "test/model",
      systemPrompt: "Be brief",
      generation: { temperature: 0.2, maxOutputTokens: 256 },
    });
    library.createPreset({ name: "math", generation: { reasoning: "high" } });

    const exported = buildPresetExport(library.listPresets(), new Date("2026-01-02T03:04:05Z"));
    assert.equal(exported.format, "lmterm-presets");
    assert.equal(exported.version, 1);
    assert.equal(exported.exportedAt, "2026-01-02T03:04:05.000Z");
    assert.equal(exported.presets.length, 2);
    assert.deepEqual(exported.presets.find((p) => p.name === "fast"), {
      name: "fast",
      model: "test/model",
      systemPrompt: "Be brief",
      generation: { temperature: 0.2, maxOutputTokens: 256 },
    });

    const file = path.join(tmp.root, "presets.json");
    exportPresetsToFile(library.listPresets(), file);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const text = fs.readFileSync(file, "utf8");
    assert.equal(parsePresetImport(text).presets.length, 2);

    assert.throws(() => parsePresetImport("nope"), ConfigError);
    assert.throws(() => parsePresetImport(JSON.stringify({ format: "other", version: 1, presets: [{ name: "x" }] })), ConfigError);
    assert.throws(
      () => parsePresetImport(JSON.stringify({ format: "lmterm-presets", version: 1, presets: [{ name: "x" }, { name: "X" }] })),
      /Duplicate preset name/,
    );
    assert.throws(
      () => parsePresetImport(JSON.stringify({ format: "lmterm-presets", version: 1, presets: [{ name: "x", generation: { temperature: 9 } }] })),
      ConfigError,
    );
    assert.throws(
      () => parsePresetImport(JSON.stringify({ format: "lmterm-presets", version: 1, presets: [] })),
      ConfigError,
    );

    const importDoc = JSON.stringify({
      format: "lmterm-presets",
      version: 1,
      presets: [
        { name: "fast", model: "new/model", systemPrompt: "Changed", generation: { temperature: 0.9 } },
        { name: "new-one", systemPrompt: "Hi", generation: { topP: 0.5 } },
      ],
    });
    const skipped = importPresets(library, importDoc);
    assert.deepEqual(skipped, { created: ["new-one"], updated: [], skipped: ["fast"] });
    assert.equal(library.getPreset("fast")?.model, "test/model");
    const replaced = importPresets(library, importDoc, { replace: true });
    assert.deepEqual(replaced, { created: [], updated: ["fast", "new-one"], skipped: [] });
    assert.equal(library.getPreset("fast")?.model, "new/model");
    assert.equal(library.getPreset("fast")?.generation.temperature, 0.9);

    assert.equal(library.getPreset(a.id)?.name, "fast");
    library.close();
  } finally {
    tmp.cleanup();
  }
});

test("applyPresetToSession and presetFromSession keep sessions and presets in sync", () => {
  const tmp = makeTempEnv();
  try {
    const library = new Library(resolvePaths());
    const preset = library.createPreset({
      name: "code",
      model: "test/model",
      systemPrompt: "Write code",
      generation: { temperature: 0.1, topK: 20, reasoning: "on" },
    });
    const session = library.createSession({ title: "chat", model: "other/model", generation: { temperature: 0.7 } });
    const appliedEmpty = applyPresetToSession(library, library.requireSession(session.id), preset, { minP: 0.05, temperature: 0.5 });
    assert.equal(appliedEmpty.presetId, preset.id);
    assert.equal(appliedEmpty.model, "test/model");
    assert.equal(appliedEmpty.systemPrompt, "Write code");
    assert.deepEqual(appliedEmpty.generation, { minP: 0.05, temperature: 0.1, topK: 20, reasoning: "on" });
    assert.equal(appliedEmpty.contextDirty, false);

    library.addExchange(
      session.id,
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo", meta: { responseId: "resp_1" } },
    );
    library.setSessionContext(session.id, { responseId: "resp_1", contextDirty: false });
    const other = library.createPreset({ name: "other", model: "second/model", systemPrompt: "Other prompt", generation: { temperature: 0.4 } });
    const switched = applyPresetToSession(library, library.requireSession(session.id), other, {});
    assert.equal(switched.contextDirty, true);
    assert.equal(switched.responseId, null);
    assert.equal(switched.model, "second/model");
    assert.deepEqual(switched.generation, { temperature: 0.4 });

    const sameAgain = applyPresetToSession(library, library.requireSession(session.id), other, {});
    assert.equal(sameAgain.contextDirty, true, "context stays dirty until the next completed exchange");

    const captured = presetFromSession(library, library.requireSession(session.id), " Captured ");
    assert.equal(captured.name, "Captured");
    assert.equal(captured.model, "second/model");
    assert.equal(captured.systemPrompt, "Other prompt");
    assert.deepEqual(captured.generation, { temperature: 0.4 });
    assert.throws(() => presetFromSession(library, switched, "   "), UsageError);
    library.close();
  } finally {
    tmp.cleanup();
  }
});
