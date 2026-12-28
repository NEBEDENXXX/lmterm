import type { Command } from "commander";
import { buildContext, closeContext, resolveSessionRef, type GlobalOptions } from "../context.js";
import { Output } from "../out.js";
import { UsageError } from "../../api/errors.js";
import { truncateMiddle } from "../../util/format.js";
import { sessionToMarkdown, writeSessionMarkdown } from "../../core/export.js";
import { providerLabel } from "../../core/library.js";
import { parseIntOption } from "../args.js";
import { confirmDestructive } from "../confirm.js";

function outFor(globals: GlobalOptions): Output {
  return new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
}

function stamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function registerHistory(program: Command): void {
  const history = program.command("history").description("Browse, search, export and delete saved chat sessions");

  history
    .command("list")
    .description("List saved chat sessions")
    .option("-n, --limit <n>", "Maximum sessions to show (default 30)")
    .action((opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const limit = parseIntOption(opts.limit, "--limit", { min: 1, max: 10_000 }) ?? 30;
      const ctx = buildContext(globals);
      try {
        const sessions = ctx.library.listSessions(limit);
        if (globals.json) {
          out.jsonOut({
            ok: true,
            sessions: sessions.map((s) => ({ ...s, messageCount: ctx.library.listMessages(s.id).length })),
          });
          return;
        }
        if (sessions.length === 0) {
          out.print("No saved sessions yet. Start one with `lmterm chat` or the TUI.");
          return;
        }
        out.table(sessions, [
          { header: "Session", value: (s) => s.id.slice(0, 8) },
          { header: "Title", value: (s) => truncateMiddle(s.title, 40) },
          { header: "Model", value: (s) => (s.model ? truncateMiddle(s.model, 32) : "—") },
          { header: "Msgs", value: (s) => String(ctx.library.listMessages(s.id).length), align: "right" },
          { header: "Updated", value: (s) => stamp(s.updatedAt) },
        ]);
      } finally {
        closeContext(ctx);
      }
    });

  history
    .command("show <session>")
    .description("Show a saved session transcript")
    .action((ref: string, _opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const session = resolveSessionRef(ctx.library, ref);
        const messages = ctx.library.listMessages(session.id);
        if (globals.json) {
          out.jsonOut({ ok: true, session, messages });
          return;
        }
        out.heading(`${session.title}`);
        out.print(out.style(`session ${session.id} · ${messages.length} message(s)`, "gray"));
        out.labeled("Model", session.model ?? "not selected");
        if (session.systemPrompt.trim()) out.labeled("System prompt", session.systemPrompt.trim().split("\n")[0]! + (session.systemPrompt.trim().includes("\n") ? " …" : ""));
        out.labeled("Updated", stamp(session.updatedAt));
        for (const m of messages) {
          out.print("");
          if (m.role === "user") {
            out.print(out.style(`── User · ${stamp(m.createdAt)} ──`, ["accent", "bold"]));
            out.print(m.content);
            continue;
          }
          const bits: string[] = [];
          if (m.meta.model) bits.push(m.meta.model);
          if (m.meta.stats?.tokens_per_second !== undefined) bits.push(`${m.meta.stats.tokens_per_second.toFixed(1)} tok/s`);
          if (m.meta.fallback) bits.push("transcript fallback");
          if (m.meta.cancelled) bits.push("cancelled");
          if (m.meta.error) bits.push(`error: ${m.meta.error}`);
          out.print(out.style(`── Assistant · ${stamp(m.createdAt)}${bits.length ? ` · ${bits.join(" · ")}` : ""} ──`, ["accent", "bold"]));
          if (m.reasoning.trim()) {
            out.print(out.style(`Thinking:\n${m.reasoning.trim()}`, "dim"));
          }
          for (const item of m.output ?? []) {
            if (item.type === "tool_call") {
              out.print(out.style(`Tool ${item.tool} (${providerLabel(item.provider_info)}): ${JSON.stringify(item.arguments)}`, "gray"));
              if (item.output !== undefined) out.print(out.style(`Result: ${item.output}`, "dim"));
            } else if (item.type === "invalid_tool_call") {
              out.print(out.style(`Invalid tool call${item.metadata?.tool_name ? ` ${item.metadata.tool_name}` : ""}: ${item.reason}`, "yellow"));
            }
          }
          if (m.content.trim()) out.print(m.content);
          if (m.meta.stats) {
            const s = m.meta.stats;
            const statBits: string[] = [];
            if (s.input_tokens !== undefined) statBits.push(`in ${s.input_tokens}`);
            if (s.total_output_tokens !== undefined) statBits.push(`out ${s.total_output_tokens}`);
            if (s.reasoning_output_tokens !== undefined) statBits.push(`reasoning ${s.reasoning_output_tokens}`);
            if (s.tokens_per_second !== undefined) statBits.push(`${s.tokens_per_second.toFixed(2)} tok/s`);
            if (s.time_to_first_token_seconds !== undefined) statBits.push(`TTFT ${s.time_to_first_token_seconds.toFixed(2)}s`);
            if (statBits.length) out.print(out.style(`stats: ${statBits.join(" · ")}`, "gray"));
          }
        }
      } finally {
        closeContext(ctx);
      }
    });

  history
    .command("search <query>")
    .description("Search session titles and message text")
    .option("-n, --limit <n>", "Maximum results (default 30)")
    .action((query: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const limit = parseIntOption(opts.limit, "--limit", { min: 1, max: 10_000 }) ?? 30;
      const ctx = buildContext(globals);
      try {
        const results = ctx.library.searchSessions(query, limit);
        if (globals.json) {
          out.jsonOut({ ok: true, query, results });
          return;
        }
        if (results.length === 0) {
          out.print(`No sessions match "${query}".`);
          return;
        }
        out.table(results, [
          { header: "Session", value: (r) => r.session.id.slice(0, 8) },
          { header: "Title", value: (r) => truncateMiddle(r.session.title, 40) },
          {
            header: "Snippet",
            value: (r) => truncateMiddle((r.snippet ?? "").replace(/\s+/g, " ").trim() || "—", 60),
          },
          { header: "Updated", value: (r) => stamp(r.session.updatedAt) },
        ]);
      } finally {
        closeContext(ctx);
      }
    });

  history
    .command("export <session>")
    .description("Export a session as Markdown")
    .option("-o, --output <file>", "Write Markdown to a file (otherwise prints to stdout)")
    .action((ref: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const session = resolveSessionRef(ctx.library, ref);
        const messages = ctx.library.listMessages(session.id);
        const preset = session.presetId ? ctx.library.getPreset(session.presetId) : null;
        const markdown = sessionToMarkdown(session, messages, preset?.name);
        if (opts.output) {
          const file = String(opts.output);
          writeSessionMarkdown(file, markdown);
          if (globals.json) out.jsonOut({ ok: true, path: file, sessionId: session.id, bytes: Buffer.byteLength(markdown) });
          else out.print(`Exported ${messages.length} message(s) to ${file}`);
        } else if (globals.json) {
          out.jsonOut({ ok: true, sessionId: session.id, markdown });
        } else {
          process.stdout.write(markdown);
        }
      } finally {
        closeContext(ctx);
      }
    });

  history
    .command("delete <session>")
    .description("Delete a saved session and its messages (asks for confirmation)")
    .option("-y, --yes", "Confirm deletion without prompting")
    .action(async (ref: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const session = resolveSessionRef(ctx.library, ref);
        const confirmed = await confirmDestructive(
          `Delete session "${session.title}" (${session.id.slice(0, 8)}) and all of its messages?`,
          Boolean(opts.yes),
        );
        if (!confirmed) {
          out.info("Aborted.");
          return;
        }
        const removed = ctx.library.deleteSession(session.id);
        if (globals.json) out.jsonOut({ ok: removed, sessionId: session.id });
        else out.print(removed ? `Deleted session ${session.id.slice(0, 8)}.` : "Session was not found.");
      } finally {
        closeContext(ctx);
      }
    });

  history
    .command("rename <session> <title>")
    .description("Rename a saved session")
    .action((ref: string, title: string, _opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const session = resolveSessionRef(ctx.library, ref);
        const nextTitle = title.trim();
        if (!nextTitle) throw new UsageError("Title cannot be empty.");
        const updated = ctx.library.updateSession(session.id, { title: nextTitle });
        if (globals.json) out.jsonOut({ ok: true, session: updated });
        else out.print(`Renamed to "${updated.title}".`);
      } finally {
        closeContext(ctx);
      }
    });
}
