import type { Command } from "commander";
import { buildContext, closeContext, exitCodeForError, type GlobalOptions } from "../context.js";
import { Output } from "../out.js";
import { UsageError, errorMessage } from "../../api/errors.js";
import { formatBytes, formatDuration, formatRate, formatRelativeTime, truncateMiddle } from "../../util/format.js";
import type { DownloadJob, ModelInfo } from "../../api/types.js";
import { resolveModel } from "../../core/models.js";
import { parseBoolOption, parseIntOption } from "../args.js";

function modelRows(models: ModelInfo[]): ModelInfo[] {
  return [...models].sort((a, b) => {
    const al = a.loaded_instances.length > 0 ? 0 : 1;
    const bl = b.loaded_instances.length > 0 ? 0 : 1;
    if (al !== bl) return al - bl;
    return a.display_name.localeCompare(b.display_name);
  });
}

function modelView(m: ModelInfo): Record<string, unknown> {
  return {
    key: m.key,
    displayName: m.display_name,
    type: m.type,
    publisher: m.publisher,
    architecture: m.architecture ?? null,
    format: m.format ?? null,
    quantization: m.quantization ?? null,
    sizeBytes: m.size_bytes,
    params: m.params_string ?? null,
    maxContextLength: m.max_context_length ?? null,
    loadedInstances: m.loaded_instances,
    capabilities: m.capabilities ?? null,
    path: `${m.publisher}/${m.key}`,
  };
}

export function registerModels(program: Command): void {
  const models = program.command("models").description("Inspect, load, unload and download LM Studio models");

  models
    .command("list")
    .description("List models known to LM Studio")
    .option("--loaded", "Show only loaded models")
    .option("--type <type>", "Filter by model type (llm, embedding, decision)")
    .action(async (opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
      const ctx = buildContext(globals);
      try {
        const all = await ctx.models.listModels();
        let list = all;
        if (opts.loaded) list = list.filter((m) => m.loaded_instances.length > 0);
        if (opts.type) list = list.filter((m) => m.type === String(opts.type).toLowerCase());
        if (globals.json) {
          out.jsonOut({ ok: true, models: list.map(modelView) });
          return;
        }
        if (list.length === 0) {
          out.print(opts.loaded ? "No models are currently loaded." : "No models found.");
          return;
        }
        out.table(modelRows(list), [
          {
            header: "Model",
            value: (m) => truncateMiddle(m.display_name, 34),
          },
          { header: "Key", value: (m) => truncateMiddle(m.key, 40) },
          { header: "Type", value: (m) => m.type },
          { header: "Quant", value: (m) => m.quantization?.name ?? "—" },
          { header: "Size", value: (m) => formatBytes(m.size_bytes), align: "right" },
          { header: "Context", value: (m) => (m.max_context_length ? String(m.max_context_length) : "—"), align: "right" },
          {
            header: "Loaded",
            value: (m) => (m.loaded_instances.length === 0 ? "—" : m.loaded_instances.map((i) => i.id).join(",")),
          },
        ]);
      } finally {
        closeContext(ctx);
      }
    });

  models
    .command("loaded")
    .description("List currently loaded model instances")
    .action(async (_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
      const ctx = buildContext(globals);
      try {
        const loaded = await ctx.models.listLoaded();
        if (globals.json) {
          out.jsonOut({
            ok: true,
            loaded: loaded.map((e) => ({ model: modelView(e.model), instanceId: e.instanceId, config: e.config })),
          });
          return;
        }
        if (loaded.length === 0) {
          out.print("No models are currently loaded.");
          return;
        }
        out.table(loaded, [
          { header: "Instance", value: (e) => truncateMiddle(e.instanceId, 40) },
          { header: "Model", value: (e) => truncateMiddle(e.model.display_name, 36) },
          { header: "Context", value: (e) => String(e.config.context_length ?? "—"), align: "right" },
          { header: "FlashAttn", value: (e) => (e.config.flash_attention === undefined ? "—" : e.config.flash_attention ? "on" : "off") },
          { header: "KV→GPU", value: (e) => (e.config.offload_kv_cache_to_gpu === undefined ? "—" : e.config.offload_kv_cache_to_gpu ? "on" : "off") },
          { header: "Experts", value: (e) => (e.config.num_experts !== undefined ? String(e.config.num_experts) : "—") },
        ]);
      } finally {
        closeContext(ctx);
      }
    });

  models
    .command("info <model>")
    .description("Show full metadata for a model")
    .action(async (identifier: string, _opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
      const ctx = buildContext(globals);
      try {
        const all = await ctx.models.listModels();
        const model = resolveModel(all, identifier);
        if (globals.json) {
          out.jsonOut({ ok: true, model: modelView(model) });
          return;
        }
        out.heading(model.display_name);
        out.labeled("Key", model.key);
        out.labeled("Publisher", model.publisher);
        out.labeled("Type", model.type);
        out.labeled("Architecture", model.architecture ?? "—");
        out.labeled("Format", model.format ?? "—");
        out.labeled("Quantization", model.quantization ? `${model.quantization.name ?? "—"}${model.quantization.bits_per_weight !== null ? ` (${model.quantization.bits_per_weight} bpw)` : ""}` : "—");
        out.labeled("Size", formatBytes(model.size_bytes));
        out.labeled("Parameters", model.params_string ?? "—");
        out.labeled("Max context", model.max_context_length ? `${model.max_context_length} tokens` : "—");
        out.labeled("Capabilities", `vision=${model.capabilities?.vision ?? false} tools=${model.capabilities?.trained_for_tool_use ?? false}${model.capabilities?.reasoning ? ` reasoning=${model.capabilities.reasoning.allowed_options.join("/")} (default ${model.capabilities.reasoning.default})` : ""}`);
        const cap = ctx.models.capabilities(model);
        out.labeled("Load options", `REST advanced=${cap.llamaLoadOptions ? "yes" : "no"} num_experts=${cap.numExperts ? "yes" : "no"} gpu_offload(lms)=${cap.gpuOffloadViaLms ? "yes" : "no"}`);
        if (model.loaded_instances.length === 0) {
          out.labeled("Loaded", "no");
        } else {
          for (const inst of model.loaded_instances) {
            out.labeled("Loaded", `${inst.id} — ${JSON.stringify(inst.config)}`);
          }
        }
      } finally {
        closeContext(ctx);
      }
    });

  models
    .command("load <model>")
    .description("Load a model (REST API; --gpu uses the official lms CLI for GPU offload ratio)")
    .option("--context-length <n>", "Context length in tokens")
    .option("--eval-batch-size <n>", "Evaluation batch size (llama.cpp models)")
    .option("--flash-attention <on|off>", "Enable or disable Flash Attention (llama.cpp models)")
    .option("--kv-cache-gpu <on|off>", "Offload KV cache to GPU (llama.cpp models)")
    .option("--num-experts <n>", "Experts per token for Mixture-of-Experts models (llama.cpp models)")
    .option("--parallel <n>", "Maximum concurrent predictions")
    .option("--ttl <seconds>", "Auto-unload the model after this many seconds idle")
    .option("--gpu <ratio|max|off>", "GPU offload via official lms CLI (0..1, max, off)")
    .option("--no-echo-config", "Do not ask LM Studio to echo the applied load config")
    .action(async (identifier: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
      const ctx = buildContext(globals);
      try {
        const gpuOffload = opts.gpu !== undefined ? String(opts.gpu) : undefined;
        const result = await ctx.models.load(identifier, {
          contextLength: parseIntOption(opts.contextLength, "--context-length", { min: 1 }),
          evalBatchSize: parseIntOption(opts.evalBatchSize, "--eval-batch-size", { min: 1 }),
          flashAttention: parseBoolOption(opts.flashAttention, "--flash-attention"),
          numExperts: parseIntOption(opts.numExperts, "--num-experts", { min: 1 }),
          offloadKvCacheToGpu: parseBoolOption(opts.kvCacheGpu, "--kv-cache-gpu"),
          maxParallelPredictions: parseIntOption(opts.parallel, "--parallel", { min: 1 }),
          ttlSeconds: parseIntOption(opts.ttl, "--ttl", { min: 1 }),
          gpuOffload,
          echoLoadConfig: gpuOffload !== undefined ? undefined : opts.echoConfig !== false,
        });
        if (globals.json) {
          out.jsonOut({ ok: true, ...result });
          return;
        }
        out.heading(`Loaded ${identifier}`);
        out.labeled("Instance", result.instance_id);
        out.labeled("Load time", formatDuration(result.load_time_seconds));
        out.labeled("Via", result.via === "lms-cli" ? "official lms CLI (GPU offload)" : "REST API");
        if (result.load_config) out.labeled("Config", JSON.stringify(result.load_config));
      } finally {
        closeContext(ctx);
      }
    });

  models
    .command("unload [model]")
    .description("Unload a loaded model instance or model")
    .option("--all", "Unload every loaded instance")
    .action(async (identifier: string | undefined, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
      const ctx = buildContext(globals);
      try {
        if (opts.all) {
          const loaded = await ctx.models.listLoaded();
          const results: Array<{ instanceId: string; modelKey: string }> = [];
          for (const entry of loaded) {
            results.push(await ctx.models.unload(entry.instanceId));
          }
          if (globals.json) {
            out.jsonOut({ ok: true, unloaded: results });
            return;
          }
          if (results.length === 0) out.print("No models are currently loaded.");
          for (const r of results) out.print(`Unloaded ${r.modelKey} (${r.instanceId})`);
          return;
        }
        if (!identifier) throw new UsageError("Pass a model or instance id, or --all.");
        const result = await ctx.models.unload(identifier);
        if (globals.json) {
          out.jsonOut({ ok: true, ...result });
          return;
        }
        out.print(`Unloaded ${result.modelKey} (${result.instanceId})`);
      } finally {
        closeContext(ctx);
      }
    });

  models
    .command("download <model>")
    .description("Download a model by catalog id or Hugging Face URL")
    .option("--quantization <q>", "Quantization to download (Hugging Face URLs only)")
    .option("--no-wait", "Return immediately after the job is created")
    .action(async (identifier: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
      const ctx = buildContext(globals);
      try {
        const wait = opts.wait !== false;
        if (!wait) {
          const job = await ctx.client.downloadModel(identifier, opts.quantization);
          if (globals.json) {
            out.jsonOut({ ok: true, wait: false, ...job });
            return;
          }
          if (job.status === "already_downloaded") out.print(`Model is already downloaded: ${identifier}`);
          else out.print(`Started download job ${job.job_id ?? "(no job id)"} for ${identifier}`);
          return;
        }
        let lastPrint = 0;
        let lastStatus = "";
        const job: DownloadJob = await ctx.models.download(identifier, {
          quantization: opts.quantization,
          onUpdate: (status) => {
            if (globals.json) return;
            const now = Date.now();
            if (status.status === lastStatus && now - lastPrint < 500) return;
            lastPrint = now;
            lastStatus = status.status;
            if (status.status === "already_downloaded") {
              out.print(`Model is already downloaded: ${identifier}`);
              return;
            }
            const progress =
              status.total_size_bytes && status.downloaded_bytes !== undefined
                ? `${formatBytes(status.downloaded_bytes)} / ${formatBytes(status.total_size_bytes)} (${((status.downloaded_bytes / status.total_size_bytes) * 100).toFixed(1)}%)`
                : status.downloaded_bytes !== undefined
                  ? formatBytes(status.downloaded_bytes)
                  : "";
            const line = `[${status.status}] ${identifier}${progress ? ` ${progress}` : ""}${status.bytes_per_second ? ` @ ${formatRate(status.bytes_per_second)}` : ""}`;
            if (process.stdout.isTTY) process.stdout.write("\r\x1b[2K" + line);
            else out.print(line);
            if (jobLineEnds(status.status)) process.stdout.write("\n");
          },
        });
        if (globals.json) {
          out.jsonOut({ ok: job.status !== "failed", ...job });
          return;
        }
        if (job.status === "failed") {
          throw new Error(job.error ? `Download failed: ${job.error}` : "Download failed.");
        }
        if (process.stdout.isTTY && lastStatus !== "") process.stdout.write("\n");
        out.print(job.status === "already_downloaded" ? `Model is already downloaded: ${identifier}` : `Download completed: ${identifier}`);
      } finally {
        closeContext(ctx);
      }
    });

  models
    .command("status [job]")
    .description("Show download job status from LM Studio and recent jobs")
    .action(async (jobId: string | undefined, _opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
      const ctx = buildContext(globals);
      try {
        if (jobId) {
          const status = await ctx.client.getDownloadStatus(jobId);
          ctx.library.upsertDownload({
            jobId,
            model: "unknown",
            quantization: null,
            status: status.status,
            totalBytes: status.total_size_bytes ?? null,
            downloadedBytes: status.downloaded_bytes ?? null,
            bytesPerSecond: status.bytes_per_second ?? null,
            error: status.status === "failed" ? (status.error ?? "Download failed") : null,
            startedAt: Date.now(),
            updatedAt: Date.now(),
          });
          if (globals.json) {
            out.jsonOut({ ok: true, job: status });
            return;
          }
          out.labeled("Job", jobId);
          out.labeled("Status", status.status);
          out.labeled("Downloaded", status.downloaded_bytes !== undefined ? formatBytes(status.downloaded_bytes) : "—");
          out.labeled("Total", status.total_size_bytes !== undefined ? formatBytes(status.total_size_bytes) : "—");
          out.labeled("Rate", formatRate(status.bytes_per_second));
          if (status.estimated_completion) out.labeled("ETA", status.estimated_completion);
          if (status.error) out.labeled("Error", status.error);
          return;
        }
        const jobs = ctx.library.listDownloads(30);
        if (globals.json) {
          out.jsonOut({ ok: true, jobs });
          return;
        }
        if (jobs.length === 0) {
          out.print("No recent download jobs.");
          return;
        }
        out.table(jobs, [
          { header: "Job", value: (j) => truncateMiddle(j.jobId, 16) },
          { header: "Model", value: (j) => truncateMiddle(j.model, 38) },
          { header: "Quant", value: (j) => j.quantization ?? "—" },
          { header: "Status", value: (j) => j.status },
          {
            header: "Progress",
            value: (j) =>
              j.totalBytes && j.downloadedBytes !== null ? `${((j.downloadedBytes / j.totalBytes) * 100).toFixed(1)}%` : j.downloadedBytes !== null ? formatBytes(j.downloadedBytes) : "—",
            align: "right",
          },
          { header: "Rate", value: (j) => formatRate(j.bytesPerSecond), align: "right" },
          { header: "Updated", value: (j) => formatRelativeTime(j.updatedAt) },
        ]);
      } finally {
        closeContext(ctx);
      }
    });
}

function jobLineEnds(status: string): boolean {
  return status === "completed" || status === "failed" || status === "already_downloaded";
}

export { exitCodeForError, errorMessage };
