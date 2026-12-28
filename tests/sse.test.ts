import test from "node:test";
import assert from "node:assert/strict";
import { SseParser, parseSseStream } from "../dist/api/sse.js";

test("SseParser parses events, multi-line data, comments and ids across chunk boundaries", () => {
  const p = new SseParser();
  const events = [
    ...p.feed(": keepalive\n"),
    ...p.feed("event: message.delta\ndata: {\"a\":"),
    ...p.feed("1}\n\n"),
    ...p.feed("id: 7\ndata: line1\r\ndata: line2\r\n\r\n"),
    ...p.feed("data: tail"),
  ];
  assert.equal(events.length, 2);
  assert.equal(events[0]!.event, "message.delta");
  assert.equal(events[0]!.data, "{\"a\":1}");
  assert.equal(events[1]!.event, "message");
  assert.equal(events[1]!.data, "line1\nline2");
  assert.equal(events[1]!.id, "7");
  const rest = p.finish();
  assert.equal(rest.length, 1);
  assert.equal(rest[0]!.data, "tail");
});

test("SseParser handles CR-only line endings and dispatches empty events with data", () => {
  const p = new SseParser();
  const evs = p.feed("data: a\r\rdata:b\r\n\r\n");
  assert.equal(evs.length, 2);
  assert.equal(evs[0]!.data, "a");
  assert.equal(evs[1]!.data, "b");
});

test("SseParser ignores comment-only blocks and blank input", () => {
  const p = new SseParser();
  assert.deepEqual(p.feed(": ping\n\n\n"), []);
  assert.deepEqual(p.finish(), []);
});

test("parseSseStream streams UTF-8 across chunks and honors abort", async () => {
  const encoder = new TextEncoder();
  const payload = "event: message.delta\ndata: {\"content\":\"héllo\"}\n\nevent: chat.end\ndata: {}\n\n";
  const bytes = encoder.encode(payload);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    },
  });
  const got: Array<{ event: string; data: string }> = [];
  for await (const ev of parseSseStream(stream)) got.push({ event: ev.event, data: ev.data });
  assert.equal(got.length, 2);
  assert.equal(got[0]!.event, "message.delta");
  assert.equal(JSON.parse(got[0]!.data).content, "héllo");
  assert.equal(got[1]!.event, "chat.end");

  const controller = new AbortController();
  controller.abort(new Error("stop"));
  const endless = new ReadableStream<Uint8Array>({ start() {} });
  await assert.rejects(async () => {
    for await (const _ev of parseSseStream(endless, controller.signal)) {
    }
  }, /stop/);
});
