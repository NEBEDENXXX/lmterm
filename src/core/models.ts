import { UsageError, NotFoundError, ConfigError } from "../api/errors.js";
import type { LmStudioClient } from "../api/client.js";
import type { DownloadJob, LoadModelOptions, LoadModelResult, ModelInfo, ModelsResponse } from "../api/types.js";
import type { Library } from "./library.js";
import type { AppPaths } from "../config/paths.js";
import { findLmsBinary, requireLmsBinary, runLms } from "../system/lms.js";

export interface LoadCapabilities {
  llamaLoadOptions: boolean;
  numExperts: boolean;
  gpuOffloadViaLms: boolean;
}

export function looksLikeMoE(model: ModelInfo): boolean {
  if (model.loaded_instances.some((i) => typeof i.config.num_experts === "number")) return true;
  const params = model.params_string ?? "";
  if (/\d+(?:\.\d+)?B-A\d+(?:\.\d+)?B/i.test(params)) return true;
  if (/moe(?:$|[-_])/i.test(model.architecture ?? "")) return true;
  return false;
}

export function loadCapabilities(model: ModelInfo, lmsAvailable: boolean): LoadCapabilities {
  const isLlm = model.type !== "embedding";
  // LM Studio's llama.cpp-specific load options do not apply to MLX or embedding models.
  const llamaLoadOptions = isLlm && model.format !== "mlx";
  return {
    llamaLoadOptions,
    numExperts: llamaLoadOptions && looksLikeMoE(model),
    gpuOffloadViaLms: isLlm && lmsAvailable,
  };
}

export function modelLoaded(model: ModelInfo): boolean {
  return model.loaded_instances.length > 0;
}

export function resolveModel(models: ModelInfo[], identifier: string): ModelInfo {
  const needle = identifier.trim();
  if (!needle) throw new UsageError("Model identifier is required.");
  const lower = needle.toLowerCase();

  const exact = models.find((m) => m.key === needle || m.key.toLowerCase() === lower);
  if (exact) return exact;

  const instanceMatches = models.filter((m) => m.loaded_instances.some((i) => i.id === needle));
  if (instanceMatches.length === 1) return instanceMatches[0]!;

  const displayMatches = models.filter((m) => m.display_name.toLowerCase() === lower);
  if (displayMatches.length === 1) return displayMatches[0]!;

  const substring = models.filter(
    (m) =>
      m.key.toLowerCase().includes(lower) ||
      `${m.publisher}/${m.key}`.toLowerCase().includes(lower) ||
      m.display_name.toLowerCase().includes(lower),
  );
  if (substring.length === 1) return substring[0]!;
  if (substring.length > 1) {
    const unique = Array.from(new Set(substring.map((m) => m.key)));
    if (unique.length === 1) return substring[0]!;
    throw new UsageError(`Model "${identifier}" is ambiguous. Matches: ${unique.slice(0, 8).join(", ")}`);
  }
  throw new NotFoundError(`Model "${identifier}" was not found in LM Studio's model list.`);
}

export interface LoadOutcome extends LoadModelResult {
  via: "api" | "lms-cli";
}

export class ModelManager {
  constructor(
    readonly client: LmStudioClient,
    readonly library: Library | null,
    readonly paths: AppPaths,
    readonly lmsBinaryConfig: string | null = null,
  ) {}

  private async fetchModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const res: ModelsResponse = await this.client.listModels(signal);
    return res.models;
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    return this.fetchModels(signal);
  }

  async listLoaded(signal?: AbortSignal): Promise<Array<{ model: ModelInfo; instanceId: string; config: ModelInfo["loaded_instances"][number]["config"] }>> {
    const models = await this.fetchModels(signal);
    const out: Array<{ model: ModelInfo; instanceId: string; config: ModelInfo["loaded_instances"][number]["config"] }> = [];
    for (const model of models) {
      for (const inst of model.loaded_instances) {
        out.push({ model, instanceId: inst.id, config: inst.config });
      }
    }
    return out;
  }

  capabilities(model: ModelInfo): LoadCapabilities {
    return loadCapabilities(model, Boolean(findLmsBinary(this.paths, this.lmsBinaryConfig)));
  }

  validateLoadOptions(model: ModelInfo, options: LoadModelOptions): void {
    const cap = this.capabilities(model);
    const llamaSpecific = [options.evalBatchSize, options.flashAttention, options.numExperts, options.offloadKvCacheToGpu].some((v) => v !== undefined);
    if (model.type === "embedding" && llamaSpecific) {
      throw new UsageError("eval_batch_size, flash_attention, num_experts and offload_kv_cache_to_gpu are not supported for embedding models.");
    }
    if (model.format === "mlx" && llamaSpecific) {
      throw new UsageError("This model uses the MLX format; llama.cpp-specific load options are not supported.");
    }
    if (options.numExperts !== undefined && !cap.numExperts) {
      throw new UsageError(`num_experts is only available for Mixture-of-Experts models; "${model.key}" does not report an MoE configuration.`);
    }
    if (options.gpuOffload !== undefined) {
      if (!cap.gpuOffloadViaLms) {
        throw new UsageError("GPU offload ratio is only available for LLM models and requires the official lms CLI.");
      }
      if (!/^(off|max|(?:0(?:\.\d+)?|1(?:\.0+)?))$/i.test(options.gpuOffload)) {
        throw new UsageError('GPU offload must be "off", "max", or a number between 0 and 1 (for example 0.5).');
      }
      if (llamaSpecific || options.echoLoadConfig) {
        throw new UsageError("GPU offload uses the lms CLI and cannot be combined with REST-only load options in one command.");
      }
    }
    if (options.contextLength !== undefined) {
      if (!Number.isInteger(options.contextLength) || options.contextLength < 1) throw new UsageError("context_length must be a positive integer.");
      if (model.max_context_length && options.contextLength > model.max_context_length) {
        throw new UsageError(`context_length ${options.contextLength} exceeds this model's maximum of ${model.max_context_length}.`);
      }
    }
    if (options.evalBatchSize !== undefined && (!Number.isInteger(options.evalBatchSize) || options.evalBatchSize < 1)) {
      throw new UsageError("eval_batch_size must be a positive integer.");
    }
    if (options.numExperts !== undefined && (!Number.isInteger(options.numExperts) || options.numExperts < 1)) {
      throw new UsageError("num_experts must be a positive integer.");
    }
    if (options.maxParallelPredictions !== undefined && (!Number.isInteger(options.maxParallelPredictions) || options.maxParallelPredictions < 1)) {
      throw new UsageError("parallel must be a positive integer.");
    }
    if (options.ttlSeconds !== undefined && (!Number.isInteger(options.ttlSeconds) || options.ttlSeconds < 1)) {
      throw new UsageError("ttl must be a positive integer.");
    }
  }

  async load(identifier: string, options: LoadModelOptions = {}, signal?: AbortSignal): Promise<LoadOutcome> {
    const models = await this.fetchModels(signal);
    const model = resolveModel(models, identifier);
    if (options.gpuOffload !== undefined) requireLmsBinary(this.paths, this.lmsBinaryConfig);
    this.validateLoadOptions(model, options);
    if (options.gpuOffload !== undefined) {
      return this.loadViaLms(model, options, signal);
    }
    const started = performance.now();
    const result = await this.client.loadModel(model.key, { ...options, echoLoadConfig: options.echoLoadConfig ?? true }, signal);
    return {
      ...result,
      load_time_seconds: typeof result.load_time_seconds === "number" ? result.load_time_seconds : (performance.now() - started) / 1000,
      via: "api",
    };
  }

  private async loadViaLms(model: ModelInfo, options: LoadModelOptions, signal?: AbortSignal): Promise<LoadOutcome> {
    const bin = requireLmsBinary(this.paths, this.lmsBinaryConfig);
    const args = ["load", model.key, "--gpu", options.gpuOffload!, "--yes"];
    if (options.contextLength !== undefined) args.push("--context-length", String(options.contextLength));
    if (options.maxParallelPredictions !== undefined) args.push("--parallel", String(options.maxParallelPredictions));
    if (options.ttlSeconds !== undefined) args.push("--ttl", String(options.ttlSeconds));
    if (signal?.aborted) throw new ConfigError("Load cancelled.");
    const started = performance.now();
    await runLms(bin, args, { timeoutMs: 0 });
    const elapsed = (performance.now() - started) / 1000;
    const after = await this.fetchModels();
    const refreshed = after.find((m) => m.key === model.key) ?? model;
    const inst = refreshed.loaded_instances[0];
    return {
      type: refreshed.type,
      instance_id: inst?.id ?? refreshed.key,
      load_time_seconds: elapsed,
      status: "loaded",
      ...(inst ? { load_config: { ...inst.config } } : {}),
      via: "lms-cli",
    };
  }

  async unload(identifier: string, signal?: AbortSignal): Promise<{ instanceId: string; modelKey: string }> {
    const models = await this.fetchModels(signal);
    const loaded = models.flatMap((model) => model.loaded_instances.map((inst) => ({ model, inst })));
    if (loaded.length === 0) throw new NotFoundError("No models are currently loaded.");
    let target = loaded.find((entry) => entry.inst.id === identifier);
    if (!target) {
      const model = resolveModel(models, identifier);
      const forModel = loaded.filter((entry) => entry.model.key === model.key);
      if (forModel.length === 0) throw new NotFoundError(`Model "${model.key}" is not loaded.`);
      if (forModel.length > 1) {
        throw new UsageError(`Model "${model.key}" has multiple loaded instances: ${forModel.map((e) => e.inst.id).join(", ")}. Pass a specific instance id.`);
      }
      target = forModel[0];
    }
    if (!target) throw new NotFoundError(`Loaded model instance not found: ${identifier}`);
    await this.client.unloadModel(target.inst.id, signal);
    return { instanceId: target.inst.id, modelKey: target.model.key };
  }

  async download(
    identifier: string,
    options: { quantization?: string; signal?: AbortSignal; onUpdate?: (status: DownloadJob) => void; pollIntervalMs?: number } = {},
  ): Promise<DownloadJob> {
    const startedAt = Date.now();
    let job = await this.client.downloadModel(identifier, options.quantization, options.signal);
    options.onUpdate?.(job);
    if (job.status === "already_downloaded" || job.status === "completed") {
      if (job.job_id) {
        this.library?.upsertDownload({
          jobId: job.job_id,
          model: identifier,
          quantization: options.quantization ?? null,
          status: job.status,
          totalBytes: job.total_size_bytes ?? null,
          downloadedBytes: job.downloaded_bytes ?? job.total_size_bytes ?? null,
          bytesPerSecond: job.bytes_per_second ?? null,
          error: null,
          startedAt,
          updatedAt: Date.now(),
        });
      }
      return job;
    }
    if (!job.job_id) throw new ConfigError("LM Studio did not return a download job id.");
    const jobId = job.job_id;
    let lastSpeed: number | null = job.bytes_per_second ?? null;
    const record = (s: DownloadJob) => {
      if (s.bytes_per_second !== undefined) lastSpeed = s.bytes_per_second;
      this.library?.upsertDownload({
        jobId,
        model: identifier,
        quantization: options.quantization ?? null,
        status: s.status,
        totalBytes: s.total_size_bytes ?? null,
        downloadedBytes: s.downloaded_bytes ?? null,
        bytesPerSecond: lastSpeed,
        error: s.status === "failed" ? "Download failed" : null,
        startedAt,
        updatedAt: Date.now(),
      });
    };
    record(job);
    job = await this.client.waitForDownload(
      jobId,
      (status) => {
        record(status);
        options.onUpdate?.(status);
      },
      { signal: options.signal, intervalMs: options.pollIntervalMs ?? 1000 },
    );
    return job;
  }
}
