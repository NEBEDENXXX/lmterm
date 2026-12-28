import type { Command } from "commander";
import { REASONING_MODES, type GenerationParams, type ReasoningMode } from "../config/config.js";
import { UsageError } from "../api/errors.js";

export function parseIntOption(value: string | undefined, name: string, opts: { min?: number; max?: number } = {}): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = String(value).trim();
  if (!/^-?\d+$/.test(trimmed)) throw new UsageError(`${name} must be an integer (got "${value}").`);
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) throw new UsageError(`${name} is out of range.`);
  if (opts.min !== undefined && n < opts.min) throw new UsageError(`${name} must be at least ${opts.min}.`);
  if (opts.max !== undefined && n > opts.max) throw new UsageError(`${name} must be at most ${opts.max}.`);
  return n;
}

export function parseNumberOption(value: string | undefined, name: string, opts: { min?: number; max?: number } = {}): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(String(value).trim());
  if (!Number.isFinite(n)) throw new UsageError(`${name} must be a number (got "${value}").`);
  if (opts.min !== undefined && n < opts.min) throw new UsageError(`${name} must be at least ${opts.min}.`);
  if (opts.max !== undefined && n > opts.max) throw new UsageError(`${name} must be at most ${opts.max}.`);
  return n;
}

export function parseBoolOption(value: string | undefined, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  const v = String(value).toLowerCase();
  if (["on", "true", "1", "yes", "enable", "enabled"].includes(v)) return true;
  if (["off", "false", "0", "no", "disable", "disabled"].includes(v)) return false;
  throw new UsageError(`${name} must be on or off (got "${value}").`);
}

export function parseReasoningOption(value: string | undefined, name = "--reasoning"): ReasoningMode | undefined {
  if (value === undefined) return undefined;
  const v = value.toLowerCase();
  if ((REASONING_MODES as string[]).includes(v)) return v as ReasoningMode;
  throw new UsageError(`${name} must be one of: ${REASONING_MODES.join(", ")}`);
}

export interface GenerationCliOptions {
  temperature?: string;
  topP?: string;
  topK?: string;
  minP?: string;
  repeatPenalty?: string;
  maxOutputTokens?: string;
  contextLength?: string;
  reasoning?: string;
}

export function generationFromCli(opts: GenerationCliOptions): GenerationParams {
  const out: GenerationParams = {};
  const temperature = parseNumberOption(opts.temperature, "temperature", { min: 0, max: 2 });
  if (temperature !== undefined) out.temperature = temperature;
  const topP = parseNumberOption(opts.topP, "top-p", { min: 0, max: 1 });
  if (topP !== undefined) out.topP = topP;
  const topK = parseIntOption(opts.topK, "top-k", { min: 1, max: 1_000_000 });
  if (topK !== undefined) out.topK = topK;
  const minP = parseNumberOption(opts.minP, "min-p", { min: 0, max: 1 });
  if (minP !== undefined) out.minP = minP;
  const repeatPenalty = parseNumberOption(opts.repeatPenalty, "repeat-penalty", { min: 0.5, max: 4 });
  if (repeatPenalty !== undefined) out.repeatPenalty = repeatPenalty;
  const maxOutputTokens = parseIntOption(opts.maxOutputTokens, "max-output-tokens", { min: 1, max: 2_000_000 });
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;
  const contextLength = parseIntOption(opts.contextLength, "context-length", { min: 128, max: 10_000_000 });
  if (contextLength !== undefined) out.contextLength = contextLength;
  const reasoning = parseReasoningOption(opts.reasoning);
  if (reasoning !== undefined) out.reasoning = reasoning;
  return out;
}

export function addGenerationOptions(cmd: Command): Command {
  return cmd
    .option("--temperature <n>", "Sampling temperature (0-2)")
    .option("--top-p <n>", "Nucleus sampling top_p (0-1)")
    .option("--top-k <n>", "Top-k sampling (1+)")
    .option("--min-p <n>", "Min-p sampling (0-1)")
    .option("--repeat-penalty <n>", "Repeat penalty (0.5-4)")
    .option("--max-output-tokens <n>", "Maximum generated tokens")
    .option("--context-length <n>", "Context length for this chat (tokens)")
    .option("--reasoning <mode>", "Reasoning mode: off, on, low, medium, high");
}

