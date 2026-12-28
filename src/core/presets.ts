import fs from "node:fs";
import { z } from "zod";
import { generationParamsSchema, type GenerationParams } from "../config/config.js";
import { ConfigError, UsageError } from "../api/errors.js";
import type { Library, Preset, Session } from "./library.js";

export const PRESET_EXPORT_FORMAT = "lmterm-presets";
export const PRESET_EXPORT_VERSION = 1;

export interface PresetExport {
  format: typeof PRESET_EXPORT_FORMAT;
  version: typeof PRESET_EXPORT_VERSION;
  exportedAt: string;
  presets: Array<{
    name: string;
    model: string | null;
    systemPrompt: string;
    generation: GenerationParams;
  }>;
}

const importPresetSchema = z.object({
  name: z.string().trim().min(1).max(120),
  model: z.string().trim().min(1).nullable().optional(),
  systemPrompt: z.string().max(200_000).optional(),
  generation: generationParamsSchema.optional(),
});

const importFileSchema = z.object({
  format: z.literal(PRESET_EXPORT_FORMAT),
  version: z.literal(PRESET_EXPORT_VERSION),
  presets: z.array(importPresetSchema).min(1).max(500),
});

export function buildPresetExport(presets: Preset[], now = new Date()): PresetExport {
  return {
    format: PRESET_EXPORT_FORMAT,
    version: PRESET_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    presets: presets.map((p) => ({
      name: p.name,
      model: p.model,
      systemPrompt: p.systemPrompt,
      generation: { ...p.generation },
    })),
  };
}

export function exportPresetsToFile(presets: Preset[], file: string): void {
  const payload = JSON.stringify(buildPresetExport(presets), null, 2) + "\n";
  fs.writeFileSync(file, payload, { encoding: "utf8", mode: 0o600 });
}

export function parsePresetImport(text: string): z.infer<typeof importFileSchema> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`Preset import file is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = importFileSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; ");
    throw new ConfigError(`Invalid preset import file: ${detail}`);
  }
  const seen = new Set<string>();
  for (const p of parsed.data.presets) {
    const key = p.name.toLowerCase();
    if (seen.has(key)) throw new ConfigError(`Duplicate preset name in import file: ${p.name}`);
    seen.add(key);
  }
  return parsed.data;
}

export function importPresets(library: Library, text: string, options: { replace?: boolean } = {}): { created: string[]; updated: string[]; skipped: string[] } {
  const data = parsePresetImport(text);
  const result = { created: [] as string[], updated: [] as string[], skipped: [] as string[] };
  for (const entry of data.presets) {
    const existing = library.getPreset(entry.name);
    if (existing) {
      if (!options.replace) {
        result.skipped.push(entry.name);
        continue;
      }
      library.updatePreset(existing.id, {
        model: entry.model ?? null,
        systemPrompt: entry.systemPrompt ?? "",
        generation: entry.generation ?? {},
      });
      result.updated.push(entry.name);
    } else {
      library.createPreset({
        name: entry.name,
        model: entry.model ?? null,
        systemPrompt: entry.systemPrompt ?? "",
        generation: entry.generation ?? {},
      });
      result.created.push(entry.name);
    }
  }
  return result;
}

export function applyPresetToSession(library: Library, session: Session, preset: Preset, defaults: GenerationParams = {}): Session {
  const nextModel = preset.model ?? session.model;
  const hasMessages = library.listMessages(session.id).length > 0;
  const nextGeneration = { ...defaults, ...preset.generation };
  const contextChanged = hasMessages && (nextModel !== session.model || preset.systemPrompt !== session.systemPrompt);
  return library.updateSession(session.id, {
    presetId: preset.id,
    model: nextModel,
    systemPrompt: preset.systemPrompt,
    generation: nextGeneration,
    ...(contextChanged ? { contextDirty: true, responseId: null } : {}),
  });
}

export function presetFromSession(library: Library, session: Session, name: string): Preset {
  if (!name.trim()) throw new UsageError("Preset name is required.");
  return library.createPreset({
    name: name.trim(),
    model: session.model,
    systemPrompt: session.systemPrompt,
    generation: session.generation,
  });
}
