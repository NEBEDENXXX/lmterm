import type { Command } from "commander";
import { buildContext, closeContext, resolveSessionRef, type GlobalOptions } from "../context.js";
import { Output } from "../out.js";
import { UsageError } from "../../api/errors.js";
import { writeConfigFile } from "../../config/config.js";
import { describeIntegrationPolicy, readConfiguredMcpPlugins } from "../../core/mcp.js";
import type { Session, SessionIntegration } from "../../core/library.js";
import { confirmDestructive } from "../confirm.js";

function outFor(globals: GlobalOptions): Output {
  return new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
}

function parseToolList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const raw = Array.isArray(value) ? value.join(",") : String(value);
  const tools = raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  return tools.length > 0 ? tools : undefined;
}

function parseHeaderEnv(pairs: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const idx = pair.indexOf("=");
    if (idx <= 0) throw new UsageError(`--header-env expects HeaderName=ENV_VAR (got "${pair}").`);
    const header = pair.slice(0, idx).trim();
    const env = pair.slice(idx + 1).trim();
    if (!/^[A-Za-z0-9-]+$/.test(header)) throw new UsageError(`Invalid header name: ${header}`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) throw new UsageError(`Invalid environment variable name: ${env}`);
    out[header] = env;
  }
  return out;
}

type ResolvedTarget =
  | { kind: "plugin"; id: string; label: string; allowedTools: string[] | undefined }
  | { kind: "ephemeral"; id: string; label: string; allowedTools: string[] | undefined };

function resolveTarget(
  ctx: ReturnType<typeof buildContext>,
  ref: string,
  explicitTools: string[] | undefined,
): ResolvedTarget {
  const need = ref.trim();
  if (!need) throw new UsageError("MCP server name is required.");
  const ephemeral = ctx.library.getMcpServer(need) ?? ctx.library.listMcpServers().find((s) => s.label.toLowerCase() === need.replace(/^ephemeral:/, "").toLowerCase());
  if (ephemeral) {
    return {
      kind: "ephemeral",
      id: ephemeral.id,
      label: ephemeral.label,
      allowedTools: explicitTools ?? (ephemeral.allowedTools.length ? ephemeral.allowedTools : undefined),
    };
  }
  const plugins = readConfiguredMcpPlugins(ctx.paths).plugins;
  const plugin = plugins.find(
    (p) => p.id.toLowerCase() === need.toLowerCase() || p.label.toLowerCase() === need.toLowerCase() || p.id.toLowerCase() === `mcp/${need.toLowerCase()}`,
  );
  if (plugin) return { kind: "plugin", id: plugin.id, label: plugin.label, allowedTools: explicitTools };
  throw new UsageError(
    `MCP server "${ref}" was not found. Configured LM Studio plugins: ${plugins.map((p) => p.id).join(", ") || "none"}. Saved ephemeral servers: ${ctx.library.listMcpServers().map((s) => s.label).join(", ") || "none"}.`,
  );
}

function integrationKey(i: SessionIntegration): string {
  return i.type === "plugin" ? `plugin:${i.id}` : `ephemeral:${i.serverId}`;
}

function targetKey(t: ResolvedTarget): string {
  return t.kind === "plugin" ? `plugin:${t.id}` : `ephemeral:${t.id}`;
}

function findMatchingIntegrations(ctx: ReturnType<typeof buildContext>, session: Session, ref: string): string[] {
  const refLower = ref.trim().toLowerCase();
  const keys = new Set<string>();
  try {
    const target = resolveTarget(ctx, ref, undefined);
    keys.add(targetKey(target));
  } catch {
  }
  const ephemeral = ctx.library.getMcpServer(ref);
  if (ephemeral) keys.add(`ephemeral:${ephemeral.id}`);
  const plugins = readConfiguredMcpPlugins(ctx.paths).plugins;
  for (const p of plugins) {
    if (p.id.toLowerCase() === refLower || p.label.toLowerCase() === refLower) keys.add(`plugin:${p.id}`);
  }
  for (const s of ctx.library.listMcpServers()) {
    if (s.label.toLowerCase() === refLower.replace(/^ephemeral:/, "")) keys.add(`ephemeral:${s.id}`);
  }
  return session.integrations.filter((i) => keys.has(integrationKey(i))).map(integrationKey);
}

export function registerMcp(program: Command): void {
  const mcp = program.command("mcp").description("Manage MCP integrations for chats (LM Studio plugins and ephemeral remote servers)");

  mcp
    .command("list")
    .description("List MCP servers configured in LM Studio plus saved ephemeral servers")
    .action((_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const catalog = readConfiguredMcpPlugins(ctx.paths);
        const ephemeral = ctx.library.listMcpServers();
        if (globals.json) {
          out.jsonOut({
            ok: true,
            policy: ctx.config.mcpPolicy,
            lmStudioConfig: catalog.path,
            configuredPlugins: catalog.plugins,
            configError: catalog.error ?? null,
            ephemeralServers: ephemeral,
          });
          return;
        }
        out.heading("LM Studio MCP plugins");
        out.labeled("Config file", catalog.path);
        if (catalog.error) out.warn(catalog.error);
        if (catalog.plugins.length === 0) {
          out.print("  (none configured in LM Studio's mcp.json)");
        } else {
          out.table(catalog.plugins, [
            { header: "Plugin id", value: (p) => p.id },
            { header: "Label", value: (p) => p.label },
            { header: "Transport", value: (p) => p.transport },
            { header: "Command", value: (p) => p.command ?? "—" },
          ]);
        }
        out.print("");
        out.heading("Saved ephemeral MCP servers");
        if (ephemeral.length === 0) {
          out.print("  (none — add one with `lmterm mcp add <label> <url>`)");
        } else {
          out.table(ephemeral, [
            { header: "Label", value: (s) => s.label },
            { header: "URL", value: (s) => s.url },
            { header: "Allowed tools", value: (s) => (s.allowedTools.length ? s.allowedTools.join(",") : "all") },
            { header: "Headers (env)", value: (s) => (Object.keys(s.headerEnv).length ? Object.entries(s.headerEnv).map(([h, e]) => `${h}=$${e}`).join(", ") : "—") },
          ]);
        }
        out.print("");
        out.labeled("Tool permission", ctx.config.mcpPolicy === "confirm" ? "confirm — the TUI asks before enabling MCP for a session" : "configured — enabling MCP in the UI does not ask again");
        out.labeled("Enabled per chat", "use `lmterm mcp enable <server> --session <session>` or the /mcp command in the TUI");
      } finally {
        closeContext(ctx);
      }
    });

  mcp
    .command("add <label> <url>")
    .description("Save a remote MCP server for per-chat use (secrets are referenced by env var name, never stored)")
    .option("--allowed-tools <tools>", "Comma-separated tool allow-list (default: all tools offered)")
    .option("--header-env <pair>", "Header mapping HeaderName=ENV_VAR (repeatable; values read from the environment at request time)", (value: string, prev: string[] = []) => [...prev, value], [])
    .action((label: string, url: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const headerEnv = parseHeaderEnv(opts.headerEnv);
        const allowedTools = parseToolList(opts.allowedTools);
        const server = ctx.library.saveMcpServer({ label, url, allowedTools, headerEnv });
        if (globals.json) {
          out.jsonOut({ ok: true, server });
          return;
        }
        out.print(`Saved ephemeral MCP server "${server.label}" (${server.id}).`);
        if (Object.keys(server.headerEnv).length) {
          out.print(`Headers read at request time from: ${Object.entries(server.headerEnv).map(([h, e]) => `${h} <- $${e}`).join(", ")}`);
        }
        out.print(`Enable it for a chat: lmterm mcp enable ${server.label} --session <session>`);
      } finally {
        closeContext(ctx);
      }
    });

  mcp
    .command("remove <server>")
    .description("Remove a saved ephemeral MCP server and detach it from sessions")
    .option("-y, --yes", "Confirm removal without prompting")
    .action(async (ref: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const server = ctx.library.getMcpServer(ref);
        if (!server) {
          throw new UsageError(`Saved ephemeral MCP server "${ref}" was not found. LM Studio plugins are managed inside LM Studio (mcp.json) and cannot be removed here.`);
        }
        const confirmed = await confirmDestructive(`Remove ephemeral MCP server "${server.label}" and disable it for all sessions?`, Boolean(opts.yes));
        if (!confirmed) {
          out.info("Aborted.");
          return;
        }
        const removed = ctx.library.deleteMcpServer(server.id);
        if (globals.json) out.jsonOut({ ok: removed, serverId: server.id });
        else out.print(removed ? `Removed ephemeral MCP server "${server.label}".` : "Server was not found.");
      } finally {
        closeContext(ctx);
      }
    });

  mcp
    .command("enable <server>")
    .description("Enable an MCP server for a session (explicit opt-in; model may call its allowed tools)")
    .requiredOption("-s, --session <session>", "Target session id/title")
    .option("--allowed-tools <tools>", "Comma-separated tool allow-list overriding the server default")
    .action((ref: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const session = resolveSessionRef(ctx.library, String(opts.session));
        const target = resolveTarget(ctx, ref, parseToolList(opts.allowedTools));
        const key = targetKey(target);
        const integration: SessionIntegration =
          target.kind === "plugin"
            ? { type: "plugin", id: target.id, ...(target.allowedTools ? { allowed_tools: target.allowedTools } : {}) }
            : { type: "ephemeral_mcp", serverId: target.id, ...(target.allowedTools ? { allowed_tools: target.allowedTools } : {}) };
        const rest = session.integrations.filter((i) => integrationKey(i) !== key);
        const updated = ctx.library.updateSession(session.id, { integrations: [...rest, integration] });
        if (globals.json) {
          out.jsonOut({ ok: true, session: updated });
          return;
        }
        out.print(`Enabled ${target.kind === "plugin" ? "LM Studio plugin" : "ephemeral server"} "${target.label}" for session "${updated.title}".`);
        out.print(`Allowed tools: ${target.allowedTools?.join(", ") ?? "all tools offered by the server"}`);
        if (target.kind === "ephemeral") {
          const server = ctx.library.getMcpServer(target.id);
          const envNames = Object.values(server?.headerEnv ?? {});
          if (envNames.length) out.print(`Required environment variables (values are never stored): ${Array.from(new Set(envNames)).join(", ")}`);
        }
        out.print("LM Studio's server settings must allow MCP/integrations (see LM Studio docs: MCP support).");
      } finally {
        closeContext(ctx);
      }
    });

  mcp
    .command("disable <server>")
    .description("Disable an MCP server for a session")
    .requiredOption("-s, --session <session>", "Target session id/title")
    .action((ref: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const session = resolveSessionRef(ctx.library, String(opts.session));
        const keys = new Set(findMatchingIntegrations(ctx, session, ref));
        if (keys.size === 0) throw new UsageError(`MCP server "${ref}" is not enabled for session "${session.title}".`);
        const next = session.integrations.filter((i) => !keys.has(integrationKey(i)));
        const updated = ctx.library.updateSession(session.id, { integrations: next });
        if (globals.json) out.jsonOut({ ok: true, session: updated });
        else out.print(`Disabled MCP server "${ref}" for session "${updated.title}".`);
      } finally {
        closeContext(ctx);
      }
    });

  mcp
    .command("session <session>")
    .description("Show MCP integrations enabled for a session")
    .action((ref: string, _opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const session = resolveSessionRef(ctx.library, ref);
        const described = describeIntegrationPolicy(ctx.library, session.integrations);
        if (globals.json) {
          out.jsonOut({ ok: true, sessionId: session.id, policy: ctx.config.mcpPolicy, integrations: session.integrations, described });
          return;
        }
        if (session.integrations.length === 0) {
          out.print(`No MCP integrations enabled for session "${session.title}".`);
          return;
        }
        out.heading(`MCP integrations · ${session.title}`);
        for (const line of described) out.print(`  ${line}`);
        out.labeled("Permission policy", ctx.config.mcpPolicy);
      } finally {
        closeContext(ctx);
      }
    });

  mcp
    .command("policy [mode]")
    .description("Show or set the MCP permission policy (confirm | configured)")
    .action((mode: string | undefined, _opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        if (!mode) {
          if (globals.json) out.jsonOut({ ok: true, policy: ctx.config.mcpPolicy });
          else out.print(ctx.config.mcpPolicy);
          return;
        }
        if (mode !== "confirm" && mode !== "configured") throw new UsageError("Policy must be confirm or configured.");
        writeConfigFile(ctx.paths, { ...ctx.config, mcpPolicy: mode });
        if (globals.json) out.jsonOut({ ok: true, policy: mode });
        else out.print(`MCP policy set to ${mode}.`);
      } finally {
        closeContext(ctx);
      }
    });
}
