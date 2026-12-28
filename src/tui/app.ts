import fs from "node:fs";
import path from "node:path";
import {
  BoxRenderable,
  ClipboardTarget,
  MarkdownRenderable,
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
import { ModalHost, type ModalItem, type ListModalOptions, type InputModalOptions, type ConfirmModalOptions } from "./modal.js";
import { clearChildren, clamp, plainStyled, styled, type ChunkPart } from "./widgets.js";
import {
  REASONING_MODES,
  resolveTheme,
  type GenerationParams,
  type ReasoningMode,
  type ThemeColors,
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
type PanelFocus = "input" | "sessions" | "models";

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
}

interface SlashCommandDef {
  name: string;
  args?: string;
  aliases?: string[];
  description: string;
  run: (args: string) => void | Promise<void>;
}

export interface TuiAppOptions {
  ownsRenderer?: boolean;
  recordDownloads?: boolean;
}

const MODEL_TYPE_LABEL: Record<string, string> = { llm: "LLM", embedding: "Embedding", decision: "Decision" };

function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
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

type LoadFlowStage = "context" | "method" | "gpu" | "eval" | "flash" | "kv" | "experts" | "confirm";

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
  private headerStatus!: TextRenderable;
  private headerBox!: BoxRenderable;
  private bodyBox!: BoxRenderable;
  private sidebarBox!: BoxRenderable;
  private sessionsLabel!: TextRenderable;
  private sessionsScroll!: ScrollBoxRenderable;
  private modelsLabel!: TextRenderable;
  private modelsScroll!: ScrollBoxRenderable;
  private mainBox!: BoxRenderable;
  private transcript!: ScrollBoxRenderable;
  private slashBox!: BoxRenderable;
  private slashText!: TextRenderable;
  private inputArea!: BoxRenderable;
  private noticeRow!: TextRenderable;
  private textarea!: TextareaRenderable;
  private paramsRow!: TextRenderable;
  private monitorBox!: BoxRenderable;
  private monitorText!: TextRenderable;
  private footerBox!: BoxRenderable;
  private footerHints!: TextRenderable;
  private footerVitals!: TextRenderable;

  private sessions: Session[] = [];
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
  private sessionIndex = 0;
  private modelIndex = 0;
  private generating = false;
  private draft: ChatDraft | null = null;
  private draftWidgets: DraftWidgets | null = null;
  private pendingEditId: number | null = null;
  private lastCtrlCAt = 0;
  private lastParamIndex = 0;
  private lastSidebarSignature = "";
  private sidebarVisible = true;
  private monitorVisible = false;
  private slashMatches: SlashCommandDef[] = [];
  private slashIndex = 0;
  private slashOpen = false;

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
    this.activeSessionId = this.sessions[0]!.id;
    this.sessionIndex = 0;
    this.loadActiveSession();
    this.applyResponsiveLayout();
    this.updateChrome();
    this.renderSidebar();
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
      flexDirection: "row",
      backgroundColor: c.bgAlt,
    });
    this.headerTitle = new TextRenderable(this.renderer, {
      id: "lmterm-header-title",
      content: "",
      flexGrow: 1,
      height: 1,
      wrapMode: "none",
      bg: c.bgAlt,
    });
    this.headerStatus = new TextRenderable(this.renderer, {
      id: "lmterm-header-status",
      content: "",
      flexShrink: 0,
      height: 1,
      wrapMode: "none",
      bg: c.bgAlt,
    });
    this.headerBox.add(this.headerTitle);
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

    this.sidebarBox = new BoxRenderable(this.renderer, {
      id: "lmterm-sidebar",
      width: this.sidebarWidth(),
      height: "100%",
      flexShrink: 0,
      flexDirection: "column",
      border: true,
      borderColor: c.border,
      backgroundColor: c.panel,
    });
    this.sessionsLabel = new TextRenderable(this.renderer, {
      id: "lmterm-sessions-label",
      content: "",
      width: "100%",
      height: 1,
      wrapMode: "none",
    });
    this.sessionsScroll = new ScrollBoxRenderable(this.renderer, {
      id: "lmterm-sessions-scroll",
      width: "100%",
      flexGrow: 1,
      minHeight: 1,
      scrollY: true,
      scrollX: false,
      stickyScroll: false,
      backgroundColor: "transparent",
    });
    this.modelsLabel = new TextRenderable(this.renderer, {
      id: "lmterm-models-label",
      content: "",
      width: "100%",
      height: 1,
      wrapMode: "none",
    });
    this.modelsScroll = new ScrollBoxRenderable(this.renderer, {
      id: "lmterm-models-scroll",
      width: "100%",
      flexGrow: 1,
      minHeight: 1,
      scrollY: true,
      scrollX: false,
      stickyScroll: false,
      backgroundColor: "transparent",
    });
    this.sidebarBox.add(this.sessionsLabel);
    this.sidebarBox.add(this.sessionsScroll);
    this.sidebarBox.add(this.modelsLabel);
    this.sidebarBox.add(this.modelsScroll);
    this.bodyBox.add(this.sidebarBox);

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
      border: true,
      borderColor: c.border,
      backgroundColor: c.bg,
      stickyScroll: true,
      stickyStart: "bottom",
      scrollY: true,
      scrollX: false,
      paddingLeft: 1,
      paddingRight: 1,
    });
    this.mainBox.add(this.transcript);

    this.slashBox = new BoxRenderable(this.renderer, {
      id: "lmterm-slash",
      width: "100%",
      height: 0,
      flexShrink: 0,
      flexDirection: "column",
      border: true,
      borderColor: c.accent,
      backgroundColor: c.panel,
      visible: false,
    });
    this.slashText = new TextRenderable(this.renderer, {
      id: "lmterm-slash-text",
      content: "",
      width: "100%",
      height: 0,
      wrapMode: "none",
    });
    this.slashBox.add(this.slashText);
    this.mainBox.add(this.slashBox);

    this.inputArea = new BoxRenderable(this.renderer, {
      id: "lmterm-input-area",
      width: "100%",
      height: 5,
      flexShrink: 0,
      flexDirection: "column",
      backgroundColor: c.bg,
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
      placeholder: "Message — Enter to send, Shift+Enter for newline",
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
    this.textarea.onContentChange = () => this.refreshSlashPalette();
    this.paramsRow = new TextRenderable(this.renderer, {
      id: "lmterm-params",
      content: "",
      width: "100%",
      height: 1,
      wrapMode: "none",
      paddingLeft: 1,
    });
    this.inputArea.add(this.noticeRow);
    this.inputArea.add(this.textarea);
    this.inputArea.add(this.paramsRow);
    this.mainBox.add(this.inputArea);

    this.monitorBox = new BoxRenderable(this.renderer, {
      id: "lmterm-monitor",
      width: 26,
      height: "100%",
      flexShrink: 0,
      flexDirection: "column",
      border: true,
      borderColor: c.border,
      backgroundColor: c.panel,
      paddingLeft: 1,
      paddingRight: 1,
      visible: false,
    });
    this.monitorText = new TextRenderable(this.renderer, {
      id: "lmterm-monitor-text",
      content: "",
      width: "100%",
      height: "auto",
      wrapMode: "none",
    });
    this.monitorBox.add(this.monitorText);
    this.bodyBox.add(this.monitorBox);

    this.footerBox = new BoxRenderable(this.renderer, {
      id: "lmterm-footer",
      width: "100%",
      height: 1,
      flexDirection: "row",
      backgroundColor: c.bgAlt,
    });
    this.footerHints = new TextRenderable(this.renderer, {
      id: "lmterm-footer-hints",
      content: "",
      flexGrow: 1,
      height: 1,
      wrapMode: "none",
      bg: c.bgAlt,
    });
    this.footerVitals = new TextRenderable(this.renderer, {
      id: "lmterm-footer-vitals",
      content: "",
      flexShrink: 0,
      height: 1,
      wrapMode: "none",
      bg: c.bgAlt,
    });
    this.footerBox.add(this.footerHints);
    this.footerBox.add(this.footerVitals);
    this.root.add(this.footerBox);
  }

  private sidebarWidth(): number {
    const width = this.renderer.width || 80;
    const configured = this.ctx.config.tui.sidebarWidth;
    if (width >= 100) return configured;
    if (width >= 80) return Math.min(configured, 22);
    return 0;
  }

  private computeResponsive(): { sidebarWidth: number; sidebarVisible: boolean; monitorVisible: boolean } {
    const width = this.renderer.width || 80;
    const sidebarWidth = this.sidebarWidth();
    const sidebarVisible = sidebarWidth > 0;
    const monitorVisible = this.ctx.config.tui.monitorPanel && width >= 110;
    return { sidebarWidth, sidebarVisible, monitorVisible };
  }

  private applyResponsiveLayout(): void {
    const { sidebarWidth, sidebarVisible, monitorVisible } = this.computeResponsive();
    this.sidebarVisible = sidebarVisible;
    this.monitorVisible = monitorVisible;
    this.sidebarBox.visible = sidebarVisible;
    if (sidebarVisible) this.sidebarBox.width = sidebarWidth;
    this.monitorBox.visible = monitorVisible;
    this.footerVitals.visible = !monitorVisible;
    if (!sidebarVisible && this.focus !== "input") {
      this.focus = "input";
    }
    if (this.modal) this.modal.relayout();
    this.renderSidebar();
    this.updateChrome();
  }

  private onResize(): void {
    if (this.disposed) return;
    this.applyResponsiveLayout();
    this.updateFocus();
    this.renderMonitor();
    if (this.slashOpen) this.renderSlashPalette();
    this.updateFooter();
  }

  private updateChrome(): void {
    const session = this.activeSession;
    const title = session.title || "New chat";
    this.headerTitle.content = styled([
      [" LM ", { fg: this.colors.accent, bold: true }],
      ["TERMINAL", { fg: this.colors.text, bold: true }],
      ["  ·  ", { fg: this.colors.dim }],
      [truncate(title, Math.max(8, this.renderer.width - 44)), { fg: this.colors.muted }],
    ]);
    const statusTone = this.online ? this.colors.success : this.colors.error;
    const loadedCount = this.models.filter((m) => modelLoaded(m)).length;
    const statusParts: ChunkPart[] = [
      [this.online ? "● online" : "○ offline", { fg: statusTone, bold: true }],
    ];
    if (this.online) {
      statusParts.push([`  ${loadedCount}/${this.models.length} loaded`, { fg: this.colors.dim }]);
    } else if (this.headerDetail) {
      statusParts.push([`  ${this.headerDetail}`, { fg: this.colors.error }]);
    }
    statusParts.push([" ", {}]);
    this.headerStatus.content = styled(statusParts);
    this.updateParamsRow();
    this.updateFooter();
    this.updateStatus();
  }

  private presetNameFor(session: Session): string | null {
    if (!session.presetId) return null;
    return this.ctx.library.getPreset(session.presetId)?.name ?? null;
  }

  private updateParamsRow(): void {
    const session = this.activeSession;
    const g = session.generation;
    const modelLabel = session.model ?? "auto";
    const modelMissing = session.model ? !this.models.some((m) => m.key === session.model) && this.online : false;
    const preset = this.presetNameFor(session);
    const parts: ChunkPart[] = [
      [" model ", { fg: this.colors.dim }],
      [modelLabel, { fg: modelMissing ? this.colors.warning : this.colors.accent, bold: true }],
      [modelMissing ? " (unavailable)" : "", { fg: this.colors.warning }],
      ["  │  ", { fg: this.colors.border }],
      ["preset ", { fg: this.colors.dim }],
      [preset ?? "—", { fg: preset ? this.colors.success : this.colors.muted }],
      ["  │  ", { fg: this.colors.border }],
      [`temp ${generationNumberText(g.temperature)} · top_p ${generationNumberText(g.topP)} · top_k ${generationNumberText(g.topK)} · min_p ${generationNumberText(g.minP)} · rep ${generationNumberText(g.repeatPenalty)} · max ${generationNumberText(g.maxOutputTokens)} · ctx ${generationNumberText(g.contextLength)} · reasoning ${g.reasoning ?? "default"}`, { fg: this.colors.muted }],
    ];
    const reserved = (this.sidebarVisible ? this.sidebarWidth() : 0) + (this.monitorVisible ? 26 : 0);
    const available = Math.max(10, (this.renderer.width || 80) - reserved - 2);
    this.paramsRow.content = styled(this.clipParts(parts, available));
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
    const width = Math.max(20, this.renderer.width - 2);
    if (this.generating && this.draft) {
      // Notices such as the Ctrl+C cancel hint must stay visible while a stream is running.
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
      this.noticeRow.content = plainStyled(` ⏳ Loading ${truncate(this.loadingModel, width - 16)}… this can take a while`, { fg: this.colors.accent });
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
      this.noticeRow.content = plainStyled(" ✎ Editing your last message — Enter to resend, Esc to cancel", { fg: this.colors.warning });
      return;
    }
    if (!this.online && this.headerDetail) {
      this.noticeRow.content = plainStyled(` ○ LM Studio is unreachable — ${truncate(this.headerDetail, width - 30)}`, { fg: this.colors.error });
      return;
    }
    this.noticeRow.content = plainStyled(" Enter send · Shift+Enter newline · F1 help", { fg: this.colors.dim });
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

  private updateFooter(): void {
    const width = this.renderer.width || 80;
    const c = this.colors;
    let hints: ChunkPart[];
    if (this.generating) {
      hints = [
        [" Esc", { fg: c.accent, bold: true }],
        [" cancel", { fg: c.muted }],
        ["  ·  ", { fg: c.dim }],
        ["Ctrl+C", { fg: c.accent, bold: true }],
        [" cancel", { fg: c.muted }],
        ["  ·  ", { fg: c.dim }],
        ["F1", { fg: c.accent, bold: true }],
        [" help", { fg: c.muted }],
      ];
    } else if (this.focus === "sessions") {
      hints = [
        [" ↑↓", { fg: c.accent, bold: true }],
        [" select  ", { fg: c.muted }],
        ["Enter", { fg: c.accent, bold: true }],
        [" open  ", { fg: c.muted }],
        ["r", { fg: c.accent, bold: true }],
        [" rename  ", { fg: c.muted }],
        ["d", { fg: c.accent, bold: true }],
        [" delete  ", { fg: c.muted }],
        ["n", { fg: c.accent, bold: true }],
        [" new  ", { fg: c.muted }],
        ["Esc", { fg: c.accent, bold: true }],
        [" input", { fg: c.muted }],
      ];
    } else if (this.focus === "models") {
      hints = [
        [" ↑↓", { fg: c.accent, bold: true }],
        [" select  ", { fg: c.muted }],
        ["Enter", { fg: c.accent, bold: true }],
        [" use model  ", { fg: c.muted }],
        ["F2", { fg: c.accent, bold: true }],
        [" manage  ", { fg: c.muted }],
        ["Esc", { fg: c.accent, bold: true }],
        [" input", { fg: c.muted }],
      ];
    } else if (width < 90) {
      hints = [
        [" Enter", { fg: c.accent, bold: true }],
        [" send  ", { fg: c.muted }],
        ["Tab", { fg: c.accent, bold: true }],
        [" panels  ", { fg: c.muted }],
        ["F1", { fg: c.accent, bold: true }],
        [" help  ", { fg: c.muted }],
        ["Ctrl+C", { fg: c.accent, bold: true }],
        [" quit", { fg: c.muted }],
      ];
    } else {
      hints = [
        [" Enter", { fg: c.accent, bold: true }],
        [" send  ", { fg: c.muted }],
        ["Shift+Enter", { fg: c.accent, bold: true }],
        [" newline  ", { fg: c.muted }],
        ["Tab", { fg: c.accent, bold: true }],
        [" panels  ", { fg: c.muted }],
        ["F1", { fg: c.accent, bold: true }],
        [" help", { fg: c.muted }],
      ];
    }
    const maxHints = Math.max(12, width - (this.monitorVisible ? 2 : 32));
    this.footerHints.content = styled(this.clipParts(hints, maxHints));
    this.updateFooterVitals();
  }

  private clipParts(parts: ChunkPart[], maxWidth: number): ChunkPart[] {
    const out: ChunkPart[] = [];
    let remaining = maxWidth;
    for (const part of parts) {
      if (remaining <= 0) break;
      if (Array.isArray(part)) {
        const [text, style] = part;
        const w = stringWidth(text);
        if (w <= remaining) {
          out.push(part);
          remaining -= w;
        } else {
          out.push([truncate(text, remaining, ""), style ?? {}]);
          remaining = 0;
        }
      } else {
        out.push(part);
        remaining -= 1;
      }
    }
    return out;
  }

  private updateFooterVitals(): void {
    if (this.monitorVisible) {
      this.footerVitals.content = "";
      this.footerVitals.visible = false;
      return;
    }
    this.footerVitals.visible = true;
    const snap = this.snapshot;
    if (!snap) {
      this.footerVitals.content = plainStyled("", { fg: this.colors.dim });
      return;
    }
    const bits: string[] = [];
    if (snap.cpuPercent !== null) bits.push(`CPU ${formatPercent(snap.cpuPercent)}`);
    if (snap.memory) {
      const pct = snap.memory.totalBytes > 0 ? (snap.memory.usedBytes / snap.memory.totalBytes) * 100 : null;
      bits.push(`RAM ${formatPercent(pct)}`);
    }
    const gpu = snap.gpus[0];
    if (gpu) {
      const vram = gpu.vramUsedBytes !== null && gpu.vramTotalBytes !== null && gpu.vramTotalBytes > 0
        ? ` ${formatPercent((gpu.vramUsedBytes / gpu.vramTotalBytes) * 100)}`
        : "";
      bits.push(`GPU ${formatPercent(gpu.utilizationPercent)}${vram}`);
    }
    this.footerVitals.content = plainStyled(` ${bits.join(" · ")} `, { fg: this.colors.dim });
  }

  private onModalClosed(): void {
    if (this.disposed) return;
    // A follow-up modal opened by a callback will blur the input again.
    if (!this.modal.isOpen) {
      this.focus = "input";
      this.updateFocus();
      this.updateFooter();
    }
  }

  private setFocus(focus: PanelFocus): void {
    if ((focus === "sessions" || focus === "models") && !this.sidebarVisible) focus = "input";
    if (focus !== "input") this.closeSlashPalette();
    if (focus === "sessions") {
      const idx = this.sessions.findIndex((s) => s.id === this.activeSessionId);
      this.sessionIndex = idx >= 0 ? idx : clamp(this.sessionIndex, 0, Math.max(0, this.sessions.length - 1));
    }
    if (focus === "models") this.syncModelIndexToSession();
    this.focus = focus;
    this.updateFocus();
  }

  private updateFocus(): void {
    if (!this.textarea) return;
    const modalOpen = Boolean(this.modal?.isOpen);
    if (this.focus === "input" && !modalOpen) this.textarea.focus();
    else this.textarea.blur();
    this.sidebarBox.borderColor = this.focus === "input" ? this.colors.border : this.colors.borderFocus;
    this.renderSidebar();
    this.updateFooter();
  }

  private cycleFocus(dir: 1 | -1): void {
    const order: PanelFocus[] = ["input"];
    if (this.sidebarVisible) order.push("sessions", "models");
    const idx = order.indexOf(this.focus);
    const next = order[(idx + dir + order.length) % order.length]!;
    this.setFocus(next);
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

  private renderSidebar(): void {
    if (!this.sessionsScroll || !this.modelsScroll) return;
    const { sidebarWidth, sidebarVisible } = this.computeResponsive();
    if (!sidebarVisible) return;
    const inner = Math.max(8, sidebarWidth - 2);
    const signature = JSON.stringify([
      this.focus,
      this.activeSessionId,
      this.sessionIndex,
      this.modelIndex,
      inner,
      this.ctx.config.tui.sidebarWidth,
      this.sessions.map((s) => [s.id, s.title, s.updatedAt]),
      this.models.map((m) => [m.key, m.display_name, m.loaded_instances.length]),
      this.activeSession.model,
    ]);
    if (signature === this.lastSidebarSignature) return;
    this.lastSidebarSignature = signature;

    const c = this.colors;
    const loadedCount = this.models.filter((m) => modelLoaded(m)).length;

    this.sessionsLabel.content = styled([
      [" ", { fg: c.dim }],
      ["SESSIONS", { fg: this.focus === "sessions" ? c.accent : c.muted, bold: this.focus === "sessions" }],
      [`  ${this.sessions.length}`, { fg: c.dim }],
    ]);
    this.modelsLabel.content = styled([
      [" ", { fg: c.dim }],
      ["MODELS", { fg: this.focus === "models" ? c.accent : c.muted, bold: this.focus === "models" }],
      [`  ${loadedCount}/${this.models.length} loaded`, { fg: c.dim }],
    ]);

    clearChildren(this.sessionsScroll);
    if (this.sessions.length === 0) {
      this.sessionsScroll.add(
        new TextRenderable(this.renderer, {
          id: "lmterm-session-empty",
          content: plainStyled(truncate("  No sessions — Ctrl+N", inner), { fg: c.dim }),
          width: "100%",
          height: 1,
          wrapMode: "none",
        }),
      );
    }
    let selectedSessionRow: TextRenderable | null = null;
    this.sessions.forEach((session, i) => {
      const selected = i === this.sessionIndex;
      const active = session.id === this.activeSessionId;
      const marker = selected ? (this.focus === "sessions" ? "› " : "▸ ") : active ? "• " : "  ";
      const rel = ` ${formatRelativeTime(session.updatedAt)}`;
      const titleWidth = Math.max(4, inner - stringWidth(marker) - stringWidth(rel));
      const text = padEndDisplay(`${marker}${truncate(session.title || "New chat", titleWidth)}${rel}`, inner);
      let content;
      if (selected && this.focus === "sessions") {
        content = plainStyled(text, { fg: c.selectedFg, bg: c.selectedBg, bold: true });
      } else if (active) {
        content = plainStyled(text, { fg: c.text, bold: true });
      } else {
        content = styled([
          [marker, { fg: c.dim }],
          [truncate(session.title || "New chat", titleWidth), { fg: c.muted }],
          [padEndDisplay(rel, Math.max(0, inner - stringWidth(marker) - stringWidth(truncate(session.title || "New chat", titleWidth)))), { fg: c.dim }],
        ]);
      }
      const row = new TextRenderable(this.renderer, {
        id: `lmterm-session-${session.id}`,
        content,
        width: "100%",
        height: 1,
        wrapMode: "none",
      });
      this.sessionsScroll.add(row);
      if (selected) selectedSessionRow = row;
    });
    if (selectedSessionRow) {
      try {
        this.sessionsScroll.scrollChildIntoView(selectedSessionRow, { align: "nearest" });
      } catch {
      }
    }

    clearChildren(this.modelsScroll);
    if (this.models.length === 0) {
      this.modelsScroll.add(
        new TextRenderable(this.renderer, {
          id: "lmterm-model-empty",
          content: plainStyled(truncate("  No models — F2 manage", inner), { fg: c.dim }),
          width: "100%",
          height: 1,
          wrapMode: "none",
        }),
      );
    }
    let selectedModelRow: TextRenderable | null = null;
    this.models.forEach((model, i) => {
      const selected = i === this.modelIndex;
      const isCurrent = model.key === this.activeSession.model;
      const loaded = modelLoaded(model);
      const marker = selected ? (this.focus === "models" ? "› " : "▸ ") : isCurrent ? "• " : "  ";
      const dot = loaded ? "● " : "○ ";
      const suffix = isCurrent ? " *" : "";
      const nameWidth = Math.max(4, inner - stringWidth(marker) - stringWidth(dot) - stringWidth(suffix));
      const name = truncate(model.display_name || model.key, nameWidth);
      const text = padEndDisplay(`${marker}${dot}${name}${suffix}`, inner);
      let content;
      if (selected && this.focus === "models") {
        content = plainStyled(text, { fg: c.selectedFg, bg: c.selectedBg, bold: true });
      } else {
        const used = stringWidth(marker) + stringWidth(dot) + stringWidth(name) + stringWidth(suffix);
        const tail = used < inner ? " ".repeat(inner - used) : "";
        content = styled([
          [marker, { fg: c.dim }],
          [dot, { fg: loaded ? c.success : c.dim }],
          [name, { fg: isCurrent ? c.text : c.muted, bold: isCurrent }],
          [suffix, { fg: c.accent }],
          [tail, { fg: c.muted }],
        ]);
      }
      const row = new TextRenderable(this.renderer, {
        id: `lmterm-model-${i}`,
        content,
        width: "100%",
        height: 1,
        wrapMode: "none",
      });
      this.modelsScroll.add(row);
      if (selected) selectedModelRow = row;
    });
    if (selectedModelRow) {
      try {
        this.modelsScroll.scrollChildIntoView(selectedModelRow, { align: "nearest" });
      } catch {
      }
    }
  }

  private async sampleMonitor(): Promise<void> {
    if (this.disposed || this.monitorBusy) return;
    this.monitorBusy = true;
    try {
      const snapshot = await this.ctx.monitor.sample();
      if (this.disposed) return;
      this.snapshot = snapshot;
      this.renderMonitor();
      this.updateFooterVitals();
    } catch {
    } finally {
      this.monitorBusy = false;
    }
  }

  private renderMonitor(): void {
    if (!this.monitorBox || !this.monitorText) return;
    if (!this.monitorVisible) return;
    const c = this.colors;
    const inner = 22;
    const snap = this.snapshot;
    const parts: ChunkPart[] = [];
    let firstLine = true;
    const line = (chunks: ChunkPart[]) => {
      if (!firstLine) parts.push(["\n", {}]);
      firstLine = false;
      for (const ch of chunks) parts.push(ch);
    };
    const header = (text: string) => line([[text, { fg: c.accent, bold: true }]]);

    header("SYSTEM");
    if (!snap) {
      line([["Waiting for sample…", { fg: c.dim }]]);
    } else {
      const load = snap.loadAverage ? `  L ${snap.loadAverage.map((v) => v.toFixed(1)).join(" ")}` : "";
      line([["CPU   ", { fg: c.dim }], [formatPercent(snap.cpuPercent), { fg: c.text }], [truncate(load, Math.max(0, inner - 10)), { fg: c.dim }]]);
      line([["RAM   ", { fg: c.dim }], [formatMemoryUsed(snap.memory), { fg: c.text }]]);
      const gpu = snap.gpus[0];
      if (gpu) {
        const vram =
          gpu.vramUsedBytes !== null && gpu.vramTotalBytes !== null
            ? `${formatBytes(gpu.vramUsedBytes, 1)}/${formatBytes(gpu.vramTotalBytes, 1)}`
            : "—";
        const temp = gpu.temperatureC !== null ? ` ${Math.round(gpu.temperatureC)}°C` : "";
        line([["GPU0  ", { fg: c.dim }], [formatPercent(gpu.utilizationPercent), { fg: c.text }], [` ${vram}${temp}`, { fg: c.text }]]);
        line([[`      ${truncate(gpu.name, Math.max(0, inner - 6))}`, { fg: c.muted }]]);
      } else {
        line([["GPU   ", { fg: c.dim }], ["not detected", { fg: c.dim }]]);
      }
      line([["APP   ", { fg: c.dim }], [`${formatBytes(snap.ownRssBytes, 0)} RSS`, { fg: c.text }]]);
    }

    header("LM STUDIO");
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
    line([["Session ", { fg: c.dim }], [truncate(session.title || "New chat", Math.max(0, inner - 8)), { fg: c.text }]]);
    line([["Model   ", { fg: c.dim }], [truncate(session.model ?? "auto", Math.max(0, inner - 8)), { fg: session.model ? c.text : c.muted }]]);

    this.monitorText.content = styled(parts);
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

    const headerParts: ChunkPart[] = [];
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
    box.add(
      new TextRenderable(this.renderer, {
        id: `lmterm-msg-${message.id}-header`,
        content: styled(headerParts),
        width: "100%",
        height: 1,
        wrapMode: "none",
      }),
    );

    if (message.role === "assistant") {
      if (this.ctx.config.tui.showReasoning && message.reasoning.trim()) {
        box.add(
          new TextRenderable(this.renderer, {
            id: `lmterm-msg-${message.id}-reasoning`,
            content: styled([
              ["Reasoning\n", { fg: c.muted, italic: true }],
              [message.reasoning, { fg: c.reasoning }],
            ]),
            width: "100%",
            height: "auto",
            wrapMode: "word",
          }),
        );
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
  }

  private applyDraftWidgets(d: ChatDraft): void {
    const w = this.draftWidgets;
    if (!w) return;
    const c = this.colors;
    const headerParts: ChunkPart[] = [
      ["▌ ", { fg: c.accent }],
      ["Assistant", { fg: c.assistant, bold: true }],
      [`  ${d.model || "auto"}`, { fg: c.dim }],
      [`  · ${phaseLabel(d.phase)}`, { fg: d.phase === "error" ? c.error : c.accent }],
    ];
    if (d.fallback) headerParts.push(["  · transcript", { fg: c.warning }]);
    w.header.content = styled(headerParts);

    if (this.ctx.config.tui.showReasoning && d.reasoning.trim()) {
      w.reasoning.visible = true;
      w.reasoning.content = styled([
        ["Reasoning\n", { fg: c.muted, italic: true }],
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
    const ctrl = key.ctrl && !key.meta;
    const plain = !key.ctrl && !key.meta;

    if (ctrl && name === "c") {
      key.preventDefault();
      this.handleCtrlC();
      return;
    }
    if (ctrl && name === "n") {
      key.preventDefault();
      void this.actionNewSession();
      return;
    }
    if (ctrl && name === "p") {
      key.preventDefault();
      this.openModelPicker();
      return;
    }
    if (ctrl && name === "f") {
      key.preventDefault();
      this.openSearchModal();
      return;
    }
    if (ctrl && name === "r") {
      key.preventDefault();
      void this.refreshModels({ announce: true });
      return;
    }
    if (ctrl && name === "e") {
      key.preventDefault();
      this.actionEditLast();
      return;
    }
    if (name === "f1") {
      key.preventDefault();
      this.openHelpModal();
      return;
    }
    if (name === "f2") {
      key.preventDefault();
      this.openModelManager();
      return;
    }
    if (name === "f3") {
      key.preventDefault();
      this.openPresetsModal();
      return;
    }
    if (name === "f4") {
      key.preventDefault();
      this.openParamsModal();
      return;
    }
    if (name === "f5") {
      key.preventDefault();
      this.actionRegenerate();
      return;
    }
    if (name === "f6") {
      key.preventDefault();
      this.openMcpModal();
      return;
    }
    if (name === "f7") {
      key.preventDefault();
      this.openExportModal();
      return;
    }
    if (name === "f8") {
      key.preventDefault();
      this.actionCopyLast();
      return;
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

    if (this.focus === "sessions") {
      if (name === "up" || (plain && name === "k")) {
        key.preventDefault();
        this.moveSessionSelection(-1);
      } else if (name === "down" || (plain && name === "j")) {
        key.preventDefault();
        this.moveSessionSelection(1);
      } else if (name === "return" || name === "kpenter" || name === "linefeed") {
        key.preventDefault();
        this.openSelectedSession();
      } else if (plain && name === "n") {
        key.preventDefault();
        void this.actionNewSession();
      } else if (plain && name === "r") {
        key.preventDefault();
        this.promptRenameSession();
      } else if (plain && name === "d") {
        key.preventDefault();
        this.promptDeleteSession();
      }
      return;
    }
    if (this.focus === "models") {
      if (name === "up" || (plain && name === "k")) {
        key.preventDefault();
        this.moveModelSelection(-1);
      } else if (name === "down" || (plain && name === "j")) {
        key.preventDefault();
        this.moveModelSelection(1);
      } else if (name === "return" || name === "kpenter" || name === "linefeed") {
        key.preventDefault();
        this.openSelectedModel();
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

  private moveSessionSelection(delta: number): void {
    if (this.sessions.length === 0) return;
    this.sessionIndex = clamp(this.sessionIndex + delta, 0, this.sessions.length - 1);
    this.renderSidebar();
  }

  private moveModelSelection(delta: number): void {
    if (this.models.length === 0) return;
    this.modelIndex = clamp(this.modelIndex + delta, 0, this.models.length - 1);
    this.renderSidebar();
  }

  private openSelectedSession(): void {
    const session = this.sessions[this.sessionIndex];
    if (!session) return;
    this.switchSession(session.id);
  }

  private openSelectedModel(): void {
    const model = this.models[this.modelIndex];
    if (!model) return;
    this.assignModel(model.key);
  }

  private openHelpModal(): void {
    const lines = [
      "CHAT",
      "  Enter              Send the message",
      "  Shift+Enter        Insert a newline",
      "  Ctrl+E             Edit the last user message",
      "  F5                 Regenerate the last response",
      "  Esc                Cancel generation, leave edit mode, or return focus to the input",
      "  Ctrl+C             Cancel generation; press twice within 2s to quit",
      "  /                  Slash commands: opens a palette; ↑/↓ select, Tab complete, Enter run",
      "",
      "SLASH COMMANDS",
      "  /help /new /model [name] /models /load [model] /unload [model]",
      "  /download [model] /preset [name] /params /param <name> [value]",
      "  /system [prompt] /reasoning <mode> /status /sessions /search [query]",
      "  /rename [title] /delete /export [path] /copy /mcp /refresh /quit",
      "  /server status | /server start | /server stop",
      "",
      "PANELS AND NAVIGATION",
      "  Tab / Shift+Tab    Cycle focus: input → sessions → models",
      "  ↑ / ↓ or j / k     Move in the focused sidebar list",
      "  PgUp / PgDn        Scroll the transcript",
      "  Ctrl+N             New session",
      "  Ctrl+F             Search sessions (titles and message text)",
      "  Ctrl+R             Refresh models and connection status",
      "  F1                 This help",
      "  F2                 Model manager: load, unload, download",
      "  F3                 Presets: apply, create, overwrite, delete, export, import",
      "  F4                 Generation parameters and system prompt",
      "  F5                 Regenerate the last response",
      "  F6                 MCP servers for this session",
      "  F7                 Export this session as Markdown",
      "  F8                 Copy the last assistant message (OSC 52 clipboard)",
      "",
      "SESSIONS PANEL",
      "  Enter open · r rename · d delete · n new",
      "",
      "MODELS PANEL",
      "  Enter use the highlighted model for this session · F2 manage models",
      "",
      "MODEL MANAGER",
      "  Enter load (unloaded) or unload (loaded) · d download a model · r refresh",
      "  Loading an unloaded model asks for context length and supported options.",
      "  GPU offload is applied with the official lms CLI (--gpu), because LM Studio's REST API has no offload field.",
      "  Flash attention, KV cache offload, eval batch size and num experts are only offered when supported by the model.",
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
    let idx = this.sessions.findIndex((s) => s.id === target);
    if (idx < 0) idx = 0;
    this.activeSessionId = this.sessions[idx]!.id;
    this.sessionIndex = idx;
    this.syncModelIndexToSession();
  }

  private async actionNewSession(): Promise<void> {
    if (this.generating) {
      this.notify("Cancel the current generation before switching sessions.", "warning");
      return;
    }
    try {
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
    this.activeSessionId = id;
    const idx = this.sessions.findIndex((s) => s.id === id);
    this.sessionIndex = idx >= 0 ? idx : 0;
    this.textarea.setText("");
    this.loadActiveSession();
    this.focus = "input";
    this.syncModelIndexToSession();
    this.updateChrome();
    this.updateFocus();
  }

  private promptRenameSession(): void {
    const session = this.sessions[this.sessionIndex];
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
          this.textarea.setText("");
          this.closeSlashPalette();
          this.loadActiveSession();
          this.focus = this.sidebarVisible ? "sessions" : "input";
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
      { name: "params", aliases: ["settings"], description: "Edit generation parameters for this session", run: () => this.openParamsModal() },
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
    this.slashMatches = commands.filter((command) => [command.name, ...(command.aliases ?? [])].some((name) => name.startsWith(query))).slice(0, 8);
    this.slashIndex = clamp(this.slashIndex, 0, Math.max(0, this.slashMatches.length - 1));
    this.slashOpen = true;
    this.renderSlashPalette();
  }

  private renderSlashPalette(): void {
    if (!this.slashOpen || !this.slashBox || !this.slashText) return;
    const visible = this.slashMatches.slice(0, 8);
    const rows: ChunkPart[] = [];
    if (visible.length === 0) {
      rows.push([" No matching command — type /help for commands", { fg: this.colors.warning }]);
    } else {
      visible.forEach((command, index) => {
        const selected = index === this.slashIndex;
        const name = `/${command.name}${command.args ? ` ${command.args}` : ""}`;
        rows.push([`${selected ? "› " : "  "}${truncate(name, Math.max(10, (this.renderer.width || 80) - 48))}  `, { fg: selected ? this.colors.accent : this.colors.text, bold: selected }]);
        rows.push([truncate(command.description, Math.max(12, (this.renderer.width || 80) - 52)), { fg: this.colors.dim }]);
        if (index !== visible.length - 1) rows.push(["\n", {}]);
      });
    }
    this.slashText.content = styled(rows);
    const height = Math.max(1, visible.length * 2 - 1);
    this.slashText.height = height;
    this.slashBox.height = height + 2;
    this.slashBox.visible = true;
  }

  private closeSlashPalette(): void {
    if (!this.slashBox) return;
    this.slashOpen = false;
    this.slashMatches = [];
    this.slashIndex = 0;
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
    this.renderSidebar();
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
    this.textarea.setText("");
    this.closeSlashPalette();
    this.pendingEditId = null;
    this.focus = "input";
    void this.runGeneration(text, branchFrom);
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
    this.updateFooter();
    try {
      await this.ctx.chat.send({
        sessionId,
        input,
        branchFromMessageId,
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
      this.renderSidebar();
      this.renderMonitor();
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
      this.renderMonitor();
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
      subtitle: this.online ? "Used for this session; an unloaded model loads on the next message" : "LM Studio is offline — press Ctrl+R to retry",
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

  private startLoadFlow(model: ModelInfo, draft: LoadFlowDraft = {}, stage: LoadFlowStage = "context"): void {
    const caps = this.ctx.models.capabilities(model);
    const title = `Load ${model.display_name || model.key}`;
    const backToManager = () => this.openModelManager(model.key);
    const nextAfterContext: LoadFlowStage = caps.gpuOffloadViaLms ? "method" : caps.llamaLoadOptions ? "eval" : "confirm";
    const nextAfterApiMethod: LoadFlowStage = caps.llamaLoadOptions ? "eval" : "confirm";

    if (stage === "context") {
      const maxCtx = model.max_context_length;
      this.openInputModal({
        title,
        label: `Context length${maxCtx ? ` (maximum ${maxCtx})` : ""} — leave empty for the model default.`,
        initialValue: draft.contextLength !== undefined ? String(draft.contextLength) : "",
        placeholder: maxCtx ? String(maxCtx) : "default",
        help: "Enter continue · Esc cancel",
        validate: (value) => {
          const raw = value.trim();
          if (!raw) return null;
          const n = Number(raw);
          if (!Number.isInteger(n) || n < 1) return "Context length must be a positive integer.";
          if (maxCtx && n > maxCtx) return `Maximum context length for this model is ${maxCtx}.`;
          return null;
        },
        onSubmit: (value) => {
          const raw = value.trim();
          const next: LoadFlowDraft = { ...draft };
          if (raw) next.contextLength = Number(raw);
          else delete next.contextLength;
          this.startLoadFlow(model, next, nextAfterContext);
        },
        onCancel: backToManager,
      });
      return;
    }

    if (stage === "method") {
      const items: ModalItem[] = [
        { id: "api", label: "LM Studio REST API", hint: caps.llamaLoadOptions ? "load options below" : "context length only" },
        { id: "lms", label: "Official lms CLI with GPU offload", hint: "runs `lms load --gpu <value>`" },
      ];
      this.openListModal({
        title,
        subtitle: "Choose how to load this model",
        items,
        selectedIndex: draft.gpuOffload !== undefined ? 1 : 0,
        maxVisible: items.length,
        help: "Enter choose · Esc cancel",
        onSelect: (item) => {
          if (item.id === "lms") {
            this.startLoadFlow(model, draft, "gpu");
          } else {
            const next: LoadFlowDraft = { ...draft };
            delete next.gpuOffload;
            this.startLoadFlow(model, next, nextAfterApiMethod);
          }
        },
        onClose: backToManager,
      });
      return;
    }

    if (stage === "gpu") {
      this.openInputModal({
        title,
        label: "GPU offload for `lms load --gpu`: off, max, or a number between 0 and 1.",
        initialValue: draft.gpuOffload ?? "max",
        placeholder: "max",
        help: "Enter continue · Esc cancel",
        validate: (value) => {
          const raw = value.trim().toLowerCase();
          if (!raw) return 'Enter "off", "max", or a number between 0 and 1.';
          if (raw === "off" || raw === "max") return null;
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 0 || n > 1) return 'GPU offload must be "off", "max", or a number between 0 and 1.';
          return null;
        },
        onSubmit: (value) => {
          this.startLoadFlow(model, { ...draft, gpuOffload: value.trim().toLowerCase() }, "confirm");
        },
        onCancel: backToManager,
      });
      return;
    }

    if (stage === "eval") {
      this.openInputModal({
        title,
        label: "Evaluation batch size — leave empty for the model default.",
        initialValue: draft.evalBatchSize !== undefined ? String(draft.evalBatchSize) : "",
        placeholder: "default",
        help: "Enter continue · Esc cancel",
        validate: (value) => {
          const raw = value.trim();
          if (!raw) return null;
          const n = Number(raw);
          return Number.isInteger(n) && n >= 1 ? null : "Evaluation batch size must be a positive integer.";
        },
        onSubmit: (value) => {
          const raw = value.trim();
          const next: LoadFlowDraft = { ...draft };
          if (raw) next.evalBatchSize = Number(raw);
          else delete next.evalBatchSize;
          this.startLoadFlow(model, next, "flash");
        },
        onCancel: backToManager,
      });
      return;
    }

    if (stage === "flash") {
      this.openInputModal({
        title,
        label: "Flash Attention: on, off, or empty for the model default.",
        initialValue: draft.flashAttention === undefined ? "" : draft.flashAttention ? "on" : "off",
        placeholder: "default",
        help: "Enter continue · Esc cancel",
        validate: (value) => (parseTriState(value) === "invalid" ? "Enter on, off, or leave empty for the model default." : null),
        onSubmit: (value) => {
          const parsed = parseTriState(value);
          const next: LoadFlowDraft = { ...draft };
          if (parsed === undefined) delete next.flashAttention;
          else if (parsed !== "invalid") next.flashAttention = parsed;
          this.startLoadFlow(model, next, "kv");
        },
        onCancel: backToManager,
      });
      return;
    }

    if (stage === "kv") {
      this.openInputModal({
        title,
        label: "Offload KV cache to GPU: on, off, or empty for the model default.",
        initialValue: draft.offloadKvCacheToGpu === undefined ? "" : draft.offloadKvCacheToGpu ? "on" : "off",
        placeholder: "default",
        help: "Enter continue · Esc cancel",
        validate: (value) => (parseTriState(value) === "invalid" ? "Enter on, off, or leave empty for the model default." : null),
        onSubmit: (value) => {
          const parsed = parseTriState(value);
          const next: LoadFlowDraft = { ...draft };
          if (parsed === undefined) delete next.offloadKvCacheToGpu;
          else if (parsed !== "invalid") next.offloadKvCacheToGpu = parsed;
          this.startLoadFlow(model, next, caps.numExperts ? "experts" : "confirm");
        },
        onCancel: backToManager,
      });
      return;
    }

    if (stage === "experts") {
      this.openInputModal({
        title,
        label: "Number of experts to use (Mixture-of-Experts model) — leave empty for the model default.",
        initialValue: draft.numExperts !== undefined ? String(draft.numExperts) : "",
        placeholder: "default",
        help: "Enter continue · Esc cancel",
        validate: (value) => {
          const raw = value.trim();
          if (!raw) return null;
          const n = Number(raw);
          return Number.isInteger(n) && n >= 1 ? null : "Number of experts must be a positive integer.";
        },
        onSubmit: (value) => {
          const raw = value.trim();
          const next: LoadFlowDraft = { ...draft };
          if (raw) next.numExperts = Number(raw);
          else delete next.numExperts;
          this.startLoadFlow(model, next, "confirm");
        },
        onCancel: backToManager,
      });
      return;
    }

    const options: LoadModelOptions = {};
    if (draft.contextLength !== undefined) options.contextLength = draft.contextLength;
    if (draft.gpuOffload !== undefined) options.gpuOffload = draft.gpuOffload;
    if (draft.evalBatchSize !== undefined) options.evalBatchSize = draft.evalBatchSize;
    if (draft.flashAttention !== undefined) options.flashAttention = draft.flashAttention;
    if (draft.offloadKvCacheToGpu !== undefined) options.offloadKvCacheToGpu = draft.offloadKvCacheToGpu;
    if (draft.numExperts !== undefined) options.numExperts = draft.numExperts;

    let validationError: string | null = null;
    try {
      this.ctx.models.validateLoadOptions(model, options);
    } catch (err) {
      validationError = errorMessage(err);
    }
    if (validationError) {
      this.notify(validationError, "error", 8000);
      backToManager();
      return;
    }

    const rows: string[] = [
      `Model: ${model.display_name || model.key}`,
      `Method: ${options.gpuOffload !== undefined ? "official lms CLI (--gpu)" : "LM Studio REST API"}`,
      `Context length: ${options.contextLength ?? "model default"}`,
    ];
    if (options.gpuOffload !== undefined) rows.push(`GPU offload: ${options.gpuOffload}`);
    if (options.evalBatchSize !== undefined) rows.push(`Eval batch size: ${options.evalBatchSize}`);
    if (options.flashAttention !== undefined) rows.push(`Flash attention: ${options.flashAttention ? "on" : "off"}`);
    if (options.offloadKvCacheToGpu !== undefined) rows.push(`KV cache offload: ${options.offloadKvCacheToGpu ? "on" : "off"}`);
    if (options.numExperts !== undefined) rows.push(`Experts: ${options.numExperts}`);

    this.openConfirmModal({
      title,
      message: `${rows.join("\n")}\n\nLoad this model now? Loading a large model can take a while.`,
      confirmLabel: "Load",
      help: "Enter / y load · Esc / n cancel",
      onConfirm: async () => {
        await this.performLoad(model, options);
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

