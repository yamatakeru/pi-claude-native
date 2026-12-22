import assert from "node:assert/strict";
import test from "node:test";
import { isContextOverflow, isRecoverableLength, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai/compat";
import {
  type NativeResponse,
  assistantLines,
  doneMessage,
  errorMessage,
  nativeModel,
  resultLine,
  runNative,
  sseResponse,
  streamEventLines,
} from "./support/native.ts";

// A high-thinking turn can spend the whole output budget before writing
// anything. The native transport reports that as stop_reason max_tokens with
// thinking only, which used to publish an empty message.

const usage = {
  input_tokens: 2,
  output_tokens: 32000,
  cache_creation_input_tokens: 19648,
  cache_read_input_tokens: 0,
  output_tokens_details: { thinking_tokens: 32000 },
};

const context = {
  messages: [
    { role: "system", content: "system", timestamp: 0 },
    { role: "user", content: "continue", timestamp: 1 },
  ],
} as unknown as TranscriptContext;

/** A turn cut off at max_tokens after empty thinking, with or without partial text. */
function truncated(withText: boolean, stopReason: string): unknown[] {
  const response: NativeResponse = {
    blocks: [
      { type: "thinking", thinking: "", signature: "sig" },
      ...(withText ? [{ type: "text" as const, text: "partial answer" }] : []),
    ],
    stopReason,
    usage,
  };
  return [...streamEventLines(response), ...assistantLines(response), resultLine("success", { usage })];
}

function run(t: test.TestContext, withText: boolean, options: Partial<SimpleStreamOptions> = {}, stopReason = "max_tokens") {
  return runNative(t, {
    context,
    model: nativeModel({ id: "claude-haiku-5-5", contextWindow: 1_000_000, maxTokens: 128_000 }),
    options,
    stdout: truncated(withText, stopReason),
  });
}

test("a truncated thinking-only turn fails with the cause instead of an empty message", async (t) => {
  const failure = errorMessage((await run(t, false)).events);
  assert.match(
    failure.errorMessage ?? "",
    /^Native request failed: claude-haiku-5-5 spent its whole output budget on thinking and returned no answer\. Lower the thinking level or switch models, then retry\.$/,
  );
  // The budget was billed, so the failed turn must not report zero output.
  assert.equal(failure.usage.output, 32000);

  const partial = await run(t, true);
  assert.equal(partial.events.some((event) => event.type === "error"), false);
  const done = doneMessage(partial.events);
  assert.equal(done.stopReason, "length");
  assert.equal(
    done.content.some((block) => block.type === "text" && block.text === "partial answer"),
    true,
  );
});

// #132: Opus 5.6 and Sonnet 5.6 stop this way when the output does not fit.
test("a reply that fills the context window keeps its text, or names the cause", async (t) => {
  const stop = "model_context_window_exceeded";
  const done = doneMessage((await run(t, true, {}, stop)).events);
  assert.equal(done.stopReason, "length");
  assert.equal(done.rawStopReason, stop);
  assert.ok(done.content.some((block) => block.type === "text" && block.text === "partial answer"));
  // Below the model's output limit, so Pi compacts and retries it once.
  assert.equal(isRecoverableLength(done, 128_000), true);

  const failure = errorMessage((await run(t, false, {}, stop)).events);
  assert.match(failure.errorMessage ?? "", /claude-haiku-5-5 filled its context window .* before it wrote an answer\. Compact the conversation, then retry\.$/);
  assert.equal(isContextOverflow(failure), true);
  assert.equal(doneMessage((await run(t, false, { maxTokens: 1 }, stop)).events).stopReason, "length");
});

test("a one-token limit, as in Pi's cache warming, ends thinking-only with length", async (t) => {
  const { events } = await run(t, false, { maxTokens: 1 });
  assert.equal(events.some((event) => event.type === "error"), false);
  assert.equal(doneMessage(events).stopReason, "length");

  // Claude Code retries the cut-off turn; the relay denies the retries and the result is an error.
  const response: NativeResponse = { blocks: [{ type: "thinking", thinking: "", signature: "sig" }], stopReason: "max_tokens", usage };
  const relayed = (maxTokens?: number) => runNative(t, {
    context,
    model: nativeModel({ id: "claude-haiku-5-5", contextWindow: 1_000_000, maxTokens: 128_000 }),
    options: maxTokens === undefined ? {} : { maxTokens },
    upstream: { body: sseResponse(response) },
    request: { attempts: 4 },
    stdout: [resultLine("success", { is_error: true, result: "max output tokens" })],
  });
  const warm = await relayed(1);
  assert.equal(warm.upstreamRequests.length, 1);
  assert.equal(doneMessage(warm.events).stopReason, "length");
  assert.match(errorMessage((await relayed()).events).errorMessage ?? "", /spent its whole output budget on thinking/);
});

test("forwards the model output limit so the native default cannot cap the turn", async (t) => {
  const catalog = (await run(t, true)).childRequest;
  assert.equal(catalog?.body["max_tokens"], 128_000);
  assert.equal(catalog?.maxOutputTokens, "128000");

  // Pi's per-call override still wins over the catalog limit.
  const override = (await run(t, true, { maxTokens: 2_048 })).childRequest;
  assert.equal(override?.body["max_tokens"], 2_048);
  assert.equal(override?.maxOutputTokens, "2048");
});
