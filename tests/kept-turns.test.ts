import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-ai/compat";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { planRequest } from "../src/request-plan.ts";
import { encodeCarrier, hasPrefixCheck, messageProjection } from "../src/replay.ts";
import { PROVIDER_ID } from "../src/models.ts";
import { nativeModel } from "./support/native.ts";

const DAY = 86_400_000;
const NOON = new Date(2026, 11, 1, 12).getTime();
const tool = { name: "read", description: "read", parameters: { type: "object", properties: {} } };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

const user = (text: string, timestamp: number): Message => ({ role: "user", content: text, timestamp });
const result = (id: string, timestamp: number): Message =>
  ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp });

/** A reply of signed thinking and, with an ID, a tool call; "done" as text otherwise; nothing else for null. */
function reply(n: number, timestamp: number, id?: string | null, model = "claude-opus-5-6"): AssistantMessage {
  const visible = id === null ? [] : id ? [{ type: "toolCall" as const, id, name: "read", arguments: {} }] : [{ type: "text" as const, text: "done" }];
  const native = id === null ? [] : id ? [{ type: "tool_use" as const, id, name: "mcp__pi__read", input: {} }] : [{ type: "text" as const, text: "done" }];
  const message: AssistantMessage = {
    role: "assistant", api: "claude-native", provider: PROVIDER_ID, model, usage, stopReason: id ? "toolUse" : "stop", timestamp,
    content: [{ type: "thinking", thinking: `thought ${n}`, thinkingSignature: `signed ${n}` }, ...visible],
  };
  message.diagnostics = [encodeCarrier([{
    role: "assistant", model, content: [{ type: "thinking", thinking: `thought ${n}`, signature: `signed ${n}` }, ...native], stop_reason: "end_turn",
  }], messageProjection(message))];
  return message;
}

const summary = (timestamp: number): Message =>
  convertToLlm([{ role: "compactionSummary", summary: "earlier work", tokensBefore: 1, timestamp }])[0]!;

const plan = (messages: Message[], options = {}) => planRequest(
  nativeModel({ id: "claude-opus-5-6", compat: { supportsMidConvoToolChanges: true }, thinkingLevelMap: { low: "low", high: "high" } }),
  { messages: [{ role: "system", content: "base", toolsAdded: [tool], timestamp: 0 }, ...messages] } as unknown as TranscriptContext,
  options, {}, "claude-opus-5-6",
);
const thoughts = (planned: ReturnType<typeof plan>): string[] => planned.frames.flatMap((frame) =>
  frame.message.content.flatMap((block) => block.type === "thinking" ? [block.thinking] : []));

test("leaves out thinking from before a compaction, also in an open tool loop, and keeps what follows", () => {
  const compacted = [
    summary(NOON + 100),
    user("kept", NOON), reply(1, NOON + 1, "c1"), result("c1", NOON + 2), reply(2, NOON + 3, "c2"), result("c2", NOON + 4),
  ];
  const first = plan(compacted);
  assert.deepEqual(thoughts(first), []);
  assert.deepEqual(first.replayAdjustments, [{ kind: "keptThinkingOmitted", turns: 2 }]);
  assert.deepEqual(first.frames.map((frame) => frame.message.content.map((block) => block.type)), [
    ["text", "text"], ["tool_use"], ["tool_result"], ["tool_use"], ["tool_result"],
  ]);

  // The same loop goes on: its new thinking stays, and the earlier frames are the same.
  const next = plan([...compacted, reply(3, NOON + 200, "c3"), result("c3", NOON + 201)]);
  assert.deepEqual(thoughts(next), ["thought 3"]);
  const plain = (frames: unknown) => JSON.parse(JSON.stringify(frames, (key, value: unknown) =>
    key === "cache_control" || key === "shouldQuery" ? undefined : value)) as unknown[];
  assert.deepEqual(plain(next.frames).slice(0, first.frames.length), plain(first.frames));
});

test("a kept turn of thinking alone is omitted, and assistant frames are still counted alike", () => {
  const planned = plan([summary(NOON + 100), user("kept", NOON), reply(1, NOON + 1, null), user("on", NOON + 2), reply(2, NOON + 3), user("next", NOON + 200)]);
  assert.equal(planned.nativeTranscript?.assistantFrames, 1);
  assert.equal(planned.turnEfforts.length, 1);
  assert.equal(planned.frames.filter((frame) => frame.type === "assistant").length, 1);
  assert.deepEqual(planned.replayAdjustments, [{ kind: "keptThinkingOmitted", turns: 2 }, { kind: "turnOmitted" }]);
});

test("only the turns right after the summary count as kept, even after a clock change", () => {
  const planned = plan([
    summary(NOON + 100), user("kept", NOON), reply(1, NOON + 1), user("new", NOON + 200), reply(2, NOON + 201),
    user("clock set back", NOON + 50), reply(3, NOON + 51), user("next", NOON + 300),
  ]);
  assert.deepEqual(thoughts(planned), ["thought 2", "thought 3"]);
  assert.deepEqual(planned.replayAdjustments, [{ kind: "keptThinkingOmitted", turns: 1 }]);
});

test("each native message of a carrier is judged by its own model", () => {
  const message = reply(1, NOON + 1, "c1");
  message.content.unshift({ type: "thinking", thinking: "checked", thinkingSignature: "signed 0" });
  const calling = { type: "tool_use" as const, id: "c1", name: "mcp__pi__read", input: {} };
  message.diagnostics = [encodeCarrier([
    { role: "assistant", model: "claude-opus-5-6", content: [{ type: "thinking", thinking: "checked", signature: "signed 0" }], stop_reason: "end_turn" },
    { role: "assistant", model: "claude-haiku-4-5", content: [{ type: "thinking", thinking: "thought 1", signature: "signed 1" }, calling], stop_reason: "tool_use" },
  ], messageProjection(message))];
  assert.deepEqual(thoughts(plan([summary(NOON + 100), user("kept", NOON), message, result("c1", NOON + 2)])), ["thought 1"]);
});

test("a later update and effort keep their place around an omitted turn", () => {
  const system = { role: "system", content: "The server is connected.", timestamp: NOON + 5 } as unknown as Message;
  const at = (message: AssistantMessage, level: "high" | "low") => ({ ...message, providerThinkingLevel: level });
  const planned = plan([
    summary(NOON + 100), user("kept", NOON), at(reply(1, NOON + 1, null), "high"), user("on", NOON + 2), at(reply(2, NOON + 3), "low"),
    user("next", NOON + 200), at(reply(3, NOON + 201), "high"), { ...system, timestamp: NOON + 202 }, user("last", NOON + 203),
  ]);
  // Two replies are sent; the update follows both, and each effort stays with its own reply.
  assert.deepEqual(planned.nativeTranscript?.systemInjections.map(({ beforeAssistant }) => beforeAssistant), [null]);
  assert.equal(planned.nativeTranscript?.assistantFrames, 2);
  assert.deepEqual(planned.turnEfforts, ["low", "high"]);
});

test("thinking stays without a compaction, and on models without a prefix check", () => {
  assert.deepEqual(thoughts(plan([user("go", NOON), reply(1, NOON + 1), user("on", NOON + 2)])), ["thought 1"]);
  // Text that only quotes the summary's heading is no compaction: nothing after it is older.
  const quoted = [{ ...summary(NOON), timestamp: NOON }, reply(1, NOON + 1), user("on", NOON + 2)];
  assert.deepEqual(thoughts(plan(quoted)), ["thought 1"]);
  assert.deepEqual(thoughts(plan([summary(NOON + 100), user("kept", NOON), reply(1, NOON + 1, undefined, "claude-opus-5"), user("on", NOON + 200)])), ["thought 1"]);
});

test("models with a prefix check are those from 5.1 on", () => {
  for (const id of ["claude-fable-5-1", "claude-opus-5-5", "claude-haiku-5-5-20260901", "claude-sonnet-5-6", "claude-mythos-5-2", "claude-opus-6"]) {
    assert.equal(hasPrefixCheck(id), true, id);
  }
  for (const id of ["claude-opus-5", "claude-opus-5-20260601", "claude-sonnet-5", "claude-fable-5", "claude-opus-4-8", "claude-haiku-4-5-20251001", "gpt-6-1", undefined]) {
    assert.equal(hasPrefixCheck(id), false, String(id));
  }
});

const states = (planned: ReturnType<typeof plan>): string[][] => planned.frames
  .filter((frame) => frame.type === "user")
  .map((frame) => frame.message.content.flatMap((block) => block.type === "text" ? [block.text] : []));

test("states a new day once, at the user message that brings it", () => {
  const history = [
    user("go", NOON), reply(1, NOON + 1, "c1"),
    // The loop crosses midnight; the result states nothing.
    result("c1", NOON + DAY), reply(2, NOON + DAY + 1),
    user("next day", NOON + DAY + 2), reply(3, NOON + DAY + 3), user("same day", NOON + DAY + 4), reply(4, NOON + DAY + 5),
    user("  ", NOON + 3 * DAY), user("two days on", NOON + 3 * DAY + 1),
  ];
  const planned = plan(history);
  assert.equal(planned.startDate, "2026-12-01");
  assert.deepEqual(states(planned), [
    ["go"], [], ["Environment update: today's date is now 2026-12-02.", "next day"], ["same day"],
    ["Environment update: today's date is now 2026-12-04.", "two days on"],
  ]);
  assert.deepEqual(states(plan(history.slice(0, 5))), states(planned).slice(0, 3));
});

test("turns kept through a compaction state no day; the summary's day is the start", () => {
  const planned = plan([summary(NOON + DAY), user("kept", NOON), reply(1, NOON + 1), user("on", NOON + DAY + 1), reply(2, NOON + DAY + 2), user("later", NOON + 2 * DAY)]);
  assert.equal(planned.startDate, "2026-12-02");
  assert.deepEqual(states(planned).map((texts) => texts.filter((text) => text.startsWith("Environment update"))), [
    [], [], ["Environment update: today's date is now 2026-12-03."],
  ]);
  assert.deepEqual(states(plan([user("go", 0), reply(1, 1), user("on", NOON)])), [["go"], ["on"]], "no start date, no later day");
});

test("a request without prompt caching carries no replay marker", () => {
  const history = [user("go", NOON), reply(1, NOON + 1), user("on", NOON + 2)];
  assert.equal(JSON.stringify(plan(history).frames).includes("cache_control"), true);
  assert.equal(JSON.stringify(plan(history, { cacheRetention: "short" }).frames).includes("cache_control"), true);
  assert.equal(JSON.stringify(plan(history, { cacheRetention: "none" }).frames).includes("cache_control"), false);
});
