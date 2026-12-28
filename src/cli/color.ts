export interface ColorOptions {
  color: boolean;
}

const CODES: Record<string, [string, string]> = {
  red: ["\x1b[38;2;224;82;82m", "\x1b[39m"],
  brightRed: ["\x1b[38;2;255;98;98m", "\x1b[39m"],
  gray: ["\x1b[38;2;132;140;150m", "\x1b[39m"],
  dim: ["\x1b[2m", "\x1b[22m"],
  white: ["\x1b[38;2;232;234;238m", "\x1b[39m"],
  bold: ["\x1b[1m", "\x1b[22m"],
  green: ["\x1b[38;2;126;178;140m", "\x1b[39m"],
  yellow: ["\x1b[38;2;214;170;92m", "\x1b[39m"],
};

export function paint(text: string, style: keyof typeof CODES | Array<keyof typeof CODES>, opts: ColorOptions): string {
  if (!opts.color) return text;
  const styles = Array.isArray(style) ? style : [style];
  let open = "";
  let close = "";
  for (const s of styles) {
    const pair = CODES[s];
    if (!pair) continue;
    open += pair[0];
    close = pair[1] + close;
  }
  return open + text + close;
}

export function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

export interface TableColumn<T> {
  header: string;
  width?: number;
  align?: "left" | "right";
  value: (row: T) => string;
}

export function renderTable<T>(rows: T[], columns: TableColumn<T>[], colorOpts?: ColorOptions): string {
  const widths = columns.map((c) => {
    const headerW = c.header.length;
    const maxCell = rows.reduce((m, r) => Math.max(m, c.value(r).length), 0);
    return c.width ?? Math.max(headerW, maxCell);
  });
  const fit = (text: string, width: number, align: "left" | "right" = "left"): string => {
    const t = text.length > width ? text.slice(0, Math.max(0, width - 1)) + "…" : text;
    return align === "right" ? t.padStart(width) : t.padEnd(width);
  };
  const header = columns.map((c, i) => fit(c.header.toUpperCase(), widths[i]!, c.align)).join("  ");
  const lines = rows.map((r) => columns.map((c, i) => fit(c.value(r), widths[i]!, c.align)).join("  "));
  const head = colorOpts ? paint(header, "gray", colorOpts) : header;
  return [head, ...lines].join("\n");
}
