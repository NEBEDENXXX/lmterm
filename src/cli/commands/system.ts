import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { buildContext, closeContext, requireLms, type AppContext, type GlobalOptions } from "../context.js";
import { Output } from "../out.js";
import { resolvePaths } from "../../config/paths.js";
import { formatBytes } from "../../util/format.js";
import { getLmsServerStatus, listServerLogFiles, readLogTail, followLmsLogs } from "../../system/lms.js";
import { readConfiguredMcpPlugins } from "../../core/mcp.js";
import type { SystemSnapshot } from "../../core/monitor.js";
import { parseIntOption } from "../args.js";
import { LmTermError, UsageError, errorMessage } from "../../api/errors.js";
import { redactSecrets } from "../../util/format.js";

function outFor(globals: GlobalOptions): Output {
  return new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
}

interface Check {
  id: string;
  status: "ok" | "warn" | "fail";
  label: string;
  detail: string;
}

function check(id: string, status: Check["status"], label: string, detail: string): Check {
  return { id, status, label, detail };
}

function fileMode(file: string): string | null {
  try {
    const st = fs.statSync(file);
    return (st.mode & 0o777).toString(8).padStart(3, "0");
  } catch {
    return null;
  }
}

export function registerSystem(program: Command): void {
  program
    .command("doctor")
    .description("Diagnose configuration, API compatibility, permissions, lms CLI and hardware")
    .action(async (_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const checks: Check[] = [];
      const paths = resolvePaths();

      const nodeMajor = Number(process.versions.node.split(".")[0]);
      checks.push(
        check(
          "node",
          nodeMajor >= 26 ? "ok" : "fail",
          "Node.js",
          `${process.versions.node} (${process.platform}/${process.arch})${nodeMajor >= 26 ? "" : " — Node.js 26+ is required"}`,
        ),
      );

      checks.push(
        check(
          "terminal",
          process.stdout.isTTY ? "ok" : "warn",
          "Terminal",
          process.stdout.isTTY
            ? `TTY ${process.stdout.columns ?? "?"}x${process.stdout.rows ?? "?"} · TERM=${process.env.TERM ?? "unset"}`
            : "stdout is not a TTY — the TUI needs an interactive terminal",
        ),
      );

      let ctx: AppContext | null = null;
      try {
        ctx = buildContext(globals);
        checks.push(check("config", "ok", "Configuration", `${ctx.paths.configFile} is valid`));
      } catch (err) {
        checks.push(check("config", "fail", "Configuration", err instanceof Error ? err.message : String(err)));
      }

      const mode = fileMode(paths.credentialsFile);
      if (mode === null) {
        checks.push(check("credentials", "ok", "Credentials", "no stored API token (environment token may be used)"));
      } else if (mode === "600" || mode === "400") {
        checks.push(check("credentials", "ok", "Credentials", `${paths.credentialsFile} (mode ${mode}, contents not displayed)`));
      } else {
        checks.push(check("credentials", "warn", "Credentials", `${paths.credentialsFile} has mode ${mode}; expected 600`));
      }
      if (ctx) {
        const sources: Record<string, string> = {
          "cli-stdin": "--token-stdin",
          env: "environment (LMTERM_API_TOKEN / LM_API_TOKEN)",
          credentials: "credentials file",
          none: "none (works when the server has no auth)",
        };
        checks.push(check("auth", "ok", "Authentication", `token source: ${sources[ctx.settings.tokenSource] ?? ctx.settings.tokenSource}`));
      }

      const dbMode = fileMode(paths.databaseFile);
      if (dbMode === null) {
        checks.push(check("database", "ok", "Database", `${paths.databaseFile} (not created yet)`));
      } else if (dbMode === "600" || dbMode === "400") {
        checks.push(check("database", "ok", "Database", `${paths.databaseFile} (mode ${dbMode}, ${formatBytes(fs.statSync(paths.databaseFile).size)})`));
      } else {
        checks.push(check("database", "warn", "Database", `${paths.databaseFile} has mode ${dbMode}; expected 600`));
      }

      const configDirExists = fs.existsSync(paths.configDir);
      let probe = paths.configDir;
      while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
      try {
        fs.accessSync(probe, fs.constants.W_OK);
        const detail = configDirExists ? `${paths.configDir} is writable` : `${paths.configDir} will be created on first save (${probe} is writable)`;
        checks.push(check("permissions", "ok", "Config directory", detail));
      } catch {
        checks.push(check("permissions", "warn", "Config directory", `${paths.configDir} is not writable (config cannot be saved)`));
      }

      if (ctx) {
        const health = await ctx.client.health();
        if (!health.reachable) {
          checks.push(check("api", "fail", "LM Studio API", health.error ?? `cannot reach ${ctx.settings.endpoint}`));
        } else if (!health.apiV1) {
          checks.push(check("api", "fail", "LM Studio API", `incompatible server at ${ctx.settings.endpoint}: ${health.error ?? "Native REST API v1 not found"}`));
        } else if (!health.authenticated) {
          checks.push(check("api", "fail", "LM Studio API", `authentication required: ${health.error ?? "HTTP 401"}`));
        } else {
          checks.push(check("api", "ok", "LM Studio API", `${ctx.settings.endpoint} · HTTP API v1 · ${health.latencyMs !== null ? `${Math.round(health.latencyMs)} ms` : "ok"}`));
          try {
            const models = await ctx.models.listModels();
            const loaded = models.reduce((n, m) => n + m.loaded_instances.length, 0);
            checks.push(check("models", "ok", "Models", `${models.length} available, ${loaded} loaded instance(s)`));
          } catch (err) {
            checks.push(check("models", "warn", "Models", errorMessage(err)));
          }
        }

        const lmsBin = (() => {
          try {
            return requireLms(ctx);
          } catch {
            return null;
          }
        })();
        if (!lmsBin) {
          checks.push(check("lms", "warn", "lms CLI", "official lms CLI not found — server start/stop, GPU offload ratio and log streaming are unavailable"));
        } else {
          const st = await getLmsServerStatus(ctx.paths, ctx.config.lmsBinary);
          checks.push(check("lms", "ok", "lms CLI", `${lmsBin} · server ${st.running ? `running on port ${st.port ?? "?"}` : "not running / unknown"}`));
        }

        const mcp = readConfiguredMcpPlugins(ctx.paths);
        checks.push(
          check(
            "mcp",
            "ok",
            "MCP",
            mcp.error ? mcp.error : `${mcp.plugins.length} configured server(s) in ${mcp.path}; ${ctx.library.listMcpServers().length} saved ephemeral server(s)`,
          ),
        );
        const logs = listServerLogFiles(ctx.paths);
        checks.push(check("logs", "ok", "Server logs", `${logs.length} log file(s) in ${ctx.paths.lmsServerLogsDir}`));

        const snap = await ctx.monitor.sample();
        checks.push(
          check(
            "hardware",
            snap.memory || snap.gpus.length > 0 ? "ok" : "warn",
            "Hardware",
            [
              snap.memory ? `RAM ${formatBytes(snap.memory.totalBytes)}` : null,
              ...snap.gpus.map((g) => `${g.name}${g.vramTotalBytes ? ` (${formatBytes(g.vramTotalBytes)} VRAM)` : ""}`),
            ]
              .filter(Boolean)
              .join(" · ") || "no memory/GPU information available",
          ),
        );
      }

      const ok = checks.every((c) => c.status !== "fail");
      if (globals.json) {
        out.jsonOut({ ok, checks });
      } else {
        out.heading("lmterm doctor");
        for (const c of checks) {
          const mark = c.status === "ok" ? out.style("✓", "green") : c.status === "warn" ? out.style("!", "yellow") : out.style("✗", "red");
          out.print(`${mark} ${c.label.padEnd(18)} ${c.detail}`);
        }
      }
      if (!ok) process.exitCode = 1;
      if (ctx) closeContext(ctx);
    });

  program
    .command("logs")
    .description("Show, follow or stream LM Studio server logs (secrets are redacted)")
    .option("-n, --lines <n>", "Number of trailing lines to show (default 80)")
    .option("-f, --follow", "Follow the newest server log file")
    .option("--file <path>", "Read a specific log file instead of the newest one")
    .option("--list", "List available server log files")
    .option("--source <source>", "Stream live logs via `lms log stream` (model, server or runtime)")
    .action(async (opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const paths = resolvePaths();
      const controller = new AbortController();
      const onSigint = () => controller.abort();
      process.once("SIGINT", onSigint);
      process.once("SIGTERM", onSigint);
      try {
        if (opts.list) {
          const files = listServerLogFiles(paths);
          if (globals.json) {
            out.jsonOut({ ok: true, directory: paths.lmsServerLogsDir, files });
          } else if (files.length === 0) {
            out.print(`No server log files found in ${paths.lmsServerLogsDir}.`);
          } else {
            out.table(files, [
              { header: "File", value: (f) => f.name },
              { header: "Size", value: (f) => formatBytes(f.size), align: "right" },
              { header: "Modified", value: (f) => new Date(f.modifiedAt).toISOString() },
            ]);
          }
          return;
        }

        if (opts.source) {
          const source = String(opts.source);
          if (!["model", "server", "runtime"].includes(source)) {
            throw new UsageError("--source must be model, server or runtime.");
          }
          const ctx = buildContext(globals);
          try {
            requireLms(ctx);
            await followLmsLogs(
              ctx.paths,
              ctx.config.lmsBinary,
              source,
              (line) => {
                if (globals.json) out.print(JSON.stringify({ source, text: line }));
                else out.print(line);
              },
              controller.signal,
            );
          } finally {
            closeContext(ctx);
          }
          return;
        }

        const lines = parseIntOption(opts.lines, "--lines", { min: 1, max: 100_000 }) ?? 80;
        let file: string | null = listServerLogFiles(paths)[0]?.path ?? null;
        if (opts.file) {
          const resolved = path.resolve(String(opts.file));
          if (!fs.existsSync(resolved)) throw new LmTermError("not_found", `Log file not found: ${resolved}`);
          file = resolved;
        }
        if (!file) {
          throw new LmTermError("not_found", `No server log files found in ${paths.lmsServerLogsDir}. Start LM Studio and enable the local server to produce logs.`);
        }
        if (globals.json) {
          const text = readLogTail(file, lines);
          if (opts.follow) {
            for (const line of text.split("\n")) out.print(JSON.stringify({ file, text: line }));
          } else {
            out.jsonOut({ ok: true, file, lines: text.split("\n") });
            return;
          }
        } else {
          out.print(readLogTail(file, lines));
        }
        if (!opts.follow) return;

        let offset = file && fs.existsSync(file) ? fs.statSync(file).size : 0;
        let pending = "";
        let currentFile = file;
        const emit = (chunk: string) => {
          pending += chunk;
          const parts = pending.split(/\r?\n/);
          pending = parts.pop() ?? "";
          for (const line of parts) {
            const clean = redactSecrets(line);
            if (globals.json) out.print(JSON.stringify({ file: currentFile, text: clean }));
            else out.print(clean);
          }
        };
        while (!controller.signal.aborted) {
          await new Promise((r) => setTimeout(r, 400));
          if (!currentFile || !fs.existsSync(currentFile)) {
            const newest = listServerLogFiles(paths)[0]?.path ?? null;
            if (newest) {
              currentFile = newest;
              offset = 0;
            }
            continue;
          }
          let st: fs.Stats;
          try {
            st = fs.statSync(currentFile);
          } catch {
            continue;
          }
          if (st.size < offset) offset = 0; // File was truncated or rotated.
          if (st.size > offset) {
            const len = st.size - offset;
            const fd = fs.openSync(currentFile, "r");
            try {
              const buf = Buffer.alloc(len);
              fs.readSync(fd, buf, 0, len, offset);
              offset = st.size;
              emit(buf.toString("utf8"));
            } finally {
              fs.closeSync(fd);
            }
          }
        }
      } finally {
        process.removeListener("SIGINT", onSigint);
        process.removeListener("SIGTERM", onSigint);
      }
    });

  program
    .command("monitor")
    .description("Show live CPU, memory, GPU/VRAM usage (system monitor)")
    .option("--interval <ms>", "Sampling interval in milliseconds")
    .option("--count <n>", "Number of samples before exiting (default 1)")
    .option("--watch", "Sample continuously until interrupted")
    .action(async (opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const interval = parseIntOption(opts.interval, "--interval", { min: 250, max: 60_000 }) ?? 2000;
      const count = opts.watch ? 0 : (parseIntOption(opts.count, "--count", { min: 1, max: 1_000_000 }) ?? 1);
      const ctx = buildContext(globals);
      const controller = new AbortController();
      const onSigint = () => controller.abort();
      process.once("SIGINT", onSigint);
      process.once("SIGTERM", onSigint);
      try {
        await ctx.monitor.sample(); // prime CPU counters
        let index = 0;
        while (!controller.signal.aborted) {
          if (index > 0) await sleep(interval, controller.signal);
          if (controller.signal.aborted) break;
          const snap = await ctx.monitor.sample();
          if (globals.json) {
            if (count === 1) out.jsonOut({ ok: true, ...snap });
            else out.print(JSON.stringify(snap));
          } else {
            renderMonitorSnapshot(out, snap, index > 0 && count !== 1);
          }
          index++;
          if (count > 0 && index >= count) break;
        }
      } finally {
        process.removeListener("SIGINT", onSigint);
        process.removeListener("SIGTERM", onSigint);
        closeContext(ctx);
      }
    });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function bar(ratio: number | null, width = 12): string {
  if (ratio === null || !Number.isFinite(ratio)) return "░".repeat(width);
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

export function renderMonitorSnapshot(out: Output, snap: SystemSnapshot, clearScreen = false): void {
  const lines: string[] = [];
  const when = new Date(snap.timestamp).toLocaleTimeString();
  if (clearScreen && process.stdout.isTTY) process.stdout.write("\x1b[H\x1b[2J");
  lines.push(out.style(`LM Terminal monitor · ${when}`, ["bold", "white"]));
  const load = snap.loadAverage ? ` · load ${snap.loadAverage.map((n) => n.toFixed(2)).join(" ")}` : "";
  lines.push(`CPU     ${snap.cpuPercent !== null ? `${snap.cpuPercent.toFixed(1).padStart(5)}%` : "    —"} ${bar(snap.cpuPercent !== null ? snap.cpuPercent / 100 : null, 12)}${load}`);
  if (snap.memory) {
    const used = snap.memory.usedBytes;
    const total = snap.memory.totalBytes;
    lines.push(
      `Memory  ${formatBytes(used).padStart(9)} / ${formatBytes(total).padEnd(9)} ${bar(total > 0 ? used / total : null, 12)} ${total > 0 ? `${((used / total) * 100).toFixed(0)}%` : "—"}`,
    );
  } else {
    lines.push("Memory  —");
  }
  if (snap.gpus.length === 0) lines.push("GPU     none detected");
  snap.gpus.forEach((gpu, i) => {
    lines.push(`GPU ${i}   ${gpu.name}`);
    const util = gpu.utilizationPercent !== null ? `${gpu.utilizationPercent.toFixed(0).padStart(3)}%` : "  —";
    const vram =
      gpu.vramTotalBytes !== null
        ? `${formatBytes(gpu.vramUsedBytes ?? 0)} / ${formatBytes(gpu.vramTotalBytes)} ${bar(gpu.vramUsedBytes !== null ? gpu.vramUsedBytes / gpu.vramTotalBytes : null, 10)}`
        : "VRAM —";
    const temp = gpu.temperatureC !== null ? ` · ${gpu.temperatureC}°C` : "";
    lines.push(`  Util  ${util}   VRAM ${vram}${temp}`);
  });
  lines.push(`Process RSS ${formatBytes(snap.ownRssBytes)}${snap.loadAverage ? ` · uptime load shown above` : ""}`);
  out.print(lines.join("\n"));
}
