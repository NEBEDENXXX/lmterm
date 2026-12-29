#!/usr/bin/env node
import { Command, CommanderError } from "commander";
import { VERSION, APP_TITLE } from "./meta.js";
import { errorToJson, exitCodeForError, type GlobalOptions } from "./cli/context.js";
import { paint } from "./cli/color.js";
import { errorMessage, LmTermError, UsageError, CancelledError } from "./api/errors.js";
import { readSecretFromStdin } from "./cli/stdin.js";
import { registerModels } from "./cli/commands/models.js";
import { registerServer } from "./cli/commands/server.js";
import { registerConfig } from "./cli/commands/config.js";
import { registerSystem } from "./cli/commands/system.js";
import { registerHistory } from "./cli/commands/history.js";
import { registerPresets } from "./cli/commands/presets.js";
import { registerMcp } from "./cli/commands/mcp.js";
import { registerChat } from "./cli/commands/chat.js";

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
    throw err;
  });
}

const program = new Command();

program
  .name("lmterm")
  .description(`${APP_TITLE} — terminal client and CLI for LM Studio`)
  .version(VERSION, "-v, --version", "Print the lmterm version")
  .option("--endpoint <url>", "LM Studio server endpoint (default http://localhost:1234, or LMTERM_ENDPOINT)")
  .option("--json", "Emit machine-readable JSON output on stdout")
  .option("--no-color", "Disable ANSI colors")
  .option("--token-stdin", "Read the LM Studio API token from piped stdin for this invocation only");

program.configureOutput({
  writeOut: (str) => process.stdout.write(str),
  writeErr: (str) => process.stderr.write(str),
});
program.exitOverride();
program.showSuggestionAfterError(true);

registerModels(program);
registerServer(program);
registerConfig(program);
registerSystem(program);
registerHistory(program);
registerPresets(program);
registerMcp(program);
registerChat(program);

program
  .command("tui", { isDefault: true })
  .alias("start")
  .description("Open the LM Terminal full-screen terminal interface (default when run without a command)")
  .action(async (_opts, cmd: Command) => {
    const globals = cmd.optsWithGlobals() as GlobalOptions;
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new UsageError("The TUI needs an interactive terminal. Use `lmterm chat` for one-shot or piped prompts, or `lmterm --help`.");
    }
    // Re-exec with FFI when the CLI was launched without it.
    if (!process.execArgv.includes("--experimental-ffi") && !process.env.LMTERM_FFI_REEXEC) {
      const { spawnSync } = await import("node:child_process");
      const { fileURLToPath } = await import("node:url");
      const res = spawnSync(
        process.execPath,
        ["--experimental-ffi", "--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), ...process.argv.slice(2)],
        { stdio: "inherit", env: { ...process.env, LMTERM_FFI_REEXEC: "1" } },
      );
      if (res.error) throw res.error;
      process.exitCode = res.status ?? 1;
      return;
    }
    const { runTui } = await import("./tui/app.js");
    process.exitCode = await runTui(globals);
  });

program.addHelpText(
  "after",
  [
    "",
    "Examples:",
    "  lmterm                                   open the TUI",
    "  lmterm doctor                            check config, API, lms CLI and permissions",
    "  lmterm models list                       list models known to LM Studio",
    "  lmterm models load <model> --context-length 8192 --gpu max",
    "  lmterm chat -m <model> \"Explain SSE\"    one-shot chat (streams the answer)",
    "  echo \"Summarize this\" | lmterm chat       use piped stdin as the prompt",
    "  lmterm history list                      browse saved sessions",
    "  lmterm presets create fast --temperature 0.2",
    "  lmterm mcp list                          inspect MCP servers",
    "  lmterm monitor --watch                   live CPU/GPU/VRAM monitor",
    "",
    "Global options (before or after the command): --endpoint <url> --json --no-color --token-stdin",
    "Exit codes: 0 success, 1 runtime error, 2 usage error, 130 cancelled.",
  ].join("\n"),
);

program.hook("preAction", async (thisCommand, actionCommand) => {
  // Commander exposes --no-color as color: false; commands read noColor.
  if (thisCommand.opts().color === false) thisCommand.setOptionValue("noColor", true);
  const globals = actionCommand.optsWithGlobals() as GlobalOptions;
  if (globals.tokenStdin && !globals.apiToken) {
    const token = await readSecretFromStdin();
    thisCommand.setOptionValue("apiToken", token);
  }
});

function finalizeError(err: unknown): void {
  const globals = program.opts() as GlobalOptions;
  const rootColor = (program.opts() as { color?: boolean }).color;
  const color = Boolean(process.stdout.isTTY) && !globals.noColor && rootColor !== false && !globals.json && process.env.NO_COLOR === undefined;
  if (globals.json) {
    process.stdout.write(JSON.stringify(errorToJson(err), null, 2) + "\n");
  } else if (err instanceof CancelledError) {
    process.stderr.write(paint("Cancelled.", "yellow", { color }) + "\n");
  } else {
    const label = err instanceof UsageError ? "Usage error" : "Error";
    process.stderr.write(paint(`${label}: ${errorMessage(err)}`, "red", { color }) + "\n");
    if (err instanceof LmTermError && err.code === "connection_error") {
      process.stderr.write("Is LM Studio running with the local server enabled? Try `lmterm server status` or `lmterm doctor`.\n");
    }
  }
  process.exitCode = exitCodeForError(err);
}

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (err) {
    if (err instanceof CommanderError) {
      // Help and version exit cleanly; other Commander errors are usage errors.
      process.exitCode = err.exitCode === 0 ? 0 : 2;
      return;
    }
    finalizeError(err);
  }
}

await main();
