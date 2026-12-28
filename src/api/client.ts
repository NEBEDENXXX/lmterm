import { parseSseStream } from "./sse.js";
import {
  ApiError,
  AuthError,
  CancelledError,
  ConnectionError,
  IncompatibleApiError,
  LmTermError,
  isAbortError,
} from "./errors.js";
import {
  ChatStreamAccumulator,
  parseChatResult,
  type StreamSignal,
} from "./stream-state.js";
import type {
  ChatRequest,
  ChatResult,
  ChatStats,
  DownloadJob,
  HealthInfo,
  LoadModelOptions,
  LoadModelResult,
  ModelsResponse,
  OutputItem,
} from "./types.js";

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof LmTermError) return reason;
  return new CancelledError("Generation cancelled");
}

export interface ClientOptions {
  endpoint: string;
  apiToken?: string | null;
  requestTimeoutMs?: number;
  chatIdleTimeoutMs?: number;
  retryDelaysMs?: number[];
  fetchImpl?: typeof fetch;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  retry?: boolean;
  headers?: Record<string, string>;
}

export type FallbackContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface FallbackMessage {
  role: "system" | "user" | "assistant";
  content: string | FallbackContentPart[];
}

export interface FallbackChatOptions {
  model: string;
  messages: FallbackMessage[];
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export class LmStudioClient {
  readonly endpoint: string;
  private readonly apiToken: string | null;
  private readonly requestTimeoutMs: number;
  private readonly chatIdleTimeoutMs: number;
  private readonly retryDelaysMs: number[];
  private readonly fetchImpl: typeof fetch;

  constructor(options: ClientOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.apiToken = options.apiToken?.trim() || null;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.chatIdleTimeoutMs = options.chatIdleTimeoutMs ?? 180_000;
    this.retryDelaysMs = options.retryDelaysMs ?? [300, 800];
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get hasToken(): boolean {
    return Boolean(this.apiToken);
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json", ...extra };
    if (this.apiToken) headers.Authorization = `Bearer ${this.apiToken}`;
    return headers;
  }

  private async fetchRaw(path: string, options: RequestOptions = {}): Promise<Response> {
    const url = path.startsWith("http") ? path : `${this.endpoint}${path}`;
    const method = options.method ?? "GET";
    const headers = this.authHeaders({
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {}),
    });
    const retry = options.retry ?? method === "GET";
    const attempts = retry ? this.retryDelaysMs.length + 1 : 1;
    let lastError: unknown;

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
      const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
      const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
      const signal = options.signal && timeoutSignal ? AbortSignal.any([options.signal, timeoutSignal]) : (options.signal ?? timeoutSignal);
      try {
        const res = await this.fetchImpl(url, {
          method,
          headers,
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          signal,
        });
        if (res.ok) return res;
        if (retry && attempt < attempts - 1 && [429, 500, 502, 503, 504].includes(res.status)) {
          await res.arrayBuffer().catch(() => undefined);
          await sleep(this.retryDelaysMs[attempt] ?? 500, options.signal);
          continue;
        }
        throw await this.toApiError(res, url);
      } catch (err) {
        if (err instanceof LmTermError) throw err;
        if (options.signal?.aborted) {
          throw abortReason(options.signal);
        }
        if (timeoutSignal?.aborted && !options.signal?.aborted) {
          lastError = new ConnectionError(
            this.endpoint,
            `Request to ${url} timed out after ${Math.round(timeoutMs / 1000)}s.`,
            { cause: err },
          );
        } else if (isAbortError(err)) {
          throw new CancelledError();
        } else {
          const reason = err instanceof Error ? (err.cause as Error | undefined)?.message ?? err.message : String(err);
          lastError = new ConnectionError(
            this.endpoint,
            `Cannot reach LM Studio at ${this.endpoint} (${reason}). Make sure LM Studio or llmster is running and its local server is enabled, or run "lmterm server start".`,
            { cause: err },
          );
        }
        if (attempt < attempts - 1) {
          await sleep(this.retryDelaysMs[attempt] ?? 500, options.signal);
          continue;
        }
        throw lastError;
      }
    }
    throw lastError instanceof Error ? lastError : new ConnectionError(this.endpoint, "Request failed.");
  }

  private async toApiError(res: Response, url: string): Promise<LmTermError> {
    let text = "";
    try {
      text = await res.text();
    } catch {
      text = "";
    }
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = asRecord(JSON.parse(text));
      } catch {
        parsed = {};
      }
    }
    const errObj = asRecord(parsed.error);
    const type = typeof errObj.type === "string" ? errObj.type : res.status === 404 ? "not_found" : "http_error";
    const message =
      (typeof errObj.message === "string" && errObj.message) ||
      (typeof parsed.message === "string" && parsed.message) ||
      text.trim().slice(0, 300) ||
      res.statusText ||
      `HTTP ${res.status}`;
    const code = typeof errObj.code === "string" ? errObj.code : undefined;
    const param = typeof errObj.param === "string" ? errObj.param : undefined;
    if (res.status === 401 || res.status === 403) {
      return new AuthError(
        `LM Studio rejected the request (HTTP ${res.status}: ${message}). Configure an API token with "lmterm config set-api-token-stdin", or set LMTERM_API_TOKEN / LM_API_TOKEN.`,
        res.status,
      );
    }
    return new ApiError({
      status: res.status,
      type,
      message: message || `HTTP ${res.status}`,
      code,
      param,
      endpoint: url,
    });
  }

  private async requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const res = await this.fetchRaw(path, options);
    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      if (/html/i.test(contentType) || /^\s*</.test(text)) {
        throw new IncompatibleApiError(
          `Unexpected HTML response from ${this.endpoint}${path}. Check that --endpoint points to LM Studio's local server (not its web UI).`,
          200,
        );
      }
      throw new IncompatibleApiError(`Unexpected non-JSON response from ${this.endpoint}${path}: ${text.slice(0, 120)}`, 200);
    }
  }

  async listModels(signal?: AbortSignal): Promise<ModelsResponse> {
    try {
      const raw = await this.requestJson<unknown>("/api/v1/models", {
        signal,
        retry: true,
        timeoutMs: Math.min(this.requestTimeoutMs, 10_000),
      });
      const rec = asRecord(raw);
      if (!Array.isArray(rec.models)) {
        throw new IncompatibleApiError(
          "LM Studio returned an unexpected models payload. This build expects the Native REST API v1 (LM Studio 0.4.0 or newer).",
        );
      }
      return raw as ModelsResponse;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        throw new IncompatibleApiError(
          `The server at ${this.endpoint} does not expose /api/v1/models. LM Terminal requires LM Studio 0.4.0+ with Native REST API v1 enabled. Update LM Studio or check the endpoint.`,
          404,
        );
      }
      throw err;
    }
  }

  async health(): Promise<HealthInfo> {
    const started = performance.now();
    try {
      const models = await this.listModels();
      return {
        reachable: true,
        apiV1: true,
        authenticated: true,
        latencyMs: Math.max(0, performance.now() - started),
        modelCount: models.models.length,
      };
    } catch (err) {
      const latencyMs = Math.max(0, performance.now() - started);
      if (err instanceof AuthError) {
        return {
          reachable: true,
          apiV1: true,
          authenticated: false,
          latencyMs,
          modelCount: null,
          error: err.message,
        };
      }
      if (err instanceof IncompatibleApiError) {
        return {
          reachable: true,
          apiV1: false,
          authenticated: false,
          latencyMs,
          modelCount: null,
          error: err.message,
        };
      }
      if (err instanceof ConnectionError) {
        return {
          reachable: false,
          apiV1: false,
          authenticated: false,
          latencyMs: null,
          modelCount: null,
          error: err.message,
        };
      }
      return {
        reachable: false,
        apiV1: false,
        authenticated: false,
        latencyMs: null,
        modelCount: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async loadModel(model: string, options: LoadModelOptions = {}, signal?: AbortSignal): Promise<LoadModelResult> {
    const body: Record<string, unknown> = { model };
    if (options.contextLength !== undefined) body.context_length = options.contextLength;
    if (options.evalBatchSize !== undefined) body.eval_batch_size = options.evalBatchSize;
    if (options.flashAttention !== undefined) body.flash_attention = options.flashAttention;
    if (options.numExperts !== undefined) body.num_experts = options.numExperts;
    if (options.offloadKvCacheToGpu !== undefined) body.offload_kv_cache_to_gpu = options.offloadKvCacheToGpu;
    if (options.maxParallelPredictions !== undefined) body.parallel = options.maxParallelPredictions;
    if (options.ttlSeconds !== undefined) body.ttl_seconds = options.ttlSeconds;
    if (options.echoLoadConfig !== undefined) body.echo_load_config = options.echoLoadConfig;
    return this.requestJson<LoadModelResult>("/api/v1/models/load", {
      method: "POST",
      body,
      signal,
      timeoutMs: 0,
      retry: false,
    });
  }

  async unloadModel(instanceId: string, signal?: AbortSignal): Promise<{ instance_id: string }> {
    return this.requestJson<{ instance_id: string }>("/api/v1/models/unload", {
      method: "POST",
      body: { instance_id: instanceId },
      signal,
      retry: false,
    });
  }

  async downloadModel(model: string, quantization?: string, signal?: AbortSignal): Promise<DownloadJob> {
    const body: Record<string, unknown> = { model };
    if (quantization) body.quantization = quantization;
    return this.requestJson<DownloadJob>("/api/v1/models/download", {
      method: "POST",
      body,
      signal,
      retry: false,
    });
  }

  async getDownloadStatus(jobId: string, signal?: AbortSignal): Promise<DownloadJob> {
    return this.requestJson<DownloadJob>(`/api/v1/models/download/status/${encodeURIComponent(jobId)}`, {
      signal,
      retry: true,
    });
  }

  async waitForDownload(
    jobId: string,
    onUpdate?: (status: DownloadJob) => void,
    options: { signal?: AbortSignal; intervalMs?: number } = {},
  ): Promise<DownloadJob> {
    const interval = options.intervalMs ?? 1000;
    while (true) {
      if (options.signal?.aborted) throw new CancelledError();
      const status = await this.getDownloadStatus(jobId, options.signal);
      onUpdate?.(status);
      if (status.status === "completed" || status.status === "failed") return status;
      await sleep(interval, options.signal);
    }
  }

  async streamNativeChat(
    request: ChatRequest,
    onSignal?: (signal: StreamSignal) => void,
    signal?: AbortSignal,
  ): Promise<ChatResult> {
    const url = `${this.endpoint}/api/v1/chat`;
    const body = { ...request, stream: true };
    const res = await this.fetchRaw("/api/v1/chat", {
      method: "POST",
      body,
      signal,
      timeoutMs: this.chatIdleTimeoutMs,
      retry: false,
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const raw = await res.json();
      const result = parseChatResult(raw);
      onSignal?.({ kind: "done", result });
      return result;
    }
    if (!res.body) {
      throw new ApiError({
        status: 200,
        type: "stream_error",
        message: "LM Studio returned an empty streaming response.",
        endpoint: url,
      });
    }

    const idleController = new AbortController();
    let idleTimedOut = false;
    let idleTimer: NodeJS.Timeout | undefined;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (this.chatIdleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          idleTimedOut = true;
          idleController.abort(new ConnectionError(this.endpoint, "Stream idle timeout"));
        }, this.chatIdleTimeoutMs);
      }
    };
    const combinedSignal = signal ? AbortSignal.any([signal, idleController.signal]) : idleController.signal;
    const accumulator = new ChatStreamAccumulator();
    let finalResult: ChatResult | null = null;
    armIdle();
    try {
      for await (const ev of parseSseStream(res.body, combinedSignal)) {
        armIdle();
        if (!ev.data || ev.data === "[DONE]") continue;
        let data: unknown;
        try {
          data = JSON.parse(ev.data);
        } catch {
          continue;
        }
        const signals = accumulator.apply(ev.event === "message" ? (asRecord(data).type as string) || ev.event : ev.event, data);
        for (const sig of signals) {
          if (sig.kind === "done") finalResult = sig.result;
          onSignal?.(sig);
        }
      }
    } catch (err) {
      if (idleTimedOut) {
        throw new ConnectionError(
          this.endpoint,
          `Generation timed out after ${Math.round(this.chatIdleTimeoutMs / 1000)}s without any output from LM Studio.`,
          { cause: err },
        );
      }
      if (signal?.aborted) throw abortReason(signal);
      if (err instanceof ConnectionError || err instanceof AuthError || err instanceof ApiError) throw err;
      if (isAbortError(err)) throw new CancelledError();
      throw new ConnectionError(this.endpoint, `Connection lost while streaming from LM Studio: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
    }
    if (finalResult) return finalResult;
    if (accumulator.state.error) {
      const e = accumulator.state.error;
      throw new ApiError({
        status: 400,
        type: e.type,
        message: e.message,
        code: e.code,
        param: e.param,
        endpoint: url,
      });
    }
    if (accumulator.state.output.length > 0) {
      return accumulator.finishWithoutEnd(signal?.aborted ?? false);
    }
    throw new ApiError({
      status: 200,
      type: "stream_truncated",
      message: "LM Studio closed the stream before sending a response.",
      endpoint: url,
    });
  }

  async streamChatCompletions(
    options: FallbackChatOptions,
    onSignal?: (signal: StreamSignal) => void,
    signal?: AbortSignal,
  ): Promise<ChatResult> {
    const body: Record<string, unknown> = {
      model: options.model,
      messages: options.messages,
      stream: true,
    };
    if (options.temperature !== undefined) body.temperature = options.temperature;
    if (options.topP !== undefined) body.top_p = options.topP;
    if (options.maxOutputTokens !== undefined) body.max_tokens = options.maxOutputTokens;

    const res = await this.fetchRaw("/v1/chat/completions", {
      method: "POST",
      body,
      signal,
      timeoutMs: this.chatIdleTimeoutMs,
      retry: false,
    });
    const output: OutputItem[] = [];
    let currentMessage = -1;
    let currentReasoning = -1;
    let startedAt = performance.now();
    let firstTokenAt: number | null = null;
    let usage: Record<string, unknown> | null = null;
    let modelInstanceId = options.model;
    const handlers = {
      messageDelta: (content: string) => {
        if (currentMessage === -1) {
          output.push({ type: "message", content: "" });
          currentMessage = output.length - 1;
        }
        const item = output[currentMessage];
        if (item?.type === "message") item.content += content;
        onSignal?.({ kind: "message-delta", content, index: currentMessage });
      },
      reasoningDelta: (content: string) => {
        if (currentReasoning === -1) {
          output.push({ type: "reasoning", content: "" });
          currentReasoning = output.length - 1;
        }
        const item = output[currentReasoning];
        if (item?.type === "reasoning") item.content += content;
        onSignal?.({ kind: "reasoning-delta", content, index: currentReasoning });
      },
      onFirstToken: () => {
        if (firstTokenAt === null) firstTokenAt = performance.now();
      },
    };

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const raw = asRecord(await res.json());
      const choice = asRecord((Array.isArray(raw.choices) ? raw.choices[0] : undefined) ?? {});
      const msg = asRecord(choice.message);
      if (typeof msg.reasoning_content === "string" && msg.reasoning_content) {
        handlers.reasoningDelta(msg.reasoning_content);
      }
      if (typeof msg.content === "string" && msg.content) handlers.messageDelta(msg.content);
      usage = asRecord(raw.usage);
      if (typeof raw.model === "string") modelInstanceId = raw.model;
      const stats = usageToStats(usage, startedAt, firstTokenAt, performance.now());
      return { model_instance_id: modelInstanceId, output, ...(stats ? { stats } : {}) };
    }

    if (!res.body) {
      throw new ApiError({ status: 200, type: "stream_error", message: "Empty stream from /v1/chat/completions", endpoint: `${this.endpoint}/v1/chat/completions` });
    }

    const idleController = new AbortController();
    let idleTimedOut = false;
    let idleTimer: NodeJS.Timeout | undefined;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (this.chatIdleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          idleTimedOut = true;
          idleController.abort();
        }, this.chatIdleTimeoutMs);
      }
    };
    const combinedSignal = signal ? AbortSignal.any([signal, idleController.signal]) : idleController.signal;
    armIdle();
    let sawDone = false;
    try {
      for await (const ev of parseSseStream(res.body, combinedSignal)) {
        armIdle();
        if (!ev.data) continue;
        if (ev.data.trim() === "[DONE]") {
          sawDone = true;
          break;
        }
        let chunk: Record<string, unknown>;
        try {
          chunk = asRecord(JSON.parse(ev.data));
        } catch {
          continue;
        }
        if (typeof chunk.model === "string" && chunk.model) modelInstanceId = chunk.model;
        if (chunk.usage) usage = asRecord(chunk.usage);
        const choice = asRecord((Array.isArray(chunk.choices) ? chunk.choices[0] : undefined) ?? {});
        const delta = asRecord(choice.delta);
        const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : "";
        if (reasoning) {
          handlers.onFirstToken();
          handlers.reasoningDelta(reasoning);
        }
        const content = typeof delta.content === "string" ? delta.content : "";
        if (content) {
          handlers.onFirstToken();
          handlers.messageDelta(content);
        }
      }
    } catch (err) {
      if (idleTimedOut) {
        throw new ConnectionError(this.endpoint, `Generation timed out after ${Math.round(this.chatIdleTimeoutMs / 1000)}s without output.`, { cause: err });
      }
      if (signal?.aborted) throw abortReason(signal);
      if (err instanceof LmTermError) throw err;
      if (isAbortError(err)) throw new CancelledError();
      throw new ConnectionError(this.endpoint, `Connection lost during fallback streaming: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
    }
    if (output.length === 0 && !sawDone) {
      throw new ApiError({ status: 200, type: "stream_truncated", message: "No response received from /v1/chat/completions.", endpoint: `${this.endpoint}/v1/chat/completions` });
    }
    const stats = usageToStats(usage, startedAt, firstTokenAt, performance.now());
    const result: ChatResult = {
      model_instance_id: modelInstanceId,
      output,
      ...(stats ? { stats } : {}),
    };
    onSignal?.({ kind: "done", result });
    return result;
  }
}

function usageToStats(usage: Record<string, unknown> | null, startedAt: number, firstTokenAt: number | null, endedAt: number): ChatStats | undefined {
  if (!usage) {
    if (firstTokenAt === null) return undefined;
    return { time_to_first_token_seconds: Math.max(0, (firstTokenAt - startedAt) / 1000) };
  }
  const stats: ChatStats = {
    input_tokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined,
    total_output_tokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : undefined,
    time_to_first_token_seconds: firstTokenAt !== null ? Math.max(0, (firstTokenAt - startedAt) / 1000) : undefined,
  };
  const details = asRecord(usage.completion_tokens_details);
  if (typeof details.reasoning_tokens === "number") stats.reasoning_output_tokens = details.reasoning_tokens;
  const genTime = Math.max(0.001, (endedAt - (firstTokenAt ?? startedAt)) / 1000);
  if (typeof stats.total_output_tokens === "number" && genTime > 0) {
    stats.tokens_per_second = stats.total_output_tokens / genTime;
  }
  for (const key of Object.keys(stats) as Array<keyof ChatStats>) {
    if (stats[key] === undefined) delete stats[key];
  }
  return Object.keys(stats).length > 0 ? stats : undefined;
}

