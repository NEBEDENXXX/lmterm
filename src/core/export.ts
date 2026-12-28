import fs from "node:fs";
import type { Message, Session } from "./library.js";
import { providerLabel } from "./library.js";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function fence(content: string, lang = ""): string {
  const longest = Math.max(2, ...[...content.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${lang}\n${content}\n${ticks}`;
}

export function sessionToMarkdown(session: Session, messages: Message[], presetName?: string | null): string {
  const lines: string[] = [];
  lines.push(`# ${session.title}`, "");
  lines.push(`- Session: \`${session.id}\``);
  lines.push(`- Model: ${session.model ? `\`${session.model}\`` : "not selected"}`);
  if (presetName) lines.push(`- Preset: ${presetName}`);
  lines.push(`- Created: ${iso(session.createdAt)}`);
  lines.push(`- Updated: ${iso(session.updatedAt)}`);
  lines.push("");
  if (session.systemPrompt.trim()) {
    lines.push("## System prompt", "", session.systemPrompt.trim(), "");
  }
  for (const m of messages) {
    if (m.role === "user") {
      lines.push(`## User · ${iso(m.createdAt)}`, "", m.content, "");
      continue;
    }
    const metaBits: string[] = [];
    if (m.meta.model) metaBits.push(`model ${m.meta.model}`);
    if (m.meta.stats?.tokens_per_second !== undefined) metaBits.push(`${m.meta.stats.tokens_per_second.toFixed(1)} tok/s`);
    if (m.meta.stats?.time_to_first_token_seconds !== undefined) metaBits.push(`TTFT ${m.meta.stats.time_to_first_token_seconds.toFixed(2)}s`);
    if (m.meta.fallback) metaBits.push("transcript fallback");
    if (m.meta.cancelled) metaBits.push("cancelled");
    if (m.meta.error) metaBits.push(`error: ${m.meta.error}`);
    lines.push(`## Assistant · ${iso(m.createdAt)}${metaBits.length ? ` · ${metaBits.join(" · ")}` : ""}`, "");
    if (m.reasoning.trim()) {
      lines.push("<details>", "<summary>Reasoning</summary>", "", m.reasoning.trim(), "", "</details>", "");
    }
    const output = m.output ?? [];
    const toolCalls = output.filter((o) => o.type === "tool_call" || o.type === "invalid_tool_call");
    if (toolCalls.length > 0) {
      for (const tc of toolCalls) {
        if (tc.type === "tool_call") {
          lines.push(`### Tool call · \`${tc.tool}\` · ${providerLabel(tc.provider_info)}`, "");
          lines.push(fence(JSON.stringify(tc.arguments ?? {}, null, 2), "json"), "");
          if (tc.output !== undefined) {
            lines.push("Result:", "", fence(tc.output, "text"), "");
          }
        } else if (tc.type === "invalid_tool_call") {
          lines.push(`### Invalid tool call${tc.metadata?.tool_name ? ` · \`${tc.metadata.tool_name}\`` : ""}`, "", tc.reason, "");
        }
      }
    }
    const content = m.content || output.filter((o) => o.type === "message").map((o) => (o as { content: string }).content).join("");
    lines.push(content.trim() || "_No content_", "");
    if (m.meta.stats) {
      const s = m.meta.stats;
      const bits: string[] = [];
      if (s.input_tokens !== undefined) bits.push(`input ${s.input_tokens}`);
      if (s.total_output_tokens !== undefined) bits.push(`output ${s.total_output_tokens}`);
      if (s.reasoning_output_tokens !== undefined) bits.push(`reasoning ${s.reasoning_output_tokens}`);
      if (s.tokens_per_second !== undefined) bits.push(`${s.tokens_per_second.toFixed(2)} tok/s`);
      if (s.time_to_first_token_seconds !== undefined) bits.push(`TTFT ${s.time_to_first_token_seconds.toFixed(3)}s`);
      if (bits.length) lines.push(`_Stats: ${bits.join(" · ")}_`, "");
    }
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

export function writeSessionMarkdown(file: string, markdown: string): void {
  fs.writeFileSync(file, markdown, { encoding: "utf8", mode: 0o600 });
}
