import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CLI_PATH = path.join(PROJECT_ROOT, "dist", "cli.js");

export interface TempEnv {
  root: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

export function makeTempEnv(prefix = "lmterm-test-"): TempEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LMTERM_CONFIG_DIR: path.join(root, "config"),
    LMTERM_DATA_DIR: path.join(root, "data"),
    LMTERM_STATE_DIR: path.join(root, "state"),
    LMTERM_CACHE_DIR: path.join(root, "cache"),
    LMSTUDIO_HOME: path.join(root, "lmstudio"),
    LMS_HOME: path.join(root, "lmstudio"),
    NO_COLOR: "1",
  };
  delete env.LMTERM_API_TOKEN;
  delete env.LM_API_TOKEN;
  delete env.LMTERM_LMS_BIN;
  delete env.LMTERM_ENDPOINT;
  delete env.LMTERM_FFI_REEXEC;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return {
    root,
    env,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
  rawBody: string;
}

export type MockHandler = (req: RecordedRequest, res: http.ServerResponse) => void | Promise<void>;

export class MockLmStudio {
  private server: http.Server;
  private handler: MockHandler;
  readonly requests: RecordedRequest[] = [];
  url = "";
  port = 0;

  constructor(handler: MockHandler = (_req, res) => json(res, 404, { error: { type: "not_found", message: "no handler" } })) {
    this.handler = handler;
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        let body: unknown = undefined;
        if (rawBody) {
          try {
            body = JSON.parse(rawBody);
          } catch {
            body = rawBody;
          }
        }
        const parsed = new URL(req.url ?? "/", "http://localhost");
        const recorded: RecordedRequest = {
          method: req.method ?? "GET",
          path: parsed.pathname,
          query: parsed.search,
          headers: req.headers,
          body,
          rawBody,
        };
        this.requests.push(recorded);
        Promise.resolve(this.handler(recorded, res)).catch((err) => {
          if (!res.headersSent) json(res, 500, { error: { type: "mock_error", message: String(err) } });
          else res.end();
        });
      });
    });
  }

  setHandler(handler: MockHandler): void {
    this.handler = handler;
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const addr = this.server.address();
    if (!addr || typeof addr === "string") throw new Error("no address");
    this.port = addr.port;
    this.url = `http://127.0.0.1:${addr.port}`;
    return this;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
  }
}

export function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

export function writeSse(res: http.ServerResponse, events: Array<{ event?: string; data: unknown }>, delayMs = 0): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  let i = 0;
  const sendNext = () => {
    if (i >= events.length) {
      res.end();
      return;
    }
    const ev = events[i++]!;
    let chunk = "";
    if (ev.event) chunk += `event: ${ev.event}\n`;
    chunk += `data: ${typeof ev.data === "string" ? ev.data : JSON.stringify(ev.data)}\n\n`;
    res.write(chunk);
    if (delayMs > 0) setTimeout(sendNext, delayMs);
    else setImmediate(sendNext);
  };
  sendNext();
}

export function sseStream(events: Array<{ event?: string; data: unknown }>): string {
  return events
    .map((ev) => `${ev.event ? `event: ${ev.event}\n` : ""}data: ${typeof ev.data === "string" ? ev.data : JSON.stringify(ev.data)}\n\n`)
    .join("");
}

export function sampleModels() {
  return {
    models: [
      {
        type: "llm",
        publisher: "test",
        key: "test/chat-model",
        display_name: "Test Chat Model",
        architecture: "llama",
        quantization: { name: "Q4_K_M", bits_per_weight: 4.5 },
        size_bytes: 4_000_000_000,
        params_string: "8B",
        loaded_instances: [],
        max_context_length: 32768,
        format: "gguf",
        capabilities: { vision: false, trained_for_tool_use: true, reasoning: { allowed_options: ["off", "on"], default: "on" } },
      },
      {
        type: "llm",
        publisher: "test",
        key: "test/loaded-model",
        display_name: "Test Loaded Model",
        architecture: "qwen3moe",
        quantization: { name: "Q4_K_M", bits_per_weight: 4.5 },
        size_bytes: 8_000_000_000,
        params_string: "30B",
        loaded_instances: [{ id: "loaded-123", config: { context_length: 8192 } }],
        max_context_length: 131072,
        format: "gguf",
        capabilities: { reasoning: { allowed_options: ["off", "on", "low", "medium", "high"] } },
      },
      {
        type: "embedding",
        publisher: "test",
        key: "test/embed-model",
        display_name: "Test Embed Model",
        architecture: "nomic-bert",
        quantization: { name: "Q4_K_M", bits_per_weight: 4.5 },
        size_bytes: 100_000_000,
        params_string: "137M",
        loaded_instances: [],
        max_context_length: 2048,
        format: "gguf",
      },
    ],
  };
}

export interface ChatEventScriptOptions {
  responseId?: string;
  reasoning?: string;
  text?: string;
  modelInstanceId?: string;
  toolCall?: boolean;
  includeEnd?: boolean;
}

export function nativeChatEvents(opts: ChatEventScriptOptions = {}): Array<{ event: string; data: unknown }> {
  const responseId = opts.responseId ?? "resp_test_123";
  const text = opts.text ?? "Hello from the mock model!";
  const reasoning = opts.reasoning;
  const events: Array<{ event: string; data: unknown }> = [
    { event: "chat.start", data: { type: "chat.start", model_instance_id: opts.modelInstanceId ?? "test/chat-model", response_id: responseId } },
  ];
  if (reasoning) {
    events.push({ event: "reasoning.start", data: { type: "reasoning.start", index: 0 } });
    events.push({ event: "reasoning.delta", data: { type: "reasoning.delta", index: 0, content: reasoning.slice(0, 4) } });
    events.push({ event: "reasoning.delta", data: { type: "reasoning.delta", index: 0, content: reasoning.slice(4) } });
    events.push({ event: "reasoning.end", data: { type: "reasoning.end", index: 0, content: reasoning } });
  }
  const msgIndex = reasoning ? 1 : 0;
  events.push({ event: "message.start", data: { type: "message.start", index: msgIndex } });
  const mid = Math.max(1, Math.floor(text.length / 2));
  events.push({ event: "message.delta", data: { type: "message.delta", index: msgIndex, content: text.slice(0, mid) } });
  events.push({ event: "message.delta", data: { type: "message.delta", index: msgIndex, content: text.slice(mid) } });
  events.push({ event: "message.end", data: { type: "message.end", index: msgIndex, content: text } });
  if (opts.includeEnd !== false) {
    events.push({ event: "chat.end", data: { type: "chat.end", result: chatResult({ responseId, reasoning, text, modelInstanceId: opts.modelInstanceId }) } });
  }
  return events;
}

export function chatResult(opts: { responseId?: string; reasoning?: string; text?: string; modelInstanceId?: string } = {}) {
  const output: unknown[] = [];
  if (opts.reasoning) output.push({ type: "reasoning", content: opts.reasoning });
  output.push({ type: "message", content: opts.text ?? "Hello from the mock model!" });
  return {
    model_instance_id: opts.modelInstanceId ?? "test/chat-model",
    output,
    response_id: opts.responseId ?? "resp_test_123",
    stats: { input_tokens: 12, total_output_tokens: 7, tokens_per_second: 42.5, time_to_first_token_seconds: 0.12 },
  };
}

export function openAiChunkEvents(parts: Array<{ content?: string; reasoning?: string }>): Array<{ data: string }> {
  const events: Array<{ data: string }> = parts.map((p) => ({
    data: JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      model: "test/chat-model",
      choices: [
        {
          index: 0,
          delta: {
            ...(p.content !== undefined ? { content: p.content } : {}),
            ...(p.reasoning !== undefined ? { reasoning_content: p.reasoning } : {}),
          },
          finish_reason: null,
        },
      ],
    }),
  }));
  events.push({
    data: JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      model: "test/chat-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 },
    }),
  });
  events.push({ data: "[DONE]" });
  return events;
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunCliOptions {
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  cwd?: string;
}

export function runCli(args: string[], options: RunCliOptions = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: options.cwd ?? PROJECT_ROOT,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out after ${options.timeoutMs ?? 15_000}ms: ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, options.timeoutMs ?? 15_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (options.stdin !== undefined) child.stdin.end(options.stdin);
    else child.stdin.end();
  });
}

export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000, intervalMs = 15): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
