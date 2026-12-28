import {
  BoxRenderable,
  InputRenderable,
  MouseButton,
  ScrollBoxRenderable,
  TextRenderable,
  type KeyEvent,
  type MouseEvent,
  type RenderContext,
} from "@opentui/core";
import stringWidth from "string-width";
import type { ThemeColors } from "../config/config.js";
import { padEndDisplay, truncate } from "../util/format.js";
import { clearChildren, clamp, mixHex, plainStyled, styled, type ChunkPart } from "./widgets.js";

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

export type FormFieldKind = "text" | "choice" | "info" | "heading";

export interface FormChoice {
  value: string;
  label?: string;
}

export interface FormField {
  id: string;
  label?: string;
  kind?: FormFieldKind;
  value?: string;
  choices?: Array<string | FormChoice>;
  placeholder?: string;
  hint?: string;
  disabled?: boolean;
}

export interface FormModalOptions {
  title: string;
  subtitle?: string;
  fields: FormField[];
  submitLabel?: string;
  cancelLabel?: string;
  help?: string;
  validate?: (values: Record<string, string>) => string | null;
  onSubmit: (values: Record<string, string>) => void | Promise<void>;
  onCancel?: () => void;
}

interface FormRowState {
  field: FormField;
  row: BoxRenderable;
  label: TextRenderable | null;
  valueText: TextRenderable | null;
  input: InputRenderable | null;
  value: string;
}

type ModalState =
  | { kind: "list"; opts: ListModalOptions; selected: number; visible: number }
  | { kind: "input"; opts: InputModalOptions }
  | { kind: "confirm"; opts: ConfirmModalOptions }
  | { kind: "text"; opts: TextModalOptions }
  | { kind: "form"; opts: FormModalOptions; rows: FormRowState[]; focus: number }
  | null;

type AnyCallback = (() => unknown) | undefined;

function fieldKind(field: FormField): FormFieldKind {
  return field.kind ?? (field.choices ? "choice" : "text");
}

function fieldChoices(field: FormField): FormChoice[] {
  return (field.choices ?? []).map((choice) =>
    typeof choice === "string" ? { value: choice, label: choice } : choice,
  );
}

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
  private formScroll: ScrollBoxRenderable | null = null;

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
    return Math.max(12, Math.min(Math.max(12, width - 2), 80));
  }

  private innerWidth(): number {
    // Reserve the panel border (2) and horizontal padding (2).
    return Math.max(4, this.panelWidth() - 4);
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
    this.formScroll = null;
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
    const actions = new BoxRenderable(this.ctx, {
      id: "lmterm-modal-confirm-actions",
      width: "100%",
      height: 1,
      flexDirection: "row",
      justifyContent: "flex-end",
    });
    const cancel = new TextRenderable(this.ctx, {
      id: "lmterm-modal-cancel-button",
      content: plainStyled(` ${opts.cancelLabel ?? "Cancel"} `, { fg: this.colors.muted, bg: this.colors.panelAlt }),
      width: "auto",
      height: 1,
      wrapMode: "none",
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) this.cancel();
      },
    });
    const confirm = new TextRenderable(this.ctx, {
      id: "lmterm-modal-confirm-button",
      content: plainStyled(` ${opts.confirmLabel ?? "Confirm"} `, { fg: this.colors.selectedFg, bg: opts.danger ? this.colors.error : this.colors.accentSoft, bold: true }),
      width: "auto",
      height: 1,
      wrapMode: "none",
      paddingLeft: 1,
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) this.confirm();
      },
    });
    actions.add(cancel);
    actions.add(confirm);
    this.body.add(actions);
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

  private formLabelWidth(): number {
    return Math.max(10, Math.min(28, Math.floor(this.innerWidth() * 0.5)));
  }

  private formBodyHeight(rowCount: number): number {
    const height = this.ctx.height || 24;
    return Math.max(3, Math.min(Math.max(1, rowCount), Math.max(3, height - 11)));
  }

  private focusableRow(row: FormRowState): boolean {
    const kind = fieldKind(row.field);
    return kind !== "heading" && kind !== "info" && !row.field.disabled;
  }

  openForm(opts: FormModalOptions): void {
    const fields = opts.fields.map((field) => ({ ...field }));
    this.current = { kind: "form", opts: { ...opts, fields }, rows: [], focus: 0 };
    const keys = `↑↓ field · ←→ change · Enter ${opts.submitLabel ?? "submit"} · Esc cancel`;
    this.showBase({ title: opts.title, subtitle: opts.subtitle, help: opts.help ? `${keys} · ${opts.help}` : keys });
    this.renderForm();
  }

  private formValues(): Record<string, string> {
    if (!this.current || this.current.kind !== "form") return {};
    const values: Record<string, string> = {};
    for (const row of this.current.rows) {
      if (fieldKind(row.field) === "heading") continue;
      values[row.field.id] = row.input ? row.input.value : row.value;
    }
    return values;
  }

  private renderForm(): void {
    if (!this.current || this.current.kind !== "form") return;
    const state = this.current;
    const opts = state.opts;
    const inner = this.innerWidth();
    const labelWidth = this.formLabelWidth();
    clearChildren(this.body);
    state.rows = [];

    const scroll = new ScrollBoxRenderable(this.ctx, {
      id: "lmterm-form-scroll",
      width: "100%",
      height: this.formBodyHeight(opts.fields.length),
      scrollY: true,
      scrollX: false,
      stickyScroll: false,
      backgroundColor: "transparent",
    });
    const fieldsBox = new BoxRenderable(this.ctx, {
      id: "lmterm-form-fields",
      width: "100%",
      height: "auto",
      flexDirection: "column",
    });

    opts.fields.forEach((field) => {
      const kind = fieldKind(field);
      const rowIndex = state.rows.length;
      if (kind === "heading") {
        const heading = new TextRenderable(this.ctx, {
          id: `lmterm-form-heading-${field.id}`,
          content: plainStyled(` ${field.label ?? ""}`, { fg: this.colors.accent, bold: true }),
          width: "100%",
          height: 1,
          wrapMode: "none",
        });
        fieldsBox.add(heading);
        return;
      }

      const row = new BoxRenderable(this.ctx, {
        id: `lmterm-form-row-${field.id}`,
        width: "100%",
        height: 1,
        flexDirection: "row",
      });
      const label = new TextRenderable(this.ctx, {
        id: `lmterm-form-label-${field.id}`,
        content: "",
        width: labelWidth,
        height: 1,
        wrapMode: "none",
        flexShrink: 0,
      });

      if (kind === "text" && !field.disabled) {
        const input = new InputRenderable(this.ctx, {
          id: `lmterm-form-input-${field.id}`,
          width: inner - labelWidth,
          value: field.value ?? "",
          placeholder: field.placeholder ?? "",
          maxLength: 200,
          backgroundColor: this.colors.inputBg,
          textColor: this.colors.text,
          focusedBackgroundColor: this.colors.selectedBg,
          focusedTextColor: this.colors.selectedFg,
          placeholderColor: this.colors.dim,
        });
        input.onSubmit = () => this.submitForm();
        const click = (event: MouseEvent) => {
          if (event.button !== MouseButton.LEFT) return;
          event.stopPropagation();
          this.focusFormRow(rowIndex);
        };
        input.onContentChange = () => {
          if (this.errorText.visible) this.setError(null);
        };
        row.onMouseDown = click;
        label.onMouseDown = click;
        row.add(label);
        row.add(input);
        state.rows.push({ field, row, label, valueText: null, input, value: field.value ?? "" });
      } else {
        const valueText = new TextRenderable(this.ctx, {
          id: kind === "choice" ? `lmterm-form-choice-${field.id}` : `lmterm-form-value-${field.id}`,
          content: "",
          width: inner - labelWidth,
          height: 1,
          wrapMode: "none",
        });
        const click = (event: MouseEvent) => {
          if (event.button !== MouseButton.LEFT) return;
          event.stopPropagation();
          this.focusFormRow(rowIndex);
          if (kind === "choice" && !field.disabled) this.cycleFormValue(rowIndex, 1);
        };
        row.onMouseDown = click;
        label.onMouseDown = click;
        valueText.onMouseDown = click;
        row.add(label);
        row.add(valueText);
        const initial = field.value ?? (kind === "choice" ? fieldChoices(field)[0]?.value ?? "" : "");
        state.rows.push({ field, row, label, valueText, input: null, value: initial });
      }
      fieldsBox.add(row);
    });

    scroll.add(fieldsBox);
    this.formScroll = scroll;
    this.body.add(scroll);

    const buttons = new BoxRenderable(this.ctx, {
      id: "lmterm-form-buttons",
      width: "100%",
      height: 1,
      flexDirection: "row",
      justifyContent: "flex-end",
    });
    const cancel = new TextRenderable(this.ctx, {
      id: "lmterm-form-cancel-button",
      content: plainStyled(` ${opts.cancelLabel ?? "Cancel"} `, { fg: this.colors.muted, bg: this.colors.panelAlt }),
      width: "auto",
      height: 1,
      wrapMode: "none",
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) this.cancel();
      },
      onMouseOver: () => {
        cancel.content = plainStyled(` ${opts.cancelLabel ?? "Cancel"} `, { fg: this.colors.selectedFg, bg: this.colors.accentSoft });
      },
      onMouseOut: () => {
        cancel.content = plainStyled(` ${opts.cancelLabel ?? "Cancel"} `, { fg: this.colors.muted, bg: this.colors.panelAlt });
      },
    });
    const submitLabel = opts.submitLabel ?? "Submit";
    const submit = new TextRenderable(this.ctx, {
      id: "lmterm-form-submit-button",
      content: plainStyled(` ${submitLabel} `, { fg: this.colors.selectedFg, bg: this.colors.accentSoft, bold: true }),
      width: "auto",
      height: 1,
      wrapMode: "none",
      paddingLeft: 1,
      onMouseDown: (event) => {
        if (event.button === MouseButton.LEFT) this.submitForm();
      },
      onMouseOver: () => {
        submit.content = plainStyled(` ${submitLabel} `, { fg: this.colors.selectedFg, bg: this.colors.accent, bold: true });
      },
      onMouseOut: () => {
        submit.content = plainStyled(` ${submitLabel} `, { fg: this.colors.selectedFg, bg: this.colors.accentSoft, bold: true });
      },
    });
    buttons.add(cancel);
    buttons.add(submit);
    this.body.add(buttons);

    const first = state.rows.findIndex((row) => this.focusableRow(row));
    if (!state.rows[state.focus] || !this.focusableRow(state.rows[state.focus]!)) {
      state.focus = first >= 0 ? first : 0;
    }
    this.updateFormFocus();
  }

  private focusFormRow(index: number): void {
    if (!this.current || this.current.kind !== "form") return;
    const row = this.current.rows[index];
    if (!row || !this.focusableRow(row)) return;
    this.current.focus = index;
    if (this.errorText.visible) this.setError(null);
    this.updateFormFocus();
  }

  private moveFormFocus(delta: number): void {
    if (!this.current || this.current.kind !== "form") return;
    const state = this.current;
    if (state.rows.length === 0) return;
    let index = state.focus;
    for (let step = 0; step < state.rows.length; step++) {
      index = (index + delta + state.rows.length) % state.rows.length;
      if (this.focusableRow(state.rows[index]!)) break;
    }
    state.focus = index;
    if (this.errorText.visible) this.setError(null);
    this.updateFormFocus();
  }

  private cycleFormValue(index: number, direction: number): void {
    if (!this.current || this.current.kind !== "form") return;
    const row = this.current.rows[index];
    if (!row || fieldKind(row.field) !== "choice" || row.field.disabled) return;
    const choices = fieldChoices(row.field);
    if (choices.length === 0) return;
    const current = choices.findIndex((choice) => choice.value === row.value);
    const next = ((current < 0 ? 0 : current) + direction + choices.length) % choices.length;
    row.value = choices[next]!.value;
    this.updateFormFocus();
  }

  private updateFormFocus(): void {
    if (!this.current || this.current.kind !== "form") return;
    const state = this.current;
    const inner = this.innerWidth();
    const labelWidth = this.formLabelWidth();
    const c = this.colors;

    state.rows.forEach((row, index) => {
      const focused = index === state.focus;
      const kind = fieldKind(row.field);
      if (row.label) {
        const text = padEndDisplay(` ${row.field.label ?? ""}`, labelWidth);
        row.label.content = plainStyled(text, {
          fg: focused ? c.accent : row.field.disabled ? c.dim : c.muted,
          bold: focused,
        });
      }
      const inputEditable = row.input !== null && focused && !row.field.disabled;
      if (row.input) {
        if (inputEditable) row.input.focus();
        else row.input.blur();
      }
      if (!row.valueText) return;
      const available = Math.max(1, inner - labelWidth);
      let text: string;
      if (kind === "choice") {
        const choices = fieldChoices(row.field);
        const chosen = choices.find((choice) => choice.value === row.value) ?? choices[0];
        const control = `‹ ${chosen?.label ?? chosen?.value ?? ""} ›`;
        const hint = row.field.hint ? `  ${row.field.hint}` : "";
        text = truncate(`${control}${hint}`, available);
        row.valueText.content = plainStyled(text, {
          fg: row.field.disabled ? c.dim : focused ? c.accent : c.text,
          bold: focused && !row.field.disabled,
        });
      } else if (kind === "text" && row.field.disabled) {
        const hint = row.field.hint ? `  ${row.field.hint}` : "";
        text = truncate(`${row.value}${hint}`, available);
        row.valueText.content = plainStyled(text, { fg: c.dim });
      } else {
        const hint = row.field.hint ? `  ${row.field.hint}` : "";
        text = truncate(`${row.value}${hint}`, available);
        row.valueText.content = plainStyled(text, { fg: focused ? c.text : c.dim });
      }
    });

    const active = state.rows[state.focus];
    if (active && this.formScroll) {
      try {
        this.formScroll.scrollChildIntoView(active.row, { align: "nearest" });
      } catch {
      }
    }
  }

  private submitForm(): void {
    if (!this.current || this.current.kind !== "form") return;
    const opts = this.current.opts;
    const values = this.formValues();
    const problem = opts.validate ? opts.validate(values) : null;
    if (problem) {
      this.setError(problem);
      return;
    }
    const callback = opts.onSubmit;
    this.close();
    this.invoke(() => callback(values));
  }

  private handleFormKey(key: KeyEvent, state: Extract<ModalState, { kind: "form" }>): boolean {
    const name = key.name;
    const plain = !key.ctrl && !key.meta;
    if (name === "escape") {
      key.preventDefault();
      this.cancel();
      return true;
    }
    if (name === "return" || name === "kpenter" || name === "linefeed") {
      key.preventDefault();
      this.submitForm();
      return true;
    }
    if (name === "tab") {
      key.preventDefault();
      if (plain) this.moveFormFocus(key.shift ? -1 : 1);
      return true;
    }
    if (key.ctrl || key.meta) return true;
    if (name === "pageup" || name === "page-up") {
      key.preventDefault();
      this.formScroll?.scrollBy(-1, "viewport");
      return true;
    }
    if (name === "pagedown" || name === "page-down") {
      key.preventDefault();
      this.formScroll?.scrollBy(1, "viewport");
      return true;
    }
    const row = state.rows[state.focus];
    if (!row) return true;
    const kind = fieldKind(row.field);
    const editable = !row.field.disabled && (kind === "text" || kind === "choice");
    if (name === "up" || (!editable && name === "k")) {
      key.preventDefault();
      this.moveFormFocus(-1);
      return true;
    }
    if (name === "down" || (!editable && name === "j")) {
      key.preventDefault();
      this.moveFormFocus(1);
      return true;
    }
    if (kind === "choice" && !row.field.disabled) {
      key.preventDefault();
      if (name === "left" || name === "h") this.cycleFormValue(state.focus, -1);
      else if (name === "right" || name === "l" || name === "space") this.cycleFormValue(state.focus, 1);
      return true;
    }
    if (kind === "text" && editable) return false;
    if (plain) key.preventDefault();
    return true;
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
    else if (this.current.kind === "form") {
      const values = this.formValues();
      for (const field of this.current.opts.fields) {
        if (values[field.id] !== undefined) field.value = values[field.id];
      }
      this.renderForm();
    }
  }

  relayout(): void {
    this.refresh();
  }

  private renderList(): void {
    if (!this.current || this.current.kind !== "list") return;
    const state = this.current;
    const { opts } = state;
    const items = opts.items;
    const c = this.colors;
    const inner = this.innerWidth();
    clearChildren(this.body);

    if (items.length === 0) {
      const empty = new TextRenderable(this.ctx, {
        id: "lmterm-modal-empty",
        content: plainStyled(opts.emptyText ?? "Nothing to show.", { fg: c.muted }),
        width: "100%",
        height: "auto",
        wrapMode: "word",
      });
      this.body.add(empty);
      if (opts.subtitle) {
        this.subtitleText.content = plainStyled(` ${opts.subtitle}`, { fg: c.muted });
        this.subtitleText.visible = true;
      }
      return;
    }

    state.selected = clamp(state.selected, 0, items.length - 1);
    const heightRoom = Math.max(1, Math.floor(((this.ctx.height || 24) - 8) / 2));
    const rows = Math.max(1, Math.min(state.visible, heightRoom, items.length));
    state.visible = rows;
    const center = Math.floor(rows / 2);
    const start = state.selected - center;
    const wrapIndex = (index: number) => ((index % items.length) + items.length) % items.length;

    const addSpacer = (id: string) => {
      this.body.add(new TextRenderable(this.ctx, {
        id,
        content: plainStyled(" ", { fg: c.dim }),
        width: "100%",
        height: 1,
        wrapMode: "none",
      }));
    };

    for (let slot = 0; slot < rows; slot++) {
      const i = wrapIndex(start + slot);
      const item = items[i]!;
      const selected = i === state.selected;
      const distance = Math.abs(slot - center);
      const fade = Math.min(0.72, distance * 0.14);
      const bodyWidth = Math.max(0, inner - 2);
      const labelText = truncate(item.label, bodyWidth);
      const room = bodyWidth - stringWidth(labelText);
      const hintText = item.hint && room > 2 ? truncate(item.hint, room - 2) : "";
      const used = 2 + stringWidth(labelText) + (hintText ? 2 + stringWidth(hintText) : 0);
      const pad = Math.max(0, inner - used);
      let content;
      if (selected) {
        const parts: ChunkPart[] = [
          ["▌ ", { fg: c.accent, bg: c.selectedBg, bold: true }],
          [labelText, { fg: c.selectedFg, bg: c.selectedBg, bold: true }],
        ];
        if (hintText) parts.push([`  ${hintText}`, { fg: c.selectedFg, bg: c.selectedBg }]);
        parts.push([" ".repeat(pad), { bg: c.selectedBg }]);
        content = styled(parts);
      } else {
        const labelColor = item.disabled
          ? mixHex(c.dim, c.panelAlt, Math.min(0.9, fade + 0.15))
          : mixHex(c.text, c.panelAlt, fade);
        const hintColor = mixHex(c.muted, c.panelAlt, Math.min(0.85, fade + 0.14));
        const parts: ChunkPart[] = [
          ["  ", { fg: c.dim }],
          [labelText, { fg: labelColor }],
        ];
        if (hintText) parts.push([`  ${hintText}`, { fg: hintColor }]);
        content = styled(parts);
      }
      const row = new TextRenderable(this.ctx, {
        id: `lmterm-modal-row-${i}`,
        content,
        width: "100%",
        height: 1,
        wrapMode: "none",
        onMouseDown: (event) => {
          if (event.button !== MouseButton.LEFT || item.disabled || this.current?.kind !== "list") return;
          this.current.selected = i;
          this.selectCurrent();
        },
      });
      this.body.add(row);
      if (slot !== rows - 1) addSpacer(`lmterm-modal-gap-${slot}`);
    }

    const range = items.length > rows ? `[${state.selected + 1}/${items.length}] ` : "";
    if (opts.subtitle || range) {
      const text = `${range}${opts.subtitle ?? ""}`.trim();
      this.subtitleText.content = plainStyled(` ${text}`, { fg: c.muted });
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
      index = ((index + delta) % items.length + items.length) % items.length;
      if (!items[index]!.disabled) break;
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
    this.formScroll = null;
    this.overlay.visible = false;
    clearChildren(this.body);
    this.onClosed();
  }

  private confirm(): void {
    if (!this.current || this.current.kind !== "confirm") return;
    const callback = this.current.opts.onConfirm;
    this.close();
    this.invoke(callback);
  }

  private cancel(): void {
    if (!this.current) return;
    const state = this.current;
    let callback: AnyCallback;
    if (state.kind === "input") callback = state.opts.onCancel;
    else if (state.kind === "confirm") callback = state.opts.onCancel;
    else if (state.kind === "list") callback = state.opts.onClose;
    else if (state.kind === "form") callback = state.opts.onCancel;
    else callback = undefined;
    this.close();
    this.invoke(callback);
  }

  handleKey(key: KeyEvent): boolean {
    const state = this.current;
    if (!state) return false;
    if (state.kind === "form") return this.handleFormKey(key, state);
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
        this.confirm();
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
    this.formScroll = null;
    try {
      this.overlay.destroyRecursively();
    } catch {
    }
  }
}
