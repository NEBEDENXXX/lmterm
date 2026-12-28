import { paint, renderTable, printJson, type TableColumn } from "./color.js";

export class Output {
  constructor(readonly color: boolean, readonly json: boolean) {}

  print(text = ""): void {
    process.stdout.write(text + "\n");
  }

  error(text: string): void {
    if (this.json) {
      // JSON mode reports errors as one object from the top-level handler.
      return;
    }
    process.stderr.write(paint(text, "red", { color: this.color }) + "\n");
  }

  warn(text: string): void {
    if (this.json) {
      process.stderr.write(text + "\n");
      return;
    }
    process.stderr.write(paint(text, "yellow", { color: this.color }) + "\n");
  }

  info(text: string): void {
    if (this.json) return;
    process.stderr.write(text + "\n");
  }

  heading(text: string): void {
    this.print(paint(text, ["bold", "white"], { color: this.color }));
  }

  labeled(label: string, value: string): void {
    this.print(`${paint(label.padEnd(16), "gray", { color: this.color })} ${value}`);
  }

  jsonOut(value: unknown): void {
    printJson(value);
  }

  table<T>(rows: T[], columns: TableColumn<T>[]): void {
    if (rows.length === 0) return;
    this.print(renderTable(rows, columns, { color: this.color }));
  }

  style(text: string, style: Parameters<typeof paint>[1]): string {
    return paint(text, style, { color: this.color });
  }
}
