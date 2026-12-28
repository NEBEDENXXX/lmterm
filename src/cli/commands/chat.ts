import { createInterface } from "node:readline/promises";
import path from "node:path";
import type { Command } from "commander";
import { buildContext, closeContext, resolveSessionRef, type AppContext, type GlobalOptions } from "../context.js";
import { Output } from "../out.js";
import {
  CancelledError,
  LmTermError,
  UsageError,
  errorMessage,
} from "../../api/errors.js";
import { outputText } from "../../api/stream-state.js";
import type { ChatResult, OutputItem } from "../../api/types.js";
import type { ChatDraft, SendOutcome } from "../../core/chat-engine.js";
import { setSessionGeneration, setSessionModel, setSessionSystemPrompt } from "../../core/chat-engine.js";
import type { GenerationParams } from "../../config/config.js";
import { applyPresetToSession } from "../../core/presets.js";
import { createSessionWithDefaults } from "../../core/session.js";
import { sessionToMarkdown, writeSessionMarkdown } from "../../core/export.js";
import { providerLabel, type Message, type Session } from "../../core/library.js";
import { addGenerationOptions, generationFromCli, type GenerationCliOptions } from "../args.js";
import { readPromptFromStdin } from "../stdin.js";

interface ChatCliOptions extends GenerationCliOptions {
  session?: string;
  model?: string;
  preset?: string;
  system?: string;
  title?: string;
  json?: boolean;
  quiet?: boolean;
  noColor?: boolean;
  showReasoning?: boolean;
}

function outFor(globals: GlobalOptions): Output {
  return new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
}

function statsLine(result: ChatResult): string | null {
  const s = result.stats;
  if (!s) return null;
  const bits: string[] = [];
  if (s.input_tokens !== undefined) bits.push(`in ${s.input_tokens}`);
  if (s.total_output_tokens !== undefined) bits.push(`out ${s.total_output_tokens}`);
  if (s.reasoning_output_tokens !== undefined) bits.push(`reasoning ${s.reasoning_output_tokens}`);
  if (s.tokens_per_second !== undefined) bits.push(`${s.tokens_per_second.toFixed(1)} tok/s`);
  if (s.time_to_first_token_seconds !== undefined) bits.push(`TTFT ${s.time_to_first_token_seconds.toFixed(2)}s`);
  return bits.length ? bits.join(" · ") : null;
}

interface TurnUiOptions {
  json: boolean;
  quiet: boolean;
  color: boolean;
}

class TurnPrinter {
  contentLen = 0;
  reasoningLen = 0;
  printedTools = new Set<string>();
  toolCount = 0;
  wroteContent = false;

  constructor(private readonly ui: TurnUiOptions) {}

  private err(text: string): void {
    if (this.ui.json || this.ui.quiet) return;
    if (!process.stderr.isTTY) return;
    process.stderr.write(text);
  }

  private printToolItems(output: OutputItem[]): void {
    if (this.ui.json || this.ui.quiet || !process.stderr.isTTY) return;
    output.forEach((item, index) => {
      if (item.type === "tool_call") {
        const state = item.state ?? "done";
        const key = `${index}:${item.tool}:${state}:${JSON.stringify(item.arguments)}:${item.output ?? ""}`;
        if (this.printedTools.has(key)) return;
        this.printedTools.add(key);
        this.toolCount++;
        const provider = providerLabel(item.provider_info);
        if (state === "done") {
          const args = JSON.stringify(item.arguments);
          this.err(`\n${this.ui.color ? "\x1b[2m" : ""}⚙ ${item.tool} (${provider}) ${args.length > 160 ? args.slice(0, 160) + "…" : args}${this.ui.color ? "\x1b[22m" : ""}\n`);
          if (item.output !== undefined) {
            const out = item.output.length > 600 ? item.output.slice(0, 600) + "…" : item.output;
            this.err(`${this.ui.color ? "\x1b[2m" : ""}  ↳ ${out.replace(/\n/g, " ⏎ ")}${this.ui.color ? "\x1b[22m" : ""}\n`);
          }
        } else {
          this.err(`\n${this.ui.color ? "\x1b[2m" : ""}⚙ calling ${item.tool} (${provider})…${this.ui.color ? "\x1b[22m" : ""}\n`);
        }
      } else if (item.type === "invalid_tool_call") {
        const key = `invalid:${index}:${item.reason}`;
        if (this.printedTools.has(key)) return;
        this.printedTools.add(key);
        this.toolCount++;
        if (!this.ui.quiet) process.stderr.write(`Invalid tool call${item.metadata?.tool_name ? ` ${item.metadata.tool_name}` : ""}: ${item.reason}\n`);
      }
    });
  }

  onNotice(message: string): void {
    if (this.ui.json || this.ui.quiet) return;
    process.stderr.write(`! ${message}\n`);
  }

  onDraft(draft: ChatDraft): void {
    if (this.ui.json) return;
    if (!this.ui.quiet) this.printToolItems(draft.output);
    if (draft.reasoning.length < this.reasoningLen) this.reasoningLen = 0;
    if (draft.reasoning.length > this.reasoningLen && process.stderr.isTTY) {
      const delta = draft.reasoning.slice(this.reasoningLen);
      this.reasoningLen = draft.reasoning.length;
      if (!this.ui.quiet) {
        if (this.reasoningLen === delta.length) this.err(this.ui.color ? "\x1b[2mThinking: " : "Thinking: ");
        this.err(this.ui.color ? `\x1b[2m${delta}\x1b[22m` : delta);
      }
    }
    if (draft.content.length < this.contentLen) this.contentLen = 0;
    if (draft.content.length > this.contentLen) {
      const delta = draft.content.slice(this.contentLen);
      this.contentLen = draft.content.length;
      if (delta) {
        process.stdout.write(delta);
        this.wroteContent = true;
      }
    }
  }

  finish(quiet: boolean): void {
    if (this.ui.json) return;
    if (this.wroteContent) {
      process.stdout.write("\n");
      this.wroteContent = false;
    }
    if (this.reasoningLen > 0 && process.stderr.isTTY && !this.ui.quiet && !quiet) process.stderr.write("\n");
  }
}

function toolCallsOf(output: OutputItem[]): OutputItem[] {
  return output.filter((o) => o.type === "tool_call" || o.type === "invalid_tool_call");
}

type TurnResult =
  | { outcome: SendOutcome; assistant: Message; cancelled: false }
  | { outcome: null; assistant: null; cancelled: true };

async function runOneTurn(
  ctx: AppContext,
  session: Session,
  input: string,
  ui: TurnUiOptions,
  signal: AbortSignal,
): Promise<TurnResult> {
  const printer = new TurnPrinter(ui);
  try {
    const outcome = await ctx.chat.send({
      sessionId: session.id,
      input,
      signal,
      callbacks: {
        onNotice: (n) => printer.onNotice(n),
        onDraft: (d) => printer.onDraft(d),
      },
    });
    if (!ui.json) {
      printer.finish(ui.quiet);
      if (outcome.fallback && !ui.quiet) process.stderr.write("! Used the OpenAI-compatible transcript fallback to continue this conversation.\n");
      const sl = statsLine(outcome.result);
      if (sl && !ui.quiet && process.stderr.isTTY) process.stderr.write(`· ${sl}\n`);
    }
    return { outcome, assistant: outcome.assistant, cancelled: false };
  } catch (err) {
    if (err instanceof CancelledError) {
      if (!ui.json) {
        printer.finish(ui.quiet);
        if (!ui.quiet) process.stderr.write("Generation cancelled. Partial output was kept in the session.\n");
      }
      return { outcome: null, assistant: null, cancelled: true };
    }
    if (!ui.json) printer.finish(false);
    throw err;
  }
}

function jsonTurn(outcome: SendOutcome, session: Session): Record<string, unknown> {
  const result = outcome.result;
  const output = result.output;
  return {
    ok: true,
    sessionId: session.id,
    sessionTitle: session.title,
    model: session.model,
    userMessageId: outcome.user.id,
    assistantMessageId: outcome.assistant.id,
    text: outputText(output, "message"),
    reasoning: outputText(output, "reasoning") || undefined,
    toolCalls: toolCallsOf(output).length ? toolCallsOf(output) : undefined,
    output,
    stats: result.stats ?? null,
    responseId: result.response_id ?? null,
    fallback: outcome.fallback,
  };
}

function createOrResume(ctx: AppContext, opts: ChatCliOptions): { session: Session } {
  const generation = generationFromCli(opts);
  if (opts.session) {
    let session = resolveSessionRef(ctx.library, String(opts.session));
    if (opts.preset) {
      const preset = ctx.library.requirePreset(opts.preset);
      session = applyPresetToSession(ctx.library, session, preset, ctx.config.defaults);
    }
    if (opts.model) session = setSessionModel(ctx.library, session.id, opts.model);
    if (opts.system !== undefined) session = setSessionSystemPrompt(ctx.library, session.id, String(opts.system));
    if (Object.keys(generation).length > 0) session = setSessionGeneration(ctx.library, session.id, { ...session.generation, ...generation });
    return { session: ctx.library.requireSession(session.id) };
  }
  let session = createSessionWithDefaults(ctx.library, ctx.config, {
    model: opts.model ?? null,
    systemPrompt: opts.system !== undefined ? String(opts.system) : undefined,
    preset: opts.preset,
    generation,
  });
  if (opts.title) session = ctx.library.updateSession(session.id, { title: String(opts.title).trim() || session.title });
  return { session };
}

function parseParamsCommand(args: string[]): Partial<GenerationParams> {
  const patch: Partial<GenerationParams> = {};
  for (const token of args) {
    const idx = token.indexOf("=");
    if (idx <= 0) throw new UsageError(`Expected key=value (got "${token}").`);
    const key = token.slice(0, idx).trim().toLowerCase().replace(/-/g, "_");
    const value = token.slice(idx + 1).trim();
    const num = (name: string) => {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new UsageError(`${name} must be a number.`);
      return n;
    };
    switch (key) {
      case "temperature":
        patch.temperature = num("temperature");
        break;
      case "top_p":
        patch.topP = num("top_p");
        break;
      case "top_k":
        patch.topK = num("top_k");
        break;
      case "min_p":
        patch.minP = num("min_p");
        break;
      case "repeat_penalty":
        patch.repeatPenalty = num("repeat_penalty");
        break;
      case "max_output_tokens":
      case "max_tokens":
        patch.maxOutputTokens = num("max_output_tokens");
        break;
      case "context_length":
        patch.contextLength = num("context_length");
        break;
      case "reasoning":
        patch.reasoning = value as GenerationParams["reasoning"];
        break;
      default:
        throw new UsageError(`Unknown parameter "${key}".`);
    }
  }
  return patch;
}

function describeParams(g: GenerationParams): string {
  const bits: string[] = [];
  for (const [k, v] of Object.entries(g)) if (v !== undefined) bits.push(`${k}=${v}`);
  return bits.join(" ") || "(model defaults)";
}

function printChatHelp(): void {
  process.stderr.write(
    [
      "Chat commands:",
      "  /help                     show this help",
      "  /new                      start a new session",
      "  /sessions                 list recent sessions",
      "  /session <id|title>       switch to an existing session",
      "  /model [model]            show or switch the model (history is replayed via transcript)",
      "  /preset [name]            list or apply a preset",
      "  /system [text]            show or set the system prompt",
      "  /params [key=value ...]   show or set parameters (temperature, top_p, top_k, min_p, repeat_penalty, max_output_tokens, context_length, reasoning)",
      "  /title <title>            rename the current session",
      "  /export [file]            export the session as Markdown",
      "  /exit, /quit              leave (sessions are saved automatically)",
      "  Ctrl+C during generation cancels it; Ctrl+C twice at the prompt exits.",
      "",
    ].join("\n"),
  );
}

async function runInteractive(ctx: AppContext, session: Session, ui: TurnUiOptions): Promise<number> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 200 });
  let current = session;
  let lastSigint = 0;
  let abort: AbortController | null = null;
  let closed = false;
  const onSigint = () => {
    if (abort) {
      abort.abort(new CancelledError("Generation cancelled"));
      process.stderr.write("\nCancelling…\n");
      return;
    }
    const now = Date.now();
    if (now - lastSigint < 2000) {
      rl.close();
      return;
    }
    lastSigint = now;
    process.stderr.write("\nPress Ctrl+C again to exit, or type /exit.\n");
    rl.prompt();
  };
  rl.on("SIGINT", onSigint);

  const banner = () => {
    process.stderr.write(
      `LM Terminal chat · session ${current.id.slice(0, 8)} "${current.title}" · model ${current.model ?? "auto"} · ${describeParams(current.generation)}\n` +
        `Type /help for commands, /exit to leave. Sessions are saved automatically.\n`,
    );
  };
  banner();

  try {
    while (!closed) {
      let line: string;
      try {
        line = await rl.question("› ");
      } catch {
        break;
      }
      const text = line.trim();
      if (!text) continue;
      if (text.startsWith("/")) {
        const [cmd, ...rest] = text.split(/\s+/);
        const arg = rest.join(" ").trim();
        switch (cmd) {
          case "/help":
          case "/?":
            printChatHelp();
            break;
          case "/exit":
          case "/quit":
            closed = true;
            break;
          case "/new": {
            current = createSessionWithDefaults(ctx.library, ctx.config, {});
            process.stderr.write(`Started session ${current.id.slice(0, 8)}.\n`);
            banner();
            break;
          }
          case "/sessions": {
            const list = ctx.library.listSessions(15);
            for (const s of list) {
              process.stderr.write(`  ${s.id.slice(0, 8)}  ${s.title}${s.id === current.id ? "  (current)" : ""}\n`);
            }
            break;
          }
          case "/session": {
            if (!arg) {
              process.stderr.write(`Current session: ${current.id} "${current.title}"\n`);
              break;
            }
            current = resolveSessionRef(ctx.library, arg);
            banner();
            break;
          }
          case "/model": {
            if (!arg) {
              process.stderr.write(`Model: ${current.model ?? "auto"}\n`);
              break;
            }
            try {
              current = setSessionModel(ctx.library, current.id, arg);
              process.stderr.write(`Model set to ${current.model}${current.contextDirty ? " (history will be replayed via the transcript endpoint)" : ""}.\n`);
            } catch (err) {
              process.stderr.write(`Error: ${errorMessage(err)}\n`);
            }
            break;
          }
          case "/preset": {
            if (!arg) {
              const list = ctx.library.listPresets();
              if (list.length === 0) process.stderr.write("No presets defined.\n");
              for (const p of list) process.stderr.write(`  ${p.name}  ·  model ${p.model ?? "—"}  ·  ${p.systemPrompt ? "has system prompt" : "no system prompt"}\n`);
              break;
            }
            try {
              const preset = ctx.library.requirePreset(arg);
              current = applyPresetToSession(ctx.library, current, preset, ctx.config.defaults);
              process.stderr.write(`Applied preset "${preset.name}".\n`);
              banner();
            } catch (err) {
              process.stderr.write(`Error: ${errorMessage(err)}\n`);
            }
            break;
          }
          case "/system": {
            if (!arg) {
              process.stderr.write(`System prompt: ${current.systemPrompt || "(none)"}\n`);
              break;
            }
            current = setSessionSystemPrompt(ctx.library, current.id, rest.join(" "));
            process.stderr.write("System prompt updated.\n");
            break;
          }
          case "/params": {
            if (!arg) {
              process.stderr.write(`Params: ${describeParams(current.generation)}\n`);
              break;
            }
            try {
              const patch = parseParamsCommand(rest);
              current = setSessionGeneration(ctx.library, current.id, { ...current.generation, ...patch });
              process.stderr.write(`Params: ${describeParams(current.generation)}\n`);
            } catch (err) {
              process.stderr.write(`Error: ${errorMessage(err)}\n`);
            }
            break;
          }
          case "/title": {
            if (!arg) {
              process.stderr.write(`Title: ${current.title}\n`);
              break;
            }
            current = ctx.library.updateSession(current.id, { title: arg });
            process.stderr.write(`Title set to "${current.title}".\n`);
            break;
          }
          case "/export": {
            try {
              const file = arg || `lmterm-${current.id.slice(0, 8)}.md`;
              const messages = ctx.library.listMessages(current.id);
              const preset = current.presetId ? ctx.library.getPreset(current.presetId) : null;
              writeSessionMarkdown(file, sessionToMarkdown(current, messages, preset?.name));
              process.stderr.write(`Exported ${messages.length} message(s) to ${path.resolve(file)}\n`);
            } catch (err) {
              process.stderr.write(`Error: ${errorMessage(err)}\n`);
            }
            break;
          }
          default:
            process.stderr.write(`Unknown command ${cmd}. Type /help.\n`);
        }
        continue;
      }

      abort = new AbortController();
      try {
        await runOneTurn(ctx, current, text, ui, abort.signal);
        current = ctx.library.requireSession(current.id);
      } catch (err) {
        process.stderr.write(`Error: ${errorMessage(err)}\n`);
      } finally {
        abort = null;
      }
    }
    return 0;
  } finally {
    rl.off("SIGINT", onSigint);
    rl.close();
  }
}

export function registerChat(program: Command): void {
  addGenerationOptions(
    program
      .command("chat [prompt...]")
      .description("Chat with an LM Studio model (interactive, or one-shot with a prompt or piped stdin)")
      .option("-s, --session <session>", "Resume an existing session by id, id prefix or title")
      .option("-m, --model <model>", "Model key/name to use (new sessions, or switch the current one)")
      .option("--preset <preset>", "Preset to seed a new session or apply to an existing one")
      .option("--system <text>", "System prompt")
      .option("--title <title>", "Title for a new session")
      .option("--quiet", "Suppress reasoning, notices, tool summaries and stats on stderr"),
  ).action(async (promptParts: string[], opts: ChatCliOptions, cmd: Command) => {
    const globals = cmd.optsWithGlobals() as GlobalOptions;
    const json = Boolean(globals.json);
    const ui: TurnUiOptions = {
      json,
      quiet: Boolean(opts.quiet) || json,
      color: !globals.noColor && !json && Boolean(process.stderr.isTTY) && process.env.NO_COLOR === undefined,
    };
    const ctx = buildContext(globals);
    try {
      const { session } = createOrResume(ctx, opts);
      let prompt = promptParts.join(" ").trim();
      const stdinIsTty = Boolean(process.stdin.isTTY);
      if (!prompt && !stdinIsTty) {
        prompt = await readPromptFromStdin();
      }
      if (!prompt) {
        if (json) throw new UsageError("--json requires a prompt argument or piped stdin.");
        if (!stdinIsTty) {
          process.stderr.write("No prompt received on stdin.\n");
          process.exitCode = 0;
          return;
        }
        const code = await runInteractive(ctx, session, ui);
        process.exitCode = code;
        return;
      }

      const abort = new AbortController();
      let sigints = 0;
      const onSigint = () => {
        sigints++;
        if (sigints === 1) {
          process.stderr.write("\nCancelling… (press Ctrl+C again to exit immediately)\n");
          abort.abort(new CancelledError("Generation cancelled"));
        } else {
          process.exit(130);
        }
      };
      process.on("SIGINT", onSigint);
      try {
        const res = await runOneTurn(ctx, session, prompt, ui, abort.signal);
        const latest = ctx.library.requireSession(session.id);
        if (res.cancelled) {
          if (json) {
            const last = ctx.library.listMessages(latest.id).filter((m) => m.role === "assistant").at(-1) ?? null;
            process.stdout.write(JSON.stringify({ ok: false, cancelled: true, sessionId: latest.id, assistant: last }, null, 2) + "\n");
          }
          process.exitCode = 130;
          return;
        }
        if (json) {
          process.stdout.write(JSON.stringify(jsonTurn(res.outcome, latest), null, 2) + "\n");
        }
      } catch (err) {
        if (err instanceof CancelledError) {
          process.exitCode = 130;
          return;
        }
        if (json) {
          const payload = { ok: false, sessionId: session.id, error: { code: err instanceof LmTermError ? err.code : "error", message: errorMessage(err) } };
          process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
          process.exitCode = 1;
          return;
        }
        throw err;
      } finally {
        process.removeListener("SIGINT", onSigint);
      }
    } finally {
      closeContext(ctx);
    }
  });
}

export { outFor };
