import type {
  ChatResult,
  ChatStats,
  ChatStreamState,
  MessageOutput,
  OutputItem,
  ProviderInfo,
  ReasoningOutput,
  ToolCallOutput,
} from "./types.js";

export interface InvalidToolCall {
  type: "invalid_tool_call";
  reason: string;
  metadata?: {
    type?: "invalid_name" | "invalid_arguments";
    tool_name?: string;
    arguments?: Record<string, unknown>;
    provider_info?: ProviderInfo;
  };
}

export type StreamSignal =
  | { kind: "phase"; phase: ChatStreamState["phase"]; progress?: number; detail?: string }
  | { kind: "reasoning-delta"; content: string; index: number }
  | { kind: "message-delta"; content: string; index: number }
  | { kind: "tool-start"; item: ToolCallOutput; index: number }
  | { kind: "tool-update"; item: ToolCallOutput; index: number }
  | { kind: "invalid-tool"; item: InvalidToolCall; index: number }
  | { kind: "error"; error: NonNullable<ChatStreamState["error"]> }
  | { kind: "done"; result: ChatResult };

export function createStreamState(): ChatStreamState {
  return { modelInstanceId: "", output: [], phase: "idle" };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function findRunningTool(output: OutputItem[], tool: string, provider?: ProviderInfo): ToolCallOutput | undefined {
  for (let i = output.length - 1; i >= 0; i--) {
    const item = output[i];
    if (item?.type !== "tool_call" || item.state === "done" || item.state === "failed") continue;
    if (item.tool !== tool) continue;
    if (provider?.type && item.provider_info?.type && provider.type !== item.provider_info.type) continue;
    if (provider?.plugin_id && item.provider_info?.plugin_id && provider.plugin_id !== item.provider_info.plugin_id) continue;
    if (provider?.server_label && item.provider_info?.server_label && provider.server_label !== item.provider_info.server_label) continue;
    return item;
  }
  for (let i = output.length - 1; i >= 0; i--) {
    const item = output[i];
    if (item?.type === "tool_call" && item.tool === tool && item.state !== "done" && item.state !== "failed") return item;
  }
  return undefined;
}

function normalizeProviderInfo(value: unknown): ProviderInfo | undefined {
  const rec = asRecord(value);
  if (rec.type !== "plugin" && rec.type !== "ephemeral_mcp") return undefined;
  const info: ProviderInfo = { type: rec.type };
  if (typeof rec.plugin_id === "string") info.plugin_id = rec.plugin_id;
  if (typeof rec.server_label === "string") info.server_label = rec.server_label;
  return info;
}

export class ChatStreamAccumulator {
  readonly state: ChatStreamState = createStreamState();

  apply(eventName: string, data: unknown): StreamSignal[] {
    const rec = asRecord(data);
    const type = typeof rec.type === "string" ? rec.type : eventName;
    const signals: StreamSignal[] = [];

    switch (type) {
      case "chat.start": {
        if (typeof rec.model_instance_id === "string") this.state.modelInstanceId = rec.model_instance_id;
        this.state.phase = "processing-prompt";
        signals.push({ kind: "phase", phase: this.state.phase, detail: "Request accepted" });
        break;
      }
      case "model_load.start": {
        if (typeof rec.model_instance_id === "string") this.state.modelInstanceId = rec.model_instance_id;
        this.state.phase = "loading-model";
        this.state.modelLoadProgress = 0;
        signals.push({ kind: "phase", phase: this.state.phase, progress: 0, detail: "Loading model" });
        break;
      }
      case "model_load.progress": {
        const progress = typeof rec.progress === "number" ? rec.progress : 0;
        this.state.phase = "loading-model";
        this.state.modelLoadProgress = progress;
        signals.push({ kind: "phase", phase: this.state.phase, progress, detail: "Loading model" });
        break;
      }
      case "model_load.end": {
        this.state.modelLoadProgress = 1;
        this.state.phase = "processing-prompt";
        signals.push({ kind: "phase", phase: this.state.phase, progress: 1, detail: "Model loaded" });
        break;
      }
      case "prompt_processing.start": {
        this.state.phase = "processing-prompt";
        this.state.promptProgress = 0;
        signals.push({ kind: "phase", phase: this.state.phase, progress: 0, detail: "Processing prompt" });
        break;
      }
      case "prompt_processing.progress": {
        const progress = typeof rec.progress === "number" ? rec.progress : 0;
        this.state.promptProgress = progress;
        signals.push({ kind: "phase", phase: "processing-prompt", progress, detail: "Processing prompt" });
        break;
      }
      case "prompt_processing.end": {
        this.state.promptProgress = 1;
        this.state.phase = "generating";
        signals.push({ kind: "phase", phase: this.state.phase, detail: "Generating" });
        break;
      }
      case "reasoning.start": {
        const item: ReasoningOutput = { type: "reasoning", content: "" };
        this.state.output.push(item);
        this.state.phase = "generating";
        const index = this.state.output.length - 1;
        signals.push({ kind: "phase", phase: this.state.phase, detail: "Reasoning" });
        signals.push({ kind: "reasoning-delta", content: "", index });
        break;
      }
      case "reasoning.delta": {
        let index = -1;
        for (let i = this.state.output.length - 1; i >= 0; i--) {
          if (this.state.output[i]?.type === "reasoning") {
            index = i;
            break;
          }
        }
        if (index === -1) {
          this.state.output.push({ type: "reasoning", content: "" });
          index = this.state.output.length - 1;
        }
        const item = this.state.output[index] as ReasoningOutput;
        const content = typeof rec.content === "string" ? rec.content : "";
        item.content += content;
        this.state.phase = "generating";
        signals.push({ kind: "reasoning-delta", content, index });
        break;
      }
      case "reasoning.end": {
        break;
      }
      case "message.start": {
        const item: MessageOutput = { type: "message", content: "" };
        this.state.output.push(item);
        this.state.phase = "generating";
        const index = this.state.output.length - 1;
        signals.push({ kind: "message-delta", content: "", index });
        break;
      }
      case "message.delta": {
        let index = -1;
        for (let i = this.state.output.length - 1; i >= 0; i--) {
          if (this.state.output[i]?.type === "message") {
            index = i;
            break;
          }
        }
        if (index === -1) {
          this.state.output.push({ type: "message", content: "" });
          index = this.state.output.length - 1;
        }
        const item = this.state.output[index] as MessageOutput;
        const content = typeof rec.content === "string" ? rec.content : "";
        item.content += content;
        this.state.phase = "generating";
        signals.push({ kind: "message-delta", content, index });
        break;
      }
      case "message.end": {
        break;
      }
      case "tool_call.start": {
        const item: ToolCallOutput = {
          type: "tool_call",
          tool: typeof rec.tool === "string" ? rec.tool : "unknown",
          arguments: {},
          state: "running",
        };
        const provider = normalizeProviderInfo(rec.provider_info);
        if (provider) item.provider_info = provider;
        this.state.output.push(item);
        const index = this.state.output.length - 1;
        this.state.phase = "generating";
        signals.push({ kind: "tool-start", item, index });
        break;
      }
      case "tool_call.arguments": {
        const tool = typeof rec.tool === "string" ? rec.tool : "unknown";
        const provider = normalizeProviderInfo(rec.provider_info);
        const item = findRunningTool(this.state.output, tool, provider);
        if (!item) break;
        item.arguments = asRecord(rec.arguments);
        if (provider && !item.provider_info) item.provider_info = provider;
        const index = this.state.output.indexOf(item);
        signals.push({ kind: "tool-update", item, index });
        break;
      }
      case "tool_call.success": {
        const tool = typeof rec.tool === "string" ? rec.tool : "unknown";
        const provider = normalizeProviderInfo(rec.provider_info);
        let item = findRunningTool(this.state.output, tool, provider);
        if (!item) {
          item = { type: "tool_call", tool, arguments: {}, state: "running" };
          if (provider) item.provider_info = provider;
          this.state.output.push(item);
        }
        item.arguments = asRecord(rec.arguments);
        item.output = typeof rec.output === "string" ? rec.output : JSON.stringify(rec.output ?? "");
        item.state = "done";
        if (provider) item.provider_info = provider;
        const index = this.state.output.indexOf(item);
        signals.push({ kind: "tool-update", item, index });
        break;
      }
      case "tool_call.failure": {
        const metadata = asRecord(rec.metadata);
        const toolName =
          (typeof metadata.tool_name === "string" && metadata.tool_name) ||
          (typeof rec.tool === "string" ? rec.tool : "unknown");
        const item: InvalidToolCall = {
          type: "invalid_tool_call",
          reason: typeof rec.reason === "string" ? rec.reason : "Tool call failed",
          metadata: {
            type: metadata.type === "invalid_name" || metadata.type === "invalid_arguments" ? metadata.type : undefined,
            tool_name: toolName,
            arguments: asRecord(metadata.arguments),
            provider_info: normalizeProviderInfo(metadata.provider_info),
          },
        };
        this.state.output.push(item);
        const index = this.state.output.length - 1;
        signals.push({ kind: "invalid-tool", item, index });
        break;
      }
      case "error": {
        const errRec = asRecord(rec.error);
        const error = {
          type: typeof errRec.type === "string" ? errRec.type : "unknown",
          message: typeof errRec.message === "string" ? errRec.message : "Streaming error",
          ...(typeof errRec.code === "string" ? { code: errRec.code } : {}),
          ...(typeof errRec.param === "string" ? { param: errRec.param } : {}),
        };
        this.state.error = error;
        signals.push({ kind: "error", error });
        break;
      }
      case "chat.end": {
        const result = parseChatResult(rec.result);
        this.reconcile(result);
        this.state.phase = "done";
        signals.push({ kind: "done", result });
        break;
      }
      default:
        break;
    }
    return signals;
  }

  reconcile(result: ChatResult): void {
    this.state.modelInstanceId = result.model_instance_id || this.state.modelInstanceId;
    this.state.output = result.output;
    this.state.stats = result.stats;
    if (result.response_id) this.state.responseId = result.response_id;
    this.state.phase = "done";
  }

  finishWithoutEnd(cancelled = false): ChatResult {
    this.state.cancelled = cancelled;
    return {
      model_instance_id: this.state.modelInstanceId,
      output: this.state.output,
      ...(this.state.stats ? { stats: this.state.stats } : {}),
      ...(this.state.responseId ? { response_id: this.state.responseId } : {}),
    };
  }
}

export function parseOutputItem(raw: unknown): OutputItem | null {
  const rec = asRecord(raw);
  switch (rec.type) {
    case "message":
      return { type: "message", content: typeof rec.content === "string" ? rec.content : "" };
    case "reasoning":
      return { type: "reasoning", content: typeof rec.content === "string" ? rec.content : "" };
    case "tool_call": {
      const item: ToolCallOutput = {
        type: "tool_call",
        tool: typeof rec.tool === "string" ? rec.tool : "unknown",
        arguments: asRecord(rec.arguments),
        state: "done",
      };
      if (typeof rec.output === "string") item.output = rec.output;
      const provider = normalizeProviderInfo(rec.provider_info);
      if (provider) item.provider_info = provider;
      return item;
    }
    case "invalid_tool_call": {
      const metadata = asRecord(rec.metadata);
      return {
        type: "invalid_tool_call",
        reason: typeof rec.reason === "string" ? rec.reason : "Invalid tool call",
        metadata: {
          type: metadata.type === "invalid_name" || metadata.type === "invalid_arguments" ? metadata.type : undefined,
          tool_name: typeof metadata.tool_name === "string" ? metadata.tool_name : undefined,
          arguments: asRecord(metadata.arguments),
          provider_info: normalizeProviderInfo(metadata.provider_info),
        },
      };
    }
    default:
      return null;
  }
}

export function parseChatStats(raw: unknown): ChatStats | undefined {
  const rec = asRecord(raw);
  const stats: ChatStats = {};
  for (const key of [
    "input_tokens",
    "total_output_tokens",
    "reasoning_output_tokens",
    "tokens_per_second",
    "time_to_first_token_seconds",
    "model_load_time_seconds",
  ] as const) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) stats[key] = v;
  }
  return Object.keys(stats).length > 0 ? stats : undefined;
}

export function parseChatResult(raw: unknown): ChatResult {
  const rec = asRecord(raw);
  const output: OutputItem[] = [];
  if (Array.isArray(rec.output)) {
    for (const rawItem of rec.output) {
      const item = parseOutputItem(rawItem);
      if (item) output.push(item);
    }
  }
  const result: ChatResult = {
    model_instance_id: typeof rec.model_instance_id === "string" ? rec.model_instance_id : "",
    output,
  };
  const stats = parseChatStats(rec.stats);
  if (stats) result.stats = stats;
  if (typeof rec.response_id === "string") result.response_id = rec.response_id;
  return result;
}

export function outputText(output: OutputItem[], type: "message" | "reasoning" = "message"): string {
  return output
    .filter((item): item is MessageOutput | ReasoningOutput => item.type === type)
    .map((item) => item.content)
    .join("");
}
