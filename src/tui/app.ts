import fs from "node:fs";
import path from "node:path";
import {
  BoxRenderable,
  ClipboardTarget,
  MarkdownRenderable,
  MouseButton,
  ScrollBoxRenderable,
  TextRenderable,
  TextareaRenderable,
  createCliRenderer,
  destroyTreeSitterClient,
  getTreeSitterClient,
  type CliRenderer,
  type KeyEvent,
  type SyntaxStyle,
  type TreeSitterClient,
} from "@opentui/core";
import { buildContext, closeContext, type AppContext, type GlobalOptions } from "../cli/context.js";
import { buildSyntaxStyle } from "./theme.js";
import { ModalHost, type ModalItem, type ListModalOptions, type InputModalOptions, type ConfirmModalOptions, type FormField } from "./modal.js";
import { clearChildren, clamp, plainStyled, styled, type ChunkPart } from "./widgets.js";
import {
  DEFAULT_TUI_KEYBINDINGS,
  REASONING_MODES,
  ROSEWOOD_THEME,
  normalizeKeybinding,
  resolveTheme,
  writeConfigFile,
  type AppConfig,
  type GenerationParams,
  type ReasoningMode,
  type SessionSort,
  type ThemeColors,
  type TuiKeybindings,
} from "../config/config.js";
import { CancelledError, errorMessage } from "../api/errors.js";
import type { ChatStats, LoadModelOptions, ModelInfo, OutputItem } from "../api/types.js";
import type { ChatDraft, DraftPhase } from "../core/chat-engine.js";
import {
  setSessionModel,
  setSessionSystemPrompt,
} from "../core/chat-engine.js";
import {
  providerLabel,
  type DownloadRecord,
  type Folder,
  type Message,
  type Session,
  type SessionIntegration,
  type SessionSearchResult,
} from "../core/library.js";
import { modelLoaded, resolveModel } from "../core/models.js";
import { getLmsServerStatus, startLmsServer, stopLmsServer } from "../system/lms.js";
import {
  applyPresetToSession,
  exportPresetsToFile,
  importPresets,
  presetFromSession,
} from "../core/presets.js";
import { describeIntegrationPolicy, readConfiguredMcpPlugins } from "../core/mcp.js";
import { hfModelUrl, looksChatCapable, searchHuggingFaceModels, type HfModel } from "../core/huggingface.js";
import { attachmentPromptText, imageAttachments, loadAttachment, storeAttachment, type LoadedAttachment } from "../core/attachments.js";
import { createSessionWithDefaults } from "../core/session.js";
import { sessionToMarkdown, writeSessionMarkdown } from "../core/export.js";
import type { SystemSnapshot } from "../core/monitor.js";
import {
  formatBytes,
  formatDuration,
  formatPercent,
  formatRate,
  formatRelativeTime,
  padEndDisplay,
  truncate,
  truncateMiddle,
} from "../util/format.js";
import stringWidth from "string-width";

type NoticeTone = "info" | "success" | "warning" | "error";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
type PanelFocus = "input" | "transcript" | "sessions" | "models" | "system";
type DrawerTab = "models" | "prompt" | "presets" | "mcp" | "skills" | "system";

interface NoticeState {
  text: string;
  tone: NoticeTone;
}

interface DraftWidgets {
  box: BoxRenderable;
  header: TextRenderable;
  reasoning: TextRenderable;
  tools: TextRenderable;
  content: MarkdownRenderable;
  error: TextRenderable;
}

interface DownloadState {
  model: string;
  jobId: string;
  status: string;
  totalBytes: number | null;
  downloadedBytes: number | null;
  bytesPerSecond: number | null;
  error: string | null;
  startedAt: number;
}

interface McpRow {
  itemId: string;
  kind: "plugin" | "ephemeral";
  id: string;
  label: string;
}

interface LoadFlowDraft {
  contextLength?: number;
  gpuOffload?: string;
  evalBatchSize?: number;
  flashAttention?: boolean;
  offloadKvCacheToGpu?: boolean;
  numExperts?: number;
  maxParallelPredictions?: number;
  ttlSeconds?: number;
}

interface SlashCommandDef {
  name: string;
  args?: string;
  aliases?: string[];
  description: string;
  run: (args: string) => void | Promise<void>;
}

interface AppAction {
  id: string;
  label: string;
  description: string;
  group: string;
  binding?: keyof TuiKeybindings;
  run: () => void | Promise<void>;
}

type SidebarRow =
  | { kind: "folder"; id: string; label: string; collapsed: boolean; depth: number }
  | { kind: "session"; id: string; label: string; folderId: string | null; depth: number; pinned: boolean };

export interface TuiAppOptions {
  ownsRenderer?: boolean;
  recordDownloads?: boolean;
}

const MODEL_TYPE_LABEL: Record<string, string> = { llm: "LLM", embedding: "Embedding", decision: "Decision" };

function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function compactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function wrapText(text: string, width: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const words = clean.split(" ");
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (stringWidth(next) <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = word.length > width ? truncate(word, width) : word;
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

function wrapRows(text: string, width: number, limit: number): { index: number; text: string }[] {
  const out: { index: number; text: string }[] = [];
  for (const paragraph of text.split("\n")) {
    for (const line of wrapText(paragraph, width).split("\n")) {
      if (out.length >= limit) return out;
      out.push({ index: out.length, text: line });
    }
  }
  if (out.length === 0) out.push({ index: 0, text: "" });
  return out;
}

function parseHex(color: string): [number, number, number] | null {
  const value = color.trim().replace(/^#/, "");
  if (!/^[0-9a-f]{3}$/i.test(value) && !/^[0-9a-f]{6}$/i.test(value)) return null;
  const full = value.length === 3 ? value.split("").map((ch) => ch + ch).join("") : value;
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
}

function mixHex(from: string, to: string, amount: number): string {
  const a = parseHex(from);
  const b = parseHex(to);
  if (!a || !b) return from;
  const t = Math.max(0, Math.min(1, amount));
  const channel = (index: number) => Math.round(a[index]! + (b[index]! - a[index]!) * t).toString(16).padStart(2, "0");
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

function clipLine(text: string, width: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= width ? clean : `${clean.slice(0, Math.max(1, width - 1))}…`;
}

function thinkingSeconds(ms: number | undefined): string {
  if (ms === undefined || ms <= 0) return "";
  return ` · ${(ms / 1000).toFixed(1)}s`;
}

function phaseLabel(phase: DraftPhase): string {
  switch (phase) {
    case "preparing":
      return "Preparing";
    case "loading-model":
      return "Loading model";
    case "processing-prompt":
      return "Processing prompt";
    case "generating":
      return "Generating";
    case "fallback":
      return "Transcript fallback";
    case "done":
      return "Done";
    case "cancelled":
      return "Cancelled";
    case "error":
      return "Error";
    default:
      return String(phase);
  }
}

function formatStats(stats: ChatStats | undefined): string {
  if (!stats) return "";
  const bits: string[] = [];
  if (stats.tokens_per_second !== undefined && Number.isFinite(stats.tokens_per_second)) {
    bits.push(`${stats.tokens_per_second.toFixed(1)} tok/s`);
  }
  if (stats.total_output_tokens !== undefined) bits.push(`${stats.total_output_tokens} tok`);
  if (stats.time_to_first_token_seconds !== undefined) bits.push(`TTFT ${stats.time_to_first_token_seconds.toFixed(2)}s`);
  return bits.join(" · ");
}

function toolCallLines(output: OutputItem[]): string[] {
  const lines: string[] = [];
  for (const item of output) {
    if (item.type === "tool_call") {
      const provider = item.provider_info ? ` · ${providerLabel(item.provider_info)}` : "";
      const state = item.state ? ` · ${item.state}` : "";
      lines.push(`Tool call · ${item.tool}${provider}${state}`);
      let args = "{}";
      try {
        args = JSON.stringify(item.arguments ?? {}, null, 2);
      } catch {
        args = String(item.arguments);
      }
      lines.push(args);
      if (item.output !== undefined) lines.push(`Result:\n${item.output}`);
    } else if (item.type === "invalid_tool_call") {
      const name = item.metadata?.tool_name ? ` · ${item.metadata.tool_name}` : "";
      lines.push(`Invalid tool call${name}: ${item.reason}`);
    }
  }
  return lines;
}

function outputFromMessage(message: Message): OutputItem[] {
  return message.output ?? [];
}

function generationNumberText(value: number | undefined): string {
  if (value === undefined) return "default";
  return String(value);
}

function expandHome(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return process.env.HOME ?? trimmed;
  if (trimmed.startsWith("~/")) return path.join(process.env.HOME ?? "~", trimmed.slice(2));
  return trimmed;
}

function formatMemoryUsed(mem: SystemSnapshot["memory"]): string {
  if (!mem) return "—";
  const usedPct = mem.totalBytes > 0 ? (mem.usedBytes / mem.totalBytes) * 100 : null;
  return `${formatBytes(mem.usedBytes, 1)}/${formatBytes(mem.totalBytes, 1)} (${formatPercent(usedPct)})`;
}

function parseTriState(raw: string): boolean | undefined | "invalid" {
  const value = raw.trim().toLowerCase();
  if (!value || value === "auto" || value === "default") return undefined;
  if (["on", "true", "1", "yes"].includes(value)) return true;
  if (["off", "false", "0", "no"].includes(value)) return false;
  return "invalid";
}

type ParamFieldKey = keyof GenerationParams | "systemPrompt";

interface ParamFieldDef {
  key: ParamFieldKey;
  label: string;
  integer?: boolean;
  min?: number;
  max?: number;
}

const KEYBINDING_LABELS: Array<[keyof TuiKeybindings, string]> = [
  ["newSession", "New chat"],
  ["searchChats", "Search chats"],
  ["help", "Help"],
];

function keyMatchesBinding(key: KeyEvent, binding: string): boolean {
  const parts = binding.split("+");
  const name = parts[parts.length - 1];
  if (name !== key.name.toLowerCase()) return false;
  const modifiers = new Set(parts.slice(0, -1));
  return key.ctrl === modifiers.has("ctrl")
    && key.option === modifiers.has("alt")
    && key.shift === modifiers.has("shift")
    && key.meta === modifiers.has("meta");
}

const PARAM_FIELDS: ParamFieldDef[] = [
  { key: "temperature", label: "temperature", min: 0, max: 2 },
  { key: "topP", label: "top_p", min: 0, max: 1 },
  { key: "topK", label: "top_k", integer: true, min: 1, max: 100_000 },
  { key: "minP", label: "min_p", min: 0, max: 1 },
  { key: "repeatPenalty", label: "repeat_penalty", min: 0.5, max: 4 },
  { key: "maxOutputTokens", label: "max_output_tokens", integer: true, min: 1, max: 2_000_000 },
  { key: "contextLength", label: "context_length", integer: true, min: 128, max: 10_000_000 },
  { key: "reasoning", label: "reasoning" },
  { key: "systemPrompt", label: "system prompt" },
];

export class TuiApp {
  readonly ctx: AppContext;
  readonly renderer: CliRenderer;
  private readonly colors: ThemeColors;
  private readonly options: TuiAppOptions;

  private syntaxStyle: SyntaxStyle | null = null;
  private treeSitter: TreeSitterClient | null = null;
  private modal!: ModalHost;

  private root!: BoxRenderable;
  private headerTitle!: TextRenderable;
  private headerSession!: TextRenderable;
  private headerStatus!: TextRenderable;
  private headerBox!: BoxRenderable;
  private bodyBox!: BoxRenderable;
  private leftBox!: BoxRenderable;
  private leftHeader!: TextRenderable;
  private leftScroll!: ScrollBoxRenderable;
  private leftActions!: BoxRenderable;
  private mainBox!: BoxRenderable;
  private transcript!: ScrollBoxRenderable;
  private slashBox!: BoxRenderable;
  private slashText!: TextRenderable;
  private inputArea!: BoxRenderable;
  private noticeRow!: TextRenderable;
  private modelLine!: TextRenderable;
  private attachBox!: BoxRenderable;
  private textarea!: TextareaRenderable;
  private drawerBox!: BoxRenderable;
  private drawerTabsBox!: BoxRenderable;
  private drawerPrevTab!: TextRenderable;
  private drawerNextTab!: TextRenderable;
  private drawerTabLabel!: TextRenderable;
  private drawerClose!: TextRenderable;
  private drawerScroll!: ScrollBoxRenderable;
  private drawerActionsBox!: BoxRenderable;

  private sessions: Session[] = [];
  private folders: Folder[] = [];
  private sidebarRows: SidebarRow[] = [];
  private activeSessionId = "";
  private messages: Message[] = [];
  private models: ModelInfo[] = [];
  private online = false;
  private headerDetail = "";
  private notice: NoticeState | null = null;
  private noticeTimer: NodeJS.Timeout | null = null;
  private snapshot: SystemSnapshot | null = null;
  private loadingModel: string | null = null;
  private download: DownloadState | null = null;
  private downloadTimer: NodeJS.Timeout | null = null;
  private downloadBusy = false;
  private monitorTimer: NodeJS.Timeout | null = null;
  private monitorBusy = false;
  private healthTimer: NodeJS.Timeout | null = null;
  private healthBusy = false;

  private focus: PanelFocus = "input";
  private drawerOpen = false;
  private drawerTab: DrawerTab = "models";
  private sessionIndex = 0;
  private modelIndex = 0;
  private transcriptIndex = 0;
  private generating = false;
  private draft: ChatDraft | null = null;
  private draftWidgets: DraftWidgets | null = null;
  private pendingEditId: number | null = null;
  private readonly drafts = new Map<string, string>();
  private readonly messageRows = new Map<number, BoxRenderable>();
  private readonly headerButtons: { id: string; width: number; element: TextRenderable }[] = [];
  private drawerRows: { select: () => void }[] = [];
  private drawerRowIndex = 0;
  private attachments: LoadedAttachment[] = [];
  private readonly thinkingState = new Map<string, Map<number, boolean>>();
  private animationTimer: NodeJS.Timeout | null = null;
  private lastCtrlCAt = 0;
  private lastParamIndex = 0;
  private slashMatches: SlashCommandDef[] = [];
  private slashIndex = 0;
  private slashOpen = false;
  private slashScroll = 0;
  private slashQuery = "";

  private disposed = false;
  private exited = false;
  private resolveExit!: (code: number) => void;
  private exitPromise: Promise<number> = Promise.resolve(0);

  private readonly keyHandler = (key: KeyEvent) => this.onGlobalKey(key);
  private readonly resizeHandler = () => this.onResize();

  constructor(renderer: CliRenderer, ctx: AppContext, options: TuiAppOptions = {}) {
    this.renderer = renderer;
    this.ctx = ctx;
    this.options = options;
    this.colors = resolveTheme(ctx.config, ctx.config.theme).colors;
  }

  async init(): Promise<void> {
    this.exitPromise = new Promise<number>((resolve) => {
      this.resolveExit = resolve;
    });

    this.syntaxStyle = buildSyntaxStyle(this.colors, this.renderer.nativeScene);
    try {
      const ts = getTreeSitterClient();
      await ts.initialize();
      this.treeSitter = ts;
    } catch {
      this.treeSitter = null;
    }

    this.buildLayout();
    if (!this.ctx.config.tui.welcomeSeen) {
      const next = structuredClone(this.ctx.config);
      next.tui.welcomeSeen = true;
      this.ctx.config = next;
      try {
        writeConfigFile(this.ctx.paths, next);
      } catch {
      }
      this.notify("Welcome. Ctrl+K searches chats, / opens commands, Tab moves between panels and F1 lists every shortcut.", "info", 9000);
    }
    this.modal = new ModalHost(
      this.renderer,
      this.colors,
      (err) => this.notify(errorMessage(err), "error"),
      () => this.onModalClosed(),
    );
    this.root.add(this.modal.overlay);

    this.renderer.keyInput.on("keypress", this.keyHandler);
    this.renderer.on("resize", this.resizeHandler);

    this.sessions = this.ctx.library.listSessions(200);
    if (this.sessions.length === 0) {
      const created = createSessionWithDefaults(this.ctx.library, this.ctx.config);
      this.sessions = [created];
    }
    this.folders = this.ctx.library.listFolders();
    this.activeSessionId = this.sessions[0]!.id;
    this.sessionIndex = 0;
    this.loadActiveSession();
    this.applyResponsiveLayout();
    this.updateChrome();
    this.updateFocus();

    this.startBackgroundLoops();

    // Do not block first paint on the network refresh.
    void this.refreshModels({ announce: false });
    void this.sampleMonitor();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    if (this.downloadTimer) clearInterval(this.downloadTimer);
    this.stopDraftAnimation();
    this.monitorTimer = null;
    this.healthTimer = null;
    this.noticeTimer = null;
    this.downloadTimer = null;
    try {
      this.renderer.keyInput.off("keypress", this.keyHandler);
      this.renderer.off("resize", this.resizeHandler);
    } catch {
    }
    if (this.ctx.chat.isGenerating) this.ctx.chat.cancel();
    try {
      this.modal?.dispose();
    } catch {
    }
    try {
      await destroyTreeSitterClient();
    } catch {
    }
    if (this.options.ownsRenderer) {
      try {
        this.renderer.destroy();
      } catch {
      }
    }
  }

  waitForExit(): Promise<number> {
    return this.exitPromise;
  }

  private requestExit(code = 0): void {
    if (this.exited) return;
    this.exited = true;
    this.resolveExit(code);
  }

  private startBackgroundLoops(): void {
    const monitorMs = Math.max(500, this.ctx.config.monitorIntervalMs);
    this.monitorTimer = setInterval(() => void this.sampleMonitor(), monitorMs);
    this.healthTimer = setInterval(() => {
      if (this.healthBusy || this.disposed) return;
      void this.refreshModels({ announce: false });
    }, 12_000);
  }

  private get activeSession(): Session {
    return this.ctx.library.requireSession(this.activeSessionId);
  }

  private loadActiveSession(): void {
    this.messages = this.ctx.library.listMessages(this.activeSessionId);
    this.draftWidgets = null;
    this.pendingEditId = null;
    this.transcriptIndex = Math.max(0, this.messages.length - 1);
    this.sidebarRows = this.buildSidebarRows();
    const rowIndex = this.sidebarRows.findIndex((row) => row.kind === "session" && row.id === this.activeSessionId);
    if (rowIndex >= 0) this.sessionIndex = rowIndex;
    this.rebuildTranscript(true);
  }

  private buildLayout(): void {
    const c = this.colors;
    this.root = new BoxRenderable(this.renderer, {
      id: "lmterm-root",
      width: "100%",
      height: "100%",
      flexDirection: "column",
      backgroundColor: c.bg,
    });
    this.renderer.root.add(this.root);

    this.headerBox = new BoxRenderable(this.renderer, {
      id: "lmterm-header",
      width: "100%",
      height: 1,
      flexShrink: 0,
      flexDirection: "row",
      backgroundColor: c.bgAlt,
    });
    this.headerTitle = new TextRenderable(this.renderer, {
      id: "lmterm-header-title",
      content: plainStyled(" lmterm", { fg: c.accent, bold: true }),
      width: "auto",
      flexShrink: 0,
      height: 1,
      wrapMode: "none",
      bg: c.bgAlt,
    });
    this.headerSession = new TextRenderable(this.renderer, {
      id: "lmterm-header-session",
      content: "",
      flexGrow: 1,
      minWidth: 0,
      height: 1,
      wrapMode: "none",
      bg: c.bgAlt,
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) this.focusSidebar();
      },
    });
    this.headerBox.add(this.headerTitle);
    this.headerBox.add(this.headerSession);
    const addHeaderAction = (label: string, id: string, action: () => void) => {
      const button = new TextRenderable(this.renderer, {
        id: `lmterm-action-${id}`,
        content: plainStyled(` ${label} `, { fg: c.muted, bg: c.bgAlt }),
        width: "auto",
        height: 1,
        wrapMode: "none",
        onMouseDown: (event) => {
          if (event.button === MouseButton.LEFT) action();
        },
        onMouseOver: () => {
          button.content = plainStyled(` ${label} `, { fg: c.selectedFg, bg: c.accentSoft, bold: true });
        },
        onMouseOut: () => {
          button.content = plainStyled(` ${label} `, { fg: c.muted, bg: c.bgAlt });
        },
      });
      this.headerBox.add(button);
      this.headerButtons.push({ id, width: stringWidth(` ${label} `), element: button });
    };
    addHeaderAction("+ new", "new", () => void this.actionNewSession());
    addHeaderAction("chats", "chats", () => this.focusSidebar());
    addHeaderAction("models", "models", () => this.openDrawer("models"));
    addHeaderAction("settings", "settings", () => this.openSettingsModal());
    addHeaderAction("menu", "menu", () => this.openCommandPalette());
    this.headerStatus = new TextRenderable(this.renderer, {
      id: "lmterm-header-status",
      content: "",
      width: "auto",
      flexShrink: 0,
      height: 1,
      wrapMode: "none",
      bg: c.bgAlt,
    });
    this.headerBox.add(this.headerStatus);
    this.root.add(this.headerBox);

    this.bodyBox = new BoxRenderable(this.renderer, {
      id: "lmterm-body",
      width: "100%",
      flexGrow: 1,
      minHeight: 0,
      flexDirection: "row",
      backgroundColor: c.bg,
    });
    this.root.add(this.bodyBox);

    this.leftBox = new BoxRenderable(this.renderer, {
      id: "lmterm-sidebar",
      width: this.leftWidth(),
      height: "100%",
      flexShrink: 0,
      flexDirection: "column",
      border: true,
      borderColor: c.border,
      backgroundColor: c.panel,
      paddingLeft: 1,
      paddingRight: 1,
      visible: true,
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT && this.ctx.config.tui.leftCollapsed) this.focusSidebar();
      },
    });
    this.leftHeader = new TextRenderable(this.renderer, {
      id: "lmterm-sidebar-header",
      content: "",
      width: "100%",
      height: 1,
      wrapMode: "none",
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) this.cycleSortMode();
      },
    });
    this.leftScroll = new ScrollBoxRenderable(this.renderer, {
      id: "lmterm-sidebar-scroll",
      width: "100%",
      flexGrow: 1,
      minHeight: 1,
      scrollY: true,
      scrollX: false,
      stickyScroll: false,
      backgroundColor: "transparent",
    });
    this.leftActions = new BoxRenderable(this.renderer, {
      id: "lmterm-sidebar-actions",
      width: "100%",
      height: 1,
      flexShrink: 0,
      flexDirection: "row",
    });
    this.leftBox.add(this.leftHeader);
    this.leftBox.add(this.leftScroll);
    this.leftBox.add(this.leftActions);
    this.bodyBox.add(this.leftBox);

    this.mainBox = new BoxRenderable(this.renderer, {
      id: "lmterm-main",
      flexGrow: 1,
      minWidth: 0,
      height: "100%",
      flexDirection: "column",
      backgroundColor: c.bg,
    });
    this.bodyBox.add(this.mainBox);

    this.transcript = new ScrollBoxRenderable(this.renderer, {
      id: "lmterm-transcript",
      width: "100%",
      flexGrow: 1,
      minHeight: 1,
      backgroundColor: c.bg,
      stickyScroll: true,
      stickyStart: "bottom",
      scrollY: true,
      scrollX: false,
      paddingLeft: 2,
      paddingRight: 2,
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) this.focusInput();
      },
    });
    this.mainBox.add(this.transcript);

    this.slashBox = new BoxRenderable(this.renderer, {
      id: "lmterm-slash",
      width: "100%",
      height: 0,
      flexShrink: 0,
      flexDirection: "column",
      backgroundColor: c.panel,
      paddingLeft: 1,
      paddingRight: 1,
      visible: false,
    });
    this.slashText = new TextRenderable(this.renderer, {
      id: "lmterm-slash-text",
      content: "",
      width: "100%",
      height: 0,
      wrapMode: "none",
      onMouseScroll: (event) => {
        if (!this.slashOpen) return;
        const direction = event.scroll?.direction;
        if (direction !== "up" && direction !== "down") return;
        event.stopPropagation();
        this.moveSlashSelection(direction === "up" ? -1 : 1);
      },
    });
    this.slashBox.add(this.slashText);
    this.mainBox.add(this.slashBox);

    this.inputArea = new BoxRenderable(this.renderer, {
      id: "lmterm-input-area",
      width: "100%",
      height: 6,
      flexShrink: 0,
      flexDirection: "column",
      backgroundColor: c.bg,
      paddingLeft: 1,
      paddingRight: 1,
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) this.focusInput();
      },
    });
    this.attachBox = new BoxRenderable(this.renderer, {
      id: "lmterm-attachments",
      width: "100%",
      height: 1,
      flexShrink: 0,
      flexDirection: "row",
    });
    this.noticeRow = new TextRenderable(this.renderer, {
      id: "lmterm-notice",
      content: "",
      width: "100%",
      height: 1,
      wrapMode: "none",
      paddingLeft: 1,
    });
    this.textarea = new TextareaRenderable(this.renderer, {
      id: "lmterm-input",
      width: "100%",
      height: 3,
      initialValue: "",
      placeholder: "Message",
      backgroundColor: c.inputBg,
      textColor: c.text,
      focusedBackgroundColor: c.inputBg,
      focusedTextColor: c.text,
      placeholderColor: c.dim,
      keyBindings: [
        { name: "return", action: "submit" },
        { name: "kpenter", action: "submit" },
        { name: "linefeed", action: "submit" },
        { name: "return", shift: true, action: "newline" },
        { name: "kpenter", shift: true, action: "newline" },
      ],
    });
    this.textarea.onSubmit = () => this.submitInput();
    this.textarea.onContentChange = () => {
      this.drafts.set(this.activeSessionId, this.textarea.plainText);
      this.refreshSlashPalette();
    };
    this.modelLine = new TextRenderable(this.renderer, {
      id: "lmterm-model-line",
      content: "",
      width: "100%",
      height: 1,
      wrapMode: "none",
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) this.openModelPicker();
      },
    });
    this.inputArea.add(this.attachBox);
    this.inputArea.add(this.noticeRow);
    this.inputArea.add(this.textarea);
    this.inputArea.add(this.modelLine);
    this.mainBox.add(this.inputArea);

    this.drawerBox = new BoxRenderable(this.renderer, {
      id: "lmterm-drawer",
      position: "absolute",
      top: 0,
      right: 0,
      width: this.drawerWidth(),
      height: "100%",
      zIndex: 50,
      flexDirection: "column",
      border: true,
      borderColor: c.border,
      backgroundColor: c.panel,
      paddingLeft: 1,
      paddingRight: 1,
      visible: false,
    });
    this.drawerTabsBox = new BoxRenderable(this.renderer, {
      id: "lmterm-drawer-tabs",
      width: "100%",
      height: 1,
      flexShrink: 0,
      flexDirection: "row",
    });
    const makeTabArrow = (id: string, glyph: string, delta: 1 | -1): TextRenderable => {
      const arrow = new TextRenderable(this.renderer, {
        id,
        content: plainStyled(` ${glyph} `, { fg: this.colors.muted, bold: true }),
        width: "auto",
        height: 1,
        wrapMode: "none",
        onMouseDown: (event) => {
          if (event.button === MouseButton.LEFT) this.cycleDrawerTab(delta);
        },
        onMouseOver: () => {
          arrow.content = plainStyled(` ${glyph} `, { fg: this.colors.selectedFg, bg: this.colors.accentSoft, bold: true });
        },
        onMouseOut: () => {
          this.renderDrawerTabs();
        },
      });
      this.drawerTabsBox.add(arrow);
      return arrow;
    };
    this.drawerPrevTab = makeTabArrow("lmterm-drawer-tab-prev", "‹", -1);
    this.drawerTabLabel = new TextRenderable(this.renderer, {
      id: "lmterm-drawer-tab-label",
      content: "",
      width: "auto",
      height: 1,
      wrapMode: "none",
    });
    this.drawerTabsBox.add(this.drawerTabLabel);
    this.drawerNextTab = makeTabArrow("lmterm-drawer-tab-next", "›", 1);
    const spacer = new BoxRenderable(this.renderer, {
      id: "lmterm-drawer-spacer",
      flexGrow: 1,
      height: 1,
    });
    this.drawerTabsBox.add(spacer);
    this.drawerClose = new TextRenderable(this.renderer, {
      id: "lmterm-drawer-close",
      content: plainStyled(" × ", { fg: c.muted, bold: true }),
      width: "auto",
      height: 1,
      wrapMode: "none",
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) this.closeDrawer();
      },
      onMouseOver: () => {
        this.drawerClose.content = plainStyled(" × ", { fg: c.selectedFg, bg: c.accentSoft, bold: true });
      },
      onMouseOut: () => {
        this.drawerClose.content = plainStyled(" × ", { fg: c.muted, bold: true });
      },
    });
    this.drawerTabsBox.add(this.drawerClose);
    this.drawerBox.add(this.drawerTabsBox);

    this.drawerScroll = new ScrollBoxRenderable(this.renderer, {
      id: "lmterm-drawer-scroll",
      width: "100%",
      flexGrow: 1,
      minHeight: 1,
      scrollY: true,
      scrollX: false,
      stickyScroll: false,
      backgroundColor: "transparent",
    });
    this.drawerBox.add(this.drawerScroll);

    this.drawerActionsBox = new BoxRenderable(this.renderer, {
      id: "lmterm-drawer-actions",
      width: "100%",
      height: "auto",
      minHeight: 1,
      flexShrink: 0,
      flexDirection: "row",
      flexWrap: "wrap",
    });
    this.drawerBox.add(this.drawerActionsBox);

    this.bodyBox.add(this.drawerBox);
  }

  private drawerWidth(): number {
    const width = this.renderer.width || 80;
    const configured = Math.max(30, this.ctx.config.tui.sidebarWidth);
    return Math.min(configured, Math.max(14, width - 2));
  }

  private leftWidth(): number {
    if (this.ctx.config.tui.leftCollapsed) return 4;
    const total = this.renderer.width || 80;
    const configured = clamp(this.ctx.config.tui.leftWidth, 20, 48);
    return Math.min(configured, Math.max(16, total - 24));
  }

  private applyResponsiveLayout(): void {
    this.leftBox.width = this.leftWidth();
    this.drawerBox.width = this.drawerWidth();
    if (this.modal) this.modal.relayout();
    this.updateChrome();
  }

  private onResize(): void {
    if (this.disposed) return;
    this.applyResponsiveLayout();
    this.updateFocus();
    if (this.slashOpen) this.renderSlashPalette();
  }

  private updateChrome(): void {
    this.renderHeader();
    this.renderModelLine();
    this.renderAttachments();
    this.renderSidebar();
    this.renderDrawer();
    this.updateStatus();
  }

  private renderModelLine(): void {
    if (!this.modelLine) return;
    const c = this.colors;
    if (!this.ctx.config.tui.showModelLine) {
      this.modelLine.content = "";
      this.modelLine.visible = false;
      return;
    }
    this.modelLine.visible = true;
    const session = this.activeSession;
    const model = session.model ? this.models.find((item) => item.key === session.model) : undefined;
    const name = model?.display_name ?? session.model ?? "auto";
    const state = model ? (modelLoaded(model) ? "loaded" : "not loaded") : "no model selected";
    const width = Math.max(10, (this.renderer.width || 80) - this.leftWidth() - 8);
    const parts: ChunkPart[] = [
      [" ◇ model ", { fg: c.dim }],
      [truncate(name, Math.max(8, Math.min(46, width - 24))), { fg: session.model ? c.text : c.muted, bold: true }],
      [`  ${state}`, { fg: model ? (modelLoaded(model) ? c.success : c.dim) : c.warning }],
    ];
    if (session.generation.reasoning) parts.push([`  · reasoning ${session.generation.reasoning}`, { fg: c.dim }]);
    if (width >= 60) parts.push(["   click to switch · /model to change it", { fg: c.dim }]);
    this.modelLine.content = styled(parts);
  }

  private renderHeader(): void {
    if (!this.headerSession || !this.headerStatus) return;
    const c = this.colors;
    const session = this.activeSession;
    const title = session.title || "New chat";
    const width = this.renderer.width || 80;
    const bg = { bg: c.bgAlt };
    const loadedCount = this.models.filter((m) => modelLoaded(m)).length;
    const tone = this.online ? c.success : c.error;
    const status: ChunkPart[] = [
      [" ", { ...bg }],
      [this.online ? "● online" : "○ offline", { fg: tone, bold: true, ...bg }],
    ];
    if (this.online) status.push([` ${loadedCount}/${this.models.length} `, { fg: c.dim, ...bg }]);
    else status.push([" ", { ...bg }]);
    this.headerStatus.content = styled(status);

    const statusWidth = this.online ? 13 : 11;
    const room = Math.max(0, width - 7 - statusWidth);
    const priority = ["menu", "new", "models", "chats", "settings"];
    let used = 0;
    const ordered = [...this.headerButtons].sort((a, b) => priority.indexOf(a.id) - priority.indexOf(b.id));
    for (const item of ordered) {
      const rank = priority.indexOf(item.id);
      const mustShow = rank <= 1 && room >= 12;
      const fits = mustShow || used + item.width <= room;
      item.element.visible = fits && rank >= 0;
      if (item.element.visible) used += item.width;
    }
    const titleRoom = Math.max(0, room - used);
    this.headerSession.content =
      titleRoom > 4 ? plainStyled(`  ·  ${truncate(title, titleRoom)}`, { fg: c.muted, ...bg }) : plainStyled("", { ...bg });
  }

  private presetNameFor(session: Session): string | null {
    if (!session.presetId) return null;
    return this.ctx.library.getPreset(session.presetId)?.name ?? null;
  }

  private paintNotice(width: number): ReturnType<typeof plainStyled> {
    if (!this.notice) return plainStyled("", {});
    const tone = this.notice.tone;
    const color =
      tone === "error" ? this.colors.error : tone === "warning" ? this.colors.warning : tone === "success" ? this.colors.success : this.colors.muted;
    const prefix = tone === "error" ? "✖ " : tone === "warning" ? "! " : tone === "success" ? "✓ " : "· ";
    return plainStyled(` ${prefix}${truncate(this.notice.text, width - 3)}`, { fg: color });
  }

  private updateStatus(): void {
    const width = Math.max(12, (this.renderer.width || 80) - this.leftWidth() - 6);
    if (this.generating && this.draft) {
      if (this.notice) {
        this.noticeRow.content = this.paintNotice(width);
        return;
      }
      const d = this.draft;
      const elapsed = Math.max(0, (Date.now() - d.startedAt) / 1000);
      const bits: string[] = [`● ${phaseLabel(d.phase)}`];
      if (d.progress !== undefined) bits.push(formatPercent(d.progress));
      bits.push(formatDuration(elapsed));
      if (d.phase === "generating" || d.phase === "fallback") {
        const chars = d.content.length + d.reasoning.length;
        if (chars > 0) bits.push(`${chars} chars`);
      }
      if (d.detail && d.phase !== "generating") bits.push(d.detail);
      bits.push("Esc to cancel");
      this.noticeRow.content = plainStyled(` ${truncate(bits.join(" · "), width - 1)}`, { fg: this.colors.accent });
      return;
    }
    if (this.loadingModel) {
      this.noticeRow.content = plainStyled(` Loading ${truncate(this.loadingModel, width - 30)}…`, { fg: this.colors.accent });
      return;
    }
    if (this.download) {
      const dl = this.download;
      const bits = [`↓ ${truncateMiddle(dl.model, 36)}`, dl.status];
      if (dl.totalBytes && dl.downloadedBytes !== null) {
        const pct = dl.totalBytes > 0 ? (dl.downloadedBytes / dl.totalBytes) * 100 : null;
        bits.push(`${formatPercent(pct)} (${formatBytes(dl.downloadedBytes)}/${formatBytes(dl.totalBytes)})`);
      } else if (dl.downloadedBytes !== null) {
        bits.push(formatBytes(dl.downloadedBytes));
      }
      if (dl.bytesPerSecond !== null) bits.push(formatRate(dl.bytesPerSecond));
      this.noticeRow.content = plainStyled(` ${truncate(bits.join(" · "), width - 1)}`, { fg: this.colors.accent });
      return;
    }
    if (this.notice) {
      this.noticeRow.content = this.paintNotice(width);
      return;
    }
    if (this.pendingEditId !== null) {
      this.noticeRow.content = plainStyled(` ${truncate("Editing your last message — Enter to resend, Esc to cancel", width - 1)}`, { fg: this.colors.warning });
      return;
    }
    if (!this.online && this.headerDetail) {
      this.noticeRow.content = plainStyled(` ○ LM Studio is unreachable — ${truncate(this.headerDetail, Math.max(4, width - 30))}`, { fg: this.colors.error });
      return;
    }
    this.noticeRow.content = plainStyled(` ${truncate(`Ctrl+K search chats · / commands · ${this.shortcutLabel("help")} help`, width - 1)}`, { fg: this.colors.dim });
  }

  private notify(text: string, tone: NoticeTone = "info", ttlMs = 6000): void {
    if (this.disposed) return;
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return;
    this.notice = { text: clean, tone };
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      this.notice = null;
      this.updateStatus();
    }, ttlMs);
    this.updateStatus();
  }

  private onModalClosed(): void {
    if (this.disposed) return;
    if (!this.modal.isOpen) this.focusInput();
  }

  private focusInput(): void {
    const changed = this.focus !== "input" || this.drawerOpen;
    this.focus = "input";
    this.drawerOpen = false;
    if (changed) {
      this.updateFocus();
    } else if (!this.modal?.isOpen) {
      this.textarea.focus();
    }
  }

  private openDrawer(tab: DrawerTab): void {
    if (tab === "system" && !this.ctx.config.tui.monitorPanel) return;
    if (tab !== this.drawerTab) this.drawerRowIndex = 0;
    this.focus = tab === "models" ? "models" : "system";
    this.drawerOpen = true;
    this.drawerTab = tab;
    this.closeSlashPalette();
    if (tab === "models") this.syncModelIndexToSession();
    this.updateFocus();
  }

  private drawerTabOrder(): DrawerTab[] {
    return this.ctx.config.tui.monitorPanel
      ? ["models", "prompt", "presets", "mcp", "skills", "system"]
      : ["models", "prompt", "presets", "mcp", "skills"];
  }

  private cycleDrawerTab(dir: 1 | -1): void {
    const order = this.drawerTabOrder();
    const idx = order.indexOf(this.drawerTab);
    const next = order[(idx + dir + order.length) % order.length]!;
    this.openDrawer(next);
  }

  private focusSidebar(): void {
    this.drawerOpen = false;
    if (this.ctx.config.tui.leftCollapsed) {
      const next = structuredClone(this.ctx.config);
      next.tui.leftCollapsed = false;
      this.ctx.config = next;
      this.savePreferences(next, "Chat sidebar");
    }
    this.focus = "sessions";
    this.sidebarRows = this.buildSidebarRows();
    const idx = this.sidebarRows.findIndex((row) => row.kind === "session" && row.id === this.activeSessionId);
    this.sessionIndex = idx >= 0 ? idx : clamp(this.sessionIndex, 0, Math.max(0, this.sidebarRows.length - 1));
    this.updateFocus();
  }

  private closeDrawer(): void {
    if (!this.drawerOpen && this.focus === "input") {
      if (!this.modal?.isOpen) this.textarea.focus();
      return;
    }
    this.drawerOpen = false;
    this.focus = "input";
    this.updateFocus();
  }

  private setFocus(focus: PanelFocus): void {
    if (focus === "input") {
      this.focusInput();
      return;
    }
    if (focus === "transcript") {
      this.drawerOpen = false;
      this.focus = "transcript";
      this.transcriptIndex = clamp(this.transcriptIndex, 0, Math.max(0, this.messages.length - 1));
      this.updateFocus();
      this.rebuildTranscript(false);
      return;
    }
    if (focus === "sessions") {
      this.focusSidebar();
      return;
    }
    this.openDrawer(focus === "models" ? "models" : "system");
  }

  private updateFocus(): void {
    if (!this.textarea) return;
    const modalOpen = Boolean(this.modal?.isOpen);
    if (this.drawerOpen && this.focus === "input") this.drawerOpen = false;
    this.leftBox.visible = true;
    this.leftBox.width = this.leftWidth();
    this.leftBox.borderColor = this.focus === "sessions" ? this.colors.borderFocus : this.colors.border;
    this.drawerBox.visible = this.drawerOpen;
    this.drawerBox.borderColor = this.focus === "input" ? this.colors.border : this.colors.borderFocus;
    if (this.focus === "input" && !modalOpen) this.textarea.focus();
    else this.textarea.blur();
    this.renderSidebar();
    this.renderDrawer();
  }

  private cycleFocus(dir: 1 | -1): void {
    const drawerFocused = this.drawerOpen && this.focus !== "input" && this.focus !== "transcript" && this.focus !== "sessions";
    const order: PanelFocus[] = ["input", "transcript", "sessions", "models"];
    const idx = order.indexOf(drawerFocused ? "models" : this.focus);
    const next = idx < 0 ? (dir > 0 ? "input" : "models") : order[(idx + dir + order.length) % order.length]!;
    if (next === "models") this.openDrawer(this.drawerTab);
    else this.setFocus(next);
  }

  private syncModelIndexToSession(): void {
    const session = this.activeSession;
    if (session.model) {
      const idx = this.models.findIndex((m) => m.key === session.model);
      if (idx >= 0) {
        this.modelIndex = idx;
        return;
      }
    }
    this.modelIndex = clamp(this.modelIndex, 0, Math.max(0, this.models.length - 1));
  }

  private renderDrawerTabs(): void {
    if (!this.drawerTabLabel || !this.drawerPrevTab || !this.drawerNextTab) return;
    const c = this.colors;
    const order = this.drawerTabOrder();
    const active = order.includes(this.drawerTab) ? this.drawerTab : order[0]!;
    const loadedCount = this.models.filter((m) => modelLoaded(m)).length;
    const labels: Record<DrawerTab, string> = {
      models: `models ${loadedCount}/${this.models.length}`,
      prompt: "prompt",
      presets: "presets",
      mcp: "mcp",
      skills: "skills",
      system: "system",
    };
    const index = order.indexOf(active) + 1;
    const width = this.drawerWidth();
    const compact = width < 24;
    const room = Math.max(1, width - (compact ? 8 : 11));
    const count = `${index}/${order.length}`;
    const label = truncate(labels[active], room);
    this.drawerTabLabel.content = styled([
      [`${compact ? "" : " "}${label}${compact ? "" : " "}`, { fg: c.selectedFg, bg: c.accentSoft, bold: true }],
      ...(!compact && count.length + label.length + 3 <= room ? ([[` ${count} `, { fg: c.dim }]] as ChunkPart[]) : []),
    ]);
    this.drawerPrevTab.content = plainStyled(compact ? "‹" : " ‹ ", { fg: c.muted, bold: true });
    this.drawerNextTab.content = plainStyled(compact ? "›" : " › ", { fg: c.muted, bold: true });
    this.drawerClose.visible = !compact;
  }

  private addDrawerAction(label: string, id: string, action: () => void): void {
    const c = this.colors;
    const button = new TextRenderable(this.renderer, {
      id: `lmterm-drawer-action-${id}`,
      content: plainStyled(` ${label} `, { fg: c.muted, bg: c.panel }),
      width: "auto",
      height: 1,
      wrapMode: "none",
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) action();
      },
      onMouseOver: () => {
        button.content = plainStyled(` ${label} `, { fg: c.selectedFg, bg: c.accentSoft, bold: true });
      },
      onMouseOut: () => {
        button.content = plainStyled(` ${label} `, { fg: c.muted, bg: c.panel });
      },
    });
    this.drawerActionsBox.add(button);
  }

  private renderDrawer(): void {
    if (!this.drawerBox || !this.drawerScroll) return;
    const c = this.colors;
    const width = this.drawerWidth();
    this.drawerBox.width = width;
    this.drawerBox.visible = this.drawerOpen;
    this.renderDrawerTabs();
    this.drawerBox.borderColor = this.focus === "input" ? c.border : c.borderFocus;
    clearChildren(this.drawerScroll);
    clearChildren(this.drawerActionsBox);
    this.drawerRows = [];
    if (!this.drawerOpen) return;
    const inner = Math.max(8, width - 4);
    if (this.drawerTab === "models") this.renderModelsDrawer(inner);
    else if (this.drawerTab === "prompt") this.renderPromptDrawer(inner);
    else if (this.drawerTab === "presets") this.renderPresetsDrawer(inner);
    else if (this.drawerTab === "mcp") this.renderMcpDrawer(inner);
    else if (this.drawerTab === "skills") this.renderSkillsDrawer(inner);
    else this.renderSystemDrawer(inner);
  }

  private sortedSessions(): Session[] {
    const mode = this.ctx.config.tui.sortMode;
    const list = [...this.sessions];
    list.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (mode === "title") return (a.title || "").localeCompare(b.title || "", undefined, { sensitivity: "base" }) || b.updatedAt - a.updatedAt;
      if (mode === "created") return b.createdAt - a.createdAt;
      return b.updatedAt - a.updatedAt;
    });
    return list;
  }

  private sidebarSessionRow(session: Session, depth: number): SidebarRow {
    return { kind: "session", id: session.id, label: session.title || "New chat", folderId: session.folderId, depth, pinned: session.pinned };
  }

  private buildSidebarRows(): SidebarRow[] {
    const sessions = this.sortedSessions();
    const rows: SidebarRow[] = [];
    for (const folder of this.folders) {
      rows.push({ kind: "folder", id: folder.id, label: folder.name, collapsed: folder.collapsed, depth: 0 });
      if (folder.collapsed) continue;
      for (const session of sessions.filter((item) => item.folderId === folder.id)) rows.push(this.sidebarSessionRow(session, 1));
    }
    for (const session of sessions.filter((item) => !item.folderId || !this.folders.some((folder) => folder.id === item.folderId))) {
      rows.push(this.sidebarSessionRow(session, 0));
    }
    return rows;
  }

  private renderSidebar(): void {
    if (!this.leftBox || !this.leftScroll) return;
    const c = this.colors;
    this.sidebarRows = this.buildSidebarRows();
    this.sessionIndex = clamp(this.sessionIndex, 0, Math.max(0, this.sidebarRows.length - 1));
    const sortLabel = this.ctx.config.tui.sortMode;
    this.leftHeader.content = styled([
      [` chats`, { fg: c.accent, bold: true }],
      [` · ${sortLabel} `, { fg: c.dim }],
      [`${this.sessions.length}`, { fg: c.muted }],
    ]);
    clearChildren(this.leftScroll);
    clearChildren(this.leftActions);
    if (!this.leftBox.visible) return;
    if (this.ctx.config.tui.leftCollapsed) {
      this.leftHeader.content = "";
      this.leftBox.paddingLeft = 0;
      this.leftBox.paddingRight = 0;
      const expand = new TextRenderable(this.renderer, {
        id: "lmterm-sidebar-expand",
        content: plainStyled(" »", { fg: c.muted, bold: true }),
        width: "100%",
        height: 1,
        wrapMode: "none",
        onMouseDown: (event) => {
          if (event.button !== MouseButton.LEFT) return;
          event.stopPropagation();
          this.focusSidebar();
        },
      });
      this.leftScroll.add(expand);
      return;
    }
    this.leftBox.paddingLeft = 1;
    this.leftBox.paddingRight = 1;
    const inner = Math.max(8, this.leftWidth() - 4);
    if (this.sidebarRows.length === 0) {
      this.leftScroll.add(
        new TextRenderable(this.renderer, {
          id: "lmterm-sidebar-empty",
          content: plainStyled("  no chats yet", { fg: c.dim }),
          width: "100%",
          height: 1,
          wrapMode: "none",
        }),
      );
    }
    let selectedRow: TextRenderable | null = null;
    this.sidebarRows.forEach((row, index) => {
      const selected = index === this.sessionIndex && this.focus === "sessions";
      const indent = "  ".repeat(row.depth);
      let normal;
      let text: string;
      if (row.kind === "folder") {
        const count = this.sessions.filter((session) => session.folderId === row.id).length;
        const arrow = row.collapsed ? "▸" : "▾";
        text = padEndDisplay(`${indent}${arrow} ${truncate(row.label, Math.max(4, inner - 6))} ${count}`, inner);
        normal = plainStyled(text, { fg: selected ? c.selectedFg : c.text, bg: selected ? c.selectedBg : undefined, bold: true });
      } else {
        const active = row.id === this.activeSessionId;
        const marker = selected ? "› " : active ? "• " : "  ";
        const pin = row.pinned ? "★ " : "";
        const titleWidth = Math.max(4, inner - stringWidth(indent) - stringWidth(marker) - stringWidth(pin));
        text = padEndDisplay(`${indent}${marker}${pin}${truncate(row.label, titleWidth)}`, inner);
        normal = selected
          ? plainStyled(text, { fg: c.selectedFg, bg: c.selectedBg, bold: true })
          : styled([
              [`${indent}${marker}`, { fg: active ? c.accent : c.dim }],
              [`${pin}${truncate(row.label, titleWidth)}`, { fg: active ? c.text : c.muted, bold: active }],
              [" ".repeat(Math.max(0, inner - stringWidth(indent) - stringWidth(marker) - stringWidth(pin) - stringWidth(truncate(row.label, titleWidth)))), { fg: c.muted }],
            ]);
      }
      const hovered = plainStyled(text, { fg: c.selectedFg, bg: c.accentSoft, bold: true });
      const element = new TextRenderable(this.renderer, {
        id: `lmterm-sidebar-${row.kind}-${row.id}`,
        content: normal,
        width: "100%",
        height: 1,
        wrapMode: "none",
        onMouseDown: (event) => {
          if (event.button !== MouseButton.LEFT) return;
          event.stopPropagation();
          this.sessionIndex = index;
          this.focus = "sessions";
          if (row.kind === "folder") {
            const folder = this.libraryFolder(row.id);
            if (folder) this.ctx.library.setFolderCollapsed(folder.id, !folder.collapsed);
            this.refreshSessionsFromLibrary(this.activeSessionId);
            this.updateFocus();
          } else {
            this.switchSession(row.id);
          }
        },
        onMouseOver: () => {
          element.content = hovered;
        },
        onMouseOut: () => {
          element.content = normal;
        },
      });
      this.leftScroll.add(element);
      if (index === this.sessionIndex) selectedRow = element;
    });
    if (selectedRow) {
      try {
        this.leftScroll.scrollChildIntoView(selectedRow, { align: "nearest" });
      } catch {
      }
    }
    const room = this.leftWidth();
    this.addSidebarAction("+", "new", () => void this.actionNewSession());
    if (room >= 38) {
      this.addSidebarAction("find", "search", () => this.openSearchModal());
      this.addSidebarAction("dir", "folder", () => this.promptCreateFolder());
      this.addSidebarAction("move", "move", () => this.promptMoveSession());
      this.addSidebarAction("pin", "pin", () => this.toggleSelectedPin());
      this.addSidebarAction("ren", "rename", () => this.promptRenameSelected());
      this.addSidebarAction("del", "delete", () => this.promptDeleteSelected());
    } else if (room >= 24) {
      this.addSidebarAction("⌕", "search", () => this.openSearchModal());
      this.addSidebarAction("▸", "folder", () => this.promptCreateFolder());
      this.addSidebarAction("→", "move", () => this.promptMoveSession());
      this.addSidebarAction("★", "pin", () => this.toggleSelectedPin());
      this.addSidebarAction("✎", "rename", () => this.promptRenameSelected());
      this.addSidebarAction("×", "delete", () => this.promptDeleteSelected());
    }
    this.addSidebarAction("‹", "narrow", () => this.resizeSidebar(-4));
    this.addSidebarAction("›", "wider", () => this.resizeSidebar(4));
  }

  private libraryFolder(id: string): Folder | null {
    return this.folders.find((folder) => folder.id === id) ?? null;
  }

  private addSidebarAction(label: string, id: string, action: () => void): void {
    const c = this.colors;
    const button = new TextRenderable(this.renderer, {
      id: `lmterm-sidebar-action-${id}`,
      content: plainStyled(` ${label}`, { fg: c.muted, bg: c.panel }),
      width: "auto",
      height: 1,
      wrapMode: "none",
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) action();
      },
      onMouseOver: () => {
        button.content = plainStyled(` ${label}`, { fg: c.selectedFg, bg: c.accentSoft, bold: true });
      },
      onMouseOut: () => {
        button.content = plainStyled(` ${label}`, { fg: c.muted, bg: c.panel });
      },
    });
    this.leftActions.add(button);
  }

  private selectedSidebarRow(): SidebarRow | undefined {
    return this.sidebarRows[this.sessionIndex];
  }

  private cycleSortMode(): void {
    const order: SessionSort[] = ["updated", "created", "title"];
    const current = order.indexOf(this.ctx.config.tui.sortMode);
    const next = order[(current + 1) % order.length]!;
    const config = structuredClone(this.ctx.config);
    config.tui.sortMode = next;
    this.ctx.config = config;
    try {
      writeConfigFile(this.ctx.paths, config);
    } catch (err) {
      this.notify(errorMessage(err), "error");
    }
    this.renderSidebar();
    this.notify(`Chats sorted by ${next}.`, "success", 2000);
  }

  private promptCreateFolder(): void {
    this.openInputModal({
      title: "New folder",
      label: "Folder name:",
      placeholder: "Work",
      help: "Enter create · Esc cancel",
      validate: (value) => {
        const name = value.trim();
        if (!name) return "Folder name cannot be empty.";
        if (this.ctx.library.getFolder(name)) return `A folder named “${name}” already exists.`;
        return null;
      },
      onSubmit: (value) => {
        try {
          const folder = this.ctx.library.createFolder(value.trim());
          this.folders = this.ctx.library.listFolders();
          this.refreshSessionsFromLibrary(this.activeSessionId);
          this.notify(`Created folder “${folder.name}”.`, "success", 2500);
        } catch (err) {
          this.notify(errorMessage(err), "error");
        }
      },
      onCancel: () => this.focusSidebar(),
    });
  }

  private promptMoveSession(): void {
    const row = this.selectedSidebarRow();
    const sessionId = row?.kind === "session" ? row.id : this.activeSessionId;
    const session = this.sessions.find((item) => item.id === sessionId);
    if (!session) return;
    const items: ModalItem[] = [
      { id: "__none__", label: "(no folder)", hint: session.folderId ? "move out of its folder" : "already unfiled" },
      ...this.folders.map((folder) => ({ id: folder.id, label: folder.name, hint: `${this.sessions.filter((s) => s.folderId === folder.id).length} chats` })),
    ];
    this.openListModal({
      title: `Move “${session.title || "New chat"}”`,
      subtitle: "Pick a folder",
      items,
      maxVisible: 10,
      selectedIndex: Math.max(0, items.findIndex((item) => item.id === (session.folderId ?? "__none__"))),
      help: "Enter move · Esc cancel",
      onSelect: (item) => {
        try {
          this.ctx.library.moveSession(session.id, item.id === "__none__" ? null : item.id);
          this.refreshSessionsFromLibrary(this.activeSessionId);
          this.updateChrome();
          this.notify(item.id === "__none__" ? "Moved the chat out of its folder." : `Moved the chat to “${item.label}”.`, "success", 2500);
        } catch (err) {
          this.notify(errorMessage(err), "error");
        }
      },
      onClose: () => this.focusSidebar(),
    });
  }

  private toggleSelectedPin(): void {
    const row = this.selectedSidebarRow();
    const sessionId = row?.kind === "session" ? row.id : this.activeSessionId;
    const session = this.sessions.find((item) => item.id === sessionId);
    if (!session) return;
    try {
      this.ctx.library.setSessionPinned(session.id, !session.pinned);
      this.refreshSessionsFromLibrary(this.activeSessionId);
      this.updateChrome();
      this.notify(session.pinned ? "Unpinned the chat." : "Pinned the chat to the top.", "success", 2000);
    } catch (err) {
      this.notify(errorMessage(err), "error");
    }
  }

  private promptRenameSelected(): void {
    const row = this.selectedSidebarRow();
    if (row?.kind === "folder") {
      const folder = this.libraryFolder(row.id);
      if (!folder) return;
      this.openInputModal({
        title: "Rename folder",
        label: "Folder name:",
        initialValue: folder.name,
        help: "Enter save · Esc cancel",
        validate: (value) => (value.trim() ? null : "Folder name cannot be empty."),
        onSubmit: (value) => {
          try {
            this.ctx.library.renameFolder(folder.id, value.trim());
            this.folders = this.ctx.library.listFolders();
            this.refreshSessionsFromLibrary(this.activeSessionId);
            this.notify("Folder renamed.", "success", 2000);
          } catch (err) {
            this.notify(errorMessage(err), "error");
          }
        },
        onCancel: () => this.focusSidebar(),
      });
      return;
    }
    if (row?.kind === "session") {
      this.promptRenameSession(row.id);
      return;
    }
    this.promptRenameSession(this.activeSessionId);
  }

  private promptDeleteSelected(): void {
    const row = this.selectedSidebarRow();
    if (row?.kind === "folder") {
      const folder = this.libraryFolder(row.id);
      if (!folder) return;
      const count = this.sessions.filter((session) => session.folderId === folder.id).length;
      this.openConfirmModal({
        title: "Delete folder",
        message: `Delete the folder “${folder.name}”${count > 0 ? `? Its ${count} chat${count === 1 ? "" : "s"} will be moved out, not deleted` : ""}.`,
        confirmLabel: "Delete",
        danger: true,
        onConfirm: () => {
          try {
            this.ctx.library.deleteFolder(folder.id);
            this.folders = this.ctx.library.listFolders();
            this.refreshSessionsFromLibrary(this.activeSessionId);
            this.notify("Folder deleted.", "success", 2000);
          } catch (err) {
            this.notify(errorMessage(err), "error");
          }
        },
        onCancel: () => this.focusSidebar(),
      });
      return;
    }
    if (row?.kind === "session") {
      this.promptDeleteSession(row.id);
      return;
    }
    this.promptDeleteSession(this.activeSessionId);
  }

  private renderModelsDrawer(inner: number): void {
    const c = this.colors;
    if (this.models.length === 0) {
      this.drawerScroll.add(
        new TextRenderable(this.renderer, {
          id: "lmterm-model-empty",
          content: plainStyled(truncate("  no models found", inner), { fg: c.dim }),
          width: "100%",
          height: 1,
          wrapMode: "none",
        }),
      );
    }
    let selectedRow: TextRenderable | null = null;
    this.models.forEach((model, i) => {
      const selected = i === this.modelIndex && this.focus === "models";
      const isCurrent = model.key === this.activeSession.model;
      const loaded = modelLoaded(model);
      const usable = model.type === "llm";
      const marker = selected ? "› " : isCurrent ? "• " : "  ";
      const dot = loaded ? "● " : "○ ";
      const suffix = isCurrent ? " *" : "";
      const nameWidth = Math.max(4, inner - stringWidth(marker) - stringWidth(dot) - stringWidth(suffix));
      const name = truncate(model.display_name || model.key, nameWidth);
      const text = padEndDisplay(`${marker}${dot}${name}${suffix}`, inner);
      let normal;
      if (selected) {
        normal = plainStyled(text, { fg: c.selectedFg, bg: c.selectedBg, bold: true });
      } else if (!usable) {
        normal = plainStyled(text, { fg: c.dim });
      } else {
        const used = stringWidth(marker) + stringWidth(dot) + stringWidth(name) + stringWidth(suffix);
        const tail = used < inner ? " ".repeat(inner - used) : "";
        normal = styled([
          [marker, { fg: c.dim }],
          [dot, { fg: loaded ? c.success : c.dim }],
          [name, { fg: isCurrent ? c.text : c.muted, bold: isCurrent }],
          [suffix, { fg: c.accent }],
          [tail, { fg: c.muted }],
        ]);
      }
      const hovered = plainStyled(text, { fg: c.selectedFg, bg: c.accentSoft, bold: true });
      const row = new TextRenderable(this.renderer, {
        id: `lmterm-model-${i}`,
        content: normal,
        width: "100%",
        height: 1,
        wrapMode: "none",
        onMouseDown: (event) => {
          if (event.button !== MouseButton.LEFT) return;
          this.modelIndex = i;
          this.assignModel(model.key);
        },
        onMouseOver: () => {
          row.content = hovered;
        },
        onMouseOut: () => {
          row.content = normal;
        },
      });
      this.drawerScroll.add(row);
      if (i === this.modelIndex) selectedRow = row;
    });
    if (selectedRow) {
      try {
        this.drawerScroll.scrollChildIntoView(selectedRow, { align: "nearest" });
      } catch {
      }
    }
    this.addDrawerAction("manage", "models-manage", () => this.openModelManager(this.activeSession.model ?? undefined));
    this.addDrawerAction("refresh", "models-refresh", () => void this.refreshModels({ announce: true }));
    this.addDrawerAction("download", "models-download", () => this.promptDownloadModel());
    this.addDrawerAction("hf search", "models-hf", () => this.openHfSearch());
    this.addDrawerAction("downloads", "models-downloads", () => this.openDownloadsCenter());
  }

  private addDrawerRow(id: string, text: string, options: { fg: string; bold?: boolean }, onClick: () => void): TextRenderable {
    const c = this.colors;
    const index = this.drawerRows.length;
    this.drawerRows.push({ select: onClick });
    const selected = this.drawerTab !== "models" && this.drawerTab !== "system" && this.focus === "system" && index === this.drawerRowIndex;
    const normal = selected ? plainStyled(text, { fg: c.selectedFg, bg: c.accentSoft, bold: true }) : plainStyled(text, options);
    const row = new TextRenderable(this.renderer, {
      id: `lmterm-drawer-row-${id}`,
      content: normal,
      width: "100%",
      height: 1,
      wrapMode: "none",
      onMouseDown: (event) => {
        if (event.button !== MouseButton.LEFT) return;
        event.stopPropagation();
        this.drawerRowIndex = index;
        onClick();
      },
      onMouseOver: () => {
        row.content = plainStyled(text, { fg: c.selectedFg, bg: c.accentSoft, bold: true });
      },
      onMouseOut: () => {
        row.content = normal;
      },
    });
    this.drawerScroll.add(row);
    return row;
  }

  private renderPromptDrawer(inner: number): void {
    const c = this.colors;
    const session = this.activeSession;
    const preset = session.presetId ? this.ctx.library.getPreset(session.presetId) : null;
    const skills = this.ctx.library.listSkills().filter((skill) => session.skillIds.includes(skill.id));
    this.addDrawerRow("prompt-head", truncate("system prompt", inner), { fg: c.accent, bold: true }, () => this.openParamsModal());
    const promptText = session.systemPrompt.trim() || "(empty — the model's own chat template is used)";
    for (const line of wrapRows(promptText, Math.max(8, inner - 2), 8)) {
      this.drawerScroll.add(
        new TextRenderable(this.renderer, {
          id: `lmterm-prompt-line-${line.index}`,
          content: plainStyled(` ${line.text}`, { fg: session.systemPrompt.trim() ? c.muted : c.dim }),
          width: "100%",
          height: 1,
          wrapMode: "none",
          onMouseDown: (event) => {
            if (event.button === MouseButton.LEFT) this.openParamsModal();
          },
        }),
      );
    }
    this.drawerScroll.add(
      new TextRenderable(this.renderer, {
        id: "lmterm-prompt-gap",
        content: plainStyled("", {}),
        width: "100%",
        height: 1,
      }),
    );
    const params: ChunkPart[] = [[" ", {}], ["preset  ", { fg: c.dim }], [preset?.name ?? "none", { fg: preset ? c.text : c.muted }]];
    this.drawerScroll.add(
      new TextRenderable(this.renderer, {
        id: "lmterm-prompt-preset",
        content: styled([...params, [`\n `, {}], ["skills  ", { fg: c.dim }], [skills.length ? skills.map((skill) => skill.name).join(", ") : "none", { fg: skills.length ? c.text : c.muted }]]),
        width: "100%",
        height: "auto",
        wrapMode: "word",
        onMouseDown: (event) => {
          if (event.button === MouseButton.LEFT) this.openDrawer("skills");
        },
      }),
    );
    const generation = session.generation;
    const bits = [
      `temperature ${generation.temperature ?? "default"}`,
      `top_p ${generation.topP ?? "default"}`,
      `max_output ${generation.maxOutputTokens ?? "default"}`,
      `reasoning ${generation.reasoning ?? "default"}`,
    ];
    this.drawerScroll.add(
      new TextRenderable(this.renderer, {
        id: "lmterm-prompt-params",
        content: plainStyled(wrapText(` ${bits.join(" · ")}`, Math.max(8, inner - 1)), { fg: c.dim }),
        width: "100%",
        height: "auto",
        wrapMode: "word",
      }),
    );
    this.addDrawerAction("edit params", "prompt-edit", () => this.openParamsModal());
    this.addDrawerAction("presets", "prompt-presets", () => this.openDrawer("presets"));
    this.addDrawerAction("skills", "prompt-skills", () => this.openDrawer("skills"));
  }

  private renderPresetsDrawer(inner: number): void {
    const c = this.colors;
    const presets = this.ctx.library.listPresets();
    const session = this.activeSession;
    this.addDrawerRow("presets-head", truncate(" presets", inner), { fg: c.accent, bold: true }, () => this.openPresetsModal());
    if (presets.length === 0) {
      this.addDrawerRow("presets-empty", truncate(" no presets yet", inner), { fg: c.dim }, () => this.openPresetsModal());
    }
    for (const preset of presets) {
      const current = preset.id === session.presetId;
      this.addDrawerRow(
        `preset-${preset.id}`,
        truncate(`${current ? "•" : " "} ${preset.name}${preset.model ? `  · ${preset.model}` : ""}`, inner),
        { fg: current ? c.text : c.muted, bold: current },
        () => this.actionApplyPreset(preset.id),
      );
    }
    this.addDrawerAction("manage", "presets-manage", () => this.openPresetsModal());
  }

  private renderMcpDrawer(inner: number): void {
    const c = this.colors;
    const session = this.activeSession;
    this.addDrawerRow("mcp-head", truncate(" mcp servers", inner), { fg: c.accent, bold: true }, () => this.openMcpModal());
    const plugins = readConfiguredMcpPlugins(this.ctx.paths).plugins;
    if (session.integrations.length === 0) {
      this.addDrawerRow("mcp-empty", truncate(" no servers for this chat", inner), { fg: c.dim }, () => this.openMcpModal());
    }
    for (const integration of session.integrations) {
      const id = integration.type === "plugin" ? integration.id : integration.serverId;
      const label = integration.type === "plugin" ? integration.id : this.ctx.library.getMcpServer(integration.serverId)?.label ?? integration.serverId;
      const tools = integration.allowed_tools?.length ? `  ${integration.allowed_tools.length} tools` : "";
      this.addDrawerRow(`mcp-${integration.type}-${id}`, truncate(` ● ${label}${tools}`, inner), { fg: c.muted }, () => this.openMcpModal());
    }
    if (plugins.length > 0 && session.integrations.length === 0) {
      this.addDrawerRow("mcp-hint", truncate(` ${plugins.length} LM Studio plugins available`, inner), { fg: c.dim }, () => this.openMcpModal());
    }
    this.addDrawerAction("choose", "mcp-choose", () => this.openMcpModal());
  }

  private renderSkillsDrawer(inner: number): void {
    const c = this.colors;
    const session = this.activeSession;
    const skills = this.ctx.library.listSkills();
    this.addDrawerRow("skills-head", truncate(" skills", inner), { fg: c.accent, bold: true }, () => this.openSkillsModal());
    if (skills.length === 0) {
      this.addDrawerRow("skills-empty", truncate(" no skills yet", inner), { fg: c.dim }, () => this.openSkillsModal());
    }
    for (const skill of skills) {
      const enabled = session.skillIds.includes(skill.id);
      this.addDrawerRow(
        `skill-${skill.id}`,
        truncate(`${enabled ? "●" : "○"} ${skill.name}`, inner),
        { fg: enabled ? c.text : c.muted, bold: enabled },
        () => {
          this.toggleSkill(skill.id);
          this.renderDrawer();
        },
      );
    }
    this.addDrawerAction("manage", "skills-manage", () => this.openSkillsModal());
  }

  private renderSystemDrawer(inner: number): void {
    const c = this.colors;
    const snap = this.snapshot;
    const parts: ChunkPart[] = [];
    let firstLine = true;
    const line = (chunks: ChunkPart[]) => {
      if (!firstLine) parts.push(["\n", {}]);
      firstLine = false;
      for (const ch of chunks) parts.push(ch);
    };
    const header = (text: string) => line([[text, { fg: c.accent, bold: true }]]);

    header("system");
    if (!snap) {
      line([["waiting for sample…", { fg: c.dim }]]);
    } else {
      const load = snap.loadAverage ? `  L ${snap.loadAverage.map((v) => v.toFixed(1)).join(" ")}` : "";
      line([["CPU   ", { fg: c.dim }], [formatPercent(snap.cpuPercent), { fg: c.text }], [truncate(load, Math.max(0, inner - 10)), { fg: c.dim }]]);
      line([["RAM   ", { fg: c.dim }], [truncate(formatMemoryUsed(snap.memory), Math.max(0, inner - 6)), { fg: c.text }]]);
      const gpu = snap.gpus[0];
      if (gpu) {
        const vram =
          gpu.vramUsedBytes !== null && gpu.vramTotalBytes !== null
            ? `${formatBytes(gpu.vramUsedBytes, 1)}/${formatBytes(gpu.vramTotalBytes, 1)}`
            : "—";
        const temp = gpu.temperatureC !== null ? ` ${Math.round(gpu.temperatureC)}°C` : "";
        line([["GPU0  ", { fg: c.dim }], [formatPercent(gpu.utilizationPercent), { fg: c.text }], [truncate(` ${vram}${temp}`, Math.max(0, inner - 10)), { fg: c.text }]]);
        line([[`      ${truncate(gpu.name, Math.max(0, inner - 6))}`, { fg: c.muted }]]);
      } else {
        line([["GPU   ", { fg: c.dim }], ["not detected", { fg: c.dim }]]);
      }
      line([["APP   ", { fg: c.dim }], [`${formatBytes(snap.ownRssBytes, 0)} RSS`, { fg: c.text }]]);
    }

    header("lm studio");
    line([
      [this.online ? "● online" : "○ offline", { fg: this.online ? c.success : c.error, bold: true }],
      [`  ${this.models.filter((m) => modelLoaded(m)).length}/${this.models.length} loaded`, { fg: c.dim }],
    ]);
    try {
      const endpoint = new URL(this.ctx.settings.endpoint);
      line([[truncate(`${endpoint.host}${endpoint.pathname === "/" ? "" : endpoint.pathname}`, inner), { fg: c.muted }]]);
    } catch {
      line([[truncate(this.ctx.settings.endpoint, inner), { fg: c.muted }]]);
    }
    const session = this.activeSession;
    line([["session ", { fg: c.dim }], [truncate(session.title || "New chat", Math.max(0, inner - 8)), { fg: c.text }]]);
    line([["model   ", { fg: c.dim }], [truncate(session.model ?? "auto", Math.max(0, inner - 8)), { fg: session.model ? c.text : c.muted }]]);

    this.drawerScroll.add(
      new TextRenderable(this.renderer, {
        id: "lmterm-drawer-system",
        content: styled(parts),
        width: "100%",
        height: "auto",
        wrapMode: "none",
      }),
    );
    this.addDrawerAction("refresh", "system-refresh", () => void this.sampleMonitor());
  }

  private async sampleMonitor(): Promise<void> {
    if (this.disposed || this.monitorBusy) return;
    this.monitorBusy = true;
    try {
      const snapshot = await this.ctx.monitor.sample();
      if (this.disposed) return;
      this.snapshot = snapshot;
      this.renderMonitor();
    } catch {
    } finally {
      this.monitorBusy = false;
    }
  }

  private renderMonitor(): void {
    if (this.drawerOpen && this.drawerTab === "system") this.renderDrawer();
  }

  private createMarkdown(id: string, content: string, streaming: boolean, fg: string): MarkdownRenderable {
    return new MarkdownRenderable(this.renderer, {
      id,
      content,
      width: "100%",
      height: "auto",
      fg,
      bg: this.colors.bg,
      syntaxStyle: this.syntaxStyle!,
      streaming,
      ...(this.treeSitter ? { treeSitterClient: this.treeSitter } : {}),
    });
  }

  private rebuildTranscript(scrollBottom: boolean): void {
    if (!this.transcript) return;
    this.draftWidgets = null;
    this.messageRows.clear();
    clearChildren(this.transcript);
    for (const message of this.messages) this.appendMessageBlock(message);
    if (this.generating && this.draft) this.mountDraftBlock();
    if (scrollBottom) {
      try {
        this.transcript.scrollTo(1_000_000);
      } catch {
      }
    }
  }

  private appendMessageBlock(message: Message): void {
    const c = this.colors;
    const box = new BoxRenderable(this.renderer, {
      id: `lmterm-msg-${message.id}`,
      width: "100%",
      height: "auto",
      flexShrink: 0,
      flexDirection: "column",
      marginBottom: 1,
    });
    this.messageRows.set(message.id, box);

    const headerParts: ChunkPart[] = [];
    const selected = this.focus === "transcript" && this.messages[this.transcriptIndex]?.id === message.id;
    headerParts.push([selected ? "›" : " ", { fg: c.accent, bold: true }]);
    if (message.role === "user") {
      headerParts.push(["▌ ", { fg: c.accent }], ["You", { fg: c.user, bold: true }], [`  ${clockTime(message.createdAt)}`, { fg: c.dim }]);
    } else {
      headerParts.push(["▌ ", { fg: c.assistant }], ["Assistant", { fg: c.assistant, bold: true }]);
      if (message.meta.model) headerParts.push([`  ${message.meta.model}`, { fg: c.dim }]);
      const stats = formatStats(message.meta.stats);
      if (stats) headerParts.push([`  · ${stats}`, { fg: c.dim }]);
      if (message.meta.fallback) headerParts.push(["  · transcript", { fg: c.warning }]);
      if (message.meta.cancelled) headerParts.push(["  · cancelled", { fg: c.warning }]);
      if (message.meta.error) headerParts.push(["  · error", { fg: c.error }]);
      headerParts.push([`  ${clockTime(message.createdAt)}`, { fg: c.dim }]);
    }
    headerParts.push(["  ⋯", { fg: c.dim }]);
    box.add(
      new TextRenderable(this.renderer, {
        id: `lmterm-msg-${message.id}-header`,
        content: styled(headerParts),
        width: "100%",
        height: 1,
        wrapMode: "none",
        onMouseDown: (event) => {
          if (event.button === MouseButton.LEFT || event.button === MouseButton.RIGHT) {
            event.stopPropagation();
            this.openMessageActionMenu(message);
          }
        },
      }),
    );

    if (message.role === "assistant") {
      if (this.ctx.config.tui.showReasoning && message.reasoning.trim()) {
        const expanded = this.thinkingExpanded(message.id);
        const label = `${expanded ? "▾" : "▸"} Thinking${thinkingSeconds(message.meta.reasoningMs)}${expanded ? "" : "  · click to expand"}`;
        const row = new TextRenderable(this.renderer, {
          id: `lmterm-msg-${message.id}-thinking`,
          content: plainStyled(label, { fg: c.muted, italic: true }),
          width: "100%",
          height: 1,
          wrapMode: "none",
          onMouseDown: (event) => {
            if (event.button !== MouseButton.LEFT) return;
            event.stopPropagation();
            this.toggleThinking(message.id);
          },
        });
        box.add(row);
        if (expanded) {
          box.add(
            new TextRenderable(this.renderer, {
              id: `lmterm-msg-${message.id}-reasoning`,
              content: plainStyled(message.reasoning, { fg: c.reasoning }),
              width: "100%",
              height: "auto",
              wrapMode: "word",
            }),
          );
        }
      }
      const tools = toolCallLines(outputFromMessage(message));
      if (this.ctx.config.tui.showToolCalls && tools.length > 0) {
        box.add(
          new TextRenderable(this.renderer, {
            id: `lmterm-msg-${message.id}-tools`,
            content: styled([
              ["Tool calls\n", { fg: c.muted, bold: true }],
              [tools.join("\n"), { fg: c.code }],
            ]),
            width: "100%",
            height: "auto",
            wrapMode: "word",
          }),
        );
      }
    }

    const sentFiles = message.meta.attachments ?? [];
    if (sentFiles.length > 0) {
      box.add(
        new TextRenderable(this.renderer, {
          id: `lmterm-msg-${message.id}-attachments`,
          content: plainStyled(sentFiles.map((file) => `${file.kind === "image" ? "img" : "txt"} ${file.name}`).join("  "), { fg: c.dim }),
          width: "100%",
          height: 1,
          wrapMode: "none",
        }),
      );
    }

    const content = message.content.trim();
    if (content) {
      box.add(this.createMarkdown(`lmterm-msg-${message.id}-content`, message.content, false, c.text));
    } else if (message.role === "assistant" && !message.meta.error && !message.meta.cancelled) {
      box.add(
        new TextRenderable(this.renderer, {
          id: `lmterm-msg-${message.id}-empty`,
          content: plainStyled("(no content)", { fg: c.dim, italic: true }),
          width: "100%",
          height: 1,
          wrapMode: "none",
        }),
      );
    }
    if (message.role === "assistant" && message.meta.cancelled && !content) {
      box.add(
        new TextRenderable(this.renderer, {
          id: `lmterm-msg-${message.id}-cancelled`,
          content: plainStyled("(cancelled before any output)", { fg: c.warning, italic: true }),
          width: "100%",
          height: 1,
          wrapMode: "none",
        }),
      );
    }
    if (message.meta.error) {
      box.add(
        new TextRenderable(this.renderer, {
          id: `lmterm-msg-${message.id}-error`,
          content: styled([["Error: ", { fg: c.error, bold: true }], [message.meta.error, { fg: c.error }]]),
          width: "100%",
          height: "auto",
          wrapMode: "word",
        }),
      );
    }

    this.transcript.add(box);
  }

  private startDraftAnimation(): void {
    this.stopDraftAnimation();
    if (!this.ctx.config.tui.animations) return;
    this.animationTimer = setInterval(() => {
      if (this.disposed || !this.draft) {
        this.stopDraftAnimation();
        return;
      }
      this.applyDraftWidgets(this.draft);
      this.updateStatus();
    }, 120);
  }

  private stopDraftAnimation(): void {
    if (this.animationTimer) clearInterval(this.animationTimer);
    this.animationTimer = null;
  }

  private mountDraftBlock(): void {
    const d = this.draft;
    if (!d) return;
    const c = this.colors;
    const box = new BoxRenderable(this.renderer, {
      id: "lmterm-draft",
      width: "100%",
      height: "auto",
      flexShrink: 0,
      flexDirection: "column",
      marginBottom: 1,
    });
    const header = new TextRenderable(this.renderer, {
      id: "lmterm-draft-header",
      content: "",
      width: "100%",
      height: 1,
      wrapMode: "none",
    });
    const reasoning = new TextRenderable(this.renderer, {
      id: "lmterm-draft-reasoning",
      content: "",
      width: "100%",
      height: "auto",
      wrapMode: "word",
      visible: false,
    });
    const tools = new TextRenderable(this.renderer, {
      id: "lmterm-draft-tools",
      content: "",
      width: "100%",
      height: "auto",
      wrapMode: "word",
      visible: false,
    });
    const content = this.createMarkdown("lmterm-draft-content", d.content, true, c.text);
    const error = new TextRenderable(this.renderer, {
      id: "lmterm-draft-error",
      content: "",
      width: "100%",
      height: "auto",
      wrapMode: "word",
      visible: false,
    });
    box.add(header);
    box.add(reasoning);
    box.add(tools);
    box.add(content);
    box.add(error);
    this.transcript.add(box);
    this.draftWidgets = { box, header, reasoning, tools, content, error };
    this.applyDraftWidgets(d);
    this.startDraftAnimation();
  }

  private applyDraftWidgets(d: ChatDraft): void {
    const w = this.draftWidgets;
    if (!w) return;
    const c = this.colors;
    const active = d.phase !== "done" && d.phase !== "error" && d.phase !== "cancelled";
    const spin = this.ctx.config.tui.animations && active ? SPINNER_FRAMES[Math.floor(Date.now() / 100) % SPINNER_FRAMES.length]! : "●";
    const headerParts: ChunkPart[] = [
      [`${spin} `, { fg: c.accent }],
      ["Assistant", { fg: c.assistant, bold: true }],
      [`  ${d.model || "auto"}`, { fg: c.dim }],
      [`  · ${phaseLabel(d.phase)}`, { fg: d.phase === "error" ? c.error : c.accent }],
    ];
    if (d.fallback) headerParts.push(["  · transcript", { fg: c.warning }]);
    w.header.content = styled(headerParts);

    if (this.ctx.config.tui.showReasoning && d.reasoning.trim()) {
      w.reasoning.visible = true;
      const thinkingMs = d.reasoningStartedAt !== undefined ? Date.now() - d.reasoningStartedAt : undefined;
      w.reasoning.content = styled([
        [`${active ? spin : "▾"} Thinking${active ? "" : thinkingSeconds(d.reasoningMs ?? thinkingMs)}\n`, { fg: c.muted, italic: true }],
        [d.reasoning, { fg: c.reasoning }],
      ]);
    } else {
      w.reasoning.visible = false;
      w.reasoning.content = "";
    }

    const tools = toolCallLines(d.output);
    if (this.ctx.config.tui.showToolCalls && tools.length > 0) {
      w.tools.visible = true;
      w.tools.content = styled([
        ["Tool calls\n", { fg: c.muted, bold: true }],
        [tools.join("\n"), { fg: c.code }],
      ]);
    } else {
      w.tools.visible = false;
      w.tools.content = "";
    }

    if (w.content.content !== d.content) w.content.content = d.content;
    w.content.streaming = d.phase !== "done" && d.phase !== "error" && d.phase !== "cancelled";

    if (d.error) {
      w.error.visible = true;
      w.error.content = styled([["Error: ", { fg: c.error, bold: true }], [d.error, { fg: c.error }]]);
    } else {
      w.error.visible = false;
      w.error.content = "";
    }
  }

  private onGlobalKey(key: KeyEvent): void {
    if (this.disposed) return;
    if (this.modal?.isOpen) {
      if (key.ctrl && !key.meta && key.name === "c") {
        key.preventDefault();
        this.modal.close();
        this.lastCtrlCAt = 0;
        return;
      }
      this.modal.handleKey(key);
      return;
    }
    const name = key.name;
    const plain = !key.ctrl && !key.meta;

    if (key.ctrl && !key.meta && name === "c") {
      key.preventDefault();
      this.handleCtrlC();
      return;
    }
    for (const action of this.actions()) {
      if (!action.binding) continue;
      if (keyMatchesBinding(key, this.ctx.config.tui.keybindings[action.binding])) {
        key.preventDefault();
        this.runAction(action.id);
        return;
      }
    }
    if (this.slashOpen && this.focus === "input" && !this.modal.isOpen) {
      if (name === "up" || name === "down") {
        key.preventDefault();
        this.moveSlashSelection(name === "up" ? -1 : 1);
        return;
      }
      if (name === "tab") {
        key.preventDefault();
        this.completeSlashSelection();
        return;
      }
      if (name === "pageup" || name === "page-up") {
        key.preventDefault();
        this.moveSlashSelection(-8);
        return;
      }
      if (name === "pagedown" || name === "page-down") {
        key.preventDefault();
        this.moveSlashSelection(8);
        return;
      }
      if (name === "home") {
        key.preventDefault();
        this.slashIndex = 0;
        this.slashScroll = 0;
        this.renderSlashPalette();
        return;
      }
      if (name === "end") {
        key.preventDefault();
        this.slashIndex = Math.max(0, this.slashMatches.length - 1);
        this.renderSlashPalette();
        return;
      }
      if (name === "escape") {
        key.preventDefault();
        this.dismissSlashPalette();
        return;
      }
      if (name === "return" || name === "kpenter" || name === "linefeed") {
        key.preventDefault();
        this.acceptSlashSelection();
        return;
      }
    }
    if (name === "tab") {
      key.preventDefault();
      this.cycleFocus(key.shift ? -1 : 1);
      return;
    }
    if (name === "escape") {
      key.preventDefault();
      this.handleEscape();
      return;
    }
    if (name === "pageup" || name === "page-up") {
      key.preventDefault();
      this.transcript.scrollBy(-1, "viewport");
      return;
    }
    if (name === "pagedown" || name === "page-down") {
      key.preventDefault();
      this.transcript.scrollBy(1, "viewport");
      return;
    }

    if (this.drawerOpen && this.focus !== "input" && plain) {
      if (name === "left") {
        key.preventDefault();
        this.cycleDrawerTab(-1);
        return;
      }
      if (name === "right") {
        key.preventDefault();
        this.cycleDrawerTab(1);
        return;
      }
    }
    if (this.focus === "transcript") {
      const message = this.messages[this.transcriptIndex];
      if (name === "up") {
        key.preventDefault();
        this.moveTranscriptSelection(-1);
      } else if (name === "down") {
        key.preventDefault();
        this.moveTranscriptSelection(1);
      } else if (name === "return" || name === "kpenter" || name === "linefeed") {
        key.preventDefault();
        if (message) this.openMessageActionMenu(message);
      }
      return;
    }
    if (this.focus === "sessions") {
      if (name === "up") {
        key.preventDefault();
        this.moveSessionSelection(-1);
      } else if (name === "down") {
        key.preventDefault();
        this.moveSessionSelection(1);
      } else if (name === "return" || name === "kpenter" || name === "linefeed") {
        key.preventDefault();
        this.openSelectedSession();
      }
      return;
    }
    if (this.focus === "models") {
      if (name === "up") {
        key.preventDefault();
        this.moveModelSelection(-1);
      } else if (name === "down") {
        key.preventDefault();
        this.moveModelSelection(1);
      } else if (name === "return" || name === "kpenter" || name === "linefeed") {
        key.preventDefault();
        this.openSelectedModel();
      }
      return;
    }
    if (this.focus === "system") {
      if (this.drawerTab !== "system" && this.drawerRows.length > 0) {
        if (name === "up") {
          key.preventDefault();
          this.drawerRowIndex = clamp(this.drawerRowIndex - 1, 0, this.drawerRows.length - 1);
          this.renderDrawer();
        } else if (name === "down") {
          key.preventDefault();
          this.drawerRowIndex = clamp(this.drawerRowIndex + 1, 0, this.drawerRows.length - 1);
          this.renderDrawer();
        } else if (name === "return" || name === "kpenter" || name === "linefeed") {
          key.preventDefault();
          this.drawerRows[this.drawerRowIndex]?.select();
        }
      } else if (name === "up") {
        key.preventDefault();
        this.drawerScroll?.scrollBy(-1);
      } else if (name === "down") {
        key.preventDefault();
        this.drawerScroll?.scrollBy(1);
      }
      return;
    }
  }

  private handleCtrlC(): void {
    if (this.generating) {
      this.ctx.chat.cancel();
      this.lastCtrlCAt = Date.now();
      this.notify("Cancelling generation… press Ctrl+C again to quit.", "warning", 2500);
      return;
    }
    const now = Date.now();
    if (now - this.lastCtrlCAt <= 2000) {
      this.requestExit(0);
      return;
    }
    this.lastCtrlCAt = now;
    this.notify("Press Ctrl+C again to quit.", "warning", 2500);
  }

  private handleEscape(): void {
    if (this.generating) {
      this.ctx.chat.cancel();
      return;
    }
    if (this.pendingEditId !== null) {
      this.cancelPendingEdit();
      this.notify("Edit cancelled.", "info", 2000);
      return;
    }
    if (this.focus !== "input") {
      this.setFocus("input");
    }
  }

  private cancelPendingEdit(): void {
    this.pendingEditId = null;
    this.textarea.setText("");
    this.updateStatus();
  }

  private moveTranscriptSelection(delta: number): void {
    if (this.messages.length === 0) return;
    this.transcriptIndex = clamp(this.transcriptIndex + delta, 0, this.messages.length - 1);
    this.rebuildTranscript(false);
    const message = this.messages[this.transcriptIndex];
    if (message) {
      try {
        const box = this.messageRows.get(message.id);
        if (box) this.transcript.scrollChildIntoView(box, { align: "nearest" });
      } catch {
      }
    }
  }

  private moveSessionSelection(delta: number): void {
    if (this.sidebarRows.length === 0) return;
    this.sessionIndex = clamp(this.sessionIndex + delta, 0, this.sidebarRows.length - 1);
    this.renderSidebar();
  }

  private moveModelSelection(delta: number): void {
    if (this.models.length === 0) return;
    this.modelIndex = clamp(this.modelIndex + delta, 0, this.models.length - 1);
    this.renderDrawer();
  }

  private openSelectedSession(): void {
    const row = this.selectedSidebarRow();
    if (!row) return;
    if (row.kind === "folder") {
      const folder = this.libraryFolder(row.id);
      if (folder) this.ctx.library.setFolderCollapsed(folder.id, !folder.collapsed);
      this.refreshSessionsFromLibrary(this.activeSessionId);
      this.updateFocus();
      return;
    }
    this.switchSession(row.id);
  }

  private openSelectedModel(): void {
    const model = this.models[this.modelIndex];
    if (!model) return;
    this.assignModel(model.key);
  }

  private openHelpModal(): void {
    const lines = [
      "KEYS",
      "  Enter              Send the message",
      "  Shift+Enter        Insert a newline",
      "  Up on empty input  Edit your last message",
      "  Tab / Shift+Tab    Move focus: input → transcript → chat sidebar → right panel",
      `  ${this.shortcutLabel("searchChats").padEnd(18)}Search chats by title or message text`,
      `  ${this.shortcutLabel("newSession").padEnd(18)}New chat`,
      `  ${this.shortcutLabel("help").padEnd(18)}This help`,
      "  Esc                Close the panel or cancel generation",
      "  Ctrl+C             Cancel generation; press twice within 2s to quit",
      "  /                  Slash commands (up/down pick, Tab complete, Enter run)",
      "",
      "SLASH COMMANDS",
      "  /help /new /model [name] /models /load [model] /unload [model]",
      "  /download [model] /preset [name] /params /param <name> [value]",
      "  /system [prompt] /reasoning <mode> /status /sessions /search [query]",
      "  /rename [title] /delete /export [path] /copy /mcp /settings /refresh /quit",
      "  /folder [name] /move [folder] /pin /sort [updated|created|title] /skills",
      "  /attach <path> /detach /message /thinking [n] /branch [n] /palette",
      "  /server status | /server start | /server stop",
      "",
      "PANELS",
      "  Left / Right       Switch right-panel tabs (prompt, presets, mcp, skills, system, models)",
      "  Up / Down          Move through the rows of the focused panel",
      "  Enter              Open, apply or toggle the selected row",
      "  Tab                Leave the panel and return to the input",
      "  Esc                Close the panel",
      "  Everything else, including settings and downloads, lives in the slash menu or the menu button.",
      "",
      "MESSAGES",
      "  Click or right-click a message for its actions",
      "  Transcript focus: up/down pick a message · Enter opens its actions",
      "  Drag with the mouse, then Ctrl+Shift+C copies the selection (OSC 52)",
      "",
      "MOUSE",
      "  Header buttons: + new, chats, models, settings, menu",
      "  Sidebar: click a chat to open it, a folder to fold it, the header to re-sort",
      "  Sidebar buttons: add, find, folder, move, pin, rename, delete, and the two width arrows",
      "",
      "MODEL MANAGER",
      "  Enter load (unloaded) or unload (loaded) · d download a model · r refresh",
      "  Loading an unloaded model opens one page with all supported load settings.",
      "  Use up/down or click a row, left/right or click a toggle, then Load Model or Enter.",
      "  CPU Thread Pool Size is shown for reference; LM Studio's API and lms CLI do not expose it.",
      "  GPU offload is applied with the official lms CLI (--gpu), because LM Studio's REST API has no offload field.",
      "  Flash attention, KV cache offload, eval batch size and num experts are offered only when the model supports them.",
      "",
      "PRESETS",
      "  Enter apply · n new from current session · u overwrite · d delete · e export · i import",
      "",
      "PARAMETERS",
      "  Enter edit a field; leave empty to reset a numeric field to the default.",
      "  Context length and reasoning are validated against what the model supports.",
      "",
      "MCP SERVERS",
      "  Enter enable/disable for this session · a add ephemeral server · d delete ephemeral · r refresh",
      "  Plugin servers are discovered read-only from LM Studio's mcp.json.",
      "  Secrets are stored as environment variable references; values are resolved only at request time and never logged.",
      "  LM Studio must have MCP enabled, and per-request (ephemeral) MCP allowed for ephemeral servers.",
      "",
      "SKILLS",
      "  Enter toggle for this session · n new · e edit · d delete",
      "",
      "API NOTES",
      "  Stateful chat uses /api/v1/chat with store:true and previous_response_id.",
      "  If the saved chain is unavailable the request falls back to the full transcript via /v1/chat/completions.",
      "  LM Terminal collects no telemetry. Config, database and exports use private file permissions.",
    ];
    this.openTextModal({
      title: "Help — LM Terminal",
      subtitle: `${this.ctx.settings.endpoint} · ${this.online ? "online" : "offline"}`,
      body: lines.join("\n"),
    });
  }

  private actionCopySelection(): void {
    try {
      const text = this.renderer.getSelection()?.getSelectedText() ?? "";
      if (!text.trim()) {
        this.notify("Select text with the mouse first, or use message actions to copy a whole message.", "warning", 4000);
        return;
      }
      const ok = this.renderer.copyToClipboardOSC52(text, ClipboardTarget.Clipboard);
      if (ok) this.notify(`Copied ${text.length} selected characters (OSC 52).`, "success", 3000);
      else this.notify("Clipboard copy failed or is not supported by this terminal.", "warning", 5000);
    } catch (err) {
      this.notify(`Clipboard copy failed: ${errorMessage(err)}`, "error");
    }
  }

  private actionCopyLast(): void {
    const last = [...this.messages].reverse().find((m) => m.role === "assistant" && m.content.trim());
    if (!last) {
      this.notify("No assistant message to copy yet.", "warning");
      return;
    }
    try {
      const ok = this.renderer.copyToClipboardOSC52(last.content, ClipboardTarget.Clipboard);
      if (ok) this.notify("Copied the last assistant message to the clipboard (OSC 52).", "success", 3500);
      else this.notify("Clipboard copy failed or is not supported by this terminal.", "warning", 5000);
    } catch (err) {
      this.notify(`Clipboard copy failed: ${errorMessage(err)}`, "error");
    }
  }

  private openListModal(opts: ListModalOptions): void {
    this.closeSlashPalette();
    this.textarea.blur();
    this.modal.openList(opts);
  }

  private openInputModal(opts: InputModalOptions): void {
    this.closeSlashPalette();
    this.textarea.blur();
    this.modal.openInput(opts);
  }

  private openConfirmModal(opts: ConfirmModalOptions): void {
    this.closeSlashPalette();
    this.textarea.blur();
    this.modal.openConfirm(opts);
  }

  private openTextModal(opts: { title: string; body: string; subtitle?: string; help?: string }): void {
    this.closeSlashPalette();
    this.textarea.blur();
    this.modal.openText(opts);
  }

  private refreshSessionsFromLibrary(preferredId?: string): void {
    const target = preferredId ?? this.activeSessionId;
    this.sessions = this.ctx.library.listSessions(200);
    if (this.sessions.length === 0) {
      const created = createSessionWithDefaults(this.ctx.library, this.ctx.config);
      this.sessions = [created];
    }
    this.folders = this.ctx.library.listFolders();
    let idx = this.sessions.findIndex((s) => s.id === target);
    if (idx < 0) idx = 0;
    this.activeSessionId = this.sessions[idx]!.id;
    this.sidebarRows = this.buildSidebarRows();
    const rowIndex = this.sidebarRows.findIndex((row) => row.kind === "session" && row.id === this.activeSessionId);
    this.sessionIndex = rowIndex >= 0 ? rowIndex : 0;
    this.syncModelIndexToSession();
    this.renderSidebar();
  }

  private async actionNewSession(): Promise<void> {
    if (this.generating) {
      this.notify("Cancel the current generation before switching sessions.", "warning");
      return;
    }
    try {
      this.drafts.set(this.activeSessionId, this.textarea.plainText);
      const session = createSessionWithDefaults(this.ctx.library, this.ctx.config);
      this.refreshSessionsFromLibrary(session.id);
      this.textarea.setText("");
      this.loadActiveSession();
      this.focus = "input";
      this.updateChrome();
      this.updateFocus();
      this.notify("Started a new session.", "success", 2500);
    } catch (err) {
      this.notify(errorMessage(err), "error");
    }
  }

  private switchSession(id: string): void {
    if (this.generating) {
      this.notify("Cancel the current generation before switching sessions.", "warning");
      return;
    }
    const session = this.ctx.library.getSession(id);
    if (!session) {
      this.refreshSessionsFromLibrary();
      this.updateChrome();
      this.updateFocus();
      this.notify("That session no longer exists.", "warning");
      return;
    }
    this.drafts.set(this.activeSessionId, this.textarea.plainText);
    this.activeSessionId = id;
    const idx = this.sessions.findIndex((s) => s.id === id);
    this.sessionIndex = idx >= 0 ? idx : 0;
    this.textarea.setText(this.drafts.get(id) ?? "");
    this.loadActiveSession();
    this.focus = "input";
    this.syncModelIndexToSession();
    this.updateChrome();
    this.updateFocus();
  }

  private promptRenameSession(sessionId?: string): void {
    const session = sessionId
      ? this.sessions.find((item) => item.id === sessionId)
      : this.sessions.find((item) => item.id === this.activeSessionId);
    if (!session) return;
    this.openInputModal({
      title: "Rename session",
      label: "Session title",
      initialValue: session.title,
      placeholder: "Title",
      help: "Enter save · Esc cancel",
      validate: (value) => (value.trim().length === 0 ? "Title cannot be empty." : null),
      onSubmit: (value) => {
        const updated = this.ctx.library.updateSession(session.id, { title: value.trim().slice(0, 200) });
        this.refreshSessionsFromLibrary(updated.id);
        if (this.activeSessionId === updated.id) this.updateChrome();
        this.updateFocus();
        this.notify(`Renamed session to “${updated.title}”.`, "success", 3000);
      },
    });
  }

  private promptDeleteSession(sessionId?: string): void {
    if (this.generating) {
      this.notify("Cancel the current generation before deleting a session.", "warning");
      return;
    }
    const session = sessionId ? this.sessions.find((s) => s.id === sessionId) : this.sessions[this.sessionIndex];
    if (!session) return;
    const deletingActive = session.id === this.activeSessionId;
    this.openConfirmModal({
      title: "Delete session",
      message: `Delete “${session.title || "New chat"}” and all of its messages? This cannot be undone.`,
      confirmLabel: "Delete",
      danger: true,
      onConfirm: () => {
        this.ctx.library.deleteSession(session.id);
        this.refreshSessionsFromLibrary(deletingActive ? undefined : this.activeSessionId);
        if (deletingActive) {
          this.drafts.delete(session.id);
          this.textarea.setText("");
          this.closeSlashPalette();
          this.loadActiveSession();
          this.focus = "input";
          this.drawerOpen = false;
        }
        this.updateChrome();
        this.updateFocus();
        this.notify("Session deleted.", "success", 3000);
      },
    });
  }

  private actionEditLast(): void {
    if (this.generating) {
      this.notify("Cancel the current generation before editing.", "warning");
      return;
    }
    const lastUser = [...this.messages].reverse().find((m) => m.role === "user");
    if (!lastUser) {
      this.notify("There is no user message to edit yet.", "warning");
      return;
    }
    this.pendingEditId = lastUser.id;
    this.focus = "input";
    this.textarea.setText(lastUser.content);
    this.updateFocus();
    this.updateStatus();
  }

  private actionRegenerate(): void {
    if (this.generating) {
      this.notify("A generation is already running — press Esc to cancel it first.", "warning");
      return;
    }
    const lastUser = [...this.messages].reverse().find((m) => m.role === "user");
    if (!lastUser) {
      this.notify("Nothing to regenerate yet.", "warning");
      return;
    }
    this.pendingEditId = null;
    this.textarea.setText("");
    this.focus = "input";
    this.updateFocus();
    void this.runGeneration(lastUser.content, lastUser.id);
  }

  private slashCommands(): SlashCommandDef[] {
    return [
      { name: "help", aliases: ["?"], description: "Show keyboard shortcuts and commands", run: () => this.openHelpModal() },
      { name: "new", aliases: ["clear"], description: "Start a new chat session", run: () => this.actionNewSession() },
      {
        name: "model", args: "[name]", aliases: ["m"], description: "Choose or set the chat model",
        run: (args) => {
          if (!args) return this.openModelPicker();
          const model = resolveModel(this.models.filter((item) => item.type === "llm"), this.unquoteSlashArg(args));
          this.assignModel(model.key);
        },
      },
      { name: "models", aliases: ["model-manager"], description: "Open the model manager", run: () => this.openModelManager() },
      {
        name: "load", args: "[model]", description: "Open model manager or start a confirmed model load",
        run: (args) => {
          if (!args) return this.openModelManager();
          if (this.generating) {
            this.notify("Cancel the current generation before loading a model.", "warning");
            return;
          }
          const model = resolveModel(this.models.filter((item) => item.type === "llm"), this.unquoteSlashArg(args));
          this.startLoadFlow(model);
        },
      },
      {
        name: "unload", args: "[model]", description: "Unload a model after confirmation",
        run: (args) => {
          if (!args) return this.openModelManager();
          if (this.generating) {
            this.notify("Cancel the current generation before unloading a model.", "warning");
            return;
          }
          const model = resolveModel(this.models.filter((item) => item.type === "llm"), this.unquoteSlashArg(args));
          if (!modelLoaded(model)) throw new Error(`${model.display_name || model.key} is not loaded.`);
          const instances = model.loaded_instances.map((instance) => instance.id);
          this.openConfirmModal({
            title: "Unload model",
            message: `Unload ${model.display_name || model.key} (${instances.length} loaded instance${instances.length === 1 ? "" : "s"})?`,
            confirmLabel: "Unload",
            danger: true,
            onConfirm: async () => {
              try {
                for (const instanceId of instances) await this.ctx.client.unloadModel(instanceId);
                await this.refreshModels({ announce: false });
                this.notify(`Unloaded ${model.display_name || model.key}.`, "success");
              } catch (err) {
                this.notify(errorMessage(err), "error", 8000);
              }
            },
          });
        },
      },
      {
        name: "download", args: "<model>", aliases: ["get"], description: "Download a model from LM Studio or Hugging Face",
        run: async (args) => {
          if (!args) return this.promptDownloadModel();
          await this.startDownload(this.unquoteSlashArg(args));
        },
      },
      { name: "downloads", aliases: ["dl"], description: "Show recent model downloads", run: () => this.openDownloadsCenter() },
      { name: "hf", args: "[query]", aliases: ["huggingface"], description: "Search Hugging Face for models", run: (args) => args ? void this.runHfSearch(this.unquoteSlashArg(args)) : this.openHfSearch() },
      { name: "sidebar", description: "Show or hide the chat sidebar", run: () => this.toggleSidebar() },
      {
        name: "preset", args: "[name]", aliases: ["presets"], description: "List, choose or apply a preset",
        run: (args) => {
          if (!args) return this.openPresetsModal();
          const needle = this.unquoteSlashArg(args).toLowerCase();
          const presets = this.ctx.library.listPresets();
          const matches = presets.filter((preset) => preset.id.toLowerCase() === needle || preset.name.toLowerCase() === needle);
          if (matches.length === 1) return this.actionApplyPreset(matches[0]!.id);
          if (matches.length > 1) throw new Error(`More than one preset matches “${args}”.`);
          const partial = presets.filter((preset) => preset.name.toLowerCase().includes(needle));
          if (partial.length === 1) return this.actionApplyPreset(partial[0]!.id);
          if (partial.length > 1) throw new Error(`Preset name is ambiguous: ${partial.map((preset) => preset.name).join(", ")}`);
          throw new Error(`Preset not found: ${args}`);
        },
      },
      { name: "params", description: "Edit generation parameters for this session", run: () => this.openParamsModal() },
      { name: "settings", description: "Open interface, appearance and keybinding settings", run: () => this.openSettingsModal() },
      {
        name: "system", args: "[prompt]", description: "Show editor or set the session system prompt",
        run: (args) => {
          if (!args) return this.promptEditParam(PARAM_FIELDS.findIndex((field) => field.key === "systemPrompt"));
          const prompt = this.unquoteSlashArg(args);
          const updated = setSessionSystemPrompt(this.ctx.library, this.activeSessionId, prompt === "--clear" ? "" : prompt);
          const index = this.sessions.findIndex((session) => session.id === updated.id);
          if (index >= 0) this.sessions[index] = updated;
          this.updateChrome();
          this.notify(updated.systemPrompt.trim() ? "System prompt updated." : "System prompt cleared.", "success");
        },
      },
      {
        name: "reasoning", args: "<off|on|low|medium|high|default>", description: "Set reasoning mode for this session",
        run: (args) => {
          const value = args.trim().toLowerCase();
          if (!value) return this.promptEditParam(PARAM_FIELDS.findIndex((field) => field.key === "reasoning"));
          if (value !== "default" && !REASONING_MODES.includes(value as ReasoningMode)) {
            throw new Error(`Reasoning must be one of: default, ${REASONING_MODES.join(", ")}.`);
          }
          this.applyGenerationField("reasoning", value === "default" ? undefined : value as ReasoningMode, false);
        },
      },
      {
        name: "param", args: "<name> [value]", aliases: ["parameter"], description: "Edit a setting or set a generation parameter",
        run: (args) => this.runSlashParam(args),
      },
      {
        name: "status", description: "Show connection, endpoint, model and session status",
        run: () => {
          const session = this.activeSession;
          const model = this.models.find((item) => item.key === session.model);
          const status = `${this.online ? "Connected" : "Offline"} · ${this.ctx.settings.endpoint} · model ${model?.display_name || session.model || "auto"} (${model ? modelLoaded(model) ? "loaded" : "not loaded" : "not selected"}) · ${this.messages.length} messages`;
          this.notify(status, this.online ? "success" : "warning", 9000);
        },
      },
      { name: "sessions", args: "[query]", aliases: ["history"], description: "Browse or search saved sessions", run: (args) => args ? this.openSearchResults(args) : this.openSessionPicker() },
      { name: "search", args: "[query]", description: "Search saved sessions", run: (args) => args ? this.openSearchResults(args) : this.openSearchModal() },
      {
        name: "rename", args: "[title]", description: "Rename the current session",
        run: (args) => {
          if (!args) return this.openInputModal({
            title: "Rename current session", label: "Session title", initialValue: this.activeSession.title,
            placeholder: "Title", help: "Enter save · Esc cancel",
            validate: (value) => value.trim() ? null : "Title cannot be empty.",
            onSubmit: (value) => this.renameActiveSession(value),
          });
          this.renameActiveSession(this.unquoteSlashArg(args));
        },
      },
      { name: "delete", args: "[session]", aliases: ["rm"], description: "Delete a session after confirmation", run: (args) => this.promptDeleteSession(args ? this.resolveSessionId(args) : this.activeSessionId) },
      { name: "export", args: "[path]", description: "Export the current session as Markdown", run: (args) => args ? this.exportSessionTo(this.unquoteSlashArg(args)) : this.openExportModal() },
      { name: "copy", aliases: ["yank"], description: "Copy the last assistant answer to clipboard", run: () => this.actionCopyLast() },
      {
        name: "attach", args: "[path]", description: "Attach a text or image file to the next message",
        run: (args) => {
          if (!args) return this.promptAttachFile();
          const input = this.unquoteSlashArg(args);
          const file = input.startsWith("~") ? path.join(process.env.HOME ?? "", input.slice(1)) : input;
          const loaded = loadAttachment(file, this.ctx.paths.dataDir);
          const stored = storeAttachment(this.ctx.paths.dataDir, loaded);
          loaded.ref.path = stored;
          this.attachments.push(loaded);
          this.renderAttachments();
          this.notify(`Attached ${loaded.ref.name}.`, "success", 2500);
        },
      },
      { name: "detach", description: "Remove attachments waiting to be sent", run: () => this.clearAttachments() },
      { name: "palette", aliases: ["actions"], description: "Open the command palette", run: () => this.openCommandPalette() },
      { name: "message", aliases: ["msg"], description: "Copy, edit, delete or branch a message", run: () => this.actionMessageActions() },
      {
        name: "thinking", args: "[n]", description: "Expand or collapse a message's reasoning",
        run: (args) => {
          const index = args ? Number(args.trim()) - 1 : this.messages.length - 1;
          const message = this.messages[index];
          if (!message) throw new Error(`No message at position ${index + 1}.`);
          if (!message.reasoning.trim()) throw new Error("That message has no reasoning to show.");
          this.toggleThinking(message.id);
        },
      },
      {
        name: "branch", args: "[n]", description: "Branch the chat from a message",
        run: (args) => {
          const index = args ? Number(args.trim()) - 1 : this.messages.length - 1;
          const message = this.messages[index];
          if (!message) throw new Error(`No message at position ${index + 1}.`);
          this.branchFromMessage(message);
        },
      },
      {
        name: "sort", args: "[updated|created|title]", description: "Sort the chat sidebar",
        run: (args) => {
          const value = args.trim().toLowerCase() as SessionSort;
          if (!value) return this.cycleSortMode();
          if (!["updated", "created", "title"].includes(value)) throw new Error("Sort must be updated, created or title.");
          const config = structuredClone(this.ctx.config);
          config.tui.sortMode = value;
          this.savePreferences(config, "Chat sort order");
          this.renderSidebar();
        },
      },
      {
        name: "folder", args: "[name]", description: "Create a chat folder",
        run: (args) => {
          if (!args) return this.promptCreateFolder();
          const folder = this.ctx.library.createFolder(this.unquoteSlashArg(args));
          this.folders = this.ctx.library.listFolders();
          this.refreshSessionsFromLibrary(this.activeSessionId);
          this.notify(`Created folder “${folder.name}”.`, "success", 2500);
        },
      },
      {
        name: "move", args: "[folder]", description: "Move a chat to a folder (empty name moves it out)",
        run: (args) => {
          if (!args) return this.promptMoveSession();
          const row = this.selectedSidebarRow();
          const sessionId = row?.kind === "session" ? row.id : this.activeSessionId;
          const name = this.unquoteSlashArg(args);
          const folder = name === "--none" ? null : this.ctx.library.getFolder(name);
          if (name !== "--none" && !folder) throw new Error(`Folder not found: ${name}`);
          this.ctx.library.moveSession(sessionId, folder?.id ?? null);
          this.refreshSessionsFromLibrary(this.activeSessionId);
          this.updateChrome();
          this.notify(folder ? `Moved the chat to “${folder.name}”.` : "Moved the chat out of its folder.", "success", 2500);
        },
      },
      { name: "pin", description: "Pin or unpin the selected chat", run: () => this.toggleSelectedPin() },
      {
        name: "skills", description: "Enable local skills for this session", run: () => this.openSkillsModal(),
      },
      { name: "mcp", args: "[list]", description: "Open MCP server controls for this session", run: () => this.openMcpModal() },
      { name: "refresh", aliases: ["reload"], description: "Refresh models and connection status", run: () => void this.refreshModels({ announce: true }) },
      {
        name: "server", args: "<status|start|stop>", description: "Check or control the LM Studio API server",
        run: (args) => this.runSlashServer(args),
      },
      { name: "quit", aliases: ["exit"], description: "Close LM Terminal", run: () => this.requestExit(0) },
    ];
  }

  private unquoteSlashArg(value: string): string {
    const trimmed = value.trim();
    if (trimmed.length >= 2 && ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  }

  private refreshSlashPalette(): void {
    if (this.disposed || !this.textarea || this.modal?.isOpen || this.focus !== "input") return;
    const value = this.textarea.plainText;
    if (value.startsWith("//") || !value.startsWith("/") || value.includes("\n")) {
      this.closeSlashPalette();
      return;
    }
    const token = value.slice(1).split(/\s/, 1)[0] ?? "";
    const rest = value.slice(1 + token.length);
    if (rest.trim()) {
      this.closeSlashPalette();
      return;
    }
    const query = token.toLowerCase();
    const commands = this.slashCommands();
    this.slashMatches = commands.filter((command) => [command.name, ...(command.aliases ?? [])].some((name) => name.startsWith(query)));
    if (query !== this.slashQuery) {
      this.slashIndex = 0;
      this.slashScroll = 0;
      this.slashQuery = query;
    }
    this.slashIndex = clamp(this.slashIndex, 0, Math.max(0, this.slashMatches.length - 1));
    this.slashOpen = true;
    this.renderSlashPalette();
  }

  private renderSlashPalette(): void {
    if (!this.slashOpen || !this.slashBox || !this.slashText) return;
    const c = this.colors;
    const total = this.slashMatches.length;
    const rows = Math.max(2, Math.min(12, Math.floor(((this.renderer.height || 24) - 13) / 2), total || 1));
    if (this.slashIndex < this.slashScroll) this.slashScroll = this.slashIndex;
    if (this.slashIndex >= this.slashScroll + rows) this.slashScroll = this.slashIndex - rows + 1;
    this.slashScroll = clamp(this.slashScroll, 0, Math.max(0, total - rows));
    const visible = this.slashMatches.slice(this.slashScroll, this.slashScroll + rows);
    const width = Math.max(16, (this.renderer.width || 80) - this.leftWidth() - 6);
    const compact = width < 46;
    const lines: ChunkPart[] = [];
    const pushLine = (chunks: ChunkPart[]) => {
      if (lines.length > 0) lines.push(["\n", {}]);
      lines.push(...chunks);
    };
    const range = total === 0 ? "no matches" : `${this.slashScroll + 1}-${this.slashScroll + visible.length} of ${total}`;
    pushLine([[" /", { fg: c.accent, bold: true }], [`${this.slashQuery}`, { fg: c.text }], [`  ${range}`, { fg: c.dim }]]);
    if (total === 0) {
      pushLine([["  no command matches — Esc closes, /help lists everything", { fg: c.warning }]]);
    }
    visible.forEach((command, index) => {
      const absolute = this.slashScroll + index;
      const distance = Math.abs(absolute - this.slashIndex);
      const selected = distance === 0;
      const fade = selected ? 0 : Math.min(0.72, distance * 0.14);
      const nameColor = selected ? c.selectedFg : mixHex(c.text, c.bg, fade);
      const descColor = selected ? c.selectedFg : mixHex(c.muted, c.bg, Math.min(0.85, fade + 0.14));
      const marker = selected ? "▌ " : "  ";
      const name = `/${command.name}${command.args ? ` ${command.args}` : ""}`;
      const nameText = truncate(name, Math.max(10, width - (compact ? 2 : 30)));
      const chunks: ChunkPart[] = [
        [marker, { fg: selected ? c.accent : c.dim, bg: selected ? c.selectedBg : undefined, bold: selected }],
        [nameText, { fg: nameColor, bg: selected ? c.selectedBg : undefined, bold: selected }],
      ];
      let used = stringWidth(marker) + stringWidth(nameText);
      if (!compact) {
        const desc = truncate(command.description, Math.max(10, width - used - 4));
        chunks.push([`  ${desc}`, { fg: descColor, bg: selected ? c.selectedBg : undefined }]);
        used += 2 + stringWidth(desc);
      }
      if (selected && used < width) chunks.push([" ".repeat(width - used), { bg: c.selectedBg }]);
      pushLine(chunks);
      if (index !== visible.length - 1) pushLine([[" ", {}]]);
    });
    pushLine([["  ↑↓/PgUp/PgDn select · Tab complete · Enter run · Esc close", { fg: c.dim }]]);
    this.slashText.content = styled(lines);
    const height = visible.length === 0 ? 3 : visible.length * 2 + 1;
    this.slashText.height = height;
    this.slashBox.height = height;
    this.slashBox.visible = true;
  }

  private closeSlashPalette(): void {
    if (!this.slashBox) return;
    this.slashOpen = false;
    this.slashMatches = [];
    this.slashIndex = 0;
    this.slashScroll = 0;
    this.slashQuery = "";
    this.slashBox.visible = false;
    this.slashBox.height = 0;
    this.slashText.content = "";
    this.slashText.height = 0;
  }

  private dismissSlashPalette(): void {
    this.closeSlashPalette();
    if (this.textarea.plainText.startsWith("/")) this.textarea.setText("");
  }

  private moveSlashSelection(delta: number): void {
    if (this.slashMatches.length === 0) return;
    this.slashIndex = (this.slashIndex + delta + this.slashMatches.length) % this.slashMatches.length;
    this.renderSlashPalette();
  }

  private completeSlashSelection(): void {
    const command = this.slashMatches[this.slashIndex];
    if (!command) return;
    const completed = `/${command.name} `;
    this.textarea.setText(completed);
    this.textarea.cursorOffset = completed.length;
    this.closeSlashPalette();
  }

  private acceptSlashSelection(): void {
    const value = this.textarea.plainText.trim();
    const typed = value.match(/^\/([^\s]+)$/)?.[1]?.toLowerCase();
    const command = typed ? this.slashCommands().find((item) => item.name === typed || item.aliases?.includes(typed)) : undefined;
    if (command || this.slashMatches.length === 0) {
      this.textarea.setText("");
      this.closeSlashPalette();
      void this.executeSlashInput(value);
      return;
    }
    this.completeSlashSelection();
  }

  private async executeSlashInput(input: string): Promise<void> {
    const match = input.trim().match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) {
      this.notify("Type /help to see commands. For a slash as message text, send it with normal words around it.", "warning");
      return;
    }
    const name = match[1]!.toLowerCase();
    const args = match[2]?.trim() ?? "";
    const command = this.slashCommands().find((item) => item.name === name || item.aliases?.includes(name));
    if (!command) {
      this.notify(`Unknown command /${name}. Type /help to see available commands.`, "error", 7000);
      return;
    }
    try {
      await command.run(args);
    } catch (err) {
      this.notify(errorMessage(err), "error", 8000);
    }
  }

  private runSlashParam(input: string): void {
    const [rawName, ...rest] = input.trim().split(/\s+/);
    if (!rawName) return this.openParamsModal();
    const aliases: Record<string, ParamFieldKey> = {
      temp: "temperature", temperature: "temperature", top_p: "topP", topp: "topP",
      top_k: "topK", topk: "topK", min_p: "minP", minp: "minP", repeat_penalty: "repeatPenalty",
      repeat: "repeatPenalty", max_output_tokens: "maxOutputTokens", max: "maxOutputTokens",
      context_length: "contextLength", context: "contextLength", reasoning: "reasoning", system: "systemPrompt",
      "system-prompt": "systemPrompt",
    };
    const fieldKey = aliases[rawName.toLowerCase()];
    const index = fieldKey ? PARAM_FIELDS.findIndex((field) => field.key === fieldKey) : -1;
    if (index < 0) throw new Error(`Unknown parameter “${rawName}”. Use /params to browse all settings.`);
    const value = rest.join(" ");
    if (!value) return this.promptEditParam(index);
    if (fieldKey === "systemPrompt") {
      const prompt = this.unquoteSlashArg(value);
      const updated = setSessionSystemPrompt(this.ctx.library, this.activeSessionId, prompt === "--clear" ? "" : prompt);
      const sessionIndex = this.sessions.findIndex((session) => session.id === updated.id);
      if (sessionIndex >= 0) this.sessions[sessionIndex] = updated;
      this.updateChrome();
      this.notify("System prompt updated.", "success");
      return;
    }
    if (fieldKey === "reasoning") {
      const normalized = value.toLowerCase();
      if (normalized !== "default" && !REASONING_MODES.includes(normalized as ReasoningMode)) {
        throw new Error(`Reasoning must be one of: default, ${REASONING_MODES.join(", ")}.`);
      }
      this.applyGenerationField("reasoning", normalized === "default" ? undefined : normalized as ReasoningMode, false);
      return;
    }
    const field = PARAM_FIELDS[index]!;
    if (value.toLowerCase() === "default") {
      this.applyGenerationField(fieldKey as Exclude<ParamFieldKey, "systemPrompt">, undefined, false);
      return;
    }
    const parsed = Number(value.replace(",", "."));
    if (!Number.isFinite(parsed) || (field.integer && !Number.isInteger(parsed))) throw new Error(`${field.label} must be ${field.integer ? "an integer" : "a number"}.`);
    if (field.min !== undefined && parsed < field.min) throw new Error(`${field.label} must be at least ${field.min}.`);
    if (field.max !== undefined && parsed > field.max) throw new Error(`${field.label} must be at most ${field.max}.`);
    if (fieldKey === "contextLength") {
      const model = this.activeSession.model ? this.models.find((item) => item.key === this.activeSession.model) : undefined;
      if (model?.max_context_length && parsed > model.max_context_length) {
        throw new Error(`Exceeds ${model.display_name}'s maximum context length of ${model.max_context_length}.`);
      }
    }
    this.applyGenerationField(fieldKey as Exclude<ParamFieldKey, "systemPrompt">, parsed, false);
  }

  private async runSlashServer(action: string): Promise<void> {
    const operation = action.trim().toLowerCase();
    if (!operation || !["status", "start", "stop"].includes(operation)) {
      throw new Error("Use /server status, /server start, or /server stop.");
    }
    if (operation === "status") {
      const [health, lms] = await Promise.all([this.ctx.client.health(), getLmsServerStatus(this.ctx.paths, this.ctx.config.lmsBinary)]);
      this.notify(`API ${health.reachable && health.apiV1 ? "online" : "offline"} at ${this.ctx.settings.endpoint} · lms server ${lms.running ? `running${lms.port ? ` on ${lms.port}` : ""}` : "stopped or unknown"}${health.error ? ` · ${health.error}` : ""}`, health.reachable && health.apiV1 ? "success" : "warning", 9000);
      return;
    }
    if (operation === "start") {
      const result = await startLmsServer(this.ctx.paths, this.ctx.config.lmsBinary);
      this.notify(result.stdout.trim() || "LM Studio server start requested.", "success", 7000);
      await this.refreshModels({ announce: false });
      return;
    }
    if (this.generating) throw new Error("Cancel the current generation before stopping the LM Studio server.");
    const result = await stopLmsServer(this.ctx.paths, this.ctx.config.lmsBinary);
    this.notify(result.stdout.trim() || "LM Studio server stopped.", "success", 7000);
    await this.refreshModels({ announce: false });
  }

  private resolveSessionId(reference: string): string {
    const needle = this.unquoteSlashArg(reference).toLowerCase();
    const matches = this.sessions.filter((session) => session.id.toLowerCase() === needle || session.id.toLowerCase().startsWith(needle) || session.title.toLowerCase() === needle);
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length > 1) throw new Error(`Session “${reference}” is ambiguous. Use a longer id prefix.`);
    throw new Error(`Session not found: ${reference}`);
  }

  private renameActiveSession(value: string): void {
    const title = value.trim().slice(0, 200);
    if (!title) throw new Error("Session title cannot be empty.");
    const updated = this.ctx.library.updateSession(this.activeSessionId, { title });
    const index = this.sessions.findIndex((session) => session.id === updated.id);
    if (index >= 0) this.sessions[index] = updated;
    this.updateChrome();
    this.notify(`Renamed session to “${updated.title}”.`, "success");
  }

  private openSessionPicker(): void {
    const items: ModalItem[] = this.sessions.map((session) => ({
      id: session.id,
      label: session.title || "New chat",
      hint: `${formatRelativeTime(session.updatedAt)} · ${session.model ?? "auto"} · ${this.ctx.library.listMessages(session.id).length} messages`,
    }));
    const selectedIndex = Math.max(0, items.findIndex((item) => item.id === this.activeSessionId));
    this.openListModal({
      title: "Chat sessions",
      subtitle: `${items.length} saved session${items.length === 1 ? "" : "s"}`,
      items,
      selectedIndex,
      maxVisible: 12,
      emptyText: "No saved sessions.",
      help: "Enter open · Esc close",
      onSelect: (item) => this.switchSession(item.id),
    });
  }

  private submitInput(): void {
    let text = this.textarea.plainText.trim();
    if (!text) return;
    if (text.startsWith("/") && this.pendingEditId === null) {
      if (text.startsWith("//")) text = text.slice(1);
      else {
        this.textarea.setText("");
        this.closeSlashPalette();
        this.focus = "input";
        void this.executeSlashInput(text);
        return;
      }
    }
    if (this.generating) {
      this.notify("A generation is already running — press Esc to cancel it first.", "warning");
      return;
    }
    const branchFrom = this.pendingEditId ?? undefined;
    this.drafts.delete(this.activeSessionId);
    this.textarea.setText("");
    this.closeSlashPalette();
    this.pendingEditId = null;
    this.focus = "input";
    void this.runGeneration(text, branchFrom);
  }

  private promptAttachFile(): void {
    this.openInputModal({
      title: "Attach file",
      label: "Path to a text or image file:",
      placeholder: "~/notes.md or ./screenshot.png",
      help: "Enter attach · Esc cancel",
      validate: (value) => (value.trim().length === 0 ? "Path cannot be empty." : null),
      onSubmit: (value) => {
        const input = value.trim();
        const file = input.startsWith("~") ? path.join(process.env.HOME ?? "", input.slice(1)) : input;
        try {
          const loaded = loadAttachment(file, this.ctx.paths.dataDir);
          if (loaded.ref.kind === "image") {
            const model = this.activeSession.model ? this.models.find((item) => item.key === this.activeSession.model) : undefined;
            if (model && !model.capabilities?.vision) {
              throw new Error(`“${model.display_name || model.key}” is not a vision model, so it cannot read images.`);
            }
          }
          const stored = storeAttachment(this.ctx.paths.dataDir, loaded);
          loaded.ref.path = stored;
          this.attachments.push(loaded);
          this.renderAttachments();
          this.notify(`Attached ${loaded.ref.name}.`, "success", 2500);
        } catch (err) {
          this.notify(`Cannot attach file: ${errorMessage(err)}`, "error", 7000);
        }
      },
      onCancel: () => this.focusInput(),
    });
  }

  private clearAttachments(): void {
    if (this.attachments.length === 0) {
      this.notify("No attachments waiting to be sent.", "info", 2000);
      return;
    }
    this.attachments = [];
    this.renderAttachments();
    this.notify("Attachments cleared.", "info", 2000);
  }

  private renderAttachments(): void {
    if (!this.attachBox) return;
    const c = this.colors;
    clearChildren(this.attachBox);
    if (this.attachments.length === 0) {
      this.attachBox.add(
        new TextRenderable(this.renderer, {
          id: "lmterm-attach-empty",
          content: plainStyled("  /attach <path> to add a file", { fg: c.dim }),
          width: "auto",
          height: 1,
          wrapMode: "none",
          onMouseDown: (event) => {
            if (event.button === MouseButton.LEFT) this.promptAttachFile();
          },
        }),
      );
      return;
    }
    const budget = Math.max(12, (this.renderer.width || 80) - this.leftWidth() - 10);
    let used = 0;
    let shown = 0;
    this.attachments.forEach((item, index) => {
      const label = `${item.ref.kind === "image" ? "img" : "txt"} ${item.ref.name} ×`;
      if (used + stringWidth(label) + 2 > budget - 7) return;
      used += stringWidth(label) + 2;
      shown += 1;
      const chip = new TextRenderable(this.renderer, {
        id: `lmterm-attach-${item.ref.id}`,
        content: plainStyled(` ${label} `, { fg: c.accent, bg: c.panel }),
        width: "auto",
        height: 1,
        wrapMode: "none",
        onMouseDown: (event) => {
          if (event.button !== MouseButton.LEFT) return;
          event.stopPropagation();
          this.attachments.splice(index, 1);
          this.renderAttachments();
        },
        onMouseOver: () => {
          chip.content = plainStyled(` ${label} `, { fg: c.selectedFg, bg: c.accentSoft, bold: true });
        },
        onMouseOut: () => {
          chip.content = plainStyled(` ${label} `, { fg: c.accent, bg: c.panel });
        },
      });
      this.attachBox.add(chip);
    });
    if (shown < this.attachments.length) {
      this.attachBox.add(
        new TextRenderable(this.renderer, {
          id: "lmterm-attach-more",
          content: plainStyled(` +${this.attachments.length - shown} `, { fg: c.dim }),
          width: "auto",
          height: 1,
          wrapMode: "none",
        }),
      );
    }
    this.attachBox.add(
      new TextRenderable(this.renderer, {
        id: "lmterm-attach-clear",
        content: plainStyled(" clear ", { fg: c.dim }),
        width: "auto",
        height: 1,
        wrapMode: "none",
        onMouseDown: (event) => {
          if (event.button === MouseButton.LEFT) this.clearAttachments();
        },
      }),
    );
  }

  private async runGeneration(input: string, branchFromMessageId?: number): Promise<void> {
    if (this.generating) return;
    const sessionId = this.activeSessionId;
    const session = this.activeSession;
    if (!session.model && this.models.length === 0) {
      // Refresh so the first send has a model to resolve; failures are reported by the engine.
      await this.refreshModels({ announce: false });
    }
    this.generating = true;
    this.draft = {
      sessionId,
      model: this.activeSession.model ?? "auto",
      content: "",
      reasoning: "",
      output: [],
      phase: "preparing",
      startedAt: Date.now(),
    };
    this.rebuildTranscript(true);
    this.updateStatus();
    const pendingAttachments = this.attachments;
    const images = imageAttachments(pendingAttachments);
    const targetModel = session.model ? this.models.find((item) => item.key === session.model) : undefined;
    const vision = Boolean(targetModel?.capabilities?.vision);
    if (images.length > 0 && !vision) {
      this.notify(
        targetModel
          ? `“${targetModel.display_name || targetModel.key}” is not a vision model; images are skipped and only text is sent.`
          : "No model is selected yet, so images cannot be checked; only text attachments are sent.",
        "warning",
        7000,
      );
    }
    const attachmentText = attachmentPromptText(pendingAttachments) || undefined;
    this.attachments = [];
    this.renderAttachments();
    try {
      await this.ctx.chat.send({
        sessionId,
        input,
        branchFromMessageId,
        ...(attachmentText ? { attachmentText } : {}),
        ...(pendingAttachments.length > 0 ? { attachmentRefs: pendingAttachments.map((item) => item.ref) } : {}),
        ...(vision && images.length > 0 ? { imageDataUrls: images.map((item) => item.dataUrl) } : {}),
        callbacks: {
          onUserMessage: () => {
            this.messages = this.ctx.library.listMessages(sessionId);
            this.rebuildTranscript(true);
          },
          onDraft: (draft) => {
            this.draft = draft;
            if (!this.draftWidgets) this.mountDraftBlock();
            else this.applyDraftWidgets(draft);
            this.updateStatus();
          },
          onNotice: (message) => {
            this.notify(message, "warning", 8000);
          },
        },
      });
      this.finishGeneration(sessionId, null);
    } catch (err) {
      this.finishGeneration(sessionId, err);
    }
  }

  private finishGeneration(sessionId: string, err: unknown): void {
    this.stopDraftAnimation();
    this.generating = false;
    this.draft = null;
    this.draftWidgets = null;
    try {
      this.refreshSessionsFromLibrary(this.activeSessionId === sessionId ? sessionId : this.activeSessionId);
      if (this.activeSessionId === sessionId) {
        this.messages = this.ctx.library.listMessages(sessionId);
      }
      this.rebuildTranscript(true);
      this.updateChrome();
    } catch (refreshErr) {
      this.notify(errorMessage(refreshErr), "error");
    }
    this.updateFocus();
    if (err instanceof CancelledError) {
      this.notify("Generation cancelled.", "warning", 5000);
    } else if (err) {
      this.notify(errorMessage(err), "error", 12_000);
    } else {
      this.notify("Response complete.", "success", 2500);
    }
  }

  private async refreshModels(opts: { announce: boolean }): Promise<void> {
    if (this.disposed) return;
    if (this.healthBusy) {
      if (opts.announce) this.notify("Already refreshing models…", "info", 1500);
      return;
    }
    this.healthBusy = true;
    try {
      const list = await this.ctx.models.listModels();
      if (this.disposed) return;
      const wasOffline = !this.online;
      this.models = list;
      this.online = true;
      this.headerDetail = "";
      this.syncModelIndexToSession();
      this.updateChrome();
      if (opts.announce) {
        this.notify(`Connected to LM Studio — ${list.length} model${list.length === 1 ? "" : "s"} available.`, "success", 3000);
      } else if (wasOffline) {
        this.notify(`Connected to LM Studio at ${this.ctx.settings.endpoint}.`, "success", 3000);
      }
    } catch (err) {
      if (this.disposed) return;
      const wasOnline = this.online;
      this.online = false;
      this.headerDetail = errorMessage(err);
      this.updateChrome();
      if (opts.announce) {
        this.notify(`Cannot refresh models: ${errorMessage(err)}`, "error", 9000);
      } else if (wasOnline) {
        this.notify(`Lost connection to LM Studio: ${errorMessage(err)}`, "error", 9000);
      }
    } finally {
      this.healthBusy = false;
    }
  }

  private assignModel(modelKey: string): void {
    if (this.generating) {
      this.notify("Cancel the current generation before changing models.", "warning");
      return;
    }
    const model = this.models.find((m) => m.key === modelKey);
    if (model && model.type !== "llm") {
      this.notify(`“${model.display_name}” is a ${MODEL_TYPE_LABEL[model.type] ?? model.type} model and cannot be used for chat.`, "warning");
      return;
    }
    try {
      const updated = setSessionModel(this.ctx.library, this.activeSessionId, modelKey);
      const idx = this.sessions.findIndex((s) => s.id === updated.id);
      if (idx >= 0) this.sessions[idx] = updated;
      this.syncModelIndexToSession();
      this.focus = "input";
      this.updateChrome();
      this.updateFocus();
      const label = model?.display_name ?? modelKey;
      const loaded = model ? modelLoaded(model) : false;
      this.notify(loaded ? `Model set to ${label}.` : `Model set to ${label}. It will load on the next message.`, "success", 4000);
    } catch (err) {
      this.notify(errorMessage(err), "error");
    }
  }

  private openModelPicker(): void {
    const llms = this.models.filter((m) => m.type === "llm");
    const current = this.activeSession.model;
    const items: ModalItem[] = llms.map((model) => {
      const loaded = modelLoaded(model);
      const marks: string[] = [];
      if (model.key === current) marks.push("current");
      marks.push(loaded ? "loaded" : "not loaded");
      if (model.max_context_length) marks.push(`ctx ${model.max_context_length}`);
      if (model.params_string) marks.push(model.params_string);
      marks.push(formatBytes(model.size_bytes));
      return {
        id: model.key,
        label: `${model.display_name || model.key}${model.key === current ? "  ✓" : ""}`,
        hint: marks.join(" · "),
      };
    });
    const selectedIndex = Math.max(0, items.findIndex((i) => i.id === current));
    this.openListModal({
      title: "Select chat model",
      subtitle: this.online ? "Used for this session; an unloaded model loads on the next message" : "LM Studio is offline — use /refresh to retry",
      items,
      selectedIndex,
      maxVisible: 12,
      emptyText: this.online ? "No chat (LLM) models are available in LM Studio." : "LM Studio is unreachable.",
      onSelect: (item) => this.assignModel(item.id),
    });
  }

  private openSearchModal(): void {
    this.openInputModal({
      title: "Search sessions",
      label: "Search session titles and message text",
      placeholder: "e.g. sqlite migration",
      help: "Enter search · Esc cancel",
      onSubmit: (value) => this.openSearchResults(value.trim()),
    });
  }

  private openSearchResults(query: string): void {
    let results: SessionSearchResult[];
    try {
      results = this.ctx.library.searchSessions(query, 50);
    } catch (err) {
      this.notify(errorMessage(err), "error");
      return;
    }
    const items: ModalItem[] = results.map((r) => {
      const snippet = r.snippet ? r.snippet.replace(/\s+/g, " ").trim() : "";
      const bits: string[] = [formatRelativeTime(r.session.updatedAt), r.session.id.slice(0, 8)];
      if (snippet) bits.push(truncate(snippet, 60));
      return { id: r.session.id, label: r.session.title || "New chat", hint: bits.join(" · ") };
    });
    this.openListModal({
      title: query ? `Search: ${query}` : "All sessions",
      subtitle: `${results.length} result${results.length === 1 ? "" : "s"}`,
      items,
      maxVisible: 12,
      emptyText: "No sessions matched your search.",
      onSelect: (item) => this.switchSession(item.id),
    });
  }

  private openExportModal(): void {
    const defaultFile = `lmterm-${this.activeSessionId.slice(0, 8)}.md`;
    this.openInputModal({
      title: "Export session as Markdown",
      label: "Destination file path",
      initialValue: defaultFile,
      placeholder: defaultFile,
      help: "Enter export · Esc cancel",
      validate: (value) => (value.trim().length === 0 ? "File path cannot be empty." : null),
      onSubmit: (value) => this.exportSessionTo(value),
    });
  }

  private exportSessionTo(filePath: string): void {
    const file = path.resolve(expandHome(filePath));
    const session = this.activeSession;
    const messages = this.ctx.library.listMessages(session.id);
    const markdown = sessionToMarkdown(session, messages, this.presetNameFor(session));
    writeSessionMarkdown(file, markdown);
    this.notify(`Exported session to ${file}`, "success", 5000);
  }

  private presetItems(): ModalItem[] {
    const session = this.activeSession;
    return this.ctx.library.listPresets().map((preset) => {
      const bits: string[] = [];
      bits.push(preset.model ? preset.model : "any model");
      bits.push(`temp ${generationNumberText(preset.generation.temperature)}`);
      if (preset.generation.maxOutputTokens !== undefined) bits.push(`max ${preset.generation.maxOutputTokens}`);
      if (preset.generation.contextLength !== undefined) bits.push(`ctx ${preset.generation.contextLength}`);
      if (preset.systemPrompt.trim()) bits.push("system prompt");
      const active = session.presetId === preset.id;
      return { id: preset.id, label: `${preset.name}${active ? "  ✓" : ""}`, hint: bits.join(" · ") };
    });
  }

  private openPresetsModal(selectedId?: string): void {
    const items = this.presetItems();
    let selectedIndex = 0;
    if (selectedId) {
      const found = items.findIndex((i) => i.id === selectedId);
      if (found >= 0) selectedIndex = found;
    } else {
      const activeIdx = items.findIndex((i) => i.id === this.activeSession.presetId);
      if (activeIdx >= 0) selectedIndex = activeIdx;
    }
    this.openListModal({
      title: "Presets",
      subtitle: "Stored by LM Terminal, independent of LM Studio presets",
      items,
      selectedIndex,
      maxVisible: 10,
      emptyText: "No presets yet. Press n to create one from the current session.",
      help: "n new · u overwrite · d delete · e export · i import",
      onSelect: (item) => this.actionApplyPreset(item.id),
      onKey: (_key, item) => {
        const name = _key.name;
        if (name === "n") {
          this.promptCreatePreset();
        } else if (name === "u") {
          if (!item) this.notify("Select a preset to overwrite.", "warning");
          else this.promptOverwritePreset(item.id);
        } else if (name === "d") {
          if (!item) this.notify("Select a preset to delete.", "warning");
          else this.promptDeletePreset(item.id);
        } else if (name === "e") {
          this.promptExportPresets();
        } else if (name === "i") {
          this.promptImportPresets();
        }
      },
    });
  }

  private actionApplyPreset(presetId: string): void {
    if (this.generating) {
      this.notify("Cancel the current generation before changing presets.", "warning");
      return;
    }
    const preset = this.ctx.library.getPreset(presetId);
    if (!preset) {
      this.notify("That preset no longer exists.", "warning");
      this.openPresetsModal();
      return;
    }
    try {
      const updated = applyPresetToSession(this.ctx.library, this.activeSession, preset, this.ctx.config.defaults);
      const idx = this.sessions.findIndex((s) => s.id === updated.id);
      if (idx >= 0) this.sessions[idx] = updated;
      this.syncModelIndexToSession();
      this.focus = "input";
      this.updateChrome();
      this.updateFocus();
      this.notify(
        `Applied preset “${preset.name}”${preset.model ? ` with model ${preset.model}` : ""}.`,
        "success",
        3500,
      );
    } catch (err) {
      this.notify(errorMessage(err), "error");
    }
  }

  private promptCreatePreset(): void {
    const session = this.activeSession;
    this.openInputModal({
      title: "New preset from current session",
      label: `Captures model (${session.model ?? "auto"}), generation parameters and system prompt.`,
      placeholder: "e.g. fast-code",
      help: "Enter create · Esc cancel",
      validate: (value) => {
        const name = value.trim();
        if (!name) return "Preset name cannot be empty.";
        if (name.length > 120) return "Preset name must be 120 characters or fewer.";
        if (this.ctx.library.getPreset(name)) return `A preset named “${name}” already exists. Choose another name or use u to overwrite.`;
        return null;
      },
      onSubmit: (value) => {
        const preset = presetFromSession(this.ctx.library, this.activeSession, value.trim());
        this.notify(`Created preset “${preset.name}”.`, "success", 3000);
        this.openPresetsModal(preset.id);
      },
      onCancel: () => this.openPresetsModal(),
    });
  }

  private promptOverwritePreset(presetId: string): void {
    const preset = this.ctx.library.getPreset(presetId);
    if (!preset) {
      this.notify("That preset no longer exists.", "warning");
      this.openPresetsModal();
      return;
    }
    this.openConfirmModal({
      title: "Overwrite preset",
      message: `Replace “${preset.name}” with the current session's model, system prompt and generation parameters?`,
      confirmLabel: "Overwrite",
      danger: true,
      onConfirm: () => {
        const session = this.activeSession;
        this.ctx.library.updatePreset(preset.id, {
          model: session.model,
          systemPrompt: session.systemPrompt,
          generation: session.generation,
        });
        this.refreshSessionsFromLibrary(this.activeSessionId);
        this.updateChrome();
        this.notify(`Overwrote preset “${preset.name}” from the current session.`, "success", 3000);
        this.openPresetsModal(preset.id);
      },
      onCancel: () => this.openPresetsModal(preset.id),
    });
  }

  private promptDeletePreset(presetId: string): void {
    const preset = this.ctx.library.getPreset(presetId);
    if (!preset) {
      this.notify("That preset no longer exists.", "warning");
      this.openPresetsModal();
      return;
    }
    this.openConfirmModal({
      title: "Delete preset",
      message: `Delete the preset “${preset.name}”? Existing sessions keep their current settings.`,
      confirmLabel: "Delete",
      danger: true,
      onConfirm: () => {
        this.ctx.library.deletePreset(preset.id);
        if (this.activeSession.presetId === preset.id) {
          this.ctx.library.updateSession(this.activeSessionId, { presetId: null });
        }
        this.refreshSessionsFromLibrary(this.activeSessionId);
        this.updateChrome();
        this.updateFocus();
        this.notify(`Deleted preset “${preset.name}”.`, "success", 3000);
        this.openPresetsModal();
      },
      onCancel: () => this.openPresetsModal(presetId),
    });
  }

  private promptExportPresets(): void {
    const presets = this.ctx.library.listPresets();
    if (presets.length === 0) {
      this.notify("There are no presets to export.", "warning");
      this.openPresetsModal();
      return;
    }
    const defaultFile = `lmterm-presets-${new Date().toISOString().slice(0, 10)}.json`;
    this.openInputModal({
      title: "Export presets",
      label: `Export all ${presets.length} preset${presets.length === 1 ? "" : "s"} as JSON to:`,
      initialValue: defaultFile,
      placeholder: defaultFile,
      help: "Enter export · Esc cancel",
      validate: (value) => (value.trim().length === 0 ? "File path cannot be empty." : null),
      onSubmit: (value) => {
        const file = path.resolve(expandHome(value));
        const all = this.ctx.library.listPresets();
        exportPresetsToFile(all, file);
        this.notify(`Exported ${all.length} preset${all.length === 1 ? "" : "s"} to ${file}`, "success", 5000);
        this.openPresetsModal();
      },
      onCancel: () => this.openPresetsModal(),
    });
  }

  private promptImportPresets(): void {
    this.openInputModal({
      title: "Import presets",
      label: "Path to a lmterm-presets JSON file (existing names are skipped):",
      placeholder: "lmterm-presets.json",
      help: "Enter import · Esc cancel",
      validate: (value) => (value.trim().length === 0 ? "File path cannot be empty." : null),
      onSubmit: (value) => {
        try {
          const file = path.resolve(expandHome(value));
          const text = fs.readFileSync(file, "utf8");
          const result = importPresets(this.ctx.library, text, { replace: false });
          const skipped = result.skipped.length > 0 ? `, ${result.skipped.length} skipped (already exist)` : "";
          this.notify(`Imported presets: ${result.created.length} created${skipped}.`, "success", 5000);
          this.openPresetsModal();
        } catch (err) {
          this.notify(errorMessage(err), "error", 8000);
          this.openPresetsModal();
        }
      },
      onCancel: () => this.openPresetsModal(),
    });
  }

  private paramItems(): ModalItem[] {
    const session = this.activeSession;
    const g = session.generation;
    return PARAM_FIELDS.map((field) => {
      const key = field.key;
      let hint: string;
      if (key === "reasoning") {
        hint = g.reasoning ?? "default";
      } else if (key === "systemPrompt") {
        const prompt = session.systemPrompt.replace(/\s+/g, " ").trim();
        hint = prompt ? truncate(prompt, 48) : "empty";
      } else {
        const value = g[key];
        hint = value === undefined ? "default" : String(value);
      }
      return { id: key, label: field.label, hint };
    });
  }

  private savePreferences(config: AppConfig, label: string, restartRequired = false): void {
    try {
      writeConfigFile(this.ctx.paths, config);
      this.ctx.config = config;
      this.updateChrome();
      this.notify(`${label} saved${restartRequired ? ". Restart lmterm to apply it" : ""}.`, "success", 6000);
    } catch (err) {
      this.notify(errorMessage(err), "error", 8000);
    }
  }

  private openSettingsModal(): void {
    this.openListModal({
      title: "Settings",
      subtitle: `Saved in ${this.ctx.paths.configFile}`,
      items: [
        { id: "appearance", label: "Appearance", hint: `theme: ${this.ctx.config.theme}` },
        { id: "interface", label: "Interface", hint: "mouse, system drawer and drawer width" },
        { id: "keybindings", label: "Keyboard shortcuts", hint: "change or reset keys" },
        { id: "config", label: "Config file location", hint: this.ctx.paths.configFile },
      ],
      maxVisible: 8,
      help: "Click or Enter to open · Esc close",
      onSelect: (item) => {
        if (item.id === "appearance") this.openAppearanceSettings();
        else if (item.id === "interface") this.openInterfaceSettings();
        else if (item.id === "keybindings") this.openKeybindingsSettings();
        else this.openTextModal({ title: "Configuration file", body: this.ctx.paths.configFile });
      },
    });
  }

  private openInterfaceSettings(): void {
    const tui = this.ctx.config.tui;
    this.openListModal({
      title: "Interface settings",
      subtitle: "Select an item to toggle or edit it",
      items: [
        { id: "mouse", label: "Mouse support", hint: tui.mouse ? "on · restart required" : "off · restart required" },
        { id: "monitorPanel", label: "System monitor panel", hint: tui.monitorPanel ? "on" : "off" },
        { id: "showReasoning", label: "Show reasoning", hint: tui.showReasoning ? "on" : "off" },
        { id: "showToolCalls", label: "Show tool calls", hint: tui.showToolCalls ? "on" : "off" },
        { id: "thinkingCollapsed", label: "Collapse finished reasoning", hint: tui.thinkingCollapsed ? "on" : "off" },
        { id: "animations", label: "Animations", hint: tui.animations ? "on" : "off" },
        { id: "showModelLine", label: "Model line under the input", hint: tui.showModelLine ? "on" : "off" },
        { id: "leftWidth", label: "Chat sidebar width", hint: `${tui.leftWidth} columns` },
        { id: "sidebarWidth", label: "Drawer width", hint: String(tui.sidebarWidth) },
      ],
      maxVisible: 8,
      help: "Click or Enter to change · Esc back",
      onSelect: (item) => {
        if (item.id === "leftWidth") {
          this.openInputModal({
            title: "Chat sidebar width",
            label: "Choose a width between 20 and 48 columns.",
            initialValue: String(this.ctx.config.tui.leftWidth),
            help: "Enter save · Esc cancel",
            validate: (value) => {
              const width = Number(value.trim());
              return Number.isInteger(width) && width >= 20 && width <= 48 ? null : "Enter a whole number from 20 to 48.";
            },
            onSubmit: (value) => {
              const next = structuredClone(this.ctx.config);
              next.tui.leftWidth = Number(value.trim());
              this.savePreferences(next, "Chat sidebar width");
              this.applyResponsiveLayout();
              this.updateFocus();
              this.openInterfaceSettings();
            },
            onCancel: () => this.openInterfaceSettings(),
          });
          return;
        }
        if (item.id === "sidebarWidth") {
          this.openInputModal({
            title: "Drawer width",
            label: "Choose a width between 36 and 48 columns.",
            initialValue: String(this.ctx.config.tui.sidebarWidth),
            help: "Enter save · Esc cancel",
            validate: (value) => {
              const width = Number(value.trim());
              return Number.isInteger(width) && width >= 36 && width <= 48 ? null : "Enter a whole number from 36 to 48.";
            },
            onSubmit: (value) => {
              const next = structuredClone(this.ctx.config);
              next.tui.sidebarWidth = Number(value.trim());
              this.savePreferences(next, "Drawer width");
              this.applyResponsiveLayout();
              this.updateFocus();
              this.openInterfaceSettings();
            },
            onCancel: () => this.openInterfaceSettings(),
          });
          return;
        }
        const next = structuredClone(this.ctx.config);
        const field = item.id as "mouse" | "monitorPanel" | "showReasoning" | "showToolCalls" | "thinkingCollapsed" | "animations" | "showModelLine";
        next.tui[field] = !next.tui[field];
        this.savePreferences(next, item.label, field === "mouse");
        if (field === "monitorPanel") {
          this.applyResponsiveLayout();
          this.renderMonitor();
        } else if (field === "showReasoning" || field === "showToolCalls" || field === "thinkingCollapsed") {
          this.thinkingState.clear();
          this.rebuildTranscript(true);
        } else if (field === "showModelLine") {
          this.renderModelLine();
        }
        this.openInterfaceSettings();
      },
    });
  }

  private openKeybindingsSettings(): void {
    const items: ModalItem[] = KEYBINDING_LABELS.map(([action, label]) => ({
      id: action,
      label,
      hint: this.shortcutLabel(action),
    }));
    items.push({ id: "reset", label: "Reset all shortcuts", hint: "restore defaults" });
    this.openListModal({
      title: "Keyboard shortcuts",
      subtitle: "Choose a shortcut to edit it",
      items,
      maxVisible: 10,
      help: "Click or Enter to edit · Esc back",
      onSelect: (item) => item.id === "reset" ? this.confirmResetKeybindings() : this.promptEditKeybinding(item.id as keyof TuiKeybindings),
    });
  }

  private shortcutLabel(action: keyof TuiKeybindings): string {
    return this.ctx.config.tui.keybindings[action].toUpperCase();
  }

  private actions(): AppAction[] {
    return [
      { id: "search-chats", label: "Search chats", description: "Find a chat by title or message text", group: "General", binding: "searchChats", run: () => this.openSearchModal() },
      { id: "command-palette", label: "Commands", description: "Run any action from one list", group: "General", run: () => this.openCommandPalette() },
      { id: "new-session", label: "New chat", description: "Start a fresh chat", group: "Chat", binding: "newSession", run: () => this.actionNewSession() },
      { id: "edit-last", label: "Edit last message", description: "Rewrite the last user message", group: "Chat", run: () => this.actionEditLast() },
      { id: "regenerate", label: "Regenerate", description: "Ask again with the same prompt", group: "Chat", run: () => this.actionRegenerate() },
      { id: "copy-last", label: "Copy last answer", description: "Copy the last assistant message", group: "Chat", run: () => this.actionCopyLast() },
      { id: "message-actions", label: "Message actions", description: "Copy, edit, delete, branch or regenerate a message", group: "Chat", run: () => this.actionMessageActions() },
      { id: "copy-selection", label: "Copy selection", description: "Copy text selected with the mouse", group: "Chat", run: () => this.actionCopySelection() },
      { id: "sessions", label: "Toggle chat sidebar", description: "Show or hide the chat list", group: "Chat", run: () => this.toggleSidebar() },
      { id: "toggle-right", label: "Toggle right panel", description: "Show or hide the right panel", group: "Chat", run: () => this.toggleRightPanel() },
      { id: "panel-prompt", label: "Right panel: prompt", description: "System prompt, preset and parameters", group: "Chat", run: () => this.openDrawer("prompt") },
      { id: "panel-presets", label: "Right panel: presets", description: "Apply a saved preset", group: "Chat", run: () => this.openDrawer("presets") },
      { id: "panel-mcp", label: "Right panel: MCP", description: "Servers enabled for this chat", group: "Chat", run: () => this.openDrawer("mcp") },
      { id: "panel-skills", label: "Right panel: skills", description: "Local instructions for this chat", group: "Chat", run: () => this.openDrawer("skills") },
      { id: "panel-system", label: "Right panel: system", description: "CPU, RAM, GPU and LM Studio status", group: "Chat", run: () => this.openDrawer("system") },
      { id: "sidebar-narrow", label: "Narrow chat sidebar", description: "Make the chat list a bit narrower", group: "Chat", run: () => this.resizeSidebar(-4) },
      { id: "sidebar-wider", label: "Widen chat sidebar", description: "Make the chat list a bit wider", group: "Chat", run: () => this.resizeSidebar(4) },
      { id: "search", label: "Search chats", description: "Search titles and message text", group: "Chat", run: () => this.openSearchModal() },
      { id: "export", label: "Export chat", description: "Save this chat as Markdown", group: "Chat", run: () => this.openExportModal() },
      { id: "model-picker", label: "Choose model", description: "Pick the model for this session", group: "Models", run: () => this.openModelPicker() },
      { id: "search-models", label: "Search Hugging Face", description: "Find models on Hugging Face and download them through LM Studio", group: "Models", run: () => this.openHfSearch() },
      { id: "downloads", label: "Downloads", description: "Recent model downloads and their progress", group: "Models", run: () => this.openDownloadsCenter() },
      { id: "attach", label: "Attach file", description: "Attach a text file or an image to the next message", group: "Chat", run: () => this.promptAttachFile() },
      { id: "detach-all", label: "Clear attachments", description: "Remove every file waiting to be sent", group: "Chat", run: () => this.clearAttachments() },
      { id: "model-manager", label: "Model manager", description: "Load, unload and download models", group: "Models", run: () => this.openModelManager() },
      { id: "refresh", label: "Refresh models", description: "Reconnect to LM Studio and reload the list", group: "Models", run: () => void this.refreshModels({ announce: true }) },
      { id: "presets", label: "Presets", description: "Apply or manage saved presets", group: "Settings", run: () => this.openPresetsModal() },
      { id: "params", label: "Chat parameters", description: "Generation settings and system prompt", group: "Settings", run: () => this.openParamsModal() },
      { id: "mcp", label: "MCP servers", description: "Choose tools for this session", group: "Settings", run: () => this.openMcpModal() },
      { id: "skills", label: "Skills", description: "Local instructions attached to this session", group: "Settings", run: () => this.openSkillsModal() },
      { id: "settings", label: "Settings", description: "Appearance, interface and shortcuts", group: "Settings", run: () => this.openSettingsModal() },
      { id: "help", label: "Help", description: "Show shortcuts and commands", group: "General", binding: "help", run: () => this.openHelpModal() },
    ];
  }

  private runAction(id: string): void {
    const action = this.actions().find((item) => item.id === id);
    if (!action) return;
    try {
      const result = action.run();
      if (result && typeof (result as Promise<unknown>).then === "function") {
        (result as Promise<unknown>).catch((err) => this.notify(errorMessage(err), "error"));
      }
    } catch (err) {
      this.notify(errorMessage(err), "error");
    }
  }

  private openCommandPalette(): void {
    if (this.modal?.isOpen) return;
    const actions = this.actions().filter((action) => action.id !== "command-palette");
    this.openListModal({
      title: "Commands",
      subtitle: "Run anything from here · chats are in Ctrl+K · slash commands work too",
      items: actions.map((action) => ({
        id: action.id,
        label: action.label,
        hint: [action.group, action.binding ? this.shortcutLabel(action.binding) : ""].filter(Boolean).join(" · "),
      })),
      maxVisible: 12,
      help: "Enter run · Esc close",
      onSelect: (item) => this.runAction(item.id),
    });
  }

  private toggleSidebar(): void {
    const config = structuredClone(this.ctx.config);
    config.tui.leftCollapsed = !config.tui.leftCollapsed;
    this.ctx.config = config;
    if (config.tui.leftCollapsed && this.focus === "sessions") this.focus = "input";
    try {
      writeConfigFile(this.ctx.paths, config);
    } catch (err) {
      this.notify(errorMessage(err), "error");
    }
    this.updateFocus();
    this.notify(config.tui.leftCollapsed ? "Chat sidebar hidden." : "Chat sidebar shown.", "info", 2000);
  }

  private resizeSidebar(delta: number): void {
    const config = structuredClone(this.ctx.config);
    const next = clamp(config.tui.leftWidth + delta, 20, 48);
    if (next === config.tui.leftWidth) {
      this.notify(`Chat sidebar is already ${delta > 0 ? "at its widest" : "at its narrowest"} (${next} columns).`, "info", 2500);
      return;
    }
    config.tui.leftWidth = next;
    this.savePreferences(config, "Chat sidebar width");
    this.applyResponsiveLayout();
    this.notify(`Chat sidebar is now ${next} columns wide.`, "info", 2000);
  }

  private toggleRightPanel(): void {
    if (this.drawerOpen) {
      this.focusInput();
      return;
    }
    this.openDrawer(this.drawerTab);
  }

  private actionMessageActions(): void {
    if (this.messages.length === 0) {
      this.notify("There are no messages in this chat yet.", "warning");
      return;
    }
    const items: ModalItem[] = this.messages.map((message, index) => ({
      id: String(message.id),
      label: `${index + 1}. ${message.role === "user" ? "You" : "Assistant"}`,
      hint: clipLine(message.content || message.reasoning || "(empty)", 70),
    }));
    this.openListModal({
      title: "Message actions",
      subtitle: "Pick a message, then choose what to do with it",
      items,
      selectedIndex: Math.max(0, this.messages.length - 1),
      maxVisible: 10,
      help: "Enter choose · Esc close",
      onSelect: (item) => {
        const message = this.messages.find((candidate) => String(candidate.id) === item.id);
        if (message) this.openMessageActionMenu(message);
      },
    });
  }

  private openMessageActionMenu(message: Message): void {
    const isUser = message.role === "user";
    const items: ModalItem[] = [
      { id: "copy", label: "Copy text", hint: clipLine(message.content || message.reasoning || "", 60) },
      ...(message.reasoning.trim() ? [{ id: "copy-reasoning", label: "Copy reasoning", hint: clipLine(message.reasoning, 60) }] : []),
      ...(message.reasoning.trim() ? [{ id: "toggle-thinking", label: this.thinkingExpanded(message.id) ? "Collapse reasoning" : "Expand reasoning", hint: "show or hide the thinking block" }] : []),
      { id: "edit", label: "Edit and resend", hint: isUser ? "rewrite this message" : "only user messages can be edited", disabled: !isUser },
      { id: "branch", label: "Branch from here", hint: "copy this chat up to this message" },
      { id: "regenerate", label: "Regenerate from here", hint: isUser ? "send this prompt again" : "reuse the prompt before this answer" },
      { id: "delete", label: "Delete from here", hint: "remove this message and everything after it", disabled: this.generating },
    ];
    this.openListModal({
      title: `Message ${message.role === "user" ? "from you" : "from the assistant"}`,
      subtitle: clipLine(message.content || message.reasoning || "(empty)", 60),
      items,
      maxVisible: items.length,
      help: "Enter run · Esc back",
      onSelect: (item) => this.runMessageAction(message, item.id),
      onClose: () => this.actionMessageActions(),
    });
  }

  private runMessageAction(message: Message, actionId: string): void {
    if (actionId === "copy") {
      this.copyText(message.content, "Message copied");
      return;
    }
    if (actionId === "copy-reasoning") {
      this.copyText(message.reasoning, "Reasoning copied");
      return;
    }
    if (actionId === "toggle-thinking") {
      this.toggleThinking(message.id);
      return;
    }
    if (actionId === "edit") {
      this.beginEditMessage(message);
      return;
    }
    if (actionId === "branch") {
      this.branchFromMessage(message);
      return;
    }
    if (actionId === "regenerate") {
      this.regenerateFromMessage(message);
      return;
    }
    if (actionId === "delete") {
      this.confirmDeleteFromMessage(message);
    }
  }

  private thinkingExpanded(messageId: number): boolean {
    const state = this.thinkingState.get(this.activeSessionId);
    if (state?.has(messageId)) return Boolean(state.get(messageId));
    return !this.ctx.config.tui.thinkingCollapsed;
  }

  private toggleThinking(messageId: number): void {
    let state = this.thinkingState.get(this.activeSessionId);
    if (!state) {
      state = new Map();
      this.thinkingState.set(this.activeSessionId, state);
    }
    state.set(messageId, !this.thinkingExpanded(messageId));
    this.rebuildTranscript(false);
  }

  private copyText(text: string, label: string): void {
    if (!text.trim()) {
      this.notify("That message has no text to copy.", "warning");
      return;
    }
    try {
      const ok = this.renderer.copyToClipboardOSC52(text, ClipboardTarget.Clipboard);
      if (ok) this.notify(`${label} to the clipboard (OSC 52).`, "success", 3000);
      else this.notify("Clipboard copy failed or is not supported by this terminal.", "warning", 5000);
    } catch (err) {
      this.notify(`Clipboard copy failed: ${errorMessage(err)}`, "error");
    }
  }

  private beginEditMessage(message: Message): void {
    if (this.generating) {
      this.notify("Cancel the current generation before editing.", "warning");
      return;
    }
    if (message.role !== "user") {
      this.notify("Only your own messages can be edited.", "warning");
      return;
    }
    this.pendingEditId = message.id;
    this.focus = "input";
    this.textarea.setText(message.content);
    this.textarea.cursorOffset = message.content.length;
    this.updateFocus();
    this.updateStatus();
    this.notify("Editing — change the text and press Enter to resend, or Esc to cancel.", "info", 5000);
  }

  private branchFromMessage(message: Message): void {
    if (this.generating) {
      this.notify("Cancel the current generation before branching.", "warning");
      return;
    }
    try {
      this.drafts.set(this.activeSessionId, this.textarea.plainText);
      const branch = this.ctx.library.branchSession(this.activeSessionId, message.id);
      this.refreshSessionsFromLibrary(branch.id);
      this.textarea.setText("");
      this.loadActiveSession();
      this.focus = "input";
      this.updateChrome();
      this.updateFocus();
      this.notify(`Branched to “${branch.title}”.`, "success", 4000);
    } catch (err) {
      this.notify(errorMessage(err), "error");
    }
  }

  private regenerateFromMessage(message: Message): void {
    if (this.generating) {
      this.notify("Cancel the current generation before regenerating.", "warning");
      return;
    }
    const prompt = message.role === "user"
      ? message
      : [...this.messages].reverse().find((candidate) => candidate.role === "user" && candidate.id < message.id);
    if (!prompt) {
      this.notify("No prompt to regenerate from.", "warning");
      return;
    }
    this.pendingEditId = null;
    this.textarea.setText("");
    this.focus = "input";
    this.updateFocus();
    void this.runGeneration(prompt.content, prompt.id);
  }

  private confirmDeleteFromMessage(message: Message): void {
    if (this.generating) return;
    this.openConfirmModal({
      title: "Delete from here",
      message: `Delete this message and everything after it? The chat keeps the messages before it.`,
      confirmLabel: "Delete",
      danger: true,
      onConfirm: () => {
        try {
          this.ctx.library.deleteMessagesFrom(this.activeSessionId, message.id);
          const context = this.ctx.library.deriveContextState(this.activeSessionId);
          this.ctx.library.setSessionContext(this.activeSessionId, context);
          this.refreshSessionsFromLibrary(this.activeSessionId);
          this.loadActiveSession();
          this.updateChrome();
          this.notify("Messages deleted.", "success", 3000);
        } catch (err) {
          this.notify(errorMessage(err), "error");
        }
      },
    });
  }


  private promptEditKeybinding(action: keyof TuiKeybindings): void {
    const label = KEYBINDING_LABELS.find(([id]) => id === action)?.[1] ?? action;
    this.openInputModal({
      title: `Shortcut for ${label}`,
      label: "Use an F-key or a letter/number with a modifier (example: ctrl+shift+h or F10).",
      initialValue: this.ctx.config.tui.keybindings[action],
      placeholder: "ctrl+shift+h",
      help: "Enter save · Esc cancel",
      validate: (value) => {
        let normalized: string;
        try {
          normalized = normalizeKeybinding(value);
        } catch (err) {
          return errorMessage(err);
        }
        const duplicate = Object.entries(this.ctx.config.tui.keybindings).find(([other, binding]) => other !== action && binding === normalized);
        return duplicate ? `Already assigned to ${KEYBINDING_LABELS.find(([id]) => id === duplicate[0])?.[1] ?? duplicate[0]}.` : null;
      },
      onSubmit: (value) => {
        const next = structuredClone(this.ctx.config);
        next.tui.keybindings[action] = normalizeKeybinding(value);
        this.savePreferences(next, `${label} shortcut`);
        this.openKeybindingsSettings();
      },
      onCancel: () => this.openKeybindingsSettings(),
    });
  }

  private confirmResetKeybindings(): void {
    this.openConfirmModal({
      title: "Reset keyboard shortcuts",
      message: "Restore all keyboard shortcuts to their defaults?",
      confirmLabel: "Reset",
      onConfirm: () => {
        const next = structuredClone(this.ctx.config);
        next.tui.keybindings = { ...DEFAULT_TUI_KEYBINDINGS };
        this.savePreferences(next, "Keyboard shortcuts");
        this.openKeybindingsSettings();
      },
      onCancel: () => this.openKeybindingsSettings(),
    });
  }

  private openAppearanceSettings(): void {
    this.openListModal({
      title: "Appearance",
      subtitle: `Active theme: ${this.ctx.config.theme}`,
      items: [
        { id: "choose", label: "Choose a theme", hint: "rosewood, graphite or a custom theme" },
        { id: "create", label: "Create a custom theme", hint: "copy a theme, then edit its colors" },
        { id: "edit", label: "Edit custom theme colors", hint: `${Object.keys(this.ctx.config.customThemes).length} custom themes` },
      ],
      maxVisible: 8,
      help: "Click or Enter · Esc back",
      onSelect: (item) => {
        if (item.id === "choose") this.openThemePicker();
        else if (item.id === "create") this.promptCreateTheme();
        else this.openCustomThemePicker();
      },
    });
  }

  private openThemePicker(): void {
    const items: ModalItem[] = [
      { id: "rosewood", label: "Rosewood", hint: "black, warm white and dusty red" },
      { id: "graphite", label: "Graphite", hint: "charcoal, silver and red" },
      ...Object.keys(this.ctx.config.customThemes).map((name) => ({ id: `custom:${name}`, label: name, hint: "custom theme" })),
    ];
    this.openListModal({
      title: "Choose a theme",
      items,
      selectedIndex: Math.max(0, items.findIndex((item) => item.id === this.ctx.config.theme || item.id === `custom:${this.ctx.config.theme}`)),
      maxVisible: 10,
      help: "Click or Enter to select · Esc back",
      onSelect: (item) => {
        const next = structuredClone(this.ctx.config);
        next.theme = item.id.startsWith("custom:") ? item.id.slice(7) : item.id;
        this.savePreferences(next, `Theme ${next.theme}`, true);
        this.openAppearanceSettings();
      },
      onClose: () => this.openAppearanceSettings(),
    });
  }

  private promptCreateTheme(): void {
    this.openInputModal({
      title: "Create a custom theme",
      label: "Enter a short name using letters, numbers, dashes or underscores.",
      placeholder: "my-theme",
      help: "Enter create · Esc cancel",
      validate: (value) => {
        const name = value.trim();
        if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name)) return "Use 1–32 letters, numbers, dashes or underscores.";
        if (["rosewood", "graphite"].includes(name.toLowerCase())) return "That name is reserved for a built-in theme.";
        return this.ctx.config.customThemes[name] ? "A theme with that name already exists." : null;
      },
      onSubmit: (value) => {
        const name = value.trim();
        const next = structuredClone(this.ctx.config);
        next.customThemes[name] = { ...resolveTheme(next).colors };
        next.theme = name;
        this.savePreferences(next, `Theme ${name}`, true);
        this.openCustomThemeSettings(name);
      },
      onCancel: () => this.openAppearanceSettings(),
    });
  }

  private openCustomThemePicker(): void {
    const names = Object.keys(this.ctx.config.customThemes);
    this.openListModal({
      title: "Custom themes",
      items: names.map((name) => ({ id: name, label: name, hint: name === this.ctx.config.theme ? "active" : "click to edit" })),
      maxVisible: 10,
      emptyText: "No custom themes yet. Choose Create a custom theme first.",
      help: "Click or Enter to edit · d delete · Esc back",
      onSelect: (item) => this.openCustomThemeSettings(item.id),
      onKey: (key, item) => {
        if (key.name === "d" && item) {
          this.openConfirmModal({
            title: `Delete theme ${item.label}`,
            message: `Remove the custom theme “${item.label}”?`,
            confirmLabel: "Delete",
            danger: true,
            onConfirm: () => {
              const next = structuredClone(this.ctx.config);
              delete next.customThemes[item.id];
              if (next.theme === item.id) next.theme = "rosewood";
              this.savePreferences(next, `Theme ${item.label}`, true);
              this.openAppearanceSettings();
            },
            onCancel: () => this.openCustomThemePicker(),
          });
        }
      },
      onClose: () => this.openAppearanceSettings(),
    });
  }

  private openCustomThemeSettings(name: string): void {
    const colors = this.ctx.config.customThemes[name];
    if (!colors) return this.openCustomThemePicker();
    const items = (Object.keys(ROSEWOOD_THEME) as Array<keyof ThemeColors>).map((role) => ({
      id: role,
      label: role.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`),
      hint: colors[role],
    }));
    this.openListModal({
      title: `Colors · ${name}`,
      subtitle: name === this.ctx.config.theme ? "Active theme · restart to preview changes" : "Changes are saved to the custom config",
      items,
      maxVisible: 12,
      help: "Click or Enter to edit · Esc back",
      onSelect: (item) => this.promptEditThemeColor(name, item.id as keyof ThemeColors),
      onClose: () => this.openCustomThemePicker(),
    });
  }

  private promptEditThemeColor(name: string, role: keyof ThemeColors): void {
    const current = this.ctx.config.customThemes[name]?.[role];
    if (!current) return this.openCustomThemePicker();
    this.openInputModal({
      title: `Edit ${role} · ${name}`,
      label: "Enter a six-digit hex color (example: #c97b8b).",
      initialValue: current,
      placeholder: "#c97b8b",
      help: "Enter save · Esc cancel",
      validate: (value) => /^#[0-9a-f]{6}$/i.test(value.trim()) ? null : "Enter a color in #RRGGBB format.",
      onSubmit: (value) => {
        const next = structuredClone(this.ctx.config);
        next.customThemes[name] = { ...next.customThemes[name]!, [role]: value.trim() };
        this.savePreferences(next, `${name} · ${role}`, next.theme === name);
        this.openCustomThemeSettings(name);
      },
      onCancel: () => this.openCustomThemeSettings(name),
    });
  }

  private openParamsModal(): void {
    const items = this.paramItems();
    this.lastParamIndex = clamp(this.lastParamIndex, 0, items.length - 1);
    this.openListModal({
      title: "Generation parameters",
      subtitle: "Applied to this session; empty value resets to the model/config default",
      items,
      selectedIndex: this.lastParamIndex,
      maxVisible: items.length,
      help: "Enter edit",
      onSelect: (_item, index) => this.promptEditParam(index),
    });
  }

  private promptEditParam(index: number): void {
    const field = PARAM_FIELDS[index];
    if (!field) return;
    const fieldKey = field.key;
    this.lastParamIndex = index;
    const session = this.activeSession;

    if (fieldKey === "systemPrompt") {
      this.openInputModal({
        title: "System prompt",
        label: "Sent with every request in this session (leave empty to remove).",
        initialValue: session.systemPrompt,
        placeholder: "You are a concise, helpful assistant.",
        help: "Enter save · Esc cancel",
        onSubmit: (value) => {
          try {
            const updated = setSessionSystemPrompt(this.ctx.library, this.activeSessionId, value);
            const idx = this.sessions.findIndex((s) => s.id === updated.id);
            if (idx >= 0) this.sessions[idx] = updated;
            this.updateChrome();
            this.notify(updated.systemPrompt.trim() ? "System prompt updated." : "System prompt cleared.", "success", 2500);
          } catch (err) {
            this.notify(errorMessage(err), "error");
          }
          this.openParamsModal();
        },
        onCancel: () => this.openParamsModal(),
      });
      return;
    }

    if (fieldKey === "reasoning") {
      const items: ModalItem[] = [
        { id: "default", label: "default", hint: "use the model's default reasoning mode" },
        ...REASONING_MODES.map((mode) => ({ id: mode, label: mode, hint: "" })),
      ];
      const current = session.generation.reasoning;
      const selectedIndex = current ? items.findIndex((i) => i.id === current) : 0;
      this.openListModal({
        title: "Reasoning mode",
        subtitle: "Requested via the reasoning field of /api/v1/chat",
        items,
        selectedIndex: Math.max(0, selectedIndex),
        maxVisible: items.length,
        onSelect: (item) => {
          const value = item.id === "default" ? undefined : (item.id as ReasoningMode);
          this.applyGenerationField("reasoning", value);
        },
        onClose: () => this.openParamsModal(),
      });
      return;
    }

    const current = session.generation[fieldKey];
    const lower = field.min !== undefined ? `≥ ${field.min}` : "";
    const upper = field.max !== undefined ? `≤ ${field.max}` : "";
    const range = [lower, upper].filter(Boolean).join(" and ");
    const label = `${field.label}${range ? ` (${field.integer ? "integer, " : ""}${range})` : ""} — leave empty for the default.`;
    this.openInputModal({
      title: `Edit ${field.label}`,
      label,
      initialValue: current === undefined ? "" : String(current),
      placeholder: "default",
      help: "Enter save · Esc cancel",
      validate: (value) => {
        const raw = value.trim();
        if (!raw) return null;
        const parsed = Number(raw.replace(",", "."));
        if (!Number.isFinite(parsed)) return "Enter a number, or leave empty to reset to the default.";
        if (field.integer && !Number.isInteger(parsed)) return "This field must be a whole number.";
        if (field.min !== undefined && parsed < field.min) return `Must be at least ${field.min}.`;
        if (field.max !== undefined && parsed > field.max) return `Must be at most ${field.max}.`;
        if (fieldKey === "contextLength") {
          const model = session.model ? this.models.find((m) => m.key === session.model) : undefined;
          if (model?.max_context_length && parsed > model.max_context_length) {
            return `Exceeds ${model.display_name}'s maximum context length of ${model.max_context_length}.`;
          }
        }
        return null;
      },
      onSubmit: (value) => {
        const raw = value.trim();
        const parsed = raw ? Number(raw.replace(",", ".")) : undefined;
        this.applyGenerationField(fieldKey, parsed);
      },
      onCancel: () => this.openParamsModal(),
    });
  }

  private applyGenerationField(
    key: Exclude<ParamFieldKey, "systemPrompt">,
    value: number | ReasoningMode | undefined,
    reopenParams = true,
  ): void {
    const session = this.activeSession;
    const next: GenerationParams = { ...session.generation };
    const record = next as Record<string, unknown>;
    if (value === undefined) delete record[key];
    else record[key] = value;
    try {
      const updated = this.ctx.library.updateSession(session.id, { generation: next });
      const idx = this.sessions.findIndex((s) => s.id === updated.id);
      if (idx >= 0) this.sessions[idx] = updated;
      this.updateChrome();
      const label = PARAM_FIELDS.find((f) => f.key === key)?.label ?? key;
      this.notify(value === undefined ? `${label} reset to default.` : `${label} = ${value}.`, "success", 2200);
    } catch (err) {
      this.notify(errorMessage(err), "error");
    }
    if (reopenParams) this.openParamsModal();
  }

  private openHfSearch(initialQuery = ""): void {
    this.openInputModal({
      title: "Search Hugging Face",
      label: "Model name or author (gguf models work best with LM Studio):",
      initialValue: initialQuery,
      placeholder: "e.g. qwen2.5 coder gguf",
      help: "Enter search · Esc cancel",
      validate: (value) => (value.trim().length < 2 ? "Type at least two characters." : null),
      onSubmit: (value) => void this.runHfSearch(value.trim()),
    });
  }

  private async runHfSearch(query: string): Promise<void> {
    this.notify(`Searching Hugging Face for “${query}”…`, "info", 3000);
    try {
      const results = await searchHuggingFaceModels(query, { limit: 20 });
      if (this.disposed) return;
      if (results.length === 0) {
        this.notify(`Hugging Face returned no models for “${query}”.`, "warning", 5000);
        this.openHfSearch(query);
        return;
      }
      const items: ModalItem[] = results.map((model) => ({
        id: model.id,
        label: `${looksChatCapable(model) ? "●" : "○"} ${model.id}${model.gated ? "  · gated" : ""}`,
        hint: `${compactCount(model.downloads)} downloads · ${compactCount(model.likes)} likes`,
      }));
      this.openListModal({
        title: "Hugging Face models",
        subtitle: `Sorted by downloads · ${hfModelUrl(results[0]!.id)}`,
        items,
        maxVisible: 12,
        help: "Enter download · Esc back",
        onSelect: (item) => {
          const model = results.find((entry) => entry.id === item.id);
          if (model) this.confirmHfDownload(model, query);
        },
        onClose: () => this.openHfSearch(query),
      });
    } catch (err) {
      if (this.disposed) return;
      this.notify(`Hugging Face search failed: ${errorMessage(err)}`, "error", 8000);
      this.openHfSearch(query);
    }
  }

  private confirmHfDownload(model: HfModel, query: string): void {
    const lines = [
      `${model.id}`,
      `${compactCount(model.downloads)} downloads · ${compactCount(model.likes)} likes${model.gated ? " · gated repository" : ""}`,
      "",
      "LM Studio downloads this repository with its own downloader and adds it to the model list.",
      "LM Studio has no cancel endpoint, so a started download can only be paused inside LM Studio.",
    ];
    this.openConfirmModal({
      title: "Download model",
      message: lines.join("\n"),
      confirmLabel: "Download",
      onConfirm: () => void this.startDownload(model.id),
      onCancel: () => this.openHfSearch(query),
    });
  }

  private openDownloadsCenter(): void {
    const records = this.ctx.library.listDownloads(30);
    const items: ModalItem[] = records.map((record) => {
      const pct = record.totalBytes ? ((record.downloadedBytes ?? 0) / record.totalBytes) * 100 : null;
      const bits = [record.status];
      if (pct !== null) bits.push(`${formatPercent(pct)} of ${formatBytes(record.totalBytes, 1)}`);
      if (record.bytesPerSecond) bits.push(formatRate(record.bytesPerSecond));
      bits.push(formatRelativeTime(record.updatedAt));
      if (record.error) bits.push(record.error);
      return { id: record.jobId, label: record.model, hint: bits.join(" · ") };
    });
    if (this.download) {
      items.unshift({
        id: "__active__",
        label: `● ${this.download.model}`,
        hint: `${this.download.status} · tracked in this session`,
      });
    }
    this.openListModal({
      title: "Downloads",
      subtitle: "Downloaded through LM Studio; finished models appear in the model list",
      items,
      maxVisible: 12,
      emptyText: "No downloads yet. Use Search Hugging Face or the model manager.",
      help: "r refresh · o model list · Esc close",
      onSelect: (item) => {
        this.modal.close();
        this.openModelManager(item.id === "__active__" ? this.download?.model : item.label);
      },
      onKey: (key) => {
        if (key.name === "r") this.openDownloadsCenter();
        else if (key.name === "o") {
          this.modal.close();
          this.openModelManager();
        }
      },
      onClose: () => this.focusInput(),
    });
  }

  private openModelManager(selectedKey?: string): void {
    const items: ModalItem[] = this.models.map((model) => {
      const loaded = modelLoaded(model);
      const bits: string[] = [];
      bits.push(MODEL_TYPE_LABEL[model.type] ?? model.type);
      bits.push(loaded ? `loaded ×${model.loaded_instances.length}` : "not loaded");
      if (model.max_context_length) bits.push(`ctx ${model.max_context_length}`);
      if (model.params_string) bits.push(model.params_string);
      if (model.quantization?.name) bits.push(model.quantization.name);
      if (model.size_bytes) bits.push(formatBytes(model.size_bytes));
      if (model.format) bits.push(model.format.toUpperCase());
      return { id: model.key, label: `${loaded ? "●" : "○"} ${model.display_name || model.key}`, hint: bits.join(" · ") };
    });
    let selectedIndex = 0;
    if (selectedKey) {
      const idx = items.findIndex((i) => i.id === selectedKey);
      if (idx >= 0) selectedIndex = idx;
    } else if (this.activeSession.model) {
      const idx = items.findIndex((i) => i.id === this.activeSession.model);
      if (idx >= 0) selectedIndex = idx;
    }
    this.openListModal({
      title: "Model manager",
      subtitle: this.online ? `${this.models.length} model${this.models.length === 1 ? "" : "s"} known to LM Studio` : "LM Studio is offline — press r to retry",
      items,
      selectedIndex,
      maxVisible: 12,
      emptyText: this.online ? "No models available. Press d to enter a model ID to download." : "LM Studio is unreachable.",
      help: "Enter load/unload · d download · r refresh",
      onSelect: (item) => this.onModelManagerEnter(item.id),
      onKey: (key, item) => {
        if (key.name === "d") this.promptDownloadModel();
        else if (key.name === "r") void this.refreshModelsFromManager(item?.id);
      },
    });
  }

  private async refreshModelsFromManager(keepKey?: string): Promise<void> {
    await this.refreshModels({ announce: false });
    if (this.modal.title === "Model manager") this.openModelManager(keepKey);
    this.notify(
      this.online ? `Refreshed model list: ${this.models.length} model${this.models.length === 1 ? "" : "s"}.` : "LM Studio is unreachable.",
      this.online ? "success" : "error",
      3000,
    );
  }

  private onModelManagerEnter(modelKey: string): void {
    const model = this.models.find((m) => m.key === modelKey);
    if (!model) {
      this.notify("That model is no longer in LM Studio's model list.", "warning");
      this.openModelManager();
      return;
    }
    const label = model.display_name || model.key;
    if (modelLoaded(model)) {
      const instances = model.loaded_instances.map((i) => i.id);
      this.openConfirmModal({
        title: "Unload model",
        message: `Unload “${label}” (${instances.length} instance${instances.length === 1 ? "" : "s"}: ${instances.join(", ")})? Active chats will need to load a model again on their next message.`,
        confirmLabel: "Unload",
        danger: true,
        onConfirm: async () => {
          try {
            for (const instanceId of instances) await this.ctx.client.unloadModel(instanceId);
            await this.refreshModels({ announce: false });
            this.notify(`Unloaded ${label}.`, "success", 3500);
          } catch (err) {
            this.notify(`Failed to unload ${label}: ${errorMessage(err)}`, "error", 9000);
          }
          if (this.modal.title === "Model manager") this.openModelManager(model.key);
        },
        onCancel: () => this.openModelManager(model.key),
      });
      return;
    }
    this.startLoadFlow(model);
  }

  private loadFormFields(model: ModelInfo, draft: LoadFlowDraft): FormField[] {
    const caps = this.ctx.models.capabilities(model);
    const fields: FormField[] = [
      { id: "section-model", kind: "heading", label: "Model settings" },
      {
        id: "context_length",
        label: "Context Length",
        kind: "text",
        value: draft.contextLength !== undefined ? String(draft.contextLength) : "",
        placeholder: model.max_context_length ? `default (max ${model.max_context_length})` : "default",
      },
      {
        id: "cpu_thread_pool",
        label: "CPU Thread Pool Size",
        kind: "info",
        disabled: true,
        value: "auto",
        hint: "set in LM Studio desktop; not in its API",
      },
    ];
    if (caps.llamaLoadOptions) {
      fields.push({
        id: "eval_batch_size",
        label: "Evaluation Batch Size",
        kind: "text",
        value: draft.evalBatchSize !== undefined ? String(draft.evalBatchSize) : "",
        placeholder: "default",
      });
    }
    fields.push({
      id: "max_parallel",
      label: "Max Concurrent Predictions",
      kind: "text",
      value: draft.maxParallelPredictions !== undefined ? String(draft.maxParallelPredictions) : "",
      placeholder: "default",
    });
    if (caps.llamaLoadOptions) {
      fields.push({
        id: "flash_attention",
        label: "Flash Attention",
        kind: "choice",
        choices: [
          { value: "auto", label: "auto" },
          { value: "on", label: "on" },
          { value: "off", label: "off" },
        ],
        value: draft.flashAttention === undefined ? "auto" : draft.flashAttention ? "on" : "off",
        hint: "click to change",
      });
      fields.push({
        id: "kv_cache_gpu",
        label: "Offload KV Cache to GPU",
        kind: "choice",
        choices: ["auto", "on", "off"],
        value: draft.offloadKvCacheToGpu === undefined ? "auto" : draft.offloadKvCacheToGpu ? "on" : "off",
      });
    }
    if (caps.numExperts) {
      fields.push({
        id: "num_experts",
        label: "Number of Experts",
        kind: "text",
        value: draft.numExperts !== undefined ? String(draft.numExperts) : "",
        placeholder: "default",
      });
    }
    fields.push({ id: "section-runtime", kind: "heading", label: "Runtime" });
    fields.push({
      id: "ttl_seconds",
      label: "TTL Seconds",
      kind: "text",
      value: draft.ttlSeconds !== undefined ? String(draft.ttlSeconds) : "",
      placeholder: "default",
    });
    if (caps.gpuOffloadViaLms) {
      fields.push({
        id: "load_method",
        label: "Load Method",
        kind: "choice",
        choices: [
          { value: "api", label: "LM Studio API" },
          { value: "lms", label: "lms CLI + GPU" },
        ],
        value: draft.gpuOffload !== undefined ? "lms" : "api",
        hint: "api = REST, lms = GPU offload",
      });
      fields.push({
        id: "gpu_offload",
        label: "GPU Offload",
        kind: "text",
        value: draft.gpuOffload ?? "",
        placeholder: "max, off or 0..1 (lms mode)",
      });
    }
    return fields;
  }

  private parseLoadForm(model: ModelInfo, values: Record<string, string>): { options: LoadModelOptions | null; error: string | null } {
    const caps = this.ctx.models.capabilities(model);
    const raw = (id: string) => (values[id] ?? "").trim();
    const options: LoadModelOptions = {};
    const fail = (error: string) => ({ options: null, error });

    const contextRaw = raw("context_length");
    if (contextRaw) {
      const n = Number(contextRaw);
      if (!Number.isInteger(n) || n < 1) return fail("Context Length must be a positive integer.");
      if (model.max_context_length && n > model.max_context_length) {
        return fail(`Context Length cannot exceed this model's maximum of ${model.max_context_length}.`);
      }
      options.contextLength = n;
    }

    if (caps.llamaLoadOptions) {
      const evalRaw = raw("eval_batch_size");
      if (evalRaw) {
        const n = Number(evalRaw);
        if (!Number.isInteger(n) || n < 1) return fail("Evaluation Batch Size must be a positive integer.");
        options.evalBatchSize = n;
      }
      const flash = parseTriState(raw("flash_attention"));
      if (flash === "invalid") return fail("Flash Attention must be auto, on or off.");
      if (flash !== undefined) options.flashAttention = flash;
      const kv = parseTriState(raw("kv_cache_gpu"));
      if (kv === "invalid") return fail("Offload KV Cache to GPU must be auto, on or off.");
      if (kv !== undefined) options.offloadKvCacheToGpu = kv;
      if (caps.numExperts) {
        const expertsRaw = raw("num_experts");
        if (expertsRaw) {
          const n = Number(expertsRaw);
          if (!Number.isInteger(n) || n < 1) return fail("Number of Experts must be a positive integer.");
          options.numExperts = n;
        }
      }
    }

    const parallelRaw = raw("max_parallel");
    if (parallelRaw) {
      const n = Number(parallelRaw);
      if (!Number.isInteger(n) || n < 1) return fail("Max Concurrent Predictions must be a positive integer.");
      options.maxParallelPredictions = n;
    }
    const ttlRaw = raw("ttl_seconds");
    if (ttlRaw) {
      const n = Number(ttlRaw);
      if (!Number.isInteger(n) || n < 1) return fail("TTL Seconds must be a positive integer.");
      options.ttlSeconds = n;
    }

    const method = caps.gpuOffloadViaLms ? raw("load_method") || "api" : "api";
    if (method === "lms") {
      const conflict =
        options.evalBatchSize !== undefined ||
        options.flashAttention !== undefined ||
        options.offloadKvCacheToGpu !== undefined ||
        options.numExperts !== undefined;
      if (conflict) {
        return fail("lms CLI mode only supports Context Length, Max Concurrent Predictions, TTL and GPU Offload. Reset the other options to auto or empty.");
      }
      const offload = (raw("gpu_offload") || "max").toLowerCase();
      if (!/^(off|max|(?:0(?:\.\d+)?|1(?:\.0+)?))$/.test(offload)) {
        return fail('GPU Offload must be "off", "max", or a number between 0 and 1.');
      }
      options.gpuOffload = offload;
    } else if (raw("gpu_offload")) {
      return fail('GPU Offload needs Load Method set to "lms CLI + GPU", or leave it empty.');
    }

    try {
      this.ctx.models.validateLoadOptions(model, options);
    } catch (err) {
      return fail(errorMessage(err));
    }
    return { options, error: null };
  }

  private startLoadFlow(model: ModelInfo, draft: LoadFlowDraft = {}): void {
    const label = model.display_name || model.key;
    const backToManager = () => this.openModelManager(model.key);
    const fields = this.loadFormFields(model, draft);
    this.closeSlashPalette();
    this.textarea.blur();
    this.modal.openForm({
      title: `Load ${label}`,
      fields,
      submitLabel: "Load Model",
      cancelLabel: "Cancel",
      validate: (values) => this.parseLoadForm(model, values).error,
      onSubmit: async (values) => {
        const parsed = this.parseLoadForm(model, values);
        if (parsed.error || !parsed.options) {
          this.notify(parsed.error ?? "Invalid load options.", "error", 8000);
          return;
        }
        await this.performLoad(model, parsed.options);
      },
      onCancel: backToManager,
    });
  }

  private async performLoad(model: ModelInfo, options: LoadModelOptions): Promise<void> {
    const label = model.display_name || model.key;
    this.loadingModel = label;
    this.updateStatus();
    try {
      const outcome = await this.ctx.models.load(model.key, options);
      this.loadingModel = null;
      await this.refreshModels({ announce: false });
      this.notify(
        `Loaded ${label} in ${formatDuration(outcome.load_time_seconds)} via ${outcome.via === "lms-cli" ? "lms CLI" : "REST API"}.`,
        "success",
        5000,
      );
    } catch (err) {
      this.loadingModel = null;
      await this.refreshModels({ announce: false });
      this.notify(`Failed to load ${label}: ${errorMessage(err)}`, "error", 10_000);
    }
    this.updateStatus();
    if (this.modal.title === "Model manager") this.openModelManager(model.key);
  }

  private promptDownloadModel(): void {
    this.openInputModal({
      title: "Download model",
      label: "Model identifier from LM Studio's catalog or a Hugging Face repository:",
      placeholder: "publisher/model",
      help: "Enter start download · Esc cancel",
      validate: (value) => (value.trim().length === 0 ? "Model identifier cannot be empty." : null),
      onSubmit: async (value) => {
        await this.startDownload(value.trim());
      },
      onCancel: () => this.openModelManager(),
    });
  }

  private stopDownloadTimer(): void {
    if (this.downloadTimer) clearInterval(this.downloadTimer);
    this.downloadTimer = null;
  }

  private recordDownload(dl: DownloadState): void {
    if (this.options.recordDownloads === false) return;
    try {
      const record: DownloadRecord = {
        jobId: dl.jobId,
        model: dl.model,
        quantization: null,
        status: dl.status,
        totalBytes: dl.totalBytes,
        downloadedBytes: dl.downloadedBytes,
        bytesPerSecond: dl.bytesPerSecond,
        error: dl.error,
        startedAt: dl.startedAt,
        updatedAt: Date.now(),
      };
      this.ctx.library.upsertDownload(record);
    } catch {
    }
  }

  private async startDownload(model: string): Promise<void> {
    try {
      const job = await this.ctx.client.downloadModel(model);
      if (this.disposed) return;
      if (job.status === "already_downloaded") {
        await this.refreshModels({ announce: false });
        this.notify(`“${model}” is already downloaded.`, "success", 4000);
        this.openModelManager(model);
        return;
      }
      if (!job.job_id) {
        throw new Error(job.error ?? `LM Studio did not return a download job for “${model}” (status: ${job.status}).`);
      }
      this.stopDownloadTimer();
      this.download = {
        model,
        jobId: job.job_id,
        status: job.status,
        totalBytes: job.total_size_bytes ?? null,
        downloadedBytes: job.downloaded_bytes ?? null,
        bytesPerSecond: job.bytes_per_second ?? null,
        error: job.error ?? null,
        startedAt: Date.now(),
      };
      this.recordDownload(this.download);
      this.downloadTimer = setInterval(() => void this.pollDownload(), 1500);
      this.updateStatus();
      this.openModelManager(model);
    } catch (err) {
      if (this.disposed) return;
      this.notify(`Download failed: ${errorMessage(err)}`, "error", 9000);
      this.openModelManager(model);
    }
  }

  private async pollDownload(): Promise<void> {
    const dl = this.download;
    if (!dl || this.downloadBusy || this.disposed) return;
    this.downloadBusy = true;
    try {
      const job = await this.ctx.client.getDownloadStatus(dl.jobId);
      if (this.disposed || !this.download || this.download.jobId !== dl.jobId) return;
      dl.status = job.status;
      if (job.total_size_bytes !== undefined) dl.totalBytes = job.total_size_bytes;
      if (job.downloaded_bytes !== undefined) dl.downloadedBytes = job.downloaded_bytes;
      dl.bytesPerSecond = job.bytes_per_second ?? null;
      dl.error = job.error ?? null;
      if (job.status === "completed") {
        if (dl.totalBytes !== null) dl.downloadedBytes = dl.totalBytes;
        this.recordDownload(dl);
        this.stopDownloadTimer();
        this.download = null;
        this.updateStatus();
        await this.refreshModels({ announce: false });
        this.notify(`Download complete: ${dl.model}`, "success", 5000);
        if (this.modal.title === "Model manager") this.openModelManager(dl.model);
      } else if (job.status === "failed") {
        this.recordDownload(dl);
        this.stopDownloadTimer();
        this.download = null;
        this.updateStatus();
        this.notify(`Download failed for ${dl.model}: ${dl.error ?? "unknown error"}`, "error", 9000);
        if (this.modal.title === "Model manager") this.openModelManager(dl.model);
      } else {
        this.recordDownload(dl);
        this.updateStatus();
      }
    } catch (err) {
      if (!this.disposed && this.download?.jobId === dl.jobId) {
        // Keep polling through transient network errors and surface the last problem.
        dl.error = errorMessage(err);
        dl.bytesPerSecond = null;
        this.updateStatus();
      }
    } finally {
      this.downloadBusy = false;
    }
  }

  private openSkillsModal(selectedIndex = 0): void {
    const session = this.activeSession;
    const skills = this.ctx.library.listSkills();
    const items: ModalItem[] = skills.map((skill) => {
      const enabled = session.skillIds.includes(skill.id);
      return {
        id: skill.id,
        label: `${enabled ? "●" : "○"} ${skill.name}`,
        hint: skill.description || clipLine(skill.body, 60),
      };
    });
    this.openListModal({
      title: "Skills",
      subtitle: "Local markdown instructions added to the system prompt for this session",
      items,
      selectedIndex: Math.min(selectedIndex, Math.max(0, items.length - 1)),
      maxVisible: 10,
      emptyText: "No skills yet. Press n to write one.",
      help: "Enter toggle · n new · e edit · d delete · Esc close",
      onSelect: (item) => { this.toggleSkill(item.id); this.openSkillsModal(skills.findIndex((skill) => skill.id === item.id)); },
      onKey: (key, item) => {
        if (key.name === "n") this.promptSkill("name", {});
        else if (key.name === "e" && item) this.promptSkill("name", this.ctx.library.getSkill(item.id) ?? {});
        else if (key.name === "d" && item) this.promptDeleteSkill(item.id);
      },
      onClose: () => this.focusInput(),
    });
  }

  private toggleSkill(skillId: string): void {
    const session = this.activeSession;
    const next = session.skillIds.includes(skillId) ? session.skillIds.filter((id) => id !== skillId) : [...session.skillIds, skillId];
    try {
      const updated = this.ctx.library.setSessionSkills(session.id, next);
      const idx = this.sessions.findIndex((item) => item.id === updated.id);
      if (idx >= 0) this.sessions[idx] = updated;
      this.notify(next.includes(skillId) ? "Skill enabled for this session." : "Skill disabled.", "success", 2000);
      this.updateChrome();
    } catch (err) {
      this.notify(errorMessage(err), "error");
    }
  }

  private promptSkill(stage: "name" | "description" | "body", draft: { id?: string; name?: string; description?: string; body?: string }): void {
    const back = () => this.openSkillsModal();
    if (stage === "name") {
      this.openInputModal({
        title: draft.id ? "Edit skill" : "New skill",
        label: "Skill name:",
        initialValue: draft.name ?? "",
        placeholder: "e.g. concise reviewer",
        help: "Enter continue · Esc cancel",
        validate: (value) => {
          const name = value.trim();
          if (!name) return "Skill name cannot be empty.";
          const existing = this.ctx.library.getSkill(name);
          if (existing && existing.id !== draft.id) return `A skill named “${name}” already exists.`;
          return null;
        },
        onSubmit: (value) => this.promptSkill("description", { ...draft, name: value.trim() }),
        onCancel: back,
      });
      return;
    }
    if (stage === "description") {
      this.openInputModal({
        title: `Skill ${draft.name}`,
        label: "Short description (optional):",
        initialValue: draft.description ?? "",
        placeholder: "one line shown in the panel",
        help: "Enter continue · Esc cancel",
        onSubmit: (value) => this.promptSkill("body", { ...draft, description: value.trim() }),
        onCancel: back,
      });
      return;
    }
    this.openInputModal({
      title: `Skill ${draft.name}`,
      label: "Instructions in Markdown. They are added to the system prompt when enabled.",
      initialValue: draft.body ?? "",
      placeholder: "Always answer with a short summary first…",
      help: "Enter save · Esc cancel",
      validate: (value) => (value.trim() ? null : "Skill body cannot be empty."),
      onSubmit: (value) => {
        try {
          const skill = this.ctx.library.saveSkill({ id: draft.id, name: draft.name ?? "", description: draft.description, body: value });
          this.notify(`Saved skill “${skill.name}”.`, "success", 3000);
          this.openSkillsModal();
        } catch (err) {
          this.notify(errorMessage(err), "error");
        }
      },
      onCancel: back,
    });
  }

  private promptDeleteSkill(skillId: string): void {
    const skill = this.ctx.library.getSkill(skillId);
    if (!skill) return;
    this.openConfirmModal({
      title: "Delete skill",
      message: `Delete the skill “${skill.name}”? It will be disabled in every chat.`,
      confirmLabel: "Delete",
      danger: true,
      onConfirm: () => {
        this.ctx.library.deleteSkill(skill.id);
        this.refreshSessionsFromLibrary(this.activeSessionId);
        this.notify(`Deleted skill “${skill.name}”.`, "success", 2500);
        this.openSkillsModal();
      },
      onCancel: () => this.openSkillsModal(),
    });
  }

  private mcpRows(): { items: ModalItem[]; rows: McpRow[] } {
    const session = this.activeSession;
    const catalog = readConfiguredMcpPlugins(this.ctx.paths);
    const ephemeral = this.ctx.library.listMcpServers();
    const rows: McpRow[] = [];
    const items: ModalItem[] = [];

    for (const plugin of catalog.plugins) {
      const enabled = session.integrations.some((i) => i.type === "plugin" && i.id === plugin.id);
      const sel = session.integrations.find((i) => i.type === "plugin" && i.id === plugin.id);
      const tools = sel && sel.allowed_tools && sel.allowed_tools.length > 0 ? sel.allowed_tools.join(", ") : "all tools";
      rows.push({ itemId: `plugin:${plugin.id}`, kind: "plugin", id: plugin.id, label: plugin.label });
      items.push({
        id: `plugin:${plugin.id}`,
        label: `${enabled ? "●" : "○"} ${plugin.label}`,
        hint: `LM Studio plugin · ${plugin.transport}${plugin.command ? ` (${plugin.command})` : ""} · ${tools}`,
      });
    }
    for (const server of ephemeral) {
      const enabled = session.integrations.some((i) => i.type === "ephemeral_mcp" && i.serverId === server.id);
      const sel = session.integrations.find((i) => i.type === "ephemeral_mcp" && i.serverId === server.id);
      const allowed = sel?.allowed_tools?.length ? sel.allowed_tools : server.allowedTools;
      const tools = allowed.length > 0 ? allowed.join(", ") : "all tools";
      const envNote = Object.keys(server.headerEnv).length > 0 ? " · headers via env" : "";
      rows.push({ itemId: `ephemeral:${server.id}`, kind: "ephemeral", id: server.id, label: server.label });
      items.push({
        id: `ephemeral:${server.id}`,
        label: `${enabled ? "●" : "○"} ${server.label}`,
        hint: `ephemeral ${server.url} · ${tools}${envNote}`,
      });
    }
    return { items, rows };
  }

  private openMcpModal(selectedIndex = 0): void {
    const { items } = this.mcpRows();
    const catalog = readConfiguredMcpPlugins(this.ctx.paths);
    const policy = this.ctx.config.mcpPolicy;
    const subtitleBits = [
      `${items.length} server${items.length === 1 ? "" : "s"}`,
      `policy: ${policy === "confirm" ? "ask before enabling" : "configured plugins trusted; ephemeral asks"}`,
    ];
    if (catalog.error) subtitleBits.push("mcp.json error");
    this.openListModal({
      title: "MCP servers",
      subtitle: subtitleBits.join(" · "),
      items,
      selectedIndex: Math.min(selectedIndex, Math.max(0, items.length - 1)),
      maxVisible: 10,
      emptyText: "No MCP servers found. Press a to add an ephemeral server, or configure one in LM Studio.",
      help: "Enter enable/disable · a add ephemeral · d delete ephemeral · r refresh",
      onSelect: (item) => this.toggleMcpItem(item.id),
      onKey: (key, item) => {
        if (key.name === "a") {
          this.promptAddMcpServer({}, "label");
        } else if (key.name === "d") {
          this.promptDeleteSelectedMcp(item?.id ?? null);
        } else if (key.name === "r") {
          this.notify("Reloaded MCP servers from LM Studio's mcp.json and LM Terminal's store.", "info", 2500);
          this.openMcpModal(selectedIndex);
        }
      },
    });
  }

  private toggleMcpItem(itemId: string): void {
    const session = this.activeSession;
    const { rows } = this.mcpRows();
    const row = rows.find((r) => r.itemId === itemId);
    const back = () => this.openMcpModal();
    if (!row) {
      this.notify("That MCP server is no longer available.", "warning", 3000);
      back();
      return;
    }
    const keyMatch = (i: SessionIntegration) =>
      row.kind === "plugin"
        ? i.type === "plugin" && i.id === row.id
        : i.type === "ephemeral_mcp" && i.serverId === row.id;
    const enabled = session.integrations.some(keyMatch);
    if (enabled) {
      try {
        const rest = session.integrations.filter((i) => !keyMatch(i));
        const updated = this.ctx.library.updateSession(session.id, { integrations: rest });
        const idx = this.sessions.findIndex((s) => s.id === updated.id);
        if (idx >= 0) this.sessions[idx] = updated;
        this.notify(`Disabled MCP server “${row.label}” for this session.`, "success", 3000);
      } catch (err) {
        this.notify(errorMessage(err), "error");
      }
      back();
      return;
    }

    // Enabling is risk-bearing: confirm unless the policy trusts configured plugins.
    const mustConfirm = row.kind === "ephemeral" || this.ctx.config.mcpPolicy === "confirm";
    const integration: SessionIntegration =
      row.kind === "plugin" ? { type: "plugin", id: row.id } : { type: "ephemeral_mcp", serverId: row.id };
    const enableNow = () => {
      try {
        const rest = session.integrations.filter((i) => !keyMatch(i));
        const updated = this.ctx.library.updateSession(session.id, { integrations: [...rest, integration] });
        const idx = this.sessions.findIndex((s) => s.id === updated.id);
        if (idx >= 0) this.sessions[idx] = updated;
        const policySummary = describeIntegrationPolicy(this.ctx.library, [integration])[0] ?? row.label;
        this.notify(`Enabled MCP server “${row.label}” for this session (${policySummary}).`, "success", 4000);
      } catch (err) {
        this.notify(errorMessage(err), "error");
      }
      back();
    };
    if (!mustConfirm) {
      enableNow();
      return;
    }

    let allowedSummary = "all tools offered by the server";
    let headerNote = "";
    if (row.kind === "ephemeral") {
      const server = this.ctx.library.getMcpServer(row.id);
      if (server) {
        if (server.allowedTools.length > 0) allowedSummary = server.allowedTools.join(", ");
        const envNames = Array.from(new Set(Object.values(server.headerEnv)));
        if (envNames.length > 0) headerNote = `\nHeaders are sent from environment variables at request time: ${envNames.join(", ")} (values are never stored or shown).`;
      }
    }
    this.openConfirmModal({
      title: "Enable MCP server",
      message:
        `Enable “${row.label}” for the session “${session.title || "New chat"}”?\n\n` +
        `The model may call: ${allowedSummary}.` +
        `${headerNote}\n` +
        `LM Studio must have MCP enabled${row.kind === "ephemeral" ? " and allow per-request MCP servers" : ""}.`,
      confirmLabel: "Enable",
      onConfirm: enableNow,
      onCancel: back,
    });
  }

  private promptDeleteSelectedMcp(itemId: string | null): void {
    const back = () => this.openMcpModal();
    if (itemId && itemId.startsWith("plugin:")) {
      this.notify("LM Studio plugin servers are managed inside LM Studio and cannot be removed here.", "warning", 5000);
      back();
      return;
    }
    const confirmServer = (serverId: string) => {
      const server = this.ctx.library.getMcpServer(serverId);
      if (!server) {
        this.notify("That ephemeral MCP server no longer exists.", "warning", 3000);
        back();
        return;
      }
      this.openConfirmModal({
        title: "Delete ephemeral MCP server",
        message: `Delete “${server.label}” (${server.url}) and disable it for every session?`,
        confirmLabel: "Delete",
        danger: true,
        onConfirm: () => {
          try {
            this.ctx.library.deleteMcpServer(server.id);
            this.refreshSessionsFromLibrary(this.activeSessionId);
            this.notify(`Deleted ephemeral MCP server “${server.label}”.`, "success", 3000);
          } catch (err) {
            this.notify(errorMessage(err), "error");
          }
          back();
        },
        onCancel: back,
      });
    };
    if (itemId && itemId.startsWith("ephemeral:")) {
      confirmServer(itemId.slice("ephemeral:".length));
      return;
    }
    this.openInputModal({
      title: "Delete ephemeral MCP server",
      label: "Label of the saved ephemeral server to remove (LM Studio plugins are managed in LM Studio):",
      placeholder: "server-label",
      help: "Enter continue · Esc cancel",
      validate: (value) => (value.trim().length === 0 ? "Enter a server label." : null),
      onSubmit: (value) => {
        const server = this.ctx.library.getMcpServer(value.trim());
        if (!server) {
          this.notify(`No saved ephemeral MCP server named “${value.trim()}”.`, "warning", 4000);
          back();
          return;
        }
        confirmServer(server.id);
      },
      onCancel: back,
    });
  }

  private promptAddMcpServer(
    draft: { label?: string; url?: string; tools?: string; headers?: string },
    stage: "label" | "url" | "tools" | "headers",
  ): void {
    const back = () => this.openMcpModal();
    if (stage === "label") {
      this.openInputModal({
        title: "Add ephemeral MCP server",
        label: "Label used for this server in LM Terminal:",
        initialValue: draft.label ?? "",
        placeholder: "e.g. docs",
        help: "Enter continue · Esc cancel",
        validate: (value) => {
          const label = value.trim();
          if (!label) return "Label cannot be empty.";
          if (label.length > 80) return "Label must be 80 characters or fewer.";
          if (this.ctx.library.getMcpServer(label)) return `An MCP server labelled “${label}” already exists.`;
          return null;
        },
        onSubmit: (value) => this.promptAddMcpServer({ ...draft, label: value.trim() }, "url"),
        onCancel: back,
      });
      return;
    }
    if (stage === "url") {
      this.openInputModal({
        title: `Add ${draft.label}`,
        label: "Remote MCP server URL (http:// or https://, no embedded credentials):",
        initialValue: draft.url ?? "",
        placeholder: "https://example.com/mcp",
        help: "Enter continue · Esc cancel",
        validate: (value) => {
          try {
            const url = new URL(value.trim());
            if (url.protocol !== "http:" && url.protocol !== "https:") return "URL must use http:// or https://.";
            if (url.username || url.password) return "Do not embed credentials in the URL; map headers to environment variables instead.";
            return null;
          } catch {
            return "Enter a valid URL.";
          }
        },
        onSubmit: (value) => this.promptAddMcpServer({ ...draft, url: value.trim() }, "tools"),
        onCancel: back,
      });
      return;
    }
    if (stage === "tools") {
      this.openInputModal({
        title: `Add ${draft.label}`,
        label: "Allowed tool names, comma separated (leave empty to allow all tools offered):",
        initialValue: draft.tools ?? "",
        placeholder: "search, fetch_page",
        help: "Enter continue · Esc cancel",
        onSubmit: (value) => this.promptAddMcpServer({ ...draft, tools: value.trim() }, "headers"),
        onCancel: back,
      });
      return;
    }
    this.openInputModal({
      title: `Add ${draft.label}`,
      label: "Header bindings as HeaderName=ENV_VAR, comma separated (values are read from the environment at request time):",
      initialValue: draft.headers ?? "",
      placeholder: "Authorization=DOCS_MCP_TOKEN",
      help: "Enter save · Esc cancel",
      validate: (value) => {
        const raw = value.trim();
        if (!raw) return null;
        for (const pair of raw.split(",")) {
          const item = pair.trim();
          if (!item) continue;
          const idx = item.indexOf("=");
          if (idx <= 0) return `Expected HeaderName=ENV_VAR, got “${item}”.`;
          const header = item.slice(0, idx).trim();
          const env = item.slice(idx + 1).trim();
          if (!/^[A-Za-z0-9-]+$/.test(header)) return `Invalid header name: ${header}`;
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) return `Invalid environment variable name: ${env}`;
        }
        return null;
      },
      onSubmit: (value) => {
        const headerEnv: Record<string, string> = {};
        for (const pair of value.split(",")) {
          const item = pair.trim();
          if (!item) continue;
          const idx = item.indexOf("=");
          if (idx <= 0) continue;
          headerEnv[item.slice(0, idx).trim()] = item.slice(idx + 1).trim();
        }
        const allowedTools = (draft.tools ?? "")
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        try {
          const server = this.ctx.library.saveMcpServer({
            label: draft.label ?? "",
            url: draft.url ?? "",
            allowedTools,
            headerEnv,
          });
          const envNames = Array.from(new Set(Object.values(server.headerEnv)));
          const suffix = envNames.length > 0 ? ` Headers will use: ${envNames.join(", ")}.` : "";
          this.notify(`Saved ephemeral MCP server “${server.label}”. Press Enter on it to enable for this session.${suffix}`, "success", 6000);
        } catch (err) {
          this.notify(errorMessage(err), "error", 8000);
        }
        this.openMcpModal();
      },
      onCancel: back,
    });
  }

}

export async function runTui(globals: GlobalOptions): Promise<number> {
  const ctx = buildContext(globals, { noColor: true });
  let renderer: CliRenderer | null = null;
  let app: TuiApp | null = null;
  try {
    const colors = resolveTheme(ctx.config, ctx.config.theme).colors;
    renderer = await createCliRenderer({
      exitOnCtrlC: false,
      targetFps: ctx.config.tui.targetFps,
      useMouse: ctx.config.tui.mouse,
      backgroundColor: colors.bg,
      autoFocus: false,
    });
    app = new TuiApp(renderer, ctx, { ownsRenderer: true });
    await app.init();
    const code = await app.waitForExit();
    return code;
  } catch (err) {
    process.stderr.write(`LM Terminal: ${errorMessage(err)}\n`);
    return 1;
  } finally {
    if (app) {
      await app.dispose();
    } else if (renderer) {
      try {
        renderer.destroy();
      } catch {
      }
    }
    closeContext(ctx);
  }
}

