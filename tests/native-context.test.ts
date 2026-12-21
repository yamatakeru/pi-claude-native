/**
 * Replay-stable native context (#1, #13). Each fixture is the shape the CLI
 * sent on Claude Code 2.1.303 (see docs/transport-measurements.md), reduced
 * to the blocks the relay inspects.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { rewriteNativeRequest } from "../src/native-rewrite.ts";
import type { NativeContentBlock } from "../src/types.ts";

const CC = { type: "ephemeral", ttl: "1h" } as const;
const REMINDER = "<system-reminder>session context</system-reminder>";
const DATE = "Today's date is 2026-10-22.";

function run(body: unknown, queried: NativeContentBlock[], startDate?: string) {
  const raw = Buffer.from(JSON.stringify(body));
  const rewrite = rewriteNativeRequest(raw, queried, undefined, undefined, startDate);
  const result = { body: rewrite.body, report: rewrite.nativeContext };
  return { raw, result, body: JSON.parse(result.body.toString()) as Record<string, unknown> };
}

const START = "2026-10-20";
const STARTED = { type: "text", text: `This conversation started on ${START}. Today's date may be later.` };

test("#1 opening request without an environment message: CLI text moves behind the queried frame", () => {
  const { result, body } = run(
    {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: REMINDER },
            { type: "text", text: "hello", cache_control: CC },
          ],
        },
      ],
    },
    [{ type: "text", text: "hello" }],
  );
  assert.deepEqual(result.report, { applied: ["openingReordered"], skipped: [] });
  assert.deepEqual(body["messages"], [
    {
      role: "user",
      content: [
        { type: "text", text: "hello", cache_control: CC },
        { type: "text", text: REMINDER },
      ],
    },
  ]);
});

test("#1 later user turn: reminder is dropped, the date stays trailing, breakpoint follows", () => {
  const { result, body } = run(
    {
      messages: [
        { role: "system", content: "env" },
        { role: "user", content: [{ type: "text", text: "hello", cache_control: CC }] },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        {
          role: "user",
          content: [
            { type: "text", text: REMINDER },
            { type: "text", text: "next" },
          ],
        },
        { role: "system", content: [{ type: "text", text: DATE, cache_control: CC }] },
      ],
    },
    [{ type: "text", text: "next" }],
  );
  assert.deepEqual(result.report, { applied: ["reminderDropped", "breakpointPinned"], skipped: [] });
  assert.deepEqual(body["messages"], [
    { role: "system", content: "env" },
    { role: "user", content: [{ type: "text", text: "hello", cache_control: CC }] },
    { role: "assistant", content: [{ type: "text", text: "hi" }] },
    { role: "user", content: [{ type: "text", text: "next", cache_control: CC }] },
    { role: "system", content: [{ type: "text", text: DATE }] },
  ]);
});

// Claude Code 2.1.322 on Fable 5.1, replayed into a fresh child: a
// tool-result step sends a batching reminder after the date, in the same
// trailing message that carries the CLI's marker (#41).
const BATCHING = "First privately list what you need next.";
const fableLoop = [
  { role: "user", content: [{ type: "text", text: "read", cache_control: CC }] },
  { role: "system", content: "env" },
  { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__read", input: {} }] },
];
const readResult = { type: "tool_result", tool_use_id: "t1", content: "hello" };

test("#41 Fable tool-result step: the date and the reminder stay trailing", () => {
  const toolStep = run(
    {
      messages: [
        ...fableLoop,
        { role: "user", content: [{ ...readResult, content: `hello${REMINDER}` }] },
        {
          role: "system",
          content: [
            { type: "text", text: DATE, cache_control: CC },
            { type: "text", text: BATCHING },
          ],
        },
      ],
    },
    [readResult],
  );
  assert.deepEqual(toolStep.result.report, {
    applied: ["toolResultRestored", "breakpointPinned"],
    skipped: [],
  });
  assert.deepEqual((toolStep.body["messages"] as unknown[]).slice(1), [
    { role: "system", content: "env" },
    fableLoop[2],
    { role: "user", content: [{ ...readResult, cache_control: CC }] },
    {
      role: "system",
      content: [
        { type: "text", text: DATE },
        { type: "text", text: BATCHING },
      ],
    },
  ]);

  // The next user turn sends the date alone; both requests share messages[1] as the CLI built it.
  const userTurn = run(
    {
      messages: [
        ...fableLoop,
        { role: "user", content: [readResult] },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        { role: "user", content: [{ type: "text", text: REMINDER }, { type: "text", text: "next" }] },
        { role: "system", content: [{ type: "text", text: DATE, cache_control: CC }] },
      ],
    },
    [{ type: "text", text: "next" }],
  );
  assert.deepEqual(userTurn.result.report.applied, ["reminderDropped", "breakpointPinned"]);
  assert.deepEqual((userTurn.body["messages"] as unknown[])[1], (toolStep.body["messages"] as unknown[])[1]);
});

// #127: replayed thinking stays valid only while everything before it does;
// #69: the prompt cache survives midnight. Claude Code 2.1.354's shapes.
test("#127 each request starts with the whole previous one, across a date change", () => {
  const today = (day: string) => `Today's date is 2026-10-${day}.`;
  const opening = run(
    {
      messages: [
        { role: "user", content: [{ type: "text", text: REMINDER }, { type: "text", text: "read" }] },
        { role: "system", content: [{ type: "text", text: `env\n\n${today("22")}`, cache_control: CC }], output_config: { effort: "high" } },
      ],
    },
    [{ type: "text", text: "read" }],
    START,
  );
  const environment = { role: "system", content: "env", output_config: { effort: "high" } };
  const loop = [{ role: "user", content: [{ type: "text", text: "read" }] }, environment, fableLoop[2]];
  const step = run(
    {
      messages: [
        ...loop,
        { role: "user", content: [{ ...readResult, content: `hello${REMINDER}` }] },
        { role: "system", content: [{ type: "text", text: today("22"), cache_control: CC }, { type: "text", text: BATCHING }] },
      ],
    },
    [readResult],
    START,
  );
  const next = run(
    {
      messages: [
        ...loop,
        { role: "user", content: [readResult] },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        { role: "user", content: [{ type: "text", text: REMINDER }, { type: "text", text: "next" }] },
        { role: "system", content: [{ type: "text", text: today("23"), cache_control: CC }] },
      ],
    },
    [{ type: "text", text: "next" }],
    START,
  );
  const [first, second, third] = [opening, step, next].map(({ body }) =>
    JSON.parse(JSON.stringify(body["messages"], (key, value: unknown) => (key === "cache_control" ? undefined : value))) as unknown[]);
  assert.deepEqual(first, [loop[0], { ...environment, content: [{ type: "text", text: "env" }, STARTED] }]);
  assert.deepEqual(second!.slice(0, first!.length), first);
  assert.deepEqual(third!.slice(0, second!.length), second);
  assert.equal(third!.length, second!.length + 2);
  assert.deepEqual(opening.result.report.applied, ["reminderDropped", "breakpointPinned", "startDateStated"]);
  assert.deepEqual(step.result.report.applied, ["toolResultRestored", "breakpointPinned", "startDateStated", "trailingContextDropped", "stepReminderDropped"]);
  assert.deepEqual(next.result.report.applied.slice(-1), ["trailingContextDropped"]);
});

test("#127 a date in its own reminder tags is replaced too", () => {
  const environment = `<system-reminder>\nenv\n</system-reminder>`;
  const { body } = run(
    {
      messages: [
        { role: "user", content: [{ type: "text", text: "read", cache_control: CC }] },
        { role: "system", content: `${environment}\n\n<system-reminder>\n${DATE}\n</system-reminder>` },
      ],
    },
    [{ type: "text", text: "read" }],
    START,
  );
  assert.deepEqual((body["messages"] as unknown[])[1], { role: "system", content: [{ type: "text", text: environment }, STARTED] });
});

for (const [name, trailing] of [
  ["carries a setting", { role: "system", content: [{ type: "text", text: DATE }], output_config: { effort: "low" } }],
  ["does not start with the date", { role: "system", content: "Unrelated instruction that must remain." }],
  ["only mentions the date", { role: "system", content: [{ type: "text", text: `${DATE} is what the user said.` }] }],
  ["has the date after other text", { role: "system", content: [{ type: "text", text: "Instruction." }, { type: "text", text: DATE }] }],
  ["holds a block that is not text", { role: "system", content: [{ type: "text", text: DATE }, { type: "tool_removal", tool: { type: "tool_reference", name: "x" } }] }],
] as const) {
  test(`#127 a trailing message that ${name} stays and is reported`, () => {
    const { result, body } = run(
      { messages: [...fableLoop, { role: "user", content: [readResult] }, trailing] },
      [readResult],
      START,
    );
    assert.ok(!result.report.applied.includes("trailingContextDropped"));
    assert.deepEqual(result.report.skipped, ["trailing system message not recognized"]);
    assert.deepEqual((body["messages"] as unknown[]).at(-1), trailing);
  });
}

const toolTurn = (results: unknown[]) => ({
  messages: [
    { role: "user", content: [{ type: "text", text: "run", cache_control: CC }] },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "t1", name: "mcp__pi__a", input: {} },
        { type: "tool_use", id: "t2", name: "mcp__pi__b", input: {} },
      ],
    },
    { role: "user", content: results },
  ],
});

test("#1 string tool result: appended CLI text is stripped", () => {
  const { result, body } = run(
    toolTurn([
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: `two${REMINDER}`, cache_control: CC },
    ]),
    [
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: "two" },
    ],
  );
  assert.deepEqual(result.report, { applied: ["toolResultRestored"], skipped: [] });
  assert.deepEqual((body["messages"] as unknown[])[2], {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: "two", cache_control: CC },
    ],
  });
});

test("#1 parallel results and user text: trailing CLI text is stripped", () => {
  // The CLI's marker sits on the split-out date message, not on the reminder.
  const { result, body } = run(
    {
      messages: [
        { role: "system", content: "env" },
        ...toolTurn([
          { type: "tool_result", tool_use_id: "t1", content: "one" },
          { type: "tool_result", tool_use_id: "t2", content: "two" },
          { type: "text", text: "also" },
          { type: "text", text: REMINDER },
        ]).messages,
        { role: "system", content: [{ type: "text", text: DATE, cache_control: CC }] },
      ],
    },
    [
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: "two" },
      { type: "text", text: "also" },
    ],
  );
  assert.deepEqual(result.report.applied, ["toolResultRestored", "breakpointPinned"]);
  assert.deepEqual((body["messages"] as Array<{ content: unknown }>)[3]?.content, [
    { type: "tool_result", tool_use_id: "t1", content: "one" },
    { type: "tool_result", tool_use_id: "t2", content: "two" },
    { type: "text", text: "also", cache_control: CC },
  ]);
});

test("#13 newest tool result trimmed by the CLI is restored", () => {
  const { result, body } = run(
    toolTurn([
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: `two${REMINDER}`, cache_control: CC },
    ]),
    [
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: "\ntwo\n" },
    ],
  );
  assert.deepEqual(result.report.applied, ["toolResultRestored"]);
  const content = (body["messages"] as Array<{ content: Array<Record<string, unknown>> }>)[2]?.content;
  assert.equal(content?.[1]?.["content"], "\ntwo\n");
});

test("#13 the trimmed match is limited to the newest result and to nonblank text", () => {
  const older = run(
    toolTurn([
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: `two${REMINDER}` },
    ]),
    [
      { type: "tool_result", tool_use_id: "t1", content: "one\n" },
      { type: "tool_result", tool_use_id: "t2", content: "two" },
    ],
  );
  assert.deepEqual(older.result.report.skipped, ["queried tool results not uniquely matched"]);

  const blank = run(
    toolTurn([
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: REMINDER },
    ]),
    [
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: "   " },
    ],
  );
  assert.deepEqual(blank.result.report.skipped, ["queried tool results not uniquely matched"]);
});

test("#1 tool-use IDs that do not anchor the frame skip restoration", () => {
  const { raw, result } = run(
    toolTurn([
      { type: "tool_result", tool_use_id: "t2", content: "two" },
      { type: "tool_result", tool_use_id: "t1", content: `one${REMINDER}` },
    ]),
    [
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: "two" },
    ],
  );
  assert.deepEqual(result.report, {
    applied: [],
    skipped: ["queried tool results not uniquely matched"],
  });
  assert.equal(result.body, raw);
});

test("#1 a later marker moves onto the last replay-stable block", () => {
  const { result, body } = run(
    {
      messages: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        {
          role: "user",
          content: [
            { type: "text", text: "next" },
            { type: "text", text: REMINDER, cache_control: CC },
          ],
        },
      ],
    },
    [{ type: "text", text: "next" }],
  );
  assert.deepEqual(result.report.applied, ["breakpointPinned"]);
  assert.deepEqual((body["messages"] as Array<{ content: unknown }>)[2]?.content, [
    { type: "text", text: "next", cache_control: CC },
    { type: "text", text: REMINDER },
  ]);
});

test("#1 several later markers fold into one on the replay-stable block", () => {
  const other = { type: "ephemeral", ttl: "5m" } as const;
  const { result, body } = run(
    {
      messages: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        {
          role: "user",
          content: [
            { type: "text", text: "next" },
            { type: "text", text: REMINDER, cache_control: CC },
            { type: "text", text: "more CLI text", cache_control: other },
          ],
        },
      ],
    },
    [{ type: "text", text: "next" }],
  );
  assert.deepEqual(result.report.applied, ["breakpointPinned"]);
  assert.deepEqual((body["messages"] as Array<{ content: unknown }>)[2]?.content, [
    { type: "text", text: "next", cache_control: CC },
    { type: "text", text: REMINDER },
    { type: "text", text: "more CLI text" },
  ]);
});

test("#1 a non-Messages body is forwarded unchanged", () => {
  const raw = Buffer.from("not json");
  const result = rewriteNativeRequest(raw, [{ type: "text", text: "x" }]);
  assert.equal(result.body, raw);
  assert.deepEqual(result.nativeContext, { applied: [], skipped: ["body is not a Messages request"] });
});

test("#1 an empty queried frame is reported as such", () => {
  const raw = Buffer.from(JSON.stringify({ messages: [] }));
  const result = rewriteNativeRequest(raw, []);
  assert.equal(result.body, raw);
  assert.deepEqual(result.nativeContext, { applied: [], skipped: ["queried frame is empty"] });
});
