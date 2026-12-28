export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

export class SseParser {
  private buffer = "";
  private eventName = "";
  private dataLines: string[] = [];
  private eventId: string | undefined;
  private sawAnyField = false;

  feed(chunk: string): SseEvent[] {
    const events: SseEvent[] = [];
    this.buffer += chunk;
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (ch === "\n" || ch === "\r") {
        const line = this.buffer.slice(start, i);
        if (ch === "\r" && this.buffer[i + 1] === "\n") i++;
        start = i + 1;
        const ev = this.processLine(line);
        if (ev) events.push(ev);
      }
    }
    this.buffer = this.buffer.slice(start);
    return events;
  }

  finish(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer.length > 0) {
      const ev = this.processLine(this.buffer);
      this.buffer = "";
      if (ev) events.push(ev);
    }
    const ev = this.dispatch();
    if (ev) events.push(ev);
    return events;
  }

  private processLine(rawLine: string): SseEvent | null {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    this.sawAnyField = true;
    switch (field) {
      case "event":
        this.eventName = value;
        break;
      case "data":
        this.dataLines.push(value);
        break;
      case "id":
        if (!value.includes("\0")) this.eventId = value;
        break;
      case "retry":
        break;
      default:
        break;
    }
    return null;
  }

  private dispatch(): SseEvent | null {
    if (this.dataLines.length === 0 && !this.eventName && !this.sawAnyField) return null;
    const data = this.dataLines.join("\n");
    const event = this.eventName || "message";
    const out: SseEvent = { event, data };
    if (this.eventId !== undefined) out.id = this.eventId;
    this.eventName = "";
    this.dataLines = [];
    this.sawAnyField = false;
    return out;
  }
}

export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent, void, void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = new SseParser();
  let finished = false;
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      const text = decoder.decode(value, { stream: true });
      for (const ev of parser.feed(text)) yield ev;
    }
    const tail = decoder.decode();
    if (tail) for (const ev of parser.feed(tail)) yield ev;
    for (const ev of parser.finish()) yield ev;
  } finally {
    if (!finished) {
      try {
        await reader.cancel();
      } catch {
      }
    }
    try {
      reader.releaseLock();
    } catch {
    }
  }
}
