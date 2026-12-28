import type { Command } from "commander";
import { buildContext, closeContext, requireLms, type GlobalOptions } from "../context.js";
import { Output } from "../out.js";
import { getLmsServerStatus, startLmsServer, stopLmsServer } from "../../system/lms.js";
import { parseIntOption } from "../args.js";

export function registerServer(program: Command): void {
  const server = program.command("server").description("Manage the LM Studio local server via the official lms CLI and API");

  server
    .command("status")
    .description("Check LM Studio server status (API health + lms CLI)")
    .action(async (_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
      const ctx = buildContext(globals);
      try {
        const health = await ctx.client.health();
        const lms = await getLmsServerStatus(ctx.paths, ctx.config.lmsBinary);
        const lmsBin = (() => {
          try {
            return requireLms(ctx);
          } catch {
            return null;
          }
        })();
        if (globals.json) {
          out.jsonOut({
            ok: health.reachable && health.apiV1 && health.authenticated,
            endpoint: ctx.settings.endpoint,
            api: health,
            lms: { available: lmsBin !== null, binary: lmsBin, ...lms },
          });
          return;
        }
        out.heading("LM Studio server");
        out.labeled("Endpoint", ctx.settings.endpoint);
        out.labeled("API reachable", health.reachable ? "yes" : "no");
        out.labeled("Native API v1", health.apiV1 ? "yes" : "no");
        out.labeled("Authenticated", health.authenticated ? "yes" : "no");
        if (health.latencyMs !== null) out.labeled("Latency", `${Math.round(health.latencyMs)} ms`);
        if (health.modelCount !== null) out.labeled("Models", String(health.modelCount));
        if (health.error) out.labeled("API error", health.error);
        out.labeled("lms CLI", lmsBin ?? "not found");
        if (lmsBin) {
          out.labeled("lms server", lms.running ? `running${lms.port ? ` on port ${lms.port}` : ""}` : "not running / unknown");
        }
      } finally {
        closeContext(ctx);
      }
    });

  server
    .command("start")
    .description("Start the LM Studio local server using the official lms CLI")
    .option("--port <port>", "Port to listen on (1-65535)")
    .action(async (opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
      const ctx = buildContext(globals);
      try {
        const port = parseIntOption(opts.port, "--port", { min: 1, max: 65535 });
        const args = port !== undefined ? ["--port", String(port)] : [];
        const res = await startLmsServer(ctx.paths, ctx.config.lmsBinary, args);
        if (globals.json) {
          out.jsonOut({ ok: true, ...res });
          return;
        }
        out.print(res.stdout.trim() || "LM Studio server started.");
        if (res.stderr.trim()) out.info(res.stderr.trim());
      } finally {
        closeContext(ctx);
      }
    });

  server
    .command("stop")
    .description("Stop the LM Studio local server using the official lms CLI")
    .action(async (_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
      const ctx = buildContext(globals);
      try {
        requireLms(ctx);
        const res = await stopLmsServer(ctx.paths, ctx.config.lmsBinary);
        if (globals.json) {
          out.jsonOut({ ok: true, ...res });
          return;
        }
        out.print(res.stdout.trim() || "LM Studio server stopped.");
        if (res.stderr.trim()) out.info(res.stderr.trim());
      } finally {
        closeContext(ctx);
      }
    });
}
