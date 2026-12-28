import test from "node:test";
import assert from "node:assert/strict";
import { ChatStreamAccumulator, parseChatResult, parseOutputItem, outputText } from "../dist/api/stream-state.js";

test("accumulator reconstructs reasoning, message, tool calls and final result", () => {
  const acc = new ChatStreamAccumulator();
  const signals = [];
  const feed = (event: string, data: unknown) => signals.push(...acc.apply(event, data));
  feed("chat.start", { type: "chat.start", model_instance_id: "inst-1" });
  feed("model_load.start", { type: "model_load.start", model_instance_id: "inst-1" });
  feed("model_load.progress", { type: "model_load.progress", progress: 0.5 });
  feed("model_load.end", { type: "model_load.end" });
  feed("prompt_processing.start", { type: "prompt_processing.start" });
  feed("prompt_processing.progress", { type: "prompt_processing.progress", progress: 0.25 });
  feed("prompt_processing.end", { type: "prompt_processing.end" });
  feed("reasoning.start", { type: "reasoning.start" });
  feed("reasoning.delta", { type: "reasoning.delta", content: "think " });
  feed("reasoning.delta", { type: "reasoning.delta", content: "more" });
  feed("message.start", { type: "message.start" });
  feed("message.delta", { type: "message.delta", content: "Hel" });
  feed("message.delta", { type: "message.delta", content: "lo" });
  feed("tool_call.start", { type: "tool_call.start", tool: "search", provider_info: { type: "plugin", plugin_id: "mcp/web-tools" } });
  feed("tool_call.arguments", { type: "tool_call.arguments", tool: "search", arguments: { q: "x" } });
  feed("tool_call.success", { type: "tool_call.success", tool: "search", arguments: { q: "x" }, output: "result", provider_info: { type: "plugin", plugin_id: "mcp/web-tools" } });
  feed("tool_call.failure", { type: "tool_call.failure", reason: "bad args", metadata: { type: "invalid_arguments", tool_name: "fetch" } });
  feed("error", { type: "error", error: { type: "invalid_request", message: "boom", code: "c1" } });
  assert.ok(signals.some((s) => s.kind === "phase" && s.phase === "loading-model" && s.progress === 0.5));
  assert.ok(signals.some((s) => s.kind === "reasoning-delta" && s.content === "think "));
  assert.ok(signals.some((s) => s.kind === "message-delta" && s.content === "lo"));
  assert.ok(signals.some((s) => s.kind === "tool-start"));
  assert.ok(signals.some((s) => s.kind === "tool-update" && s.item.state === "done"));
  assert.ok(signals.some((s) => s.kind === "invalid-tool"));
  assert.equal(acc.state.error?.message, "boom");
  assert.equal(acc.state.modelInstanceId, "inst-1");
  assert.equal(outputText(acc.state.output, "message"), "Hello");
  assert.equal(outputText(acc.state.output, "reasoning"), "think more");
  const tool = acc.state.output.find((i) => i.type === "tool_call");
  assert.deepEqual(tool, {
    type: "tool_call",
    tool: "search",
    arguments: { q: "x" },
    output: "result",
    state: "done",
    provider_info: { type: "plugin", plugin_id: "mcp/web-tools" },
  });
});

test("chat.end reconciles with the final server result and stores response_id/stats", () => {
  const acc = new ChatStreamAccumulator();
  acc.apply("message.start", {});
  acc.apply("message.delta", { content: "partial" });
  const sigs = acc.apply("chat.end", {
    type: "chat.end",
    result: {
      model_instance_id: "inst-2",
      output: [{ type: "message", content: "final" }],
      response_id: "resp_9",
      stats: { input_tokens: 5, total_output_tokens: 2, tokens_per_second: 10 },
    },
  });
  const done = sigs.find((s) => s.kind === "done");
  assert.ok(done && done.kind === "done");
  assert.equal(done.result.response_id, "resp_9");
  assert.equal(acc.state.phase, "done");
  assert.equal(outputText(acc.state.output), "final");
  assert.equal(acc.state.responseId, "resp_9");
  assert.equal(acc.finishWithoutEnd().response_id, "resp_9");
});

test("unknown events are ignored and finishWithoutEnd preserves partial output", () => {
  const acc = new ChatStreamAccumulator();
  assert.deepEqual(acc.apply("model_load.future", { type: "model_load.future" }), []);
  acc.apply("message.delta", { content: "cut" });
  const res = acc.finishWithoutEnd(true);
  assert.equal(res.model_instance_id, "");
  assert.equal(outputText(res.output), "cut");
  assert.equal(acc.state.cancelled, true);
});

test("parseChatResult / parseOutputItem / parse stats are defensive", () => {
  const parsed = parseChatResult({
    model_instance_id: "x",
    output: [
      { type: "message", content: "m" },
      { type: "reasoning", content: "r" },
      { type: "tool_call", tool: "t", arguments: { a: 1 }, output: "o" },
      { type: "invalid_tool_call", reason: "nope", metadata: { type: "invalid_name", tool_name: "bad" } },
      { type: "unknown" },
      null,
    ],
    response_id: "r1",
    stats: { input_tokens: 3, tokens_per_second: Number.NaN, bogus: 1 },
  });
  assert.equal(parsed.output.length, 4);
  assert.equal(parsed.response_id, "r1");
  assert.deepEqual(parsed.stats, { input_tokens: 3 });
  assert.equal(parseOutputItem("bad"), null);
  assert.equal(parseOutputItem({ type: "message" })?.type, "message");
  assert.deepEqual(parseChatResult({}), { model_instance_id: "", output: [] });
});
