import { ApiError, CancelledError, UsageError } from "../api/errors.js";
import type { LmStudioClient, FallbackMessage } from "../api/client.js";
import type { StreamSignal } from "../api/stream-state.js";
import type { ChatRequest, ChatResult, ChatStats, Integration, ModelInfo, OutputItem, ReasoningMode } from "../api/types.js";
import type { GenerationParams } from "../config/config.js";
import type { Library, AttachmentRef, Message, Session } from "./library.js";
import { resolveSessionIntegrations } from "./mcp.js";
import { resolveModel } from "./models.js";
import { combineSystemPrompt, skillSystemPrompt } from "./skills.js";

export type DraftPhase = "preparing" | "loading-model" | "processing-prompt" | "generating" | "fallback" | "done" | "cancelled" | "error";

export interface ChatDraft {
  sessionId: string;
  model: string;
  modelInstanceId?: string;
  content: string;
  reasoning: string;
  output: OutputItem[];
  phase: DraftPhase;
  progress?: number;
  detail?: string;
  stats?: ChatStats;
  responseId?: string;
  error?: string;
  startedAt: number;
  fallback?: boolean;
  reasoningStartedAt?: number;
  reasoningMs?: number;
}

export interface ChatCallbacks {
  onUserMessage?: (message: Message) => void;
  onDraft?: (draft: ChatDraft) => void;
  onNotice?: (message: string) => void;
  onComplete?: (assistant: Message, session: Session, user: Message, fallback: boolean) => void;
  onCancelled?: (assistant: Message | null, draft: ChatDraft) => void;
}

export interface SendOptions {
  sessionId: string;
  input: string;
  branchFromMessageId?: number;
  callbacks?: ChatCallbacks;
  signal?: AbortSignal;
  attachmentText?: string;
  attachmentRefs?: AttachmentRef[];
  imageDataUrls?: string[];
}

export interface SendOutcome {
  user: Message;
  assistant: Message;
  session: Session;
  result: ChatResult;
  fallback: boolean;
}

interface ActiveGeneration {
  sessionId: string;
  controller: AbortController;
}

function combinedOutputText(output: OutputItem[]): string {
  return output
    .filter((item): item is Extract<OutputItem, { type: "message" }> => item.type === "message")
    .map((item) => item.content)
    .join("");
}

function combinedReasoningText(output: OutputItem[]): string {
  return output
    .filter((item): item is Extract<OutputItem, { type: "reasoning" }> => item.type === "reasoning")
    .map((item) => item.content)
    .join("");
}

function cloneOutput(items: OutputItem[]): OutputItem[] {
  return items.map((item) => {
    if (item.type === "tool_call") return { ...item, arguments: { ...item.arguments } };
    if (item.type === "invalid_tool_call") return { ...item, metadata: item.metadata ? { ...item.metadata } : undefined };
    return { ...item };
  });
}

export function titleFromPrompt(prompt: string): string {
  const cleaned = prompt.replace(/\s+/g, " ").trim();
  if (!cleaned) return "New chat";
  const max = 48;
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

export function setSessionModel(library: Library, sessionId: string, model: string): Session {
  const session = library.requireSession(sessionId);
  if (session.model === model) return session;
  const hasMessages = library.listMessages(sessionId).length > 0;
  return library.updateSession(sessionId, {
    model,
    ...(hasMessages ? { contextDirty: true, responseId: null } : {}),
  });
}

export function setSessionSystemPrompt(library: Library, sessionId: string, systemPrompt: string): Session {
  const session = library.requireSession(sessionId);
  if (session.systemPrompt === systemPrompt) return session;
  const hasMessages = library.listMessages(sessionId).length > 0;
  return library.updateSession(sessionId, {
    systemPrompt,
    ...(hasMessages ? { contextDirty: true, responseId: null } : {}),
  });
}

export function setSessionGeneration(library: Library, sessionId: string, generation: GenerationParams): Session {
  return library.updateSession(sessionId, { generation });
}

export function buildFallbackMessages(
  session: Session,
  messages: Message[],
  options: { systemPrompt?: string; imageDataUrls?: string[] } = {},
): FallbackMessage[] {
  const out: FallbackMessage[] = [];
  const system = options.systemPrompt ?? session.systemPrompt;
  if (system.trim()) out.push({ role: "system", content: system });
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  for (const m of messages) {
    if (m.role === "user") {
      if (m === lastUser && options.imageDataUrls && options.imageDataUrls.length > 0) {
        out.push({
          role: "user",
          content: [
            { type: "text", text: m.content },
            ...options.imageDataUrls.map((url) => ({ type: "image_url" as const, image_url: { url } })),
          ],
        });
      } else {
        out.push({ role: "user", content: m.content });
      }
    } else {
      const content = m.content || combinedOutputText(m.output ?? []);
      if (content.trim()) out.push({ role: "assistant", content });
    }
  }
  return out;
}

export class ChatEngine {
  private active: ActiveGeneration | null = null;

  constructor(
    readonly client: LmStudioClient,
    readonly library: Library,
    private readonly onNoticeGlobal?: (message: string) => void,
  ) {}

  get isGenerating(): boolean {
    return this.active !== null;
  }

  get activeSessionId(): string | null {
    return this.active?.sessionId ?? null;
  }

  cancel(): boolean {
    if (!this.active) return false;
    this.active.controller.abort(new CancelledError("Generation cancelled"));
    return true;
  }

  async chooseDefaultModel(): Promise<ModelInfo> {
    const { models } = await this.client.listModels();
    const loadedLlm = models.find((m) => m.type === "llm" && m.loaded_instances.length > 0);
    if (loadedLlm) return loadedLlm;
    const firstLlm = models.find((m) => m.type === "llm");
    if (firstLlm) return firstLlm;
    throw new UsageError("LM Studio has no chat (LLM) models available. Download a model first, for example: lmterm models download <catalog-id>.");
  }

  private applySignalToDraft(draft: ChatDraft, signal: StreamSignal): void {
    switch (signal.kind) {
      case "phase": {
        if (signal.phase === "idle" || signal.phase === "done") break;
        draft.phase = signal.phase === "loading-model" || signal.phase === "processing-prompt" || signal.phase === "generating" ? signal.phase : draft.phase;
        draft.progress = signal.progress;
        draft.detail = signal.detail;
        break;
      }
      case "reasoning-delta": {
        draft.phase = "generating";
        if (draft.reasoningStartedAt === undefined) draft.reasoningStartedAt = Date.now();
        const existing = draft.output[signal.index];
        if (!existing || existing.type !== "reasoning") {
          draft.output[signal.index] = { type: "reasoning", content: signal.content };
        } else if (signal.content) {
          existing.content += signal.content;
        }
        draft.reasoning = combinedReasoningText(draft.output);
        draft.content = combinedOutputText(draft.output);
        break;
      }
      case "message-delta": {
        draft.phase = "generating";
        if (draft.reasoningStartedAt !== undefined && draft.reasoningMs === undefined) {
          draft.reasoningMs = Math.max(0, Date.now() - draft.reasoningStartedAt);
        }
        const existing = draft.output[signal.index];
        if (!existing || existing.type !== "message") {
          draft.output[signal.index] = { type: "message", content: signal.content };
        } else if (signal.content) {
          existing.content += signal.content;
        }
        draft.content = combinedOutputText(draft.output);
        break;
      }
      case "tool-start":
      case "tool-update": {
        draft.phase = "generating";
        draft.output[signal.index] = { ...signal.item, arguments: { ...signal.item.arguments } };
        draft.content = combinedOutputText(draft.output);
        break;
      }
      case "invalid-tool": {
        draft.phase = "generating";
        draft.output[signal.index] = { ...signal.item, metadata: signal.item.metadata ? { ...signal.item.metadata } : undefined };
        break;
      }
      case "error": {
        draft.error = signal.error.message;
        break;
      }
      case "done": {
        draft.phase = "done";
        if (draft.reasoningStartedAt !== undefined && draft.reasoningMs === undefined) {
          draft.reasoningMs = Math.max(0, Date.now() - draft.reasoningStartedAt);
        }
        draft.modelInstanceId = signal.result.model_instance_id || draft.modelInstanceId;
        draft.output = cloneOutput(signal.result.output);
        draft.content = combinedOutputText(draft.output);
        draft.reasoning = combinedReasoningText(draft.output);
        if (signal.result.stats) draft.stats = signal.result.stats;
        if (signal.result.response_id) draft.responseId = signal.result.response_id;
        draft.progress = undefined;
        draft.detail = undefined;
        break;
      }
    }
  }

  private buildNativeRequest(
    session: Session,
    model: ModelInfo,
    input: string,
    integrations: Integration[],
    notices: string[],
    systemPrompt = session.systemPrompt,
    imageDataUrls: string[] = [],
  ): ChatRequest {
    const g = session.generation;
    const inputValue: ChatRequest["input"] = imageDataUrls.length > 0
      ? [{ type: "text" as const, content: input }, ...imageDataUrls.map((data_url) => ({ type: "image" as const, data_url }))]
      : input;
    const req: ChatRequest = { model: model.key, input: inputValue, stream: true, store: true };
    if (systemPrompt.trim()) req.system_prompt = systemPrompt;
    if (integrations.length > 0) req.integrations = integrations;
    if (session.responseId && !session.contextDirty) req.previous_response_id = session.responseId;
    if (g.temperature !== undefined) req.temperature = g.temperature;
    if (g.topP !== undefined) req.top_p = g.topP;
    if (g.topK !== undefined) req.top_k = g.topK;
    if (g.minP !== undefined) req.min_p = g.minP;
    if (g.repeatPenalty !== undefined) req.repeat_penalty = g.repeatPenalty;
    if (g.maxOutputTokens !== undefined) req.max_output_tokens = g.maxOutputTokens;
    if (g.contextLength !== undefined) {
      let ctx = g.contextLength;
      if (model.max_context_length && ctx > model.max_context_length) {
        notices.push(`Context length ${ctx} exceeds ${model.display_name}'s maximum of ${model.max_context_length}; using ${model.max_context_length}.`);
        ctx = model.max_context_length;
      }
      req.context_length = ctx;
    }
    if (g.reasoning !== undefined) {
      const allowed: ReasoningMode[] | undefined = model.capabilities?.reasoning?.allowed_options;
      if (allowed && allowed.includes(g.reasoning)) {
        req.reasoning = g.reasoning;
      } else {
        notices.push(`Reasoning mode "${g.reasoning}" is not supported by ${model.display_name}; the model default will be used.`);
      }
    }
    return req;
  }

  private fallbackParams(session: Session): { temperature?: number; topP?: number; maxOutputTokens?: number } {
    const out: { temperature?: number; topP?: number; maxOutputTokens?: number } = {};
    if (session.generation.temperature !== undefined) out.temperature = session.generation.temperature;
    if (session.generation.topP !== undefined) out.topP = session.generation.topP;
    if (session.generation.maxOutputTokens !== undefined) out.maxOutputTokens = session.generation.maxOutputTokens;
    return out;
  }

  private async runFallback(
    session: Session,
    model: ModelInfo,
    draft: ChatDraft,
    callbacks: ChatCallbacks | undefined,
    signal: AbortSignal,
    reason: string | null,
    extra: { systemPrompt?: string; imageDataUrls?: string[] } = {},
  ): Promise<ChatResult> {
    if (reason) {
      callbacks?.onNotice?.(reason);
      this.onNoticeGlobal?.(reason);
    }
    draft.phase = "fallback";
    draft.detail = "Using conversation transcript";
    draft.output = [];
    draft.content = "";
    draft.reasoning = "";
    draft.error = undefined;
    draft.reasoningStartedAt = undefined;
    draft.reasoningMs = undefined;
    callbacks?.onDraft?.({ ...draft, output: cloneOutput(draft.output) });
    const messages = this.library.listMessages(session.id);
    const fallbackMessages = buildFallbackMessages(session, messages, extra);
    const result = await this.client.streamChatCompletions(
      {
        model: model.key,
        messages: fallbackMessages,
        ...this.fallbackParams(session),
      },
      (sig) => {
        this.applySignalToDraft(draft, sig);
        if (draft.phase === "fallback") draft.phase = "generating";
        callbacks?.onDraft?.({ ...draft, output: cloneOutput(draft.output) });
      },
      signal,
    );
    const normalized: ChatResult = { ...result, model_instance_id: result.model_instance_id || model.key };
    draft.modelInstanceId = normalized.model_instance_id;
    draft.output = cloneOutput(normalized.output);
    draft.content = combinedOutputText(draft.output);
    draft.reasoning = combinedReasoningText(draft.output);
    draft.stats = normalized.stats;
    draft.phase = "done";
    draft.fallback = true;
    draft.detail = undefined;
    callbacks?.onDraft?.({ ...draft, output: cloneOutput(draft.output) });
    return normalized;
  }

  private shouldFallbackFromNative(session: Session, err: unknown, draft: ChatDraft): boolean {
    if (draft.content || draft.reasoning || draft.output.length > 0) return false;
    if (err instanceof CancelledError) return false;
    if (!(err instanceof ApiError)) return false;
    if (!session.responseId) return false;
    const text = `${err.type} ${err.message} ${err.code ?? ""}`.toLowerCase();
    const mentionsResponse = /previous_response|response_id|response id|resp_|conversation/.test(text);
    const invalidStatus = [400, 404, 409, 410, 422].includes(err.status);
    const invalidType = ["invalid_request", "not_found", "invalid_response", "response_not_found"].includes(err.type);
    return (invalidStatus || invalidType) && mentionsResponse;
  }

  async send(options: SendOptions): Promise<SendOutcome> {
    if (this.active) throw new UsageError("A generation is already running. Cancel it before sending another message.");
    const text = options.input.trim();
    if (!text) throw new UsageError("Message cannot be empty.");
    const callbacks = options.callbacks;

    let session = this.library.requireSession(options.sessionId);
    const models = await this.client.listModels(options.signal);
    let model: ModelInfo;
    if (session.model) {
      try {
        model = resolveModel(models.models, session.model);
      } catch {
        throw new UsageError(`The model configured for this session ("${session.model}") is no longer available. Pick another model.`);
      }
    } else {
      model = await this.chooseDefaultModel();
      session = this.library.updateSession(session.id, { model: model.key });
    }
    if (model.type !== "llm") throw new UsageError(`Model "${model.key}" is not a chat (LLM) model.`);

    let integrations: Integration[] = [];
    const notices: string[] = [];
    if (session.integrations.length > 0) {
      const resolved = resolveSessionIntegrations(this.library, session.integrations);
      integrations = resolved.integrations;
      notices.push(...resolved.warnings);
    }
    for (const n of notices) {
      callbacks?.onNotice?.(n);
      this.onNoticeGlobal?.(n);
    }

    if (options.branchFromMessageId !== undefined) {
      this.library.deleteMessagesFrom(session.id, options.branchFromMessageId);
      session = this.library.requireSession(session.id);
      const ctx = this.library.deriveContextState(session.id);
      session = this.library.setSessionContext(session.id, ctx);
    }

    if (session.title === "New chat" || !session.title.trim()) {
      session = this.library.updateSession(session.id, { title: titleFromPrompt(text) });
    }

    const userText = options.attachmentText?.trim() ? `${text}\n\n${options.attachmentText.trim()}` : text;
    const imageDataUrls = options.imageDataUrls ?? [];
    const effectiveSystemPrompt = combineSystemPrompt(session.systemPrompt, skillSystemPrompt(this.library, session));

    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(options.signal?.reason ?? new CancelledError("Generation cancelled"));
    if (options.signal) {
      if (options.signal.aborted) abortFromCaller();
      else options.signal.addEventListener("abort", abortFromCaller, { once: true });
    }
    this.active = { sessionId: session.id, controller };

    const draft: ChatDraft = {
      sessionId: session.id,
      model: model.key,
      content: "",
      reasoning: "",
      output: [],
      phase: "preparing",
      startedAt: Date.now(),
    };

    let user: Message | null = null;
    let fallbackUsed = false;
    try {
      user = this.library.addMessage(session.id, {
        role: "user",
        content: userText,
        ...(options.attachmentRefs && options.attachmentRefs.length > 0 ? { meta: { attachments: options.attachmentRefs } } : {}),
      });
      callbacks?.onUserMessage?.(user);
      callbacks?.onDraft?.({ ...draft, output: [] });
      session = this.library.requireSession(session.id);

      let result: ChatResult;
      const useFallbackInitially = session.contextDirty || (!session.responseId && this.library.listMessages(session.id).filter((m) => m.role === "assistant").length > 0);
      if (useFallbackInitially) {
        fallbackUsed = true;
        result = await this.runFallback(
          session,
          model,
          draft,
          callbacks,
          controller.signal,
          "Continuing from saved history via the OpenAI-compatible transcript endpoint (stateful chain unavailable).",
          { systemPrompt: effectiveSystemPrompt, imageDataUrls },
        );
      } else {
        notices.length = 0; // MCP warnings were already surfaced above.
        const request = this.buildNativeRequest(session, model, userText, integrations, notices, effectiveSystemPrompt, imageDataUrls);
        for (const n of notices) {
          if (n.startsWith("Context length") || n.startsWith("Reasoning mode")) {
            callbacks?.onNotice?.(n);
            this.onNoticeGlobal?.(n);
          }
        }
        try {
          result = await this.client.streamNativeChat(
            request,
            (sig) => {
              this.applySignalToDraft(draft, sig);
              callbacks?.onDraft?.({ ...draft, output: cloneOutput(draft.output) });
            },
            controller.signal,
          );
        } catch (err) {
          if (this.shouldFallbackFromNative(session, err, draft)) {
            fallbackUsed = true;
            result = await this.runFallback(
              session,
              model,
              draft,
              callbacks,
              controller.signal,
              "The saved stateful response_id was not accepted by LM Studio; retrying with the full conversation transcript.",
              { systemPrompt: effectiveSystemPrompt, imageDataUrls },
            );
          } else {
            throw err;
          }
        }
      }
      const output = cloneOutput(result.output);
      const content = combinedOutputText(output);
      const reasoning = combinedReasoningText(output);
      const meta: Message["meta"] = {
        model: model.key,
        modelInstanceId: result.model_instance_id,
        ...(result.stats ? { stats: result.stats } : {}),
        ...(fallbackUsed ? { fallback: true } : {}),
        ...(!fallbackUsed && result.response_id ? { responseId: result.response_id } : {}),
        ...(draft.reasoningMs !== undefined ? { reasoningMs: draft.reasoningMs } : {}),
      };
      const assistant = this.library.addMessage(session.id, {
        role: "assistant",
        content,
        reasoning,
        output,
        meta,
      });
      const ctx = this.library.deriveContextState(session.id);
      session = this.library.setSessionContext(session.id, ctx);
      draft.phase = "done";
      draft.fallback = fallbackUsed;
      callbacks?.onDraft?.({ ...draft, output: cloneOutput(output) });
      callbacks?.onComplete?.(assistant, session, user, fallbackUsed);
      return { user, assistant, session, result, fallback: fallbackUsed };
    } catch (err) {
      if (err instanceof CancelledError || (controller.signal.aborted && !(err instanceof ApiError))) {
        const output = cloneOutput(draft.output);
        const content = combinedOutputText(output);
        const reasoning = combinedReasoningText(output);
        let assistant: Message | null = null;
        if (content || reasoning || output.length > 0) {
          assistant = this.library.addMessage(session.id, {
            role: "assistant",
            content,
            reasoning,
            output,
            meta: { model: model.key, modelInstanceId: draft.modelInstanceId, cancelled: true, ...(fallbackUsed ? { fallback: true } : {}) },
          });
        }
        const ctx = assistant ? this.library.deriveContextState(session.id) : { responseId: null, contextDirty: true };
        session = this.library.setSessionContext(session.id, ctx);
        draft.phase = "cancelled";
        draft.detail = "Cancelled";
        callbacks?.onDraft?.({ ...draft, output: cloneOutput(draft.output) });
        callbacks?.onCancelled?.(assistant, draft);
        throw new CancelledError("Generation cancelled");
      }
      const message = err instanceof Error ? err.message : String(err);
      draft.phase = "error";
      draft.error = message;
      const output = cloneOutput(draft.output);
      const content = combinedOutputText(output);
      const reasoning = combinedReasoningText(output);
      this.library.addMessage(session.id, {
        role: "assistant",
        content,
        reasoning,
        output,
        meta: { model: model.key, modelInstanceId: draft.modelInstanceId, error: message, ...(fallbackUsed ? { fallback: true } : {}) },
      });
      this.library.setSessionContext(session.id, this.library.deriveContextState(session.id));
      callbacks?.onDraft?.({ ...draft, output: cloneOutput(output) });
      throw err;
    } finally {
      if (this.active?.controller === controller) this.active = null;
      if (options.signal) options.signal.removeEventListener("abort", abortFromCaller);
    }
  }
}
