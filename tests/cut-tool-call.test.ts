import assert from "node:assert/strict";
import test from "node:test";
import { isContextOverflow, type Tool, type TranscriptContext } from "@earendil-works/pi-ai/compat";
import { SseCapture, parseStreamedToolInput } from "../src/admission.ts";
import {
  type NativeResponse,
  doneMessage,
  errorMessage,
  nativeModel,
  resultLine,
  runNative,
  sseResponse,
} from "./support/native.ts";

const usage = { input_tokens: 3, output_tokens: 64 };

/** A reply whose tool call is cut off inside its arguments, after optional text. */
function cutReply(text: string | null, stopReason = "max_tokens"): NativeResponse {
  return {
    blocks: [
      ...(text === null ? [] : [{ type: "text" as const, text }]),
      { type: "tool_use", id: "toolu_cut", name: "mcp__pi__write", input: {}, partialJson: '{"path":"a.txt","content":"hel' },
    ],
    stopReason,
    usage,
  };
}

function sse(text: string | null, stopReason = "max_tokens"): string {
  return sseResponse(cutReply(text, stopReason));
}

test("the capture drops a tool call cut off at max_tokens", () => {
  const capture = new SseCapture();
  capture.feed(Buffer.from(sse("Writing it now.")));
  assert.equal(capture.complete, true);
  assert.deepEqual(capture.unparsed, ["mcp__pi__write"]);
  assert.deepEqual(capture.message?.content, [{ type: "text", text: "Writing it now." }]);
});

// #132: the context window can end a reply in the same place.
test("the capture drops a tool call cut off by a full context window", () => {
  const capture = new SseCapture();
  capture.feed(Buffer.from(sse("Writing it now.", "model_context_window_exceeded")));
  assert.equal(capture.complete, true);
  assert.deepEqual(capture.unparsed, ["mcp__pi__write"]);
  assert.deepEqual(capture.message?.content, [{ type: "text", text: "Writing it now." }]);
});

test("the capture still rejects unparseable tool input that max_tokens does not explain", () => {
  const capture = new SseCapture();
  assert.throws(() => capture.feed(Buffer.from(sse(null, "tool_use"))), /tool input is not valid JSON \(stop_reason tool_use\)/);
});

// #116: the API can stream a raw control character inside an argument string.

function toolReply(partialJson: string, stopReason: string): string {
  return sseResponse({
    blocks: [{ type: "tool_use", id: "toolu_tab", name: "mcp__pi__read", input: {}, partialJson }],
    stopReason,
    usage,
  });
}

test("streamed tool input accepts raw control characters inside strings only", () => {
  assert.deepEqual(parseStreamedToolInput('{"path":"a\tb\nc\u0001"}'), { path: "a\tb\nc\u0001" });
  // Escapes stay as they are: an escaped quote does not end the string, and an
  // escaped backslash does not escape the raw tab after it.
  assert.deepEqual(parseStreamedToolInput('{"s":"q\\"\t","t":"\\\\\t"}'), { s: 'q"\t', t: "\\\t" });
  assert.deepEqual(parseStreamedToolInput(""), {});
  // JSON whitespace outside strings was always valid.
  assert.deepEqual(parseStreamedToolInput('{\n\t"a": 1}'), { a: 1 });
  assert.throws(() => parseStreamedToolInput('{"a":\u00011}'), SyntaxError);
  assert.throws(() => parseStreamedToolInput('{"path":"a\tb'), SyntaxError);
});

test("the capture keeps a complete tool call whose argument string holds a raw tab", () => {
  const capture = new SseCapture();
  capture.feed(Buffer.from(toolReply('{"path":"a\tb.txt"}', "tool_use")));
  assert.equal(capture.complete, true);
  assert.deepEqual(capture.unparsed, []);
  assert.deepEqual(capture.message?.content, [
    { type: "tool_use", id: "toolu_tab", name: "mcp__pi__read", input: { path: "a\tb.txt" } },
  ]);
});

test("a tool call with a raw tab cut off at max_tokens is still dropped", () => {
  const capture = new SseCapture();
  capture.feed(Buffer.from(toolReply('{"path":"a\tb', "max_tokens")));
  assert.equal(capture.complete, true);
  assert.deepEqual(capture.unparsed, ["mcp__pi__read"]);
  assert.deepEqual(capture.message?.content, []);
});

test("a raw control character outside a string still fails a tool_use reply", () => {
  const capture = new SseCapture();
  assert.throws(
    () => capture.feed(Buffer.from(toolReply('{"path":\u0001"x"}', "tool_use"))),
    /tool input is not valid JSON \(stop_reason tool_use\)/,
  );
});

// Claude Code keeps the cut call and answers it locally with a parse error,
// which needs a second turn, so `--max-turns 1` ends with error_max_turns.

const write: Tool = {
  name: "write",
  description: "write a file",
  parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
};

async function run(t: test.TestContext, text: string | null, stopReason = "max_tokens") {
  const context = {
    messages: [
      { role: "system", content: "base", toolsAdded: [write], timestamp: 0 },
      { role: "user", content: "write a.txt", timestamp: 1 },
    ],
  } as unknown as TranscriptContext;
  const content: unknown[] = [{ type: "tool_use", id: "toolu_cut", name: "mcp__pi__write", input: {} }];
  if (text !== null) content.unshift({ type: "text", text });
  const { events } = await runNative(t, {
    context,
    model: nativeModel({ id: "claude-haiku-5-5", maxTokens: 64 }),
    upstream: { body: sse(text, stopReason) },
    stdout: [
      {
        type: "assistant",
        message: { id: "msg_cut", role: "assistant", model: "claude-haiku-5-5", content, stop_reason: stopReason, usage },
      },
      resultLine("error_max_turns", { num_turns: 2, usage }),
    ],
    exitCode: 1,
  });
  return events;
}

test("a tool call cut off at max_tokens ends the turn as length with the text before it", async (t) => {
  const events = await run(t, "Writing it now.");
  const done = doneMessage(events);
  assert.equal(done.stopReason, "length");
  assert.deepEqual(
    done.content.map((block) => block.type === "text" ? block.text : block.type),
    ["Writing it now."],
  );
  assert.equal(events.some((event) => event.type === "toolcall_start"), false);
});

test("a tool call cut off by a full context window is never run", async (t) => {
  const events = await run(t, "Writing it now.", "model_context_window_exceeded");
  const done = doneMessage(events);
  assert.equal(done.stopReason, "length");
  assert.deepEqual(done.content.map((block) => block.type), ["text"]);
  assert.equal(events.some((event) => event.type === "toolcall_start"), false);

  const failure = errorMessage(await run(t, null, "model_context_window_exceeded"));
  assert.match(
    failure.errorMessage ?? "",
    /filled its context window .* while writing the arguments of mcp__pi__write, so the call was not run/,
  );
  // Pi compacts and retries an overflow it recognizes in the error.
  assert.equal(isContextOverflow(failure), true);
});

test("a cut-off tool call with no text before it fails with the cause", async (t) => {
  const events = await run(t, null);
  assert.match(
    errorMessage(events).errorMessage ?? "",
    /ran out of output tokens while writing the arguments of mcp__pi__write, so the call was not run/,
  );
});
