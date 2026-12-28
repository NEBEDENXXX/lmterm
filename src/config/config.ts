import fs from "node:fs";
import { z } from "zod";
import { atomicWritePrivate, type AppPaths } from "./paths.js";
import { ConfigError } from "../api/errors.js";
export { ConfigError };

export type ReasoningMode = "off" | "on" | "low" | "medium" | "high";
export const REASONING_MODES: ReasoningMode[] = ["off", "on", "low", "medium", "high"];

const SHORTCUT_MODIFIERS = ["ctrl", "alt", "shift", "meta"] as const;
const RESERVED_SHORTCUTS = new Set(["ctrl+c", "escape", "tab", "return", "kpenter", "linefeed", "up", "down", "left", "right", "pageup", "pagedown", "backspace", "delete", "space"]);

export function normalizeKeybinding(input: string): string {
  const parts = input.trim().toLowerCase().split("+").map((part) => part.trim());
  const key = parts.pop() ?? "";
  if (!key || parts.some((part) => !SHORTCUT_MODIFIERS.includes(part as typeof SHORTCUT_MODIFIERS[number]))) {
    throw new ConfigError(`Invalid key binding: ${input}`);
  }
  if (new Set(parts).size !== parts.length) throw new ConfigError(`Duplicate modifier in key binding: ${input}`);
  if (!/^(?:[a-z0-9]|f(?:[1-9]|1[0-2]))$/.test(key) || (!parts.length && !/^f(?:[1-9]|1[0-2])$/.test(key)) || RESERVED_SHORTCUTS.has([...parts, key].join("+"))) {
    throw new ConfigError(`Unsupported key binding: ${input}`);
  }
  const modifiers = SHORTCUT_MODIFIERS.filter((modifier) => parts.includes(modifier));
  return [...modifiers, key].join("+");
}

export interface GenerationParams {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  repeatPenalty?: number;
  maxOutputTokens?: number;
  contextLength?: number;
  reasoning?: ReasoningMode;
}

export const DEFAULT_GENERATION: GenerationParams = {
  temperature: 0.7,
  topP: 0.95,
  topK: 40,
  minP: 0.05,
  repeatPenalty: 1.1,
  maxOutputTokens: 2048,
};

export const MCP_POLICIES = ["confirm", "configured"] as const;
export type McpPolicy = (typeof MCP_POLICIES)[number];

export interface TuiKeybindings {
  newSession: string;
  modelPicker: string;
  search: string;
  refresh: string;
  editLast: string;
  help: string;
  modelManager: string;
  presets: string;
  params: string;
  regenerate: string;
  mcp: string;
  export: string;
  copyLast: string;
  settings: string;
  toggleSidebar: string;
  toggleRight: string;
  commandPalette: string;
  attach: string;
  downloads: string;
  chooseModel: string;
  searchModels: string;
  messageActions: string;
  copySelection: string;
}

export const DEFAULT_TUI_KEYBINDINGS: TuiKeybindings = {
  newSession: "ctrl+n",
  modelPicker: "ctrl+p",
  search: "ctrl+f",
  refresh: "ctrl+r",
  editLast: "ctrl+shift+e",
  help: "f1",
  modelManager: "f2",
  presets: "f3",
  params: "f4",
  regenerate: "f5",
  mcp: "f6",
  export: "f7",
  copyLast: "f8",
  settings: "f9",
  toggleSidebar: "ctrl+b",
  toggleRight: "ctrl+e",
  commandPalette: "ctrl+k",
  attach: "ctrl+o",
  downloads: "ctrl+d",
  chooseModel: "ctrl+m",
  searchModels: "ctrl+l",
  messageActions: "ctrl+shift+a",
  copySelection: "ctrl+shift+c",
};

export type SessionSort = "updated" | "created" | "title";

export interface TuiConfig {
  showReasoning: boolean;
  showToolCalls: boolean;
  sidebarWidth: number;
  leftWidth: number;
  leftCollapsed: boolean;
  sortMode: SessionSort;
  thinkingCollapsed: boolean;
  animations: boolean;
  showModelLine: boolean;
  welcomeSeen: boolean;
  monitorPanel: boolean;
  targetFps: number;
  mouse: boolean;
  keybindings: TuiKeybindings;
}

export interface AppConfig {
  endpoint: string;
  requestTimeoutMs: number;
  chatIdleTimeoutMs: number;
  lmsBinary: string | null;
  theme: string;
  monitorIntervalMs: number;
  defaultPresetId: string | null;
  mcpPolicy: McpPolicy;
  defaults: GenerationParams;
  tui: TuiConfig;
  customThemes: Record<string, ThemeColors>;
}

export interface ThemeColors {
  bg: string;
  bgAlt: string;
  panel: string;
  panelAlt: string;
  border: string;
  borderFocus: string;
  text: string;
  muted: string;
  dim: string;
  accent: string;
  accentSoft: string;
  user: string;
  assistant: string;
  reasoning: string;
  code: string;
  codeBg: string;
  success: string;
  warning: string;
  error: string;
  selectedBg: string;
  selectedFg: string;
  inputBg: string;
}

const themeSchema = z.object({
  bg: z.string(),
  bgAlt: z.string(),
  panel: z.string(),
  panelAlt: z.string(),
  border: z.string(),
  borderFocus: z.string(),
  text: z.string(),
  muted: z.string(),
  dim: z.string(),
  accent: z.string(),
  accentSoft: z.string(),
  user: z.string(),
  assistant: z.string(),
  reasoning: z.string(),
  code: z.string(),
  codeBg: z.string(),
  success: z.string(),
  warning: z.string(),
  error: z.string(),
  selectedBg: z.string(),
  selectedFg: z.string(),
  inputBg: z.string(),
});

export const GRAPHITE_THEME: ThemeColors = {
  bg: "#0a0b0d",
  bgAlt: "#0e1013",
  panel: "#0c0e11",
  panelAlt: "#12151a",
  border: "#242a32",
  borderFocus: "#7c8591",
  text: "#e4e6ea",
  muted: "#9299a3",
  dim: "#5f6773",
  accent: "#e05252",
  accentSoft: "#a33c3c",
  user: "#f0f1f3",
  assistant: "#e4e6ea",
  reasoning: "#7e8794",
  code: "#d9dde3",
  codeBg: "#111419",
  success: "#7eb28c",
  warning: "#d6aa5c",
  error: "#ff6262",
  selectedBg: "#1c2129",
  selectedFg: "#ffffff",
  inputBg: "#0e1115",
};

export const ROSEWOOD_THEME: ThemeColors = {
  bg: "#050505",
  bgAlt: "#101010",
  panel: "#090909",
  panelAlt: "#151013",
  border: "#3d1c24",
  borderFocus: "#d78b9a",
  text: "#efe5e7",
  muted: "#c2aeb3",
  dim: "#78676c",
  accent: "#d78b9a",
  accentSoft: "#8b3547",
  user: "#f1ebed",
  assistant: "#efe5e7",
  reasoning: "#b07a86",
  code: "#f1dce0",
  codeBg: "#120b0d",
  success: "#a7c7a8",
  warning: "#d6aa69",
  error: "#ff7373",
  selectedBg: "#35161f",
  selectedFg: "#fff4f6",
  inputBg: "#10090b",
};

export const generationParamsSchema = z
  .object({
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    topK: z.number().int().min(1).max(100000).optional(),
    minP: z.number().min(0).max(1).optional(),
    repeatPenalty: z.number().min(0.5).max(4).optional(),
    maxOutputTokens: z.number().int().min(1).max(2_000_000).optional(),
    contextLength: z.number().int().min(128).max(10_000_000).optional(),
    reasoning: z.enum(["off", "on", "low", "medium", "high"]).optional(),
  })
  .strict();

const keybindingValueSchema = z.string().transform((value, ctx) => {
  try {
    return normalizeKeybinding(value);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid key binding." });
    return z.NEVER;
  }
});

const keybindingsSchema = z
  .object({
    newSession: keybindingValueSchema,
    modelPicker: keybindingValueSchema,
    search: keybindingValueSchema,
    refresh: keybindingValueSchema,
    editLast: keybindingValueSchema,
    help: keybindingValueSchema,
    modelManager: keybindingValueSchema,
    presets: keybindingValueSchema,
    params: keybindingValueSchema,
    regenerate: keybindingValueSchema,
    mcp: keybindingValueSchema,
    export: keybindingValueSchema,
    copyLast: keybindingValueSchema,
    settings: keybindingValueSchema,
    toggleSidebar: keybindingValueSchema,
    toggleRight: keybindingValueSchema,
    commandPalette: keybindingValueSchema,
    attach: keybindingValueSchema,
    downloads: keybindingValueSchema,
    chooseModel: keybindingValueSchema,
    searchModels: keybindingValueSchema,
    messageActions: keybindingValueSchema,
    copySelection: keybindingValueSchema,
  })
  .strict()
  .refine((bindings) => new Set(Object.values(bindings)).size === Object.keys(bindings).length, "Key bindings must be unique.");

const tuiSchema = z.object({
  showReasoning: z.boolean(),
  showToolCalls: z.boolean(),
  sidebarWidth: z.number().int().min(16).max(48),
  leftWidth: z.number().int().min(20).max(48),
  leftCollapsed: z.boolean(),
  sortMode: z.enum(["updated", "created", "title"]),
  thinkingCollapsed: z.boolean(),
  animations: z.boolean(),
  showModelLine: z.boolean(),
  welcomeSeen: z.boolean(),
  monitorPanel: z.boolean(),
  targetFps: z.number().int().min(5).max(60),
  mouse: z.boolean(),
  keybindings: keybindingsSchema,
});

const configSchema = z
  .object({
    endpoint: z.string(),
    requestTimeoutMs: z.number().int().min(100).max(600_000),
    chatIdleTimeoutMs: z.number().int().min(100).max(3_600_000),
    lmsBinary: z.string().nullable(),
    theme: z.string(),
    monitorIntervalMs: z.number().int().min(250).max(60_000),
    defaultPresetId: z.string().nullable(),
    mcpPolicy: z.enum(["confirm", "configured"]),
    defaults: generationParamsSchema,
    tui: tuiSchema,
    customThemes: z.record(z.string(), themeSchema),
  })
  .strict();

export const DEFAULT_CONFIG: AppConfig = {
  endpoint: "http://localhost:1234",
  requestTimeoutMs: 15_000,
  chatIdleTimeoutMs: 180_000,
  lmsBinary: null,
  theme: "rosewood",
  monitorIntervalMs: 2000,
  defaultPresetId: null,
  mcpPolicy: "confirm",
  defaults: { ...DEFAULT_GENERATION },
  tui: {
    showReasoning: true,
    showToolCalls: true,
    sidebarWidth: 36,
    leftWidth: 28,
    leftCollapsed: false,
    sortMode: "updated",
    thinkingCollapsed: true,
    animations: true,
    showModelLine: true,
    welcomeSeen: false,
    monitorPanel: true,
    targetFps: 30,
    mouse: true,
    keybindings: { ...DEFAULT_TUI_KEYBINDINGS },
  },
  customThemes: {},
};

export function normalizeEndpoint(input: string): string {
  let value = input.trim();
  if (!value) throw new ConfigError("Endpoint cannot be empty.");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^https?:\/\//i.test(value)) {
    throw new ConfigError("Endpoint must use http:// or https://.");
  }
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`Invalid endpoint URL: ${input}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError("Endpoint must use http:// or https://.");
  }
  let pathname = url.pathname.replace(/\/+$/, "");
  pathname = pathname.replace(/\/api\/v1$/i, "").replace(/\/v1$/i, "");
  return `${url.protocol}//${url.host}${pathname}`;
}

function mergeDefaults(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...DEFAULT_CONFIG, ...raw };
  out.defaults = { ...DEFAULT_GENERATION, ...(typeof raw.defaults === "object" && raw.defaults ? raw.defaults : {}) };
  const rawTui = typeof raw.tui === "object" && raw.tui ? raw.tui as Record<string, unknown> : {};
  const rawBindings = typeof rawTui.keybindings === "object" && rawTui.keybindings ? rawTui.keybindings as Record<string, unknown> : {};
  const keybindings: Record<string, unknown> = { ...DEFAULT_TUI_KEYBINDINGS, ...rawBindings };
  if (rawBindings.editLast === "ctrl+e" && rawBindings.toggleRight === undefined) {
    keybindings.editLast = "ctrl+shift+e";
  }
  out.tui = {
    ...DEFAULT_CONFIG.tui,
    ...rawTui,
    keybindings,
  };
  out.customThemes = { ...(typeof raw.customThemes === "object" && raw.customThemes ? raw.customThemes : {}) };
  return out;
}

export function readConfigFile(paths: AppPaths): AppConfig {
  if (!fs.existsSync(paths.configFile)) return structuredClone(DEFAULT_CONFIG);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(paths.configFile, "utf8"));
  } catch (err) {
    throw new ConfigError(`Cannot parse ${paths.configFile}: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError(`Invalid config in ${paths.configFile}: expected a JSON object.`);
  }
  const merged = mergeDefaults(raw as Record<string, unknown>);
  if (typeof merged.endpoint === "string") {
    try {
      merged.endpoint = normalizeEndpoint(merged.endpoint);
    } catch (err) {
      throw new ConfigError(`Invalid endpoint in ${paths.configFile}: ${(err as Error).message}`);
    }
  }
  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`).join("; ");
    throw new ConfigError(`Invalid config in ${paths.configFile}: ${detail}`);
  }
  return parsed.data;
}

export function writeConfigFile(paths: AppPaths, config: AppConfig): void {
  const parsed = configSchema.safeParse(config);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`).join("; ");
    throw new ConfigError(`Refusing to write invalid config: ${detail}`);
  }
  atomicWritePrivate(paths.configFile, JSON.stringify(parsed.data, null, 2) + "\n");
}

export interface Credentials {
  apiToken?: string;
}

export function readCredentials(paths: AppPaths): Credentials {
  if (!fs.existsSync(paths.credentialsFile)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(paths.credentialsFile, "utf8")) as Record<string, unknown>;
    return typeof raw.apiToken === "string" && raw.apiToken ? { apiToken: raw.apiToken } : {};
  } catch (err) {
    throw new ConfigError(`Cannot parse ${paths.credentialsFile}: ${(err as Error).message}`);
  }
}

export function writeCredentials(paths: AppPaths, creds: Credentials): void {
  atomicWritePrivate(paths.credentialsFile, JSON.stringify(creds, null, 2) + "\n");
}

export interface RuntimeSettings {
  endpoint: string;
  apiToken: string | null;
  tokenSource: "cli-stdin" | "env" | "credentials" | "none";
}

export function resolveRuntimeSettings(
  paths: AppPaths,
  config: AppConfig,
  overrides: { endpoint?: string; apiToken?: string } = {},
): RuntimeSettings {
  const endpoint = overrides.endpoint ? normalizeEndpoint(overrides.endpoint) : config.endpoint;
  if (overrides.apiToken) return { endpoint, apiToken: overrides.apiToken, tokenSource: "cli-stdin" };
  const envToken = process.env.LMTERM_API_TOKEN || process.env.LM_API_TOKEN;
  if (envToken) return { endpoint, apiToken: envToken, tokenSource: "env" };
  const creds = readCredentials(paths);
  if (creds.apiToken) return { endpoint, apiToken: creds.apiToken, tokenSource: "credentials" };
  return { endpoint, apiToken: null, tokenSource: "none" };
}

export function resolveTheme(config: AppConfig, name = config.theme): { name: string; colors: ThemeColors } {
  if (name === "rosewood") return { name, colors: ROSEWOOD_THEME };
  if (name === "graphite") return { name, colors: GRAPHITE_THEME };
  const custom = config.customThemes[name];
  if (custom) return { name, colors: custom };
  return { name: "rosewood", colors: ROSEWOOD_THEME };
}

export function getAtPath(obj: unknown, dotted: string): { found: boolean; value: unknown } {
  let cur: unknown = obj;
  for (const key of dotted.split(".").filter(Boolean)) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur) || !(key in (cur as Record<string, unknown>))) {
      return { found: false, value: undefined };
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  if (!dotted.trim()) return { found: false, value: undefined };
  return { found: true, value: cur };
}

export function setAtPath<T extends Record<string, unknown>>(obj: T, dotted: string, value: unknown): T {
  const keys = dotted.split(".").filter(Boolean);
  if (keys.length === 0) throw new ConfigError("Empty config key.");
  const root: Record<string, unknown> = structuredClone(obj);
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i]!;
    const next = cur[key];
    if (next === undefined && keys[0] === "customThemes" && i >= 1) {
      cur[key] = {};
      cur = cur[key] as Record<string, unknown>;
      continue;
    }
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      throw new ConfigError(`Unknown config key: ${dotted}`);
    }
    cur[key] = { ...(next as Record<string, unknown>) };
    cur = cur[key] as Record<string, unknown>;
  }
  const last = keys[keys.length - 1]!;
  if (!(last in cur) && keys[0] !== "customThemes") {
    throw new ConfigError(`Unknown config key: ${dotted}`);
  }
  cur[last] = value;
  return root as T;
}

export function flattenConfig(obj: unknown, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      flattenConfig(v, prefix ? `${prefix}.${k}` : k, out);
    }
  } else if (prefix) {
    out[prefix] = obj;
  }
  return out;
}

export function parseConfigValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (raw === "null") return null;
    return raw;
  }
}
