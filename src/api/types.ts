export type ModelType = "llm" | "embedding" | "decision";
export type ReasoningMode = "off" | "on" | "low" | "medium" | "high";

export interface QuantizationInfo {
  name: string | null;
  bits_per_weight: number | null;
}

export interface LoadedInstanceConfig {
  context_length: number;
  eval_batch_size?: number;
  parallel?: number;
  flash_attention?: boolean;
  num_experts?: number;
  offload_kv_cache_to_gpu?: boolean;
}

export interface LoadedInstance {
  id: string;
  config: LoadedInstanceConfig;
}

export interface ModelCapabilities {
  vision: boolean;
  trained_for_tool_use: boolean;
  reasoning?: {
    allowed_options: ReasoningMode[];
    default: ReasoningMode;
  };
}

export interface ModelInfo {
  type: ModelType;
  publisher: string;
  key: string;
  display_name: string;
  architecture?: string | null;
  quantization?: QuantizationInfo | null;
  size_bytes: number;
  params_string?: string | null;
  loaded_instances: LoadedInstance[];
  max_context_length: number | null;
  format?: "gguf" | "mlx" | null;
  capabilities?: ModelCapabilities;
  decision_type?: string;
  has_vision_adapter?: boolean;
  description?: string | null;
  variants?: string[];
  selected_variant?: string;
}

export interface ModelsResponse {
  models: ModelInfo[];
}

export interface LoadModelOptions {
  contextLength?: number;
  evalBatchSize?: number;
  flashAttention?: boolean;
  numExperts?: number;
  offloadKvCacheToGpu?: boolean;
  maxParallelPredictions?: number;
  ttlSeconds?: number;
  gpuOffload?: string;
  echoLoadConfig?: boolean;
}

export interface LoadModelResult {
  type: ModelType;
  instance_id: string;
  load_time_seconds: number;
  status: "loaded";
  load_config?: Record<string, unknown>;
}

export interface DownloadJob {
  job_id?: string;
  status: "downloading" | "paused" | "completed" | "failed" | "already_downloaded";
  bytes_per_second?: number;
  estimated_completion?: string;
  completed_at?: string;
  total_size_bytes?: number;
  downloaded_bytes?: number;
  started_at?: string;
  error?: string;
}

export interface PluginIntegration {
  type: "plugin";
  id: string;
  allowed_tools?: string[];
}

export interface EphemeralMcpIntegration {
  type: "ephemeral_mcp";
  server_label: string;
  server_url: string;
  allowed_tools?: string[];
  headers?: Record<string, string>;
}

export type Integration = PluginIntegration | EphemeralMcpIntegration;

export type ChatInputPart =
  | { type: "text"; content: string }
  | { type: "image"; data_url: string };

export interface ProviderInfo {
  type: "plugin" | "ephemeral_mcp";
  plugin_id?: string;
  server_label?: string;
}

export interface ReasoningOutput {
  type: "reasoning";
  content: string;
}

export interface MessageOutput {
  type: "message";
  content: string;
}

export interface ToolCallOutput {
  type: "tool_call";
  tool: string;
  arguments: Record<string, unknown>;
  output?: string;
  provider_info?: ProviderInfo;
  state?: "running" | "done" | "failed";
}

export interface InvalidToolCallOutput {
  type: "invalid_tool_call";
  reason: string;
  metadata?: {
    type?: "invalid_name" | "invalid_arguments";
    tool_name?: string;
    arguments?: Record<string, unknown>;
    provider_info?: ProviderInfo;
  };
}

export type OutputItem = ReasoningOutput | MessageOutput | ToolCallOutput | InvalidToolCallOutput;

export interface ChatStats {
  input_tokens?: number;
  total_output_tokens?: number;
  reasoning_output_tokens?: number;
  tokens_per_second?: number;
  time_to_first_token_seconds?: number;
  model_load_time_seconds?: number;
}

export interface ChatResult {
  model_instance_id: string;
  output: OutputItem[];
  stats?: ChatStats;
  response_id?: string;
}

export interface ChatRequest {
  model: string;
  input: string | ChatInputPart[] | Record<string, unknown>;
  system_prompt?: string;
  integrations?: Integration[];
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  repeat_penalty?: number;
  max_output_tokens?: number;
  reasoning?: ReasoningMode;
  context_length?: number;
  store?: boolean;
  previous_response_id?: string;
}

export interface HealthInfo {
  reachable: boolean;
  apiV1: boolean;
  authenticated: boolean;
  latencyMs: number | null;
  modelCount: number | null;
  error?: string;
}

export interface ChatStreamState {
  modelInstanceId: string;
  output: OutputItem[];
  stats?: ChatStats;
  responseId?: string;
  error?: { type: string; message: string; code?: string; param?: string };
  phase: "idle" | "loading-model" | "processing-prompt" | "generating" | "done";
  modelLoadProgress?: number;
  promptProgress?: number;
  cancelled?: boolean;
}
