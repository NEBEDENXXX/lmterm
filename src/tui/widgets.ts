import {
  StyledText,
  bg as otBg,
  bold as otBold,
  dim as otDim,
  fg as otFg,
  italic as otItalic,
  underline as otUnderline,
  type TextChunk,
} from "@opentui/core";

export interface ChunkStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
}

export function chunk(text: string, style: ChunkStyle = {}): TextChunk {
  if (!style.bold && !style.italic && !style.underline && !style.dim && !style.fg && !style.bg) {
    return { __isChunk: true, text };
  }
  let value: string | TextChunk = text;
  if (style.bold) value = otBold(value);
  if (style.italic) value = otItalic(value);
  if (style.underline) value = otUnderline(value);
  if (style.dim) value = otDim(value);
  if (style.fg) value = otFg(style.fg)(value);
  if (style.bg) value = otBg(style.bg)(value);
  return value as TextChunk;
}

export type ChunkPart = [text: string, style?: ChunkStyle] | TextChunk;

export function styled(parts: ChunkPart[]): StyledText {
  const chunks: TextChunk[] = [];
  for (const part of parts) {
    if (Array.isArray(part)) {
      if (part[0].length === 0) continue;
      chunks.push(chunk(part[0], part[1] ?? {}));
    } else {
      chunks.push(part);
    }
  }
  return new StyledText(chunks);
}

export function plainStyled(text: string, style: ChunkStyle = {}): StyledText {
  return styled([[text, style]]);
}

export function clearChildren(container: { getChildren(): unknown[]; remove(child: never): void }): void {
  const children = [...(container.getChildren() as Array<{ destroyRecursively?: () => void }>)];
  for (const child of children) {
    try {
      container.remove(child as never);
    } catch {
    }
    try {
      child.destroyRecursively?.();
    } catch {
    }
  }
}

export function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}
