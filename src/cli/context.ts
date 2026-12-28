import { resolvePaths, type AppPaths } from "../config/paths.js";
import {
  readConfigFile,
  resolveRuntimeSettings,
  type AppConfig,
  type RuntimeSettings,
} from "../config/config.js";
import { LmStudioClient } from "../api/client.js";
import { Library, type Session } from "../core/library.js";
import { ModelManager } from "../core/models.js";
import { ChatEngine } from "../core/chat-engine.js";
import { SystemMonitor } from "../core/monitor.js";
import { findLmsBinary } from "../system/lms.js";
import { LmTermError, NotFoundError, UsageError } from "../api/errors.js";

export interface GlobalOptions {
  endpoint?: string;
  json?: boolean;
  noColor?: boolean;
  tokenStdin?: boolean;
  apiToken?: string;
}

export interface AppContext {
  paths: AppPaths;
  config: AppConfig;
  settings: RuntimeSettings;
  client: LmStudioClient;
  library: Library;
  models: ModelManager;
  chat: ChatEngine;
  monitor: SystemMonitor;
  color: boolean;
  json: boolean;
}

export interface ContextOptions {
  json?: boolean;
  noColor?: boolean;
  apiToken?: string;
  noLibrary?: boolean;
}

export function buildContext(globals: GlobalOptions, options: ContextOptions = {}): AppContext {
  const paths = resolvePaths();
  const config = readConfigFile(paths);
  const settings = resolveRuntimeSettings(paths, config, {
    endpoint: globals.endpoint,
    apiToken: options.apiToken ?? globals.apiToken,
  });
  const client = new LmStudioClient({
    endpoint: settings.endpoint,
    apiToken: settings.apiToken,
    requestTimeoutMs: config.requestTimeoutMs,
    chatIdleTimeoutMs: config.chatIdleTimeoutMs,
  });
  const json = Boolean(options.json);
  const color = Boolean(process.stdout.isTTY) && !options.noColor && !json && process.env.NO_COLOR === undefined;
  const library = new Library(paths);
  const models = new ModelManager(client, library, paths, config.lmsBinary);
  const chat = new ChatEngine(client, library);
  const monitor = new SystemMonitor();
  return { paths, config, settings, client, library, models, chat, monitor, color, json };
}

export function closeContext(ctx: AppContext): void {
  ctx.library.close();
}

export function resolveSessionRef(library: Library, ref: string): Session {
  const needle = ref.trim();
  if (!needle) throw new UsageError("Session id is required.");
  const sessions = library.listSessions(10_000);
  const exact = sessions.find((s) => s.id === needle);
  if (exact) return exact;
  const lower = needle.toLowerCase();
  const byTitle = sessions.filter((s) => s.title.toLowerCase() === lower);
  if (byTitle.length === 1) return byTitle[0]!;
  if (needle.length >= 4) {
    const byPrefix = sessions.filter((s) => s.id.toLowerCase().startsWith(lower));
    if (byPrefix.length === 1) return byPrefix[0]!;
    if (byPrefix.length > 1) {
      throw new UsageError(`Session id prefix "${ref}" is ambiguous (${byPrefix.length} matches). Use a longer prefix.`);
    }
  }
  const byPartialTitle = sessions.filter((s) => s.title.toLowerCase().includes(lower));
  if (byPartialTitle.length === 1) return byPartialTitle[0]!;
  if (byPartialTitle.length > 1) {
    throw new UsageError(
      `Session "${ref}" is ambiguous. Matches: ${byPartialTitle.slice(0, 5).map((s) => `${s.id.slice(0, 8)} (${s.title})`).join(", ")}`,
    );
  }
  throw new NotFoundError(`Session not found: ${ref}`);
}

export function requireLms(ctx: AppContext): string {
  const bin = findLmsBinary(ctx.paths, ctx.config.lmsBinary);
  if (!bin) {
    throw new NotFoundError(
      "The official LM Studio CLI (lms) was not found. It normally lives at ~/.lmstudio/bin/lms or in PATH. Set lmsBinary in lmterm config or LMTERM_LMS_BIN.",
    );
  }
  return bin;
}

export function errorToJson(err: unknown): Record<string, unknown> {
  if (err instanceof LmTermError) {
    const base: Record<string, unknown> = { ok: false, error: { code: err.code, message: err.message } };
    if ("status" in err && typeof (err as { status?: unknown }).status === "number") {
      (base.error as Record<string, unknown>).status = (err as { status: number }).status;
    }
    if (err instanceof UsageError) (base.error as Record<string, unknown>).usage = true;
    return base;
  }
  return { ok: false, error: { code: "unexpected_error", message: err instanceof Error ? err.message : String(err) } };
}

export function exitCodeForError(err: unknown): number {
  if (err instanceof UsageError) return 2;
  return 1;
}
