import { NotFoundError } from "../api/errors.js";
import type { AppConfig, GenerationParams } from "../config/config.js";
import type { Library, Preset, Session } from "./library.js";

export interface NewSessionOptions {
  model?: string | null;
  systemPrompt?: string;
  preset?: string | null;
  generation?: GenerationParams;
}

export function createSessionWithDefaults(library: Library, config: AppConfig, options: NewSessionOptions = {}): Session {
  let preset: Preset | null = null;
  if (options.preset) {
    preset = library.getPreset(options.preset);
    if (!preset) throw new NotFoundError(`Preset not found: ${options.preset}`);
  } else if (config.defaultPresetId) {
    preset = library.getPreset(config.defaultPresetId);
  }
  const generation: GenerationParams = {
    ...config.defaults,
    ...(preset?.generation ?? {}),
    ...(options.generation ?? {}),
  };
  const model = options.model !== undefined ? options.model : (preset?.model ?? null);
  const systemPrompt = options.systemPrompt !== undefined ? options.systemPrompt : (preset?.systemPrompt ?? "");
  return library.createSession({
    title: "New chat",
    model,
    systemPrompt,
    generation,
    presetId: preset?.id ?? null,
  });
}
