import {
  BoxRenderable,
  InputRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  type KeyEvent,
  type RenderContext,
} from "@opentui/core";
import type { ThemeColors } from "../config/config.js";
import { padEndDisplay, truncate } from "../util/format.js";
import { clearChildren, clamp, plainStyled, styled } from "./widgets.js";

export interface ModalItem {
  id: string;
  label: string;
  hint?: string;
  disabled?: boolean;
}

export type ModalCallback = () => void | Promise<void>;

export interface ListModalOptions {
  title: string;
  subtitle?: string;
  items: ModalItem[];
  selectedIndex?: number;
  maxVisible?: number;
  help?: string;
  emptyText?: string;
  onSelect?: (item: ModalItem, index: number) => void | Promise<void>;
  onKey?: (key: KeyEvent, item: ModalItem | null, index: number) => void | boolean | Promise<void | boolean>;
  onClose?: () => void;
}

export interface InputModalOptions {
  title: string;
  label?: string;
  initialValue?: string;
  placeholder?: string;
  help?: string;
  validate?: (value: string) => string | null;
  onSubmit: (value: string) => void | Promise<void>;
  onCancel?: () => void;
}

export interface ConfirmModalOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  help?: string;
  onConfirm: ModalCallback;
  onCancel?: ModalCallback;
}

export interface TextModalOptions {
  title: string;
  body: string;
  subtitle?: string;
  help?: string;
}

type ModalState =
  | { kind: "list"; opts: ListModalOptions; selected: number; visible: number }
  | { kind: "input"; opts: InputModalOptions }
  | { kind: "confirm"; opts: ConfirmModalOptions }
  | { kind: "text"; opts: TextModalOptions }
  | null;

type AnyCallback = (() => unknown) | undefined;

export class ModalHost {
  readonly overlay: BoxRenderable;
  private readonly panel: BoxRenderable;
  private readonly titleText: TextRenderable;
  private readonly subtitleText: TextRenderable;
  private readonly body: BoxRenderable;
  private readonly errorText: TextRenderable;
  private readonly helpText: TextRenderable;

  private current: ModalState = null;
  private input: InputRenderable | null = null;
  private textScroll: ScrollBoxRenderable | null = null;

  constructor(
    private readonly ctx: RenderContext,
    private readonly colors: ThemeColors,
    private readonly onError: (err: unknown) => void,
    private readonly onClosed: () => void,
  ) {
    this.overlay = new BoxRenderable(ctx, {
      id: "lmterm-modal-overlay",
      position: "absolute",
      top: 0,
      left: 0,
      width: "100%",
      height: "100%",
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: "transparent",
      visible: false,
      zIndex: 1000,
    });
    this.panel = new BoxRenderable(ctx, {
      id: "lmterm-modal-panel",
      width: this.panelWidth(),
      height: "auto",
      flexDirection: "column",
      border: true,
      borderColor: colors.borderFocus,
      backgroundColor: colors.panelAlt,
      padding: 1,
    });
    this.titleText = new TextRenderable(ctx, {
      id: "lmterm-modal-title",
      content: "",
      width: "100%",
      height: 1,
      wrapMode: "none",
    });
    this.subtitleText = new TextRenderable(ctx, {
      id: "lmterm-modal-subtitle",
      content: "",
      width: "100%",
      height: 1,
      wrapMode: "none",
      visible: false,
    });
    this.body = new BoxRenderable(ctx, {
      id: "lmterm-modal-body",
      width: "100%",
      height: "auto",
      flexDirection: "column",
    });
    this.errorText = new TextRenderable(ctx, {
      id: "lmterm-modal-error",
      content: "",
      width: "100%",
      height: "auto",
      wrapMode: "word",
      visible: false,
    });
    this.helpText = new TextRenderable(ctx, {
      id: "lmterm-modal-help",
      content: "",
      width: "100%",
      height: "auto",
      wrapMode: "word",
      visible: false,
    });
    this.panel.add(this.titleText);
    this.panel.add(this.subtitleText);
    this.panel.add(this.body);
    this.panel.add(this.errorText);
    this.panel.add(this.helpText);
    this.overlay.add(this.panel);
  }

  get isOpen(): boolean {
    return this.current !== null;
  }

  get title(): string | null {
    return this.current ? this.current.opts.title : null;
  }

  private panelWidth(): number {
    const width = this.ctx.width || 80;
    return Math.max(24, Math.min(width - 4, 80));
  }

  private innerWidth(): number {
    // Reserve the panel border (2) and horizontal padding (2).
    return Math.max(8, this.panelWidth() - 4);
  }

  private invoke(fn: AnyCallback): void {
    if (!fn) return;
    try {
      const result = fn();
      if (result && typeof (result as Promise<unknown>).then === "function") {
        (result as Promise<unknown>).catch((err) => this.onError(err));
      }
    } catch (err) {
      this.onError(err);
    }
  }

  private showBase(opts: { title: string; subtitle?: string; help?: string; error?: string | null }): void {
    this.overlay.visible = true;
    this.panel.width = this.panelWidth();
    this.panel.borderColor = this.colors.borderFocus;
    this.titleText.content = styled([[" ", { fg: this.colors.accent, bold: true }], [opts.title, { fg: this.colors.text, bold: true }]]);
    if (opts.subtitle) {
      this.subtitleText.content = plainStyled(` ${opts.subtitle}`, { fg: this.colors.muted });
      this.subtitleText.visible = true;
    } else {
      this.subtitleText.visible = false;
      this.subtitleText.content = "";
    }
    this.setError(opts.error ?? null);
    if (opts.help) {
      this.helpText.content = plainStyled(opts.help, { fg: this.colors.dim });
      this.helpText.visible = true;
    } else {
      this.helpText.visible = false;
      this.helpText.content = "";
    }
    this.input = null;
    this.textScroll = null;
    clearChildren(this.body);
  }

  private setError(message: string | null): void {
    if (message) {
      this.errorText.content = plainStyled(` ${message}`, { fg: this.colors.error });
      this.errorText.visible = true;
    } else {
      this.errorText.visible = false;
      this.errorText.content = "";
    }
  }

  openList(opts: ListModalOptions): void {
    const selected = opts.items.length === 0 ? 0 : clamp(opts.selectedIndex ?? 0, 0, opts.items.length - 1);
    this.current = { kind: "list", opts, selected, visible: Math.max(1, opts.maxVisible ?? 10) };
    this.showBase({
      title: opts.title,
      subtitle: opts.subtitle,
      help: opts.help ? `↑↓ move · Enter select · Esc close · ${opts.help}` : "↑↓ move · Enter select · Esc close",
    });
    this.renderList();
  }

  openInput(opts: InputModalOptions): void {
    this.current = { kind: "input", opts };
    this.showBase({ title: opts.title, help: opts.help });
    this.panel.borderColor = this.colors.borderFocus;
    if (opts.label) {
      const label = new TextRenderable(this.ctx, {
        id: "lmterm-modal-label",
        content: plainStyled(opts.label, { fg: this.colors.muted }),
        width: "100%",
        height: "auto",
        wrapMode: "word",
      });
      this.body.add(label);
    }
    const input = new InputRenderable(this.ctx, {
      id: "lmterm-modal-input",
      width: "100%",
      value: opts.initialValue ?? "",
      placeholder: opts.placeholder ?? "",
      maxLength: 20_000,
      backgroundColor: this.colors.inputBg,
      textColor: this.colors.text,
      focusedBackgroundColor: this.colors.inputBg,
      focusedTextColor: this.colors.text,
      placeholderColor: this.colors.dim,
    });
    input.onSubmit = () => this.submitInput();
    this.input = input;
    this.body.add(input);
    input.focus();
  }

  openConfirm(opts: ConfirmModalOptions): void {
    this.current = { kind: "confirm", opts };
    this.showBase({
      title: opts.title,
      help: opts.help ?? `${opts.confirmLabel ?? "Enter / y confirm"} · ${opts.cancelLabel ?? "Esc / n cancel"}`,
    });
    this.panel.borderColor = opts.danger ? this.colors.error : this.colors.borderFocus;
    const message = new TextRenderable(this.ctx, {
      id: "lmterm-modal-message",
      content: plainStyled(opts.message, { fg: this.colors.text }),
      width: "100%",
      height: "auto",
      wrapMode: "word",
    });
    this.body.add(message);
  }

  openText(opts: TextModalOptions): void {
    this.current = { kind: "text", opts };
    this.showBase({ title: opts.title, subtitle: opts.subtitle, help: opts.help ?? "↑↓ PgUp PgDn scroll · Esc close" });
    const scroll = new ScrollBoxRenderable(this.ctx, {
      id: "lmterm-modal-text-scroll",
      width: "100%",
      height: this.textHeight(),
      scrollY: true,
      scrollX: false,
      stickyScroll: false,
      backgroundColor: "transparent",
    });
    const bodyText = new TextRenderable(this.ctx, {
      id: "lmterm-modal-text",
      content: plainStyled(opts.body, { fg: this.colors.text }),
      width: "100%",
      height: "auto",
      wrapMode: "word",
    });
    scroll.add(bodyText);
    this.textScroll = scroll;
    this.body.add(scroll);
  }

  private textHeight(): number {
    const height = this.ctx.height || 24;
    return Math.max(5, Math.min(height - 10, 40));
  }

  updateList(items: ModalItem[], selectedIndex?: number): void {
    if (!this.current || this.current.kind !== "list") return;
    this.current.opts.items = items;
    this.current.selected = items.length === 0 ? 0 : clamp(selectedIndex ?? this.current.selected, 0, items.length - 1);
    this.renderList();
  }

  refresh(): void {
    if (!this.current) return;
    this.panel.width = this.panelWidth();
    if (this.current.kind === "list") this.renderList();
    else if (this.current.kind === "text" && this.textScroll) this.textScroll.height = this.textHeight();
  }

  relayout(): void {
    this.refresh();
  }

  private renderList(): void {
    if (!this.current || this.current.kind !== "list") return;
    const state = this.current;
    const { opts } = state;
    const items = opts.items;
    const inner = this.innerWidth();
    clearChildren(this.body);

    if (items.length === 0) {
      const empty = new TextRenderable(this.ctx, {
        id: "lmterm-modal-empty",
        content: plainStyled(opts.emptyText ?? "Nothing to show.", { fg: this.colors.muted }),
        width: "100%",
        height: "auto",
        wrapMode: "word",
      });
      this.body.add(empty);
      if (opts.subtitle) {
        this.subtitleText.content = plainStyled(` ${opts.subtitle}`, { fg: this.colors.muted });
        this.subtitleText.visible = true;
      }
      return;
    }

    state.selected = clamp(state.selected, 0, items.length - 1);
    const visible = Math.max(1, Math.min(state.visible, items.length));
    const start = clamp(state.selected - Math.floor(visible / 2), 0, Math.max(0, items.length - visible));
    const end = Math.min(items.length, start + visible);

    for (let i = start; i < end; i++) {
      const item = items[i]!;
      const selected = i === state.selected;
      const prefix = selected ? "› " : "  ";
      const rest = items.length > 0 ? `${item.label}${item.hint ? `  ${item.hint}` : ""}` : "";
      const clipped = truncate(rest, Math.max(0, inner - 2));
      const rowText = padEndDisplay(`${prefix}${clipped}`, inner);
      let content;
      if (selected) {
        content = plainStyled(rowText, { fg: this.colors.selectedFg, bg: this.colors.selectedBg, bold: true });
      } else if (item.disabled) {
        content = styled([
          [rowText, { fg: this.colors.dim }],
        ]);
      } else {
        content = styled([
          [prefix, { fg: this.colors.dim }],
          [padEndDisplay(clipped, Math.max(0, inner - 2)), { fg: this.colors.text }],
        ]);
      }
      const row = new TextRenderable(this.ctx, {
        id: `lmterm-modal-row-${i}`,
        content,
        width: "100%",
        height: 1,
        wrapMode: "none",
      });
      this.body.add(row);
    }

    if (opts.subtitle || items.length > visible) {
      const range = items.length > visible ? `[${start + 1}-${end}/${items.length}] ` : "";
      const text = `${range}${opts.subtitle ?? ""}`.trim();
      this.subtitleText.content = plainStyled(` ${text}`, { fg: this.colors.muted });
      this.subtitleText.visible = text.length > 0;
    }
  }

  private submitInput(): void {
    if (!this.current || this.current.kind !== "input" || !this.input) return;
    const opts = this.current.opts;
    const value = this.input.value;
    const problem = opts.validate ? opts.validate(value) : null;
    if (problem) {
      this.setError(problem);
      this.input.focus();
      return;
    }
    const callback = opts.onSubmit;
    this.close();
    this.invoke(() => callback(value));
  }

  private moveSelection(delta: number): void {
    if (!this.current || this.current.kind !== "list") return;
    const state = this.current;
    const items = state.opts.items;
    if (items.length === 0) return;
    let index = state.selected;
    for (let step = 0; step < items.length; step++) {
      index = clamp(index + delta, 0, items.length - 1);
      if (!items[index]!.disabled) break;
      if ((delta < 0 && index === 0) || (delta > 0 && index === items.length - 1)) {
        break;
      }
    }
    if (index !== state.selected) {
      state.selected = index;
      this.renderList();
    }
  }

  private selectCurrent(): void {
    if (!this.current || this.current.kind !== "list") return;
    const state = this.current;
    const item = state.opts.items[state.selected];
    if (!item || item.disabled || !state.opts.onSelect) return;
    const callback = state.opts.onSelect;
    const index = state.selected;
    this.close();
    this.invoke(() => callback(item, index));
  }

  close(): void {
    if (!this.current) return;
    this.current = null;
    this.input = null;
    this.textScroll = null;
    this.overlay.visible = false;
    clearChildren(this.body);
    this.onClosed();
  }

  private cancel(): void {
    if (!this.current) return;
    const state = this.current;
    let callback: AnyCallback;
    if (state.kind === "input") callback = state.opts.onCancel;
    else if (state.kind === "confirm") callback = state.opts.onCancel;
    else if (state.kind === "list") callback = state.opts.onClose;
    else callback = undefined;
    this.close();
    this.invoke(callback);
  }

  handleKey(key: KeyEvent): boolean {
    const state = this.current;
    if (!state) return false;
    // Ordinary keys in input modals fall through to the focused InputRenderable.
    if (state.kind === "input") {
      if (key.name === "escape") {
        key.preventDefault();
        this.cancel();
        return true;
      }
      if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed") {
        key.preventDefault();
        this.submitInput();
        return true;
      }
      return false;
    }
    if (state.kind === "confirm") {
      if (key.name === "escape" || (!key.ctrl && !key.meta && key.name === "n")) {
        key.preventDefault();
        this.cancel();
        return true;
      }
      if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed" || (!key.ctrl && !key.meta && key.name === "y")) {
        key.preventDefault();
        const callback = state.opts.onConfirm;
        this.close();
        this.invoke(callback);
        return true;
      }
      if (!key.ctrl && !key.meta) key.preventDefault();
      return true;
    }
    if (state.kind === "text") {
      key.preventDefault();
      if (key.name === "escape" || key.name === "return" || key.name === "kpenter" || key.name === "q") {
        this.close();
        return true;
      }
      const scroll = this.textScroll;
      if (scroll) {
        if (key.name === "up" || key.name === "k") scroll.scrollBy(-1, "absolute");
        else if (key.name === "down" || key.name === "j") scroll.scrollBy(1, "absolute");
        else if (key.name === "pageup") scroll.scrollBy(-1, "viewport");
        else if (key.name === "pagedown" || key.name === "space") scroll.scrollBy(1, "viewport");
        else if (key.name === "home") scroll.scrollTo(0);
        else if (key.name === "end") scroll.scrollTo(1_000_000);
      }
      return true;
    }
    const plain = !key.ctrl && !key.meta;
    if (key.name === "escape") {
      key.preventDefault();
      this.cancel();
      return true;
    }
    if (key.name === "up" || (plain && key.name === "k")) {
      key.preventDefault();
      this.moveSelection(-1);
      return true;
    }
    if (key.name === "down" || (plain && key.name === "j")) {
      key.preventDefault();
      this.moveSelection(1);
      return true;
    }
    if (key.name === "pageup") {
      key.preventDefault();
      this.moveSelection(-state.visible);
      return true;
    }
    if (key.name === "pagedown") {
      key.preventDefault();
      this.moveSelection(state.visible);
      return true;
    }
    if (key.name === "home") {
      key.preventDefault();
      const items = state.opts.items;
      if (items.length > 0) {
        state.selected = 0;
        this.renderList();
      }
      return true;
    }
    if (key.name === "end") {
      key.preventDefault();
      const items = state.opts.items;
      if (items.length > 0) {
        state.selected = items.length - 1;
        this.renderList();
      }
      return true;
    }
    if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed") {
      key.preventDefault();
      this.selectCurrent();
      return true;
    }
    if (plain && key.name.length > 0) {
      key.preventDefault();
      const item = state.opts.items[state.selected] ?? null;
      const onKey = state.opts.onKey;
      if (onKey) {
        try {
          const result = onKey(key, item, state.selected);
          if (result && typeof (result as Promise<unknown>).then === "function") {
            (result as Promise<unknown>).catch((err) => this.onError(err));
          }
        } catch (err) {
          this.onError(err);
        }
      }
      return true;
    }
    return true;
  }

  dispose(): void {
    this.current = null;
    this.input = null;
    this.textScroll = null;
    try {
      this.overlay.destroyRecursively();
    } catch {
    }
  }
}
