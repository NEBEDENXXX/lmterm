import fs from "node:fs";
import path from "node:path";
import type { AppPaths } from "../config/paths.js";
import type { EphemeralMcpIntegration, Integration, PluginIntegration } from "../api/types.js";
import { UsageError } from "../api/errors.js";
import type { EphemeralMcpServer, Library, SessionIntegration } from "./library.js";

export interface McpPluginSummary {
  id: string;
  label: string;
  transport: "stdio" | "http" | "unknown";
  command: string | null;
}

export interface McpCatalog {
  path: string;
  plugins: McpPluginSummary[];
  error?: string;
}

// LM Studio's v1 REST API has no endpoint that lists configured MCP servers, so read its local mcp.json read-only.
export function readConfiguredMcpPlugins(paths: AppPaths): McpCatalog {
  const file = paths.lmsConfigFile;
  if (!fs.existsSync(file)) return { path: file, plugins: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return { path: file, plugins: [], error: `Cannot parse ${file}: ${(err as Error).message}` };
  }
  const servers =
    raw && typeof raw === "object" && !Array.isArray(raw) && (raw as Record<string, unknown>).mcpServers &&
    typeof (raw as Record<string, unknown>).mcpServers === "object"
      ? ((raw as Record<string, unknown>).mcpServers as Record<string, unknown>)
      : {};
  const plugins: McpPluginSummary[] = [];
  for (const [label, cfgRaw] of Object.entries(servers)) {
    const cfg = cfgRaw && typeof cfgRaw === "object" && !Array.isArray(cfgRaw) ? (cfgRaw as Record<string, unknown>) : {};
    const hasUrl = typeof cfg.url === "string" && cfg.url.length > 0;
    const hasCommand = typeof cfg.command === "string" && cfg.command.length > 0;
    plugins.push({
      id: `mcp/${label}`,
      label,
      transport: hasUrl ? "http" : hasCommand ? "stdio" : "unknown",
      command: hasCommand ? path.basename(String(cfg.command)) : null,
    });
  }
  plugins.sort((a, b) => a.label.localeCompare(b.label));
  return { path: file, plugins };
}

export interface ResolvedIntegrations {
  integrations: Integration[];
  warnings: string[];
  headerEnvUsed: string[];
}

// Secrets are resolved from environment variables at request time and never stored in SQLite.
export function resolveSessionIntegrations(
  library: Library,
  selections: SessionIntegration[],
  env: NodeJS.ProcessEnv = process.env,
): ResolvedIntegrations {
  const integrations: Integration[] = [];
  const warnings: string[] = [];
  const headerEnvUsed: string[] = [];
  for (const sel of selections) {
    if (sel.type === "plugin") {
      const item: PluginIntegration = { type: "plugin", id: sel.id };
      if (sel.allowed_tools && sel.allowed_tools.length > 0) item.allowed_tools = [...sel.allowed_tools];
      integrations.push(item);
      continue;
    }
    const server: EphemeralMcpServer | null = library.getMcpServer(sel.serverId);
    if (!server) {
      warnings.push(`MCP server "${sel.serverId}" is no longer configured and was skipped.`);
      continue;
    }
    const headers: Record<string, string> = {};
    for (const [header, envName] of Object.entries(server.headerEnv)) {
      const value = env[envName];
      if (!value) {
        throw new UsageError(
          `MCP server "${server.label}" needs environment variable ${envName} for header "${header}", but it is not set.`,
        );
      }
      headers[header] = value;
      headerEnvUsed.push(envName);
    }
    const item: EphemeralMcpIntegration = {
      type: "ephemeral_mcp",
      server_label: server.label,
      server_url: server.url,
    };
    const allowed = sel.allowed_tools && sel.allowed_tools.length > 0 ? sel.allowed_tools : server.allowedTools;
    if (allowed.length > 0) item.allowed_tools = [...allowed];
    if (Object.keys(headers).length > 0) item.headers = headers;
    integrations.push(item);
  }
  return { integrations, warnings, headerEnvUsed };
}

export function describeIntegrationPolicy(library: Library, selections: SessionIntegration[]): string[] {
  return selections.map((sel) => {
    if (sel.type === "plugin") {
      return `${sel.id}: ${sel.allowed_tools?.length ? sel.allowed_tools.join(", ") : "all tools"}`;
    }
    const server = library.getMcpServer(sel.serverId);
    const allowed = sel.allowed_tools?.length ? sel.allowed_tools : server?.allowedTools ?? [];
    return `${server?.label ?? sel.serverId} (${server?.url ?? "missing"}): ${allowed.length ? allowed.join(", ") : "all tools"}`;
  });
}
