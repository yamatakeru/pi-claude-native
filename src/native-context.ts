/**
 * Replay-stable native request context. The CLI adds per-request context (its
 * session reminder, today's date, per-step reminders) and puts its message
 * breakpoint on it; none of it recurs in the next request. This keeps the
 * conversation append-only: request N+1 starts with all of request N, which
 * both the prompt cache and Anthropic's prefix check on replayed thinking
 * need (docs/adr/0005-append-only-requests.md). Exact matches only; otherwise
 * the body forwards as built. Ported from the Hermes reference relay, which
 * instead moves today's date into the environment message.
 */

import { isDeepStrictEqual as deepEqual } from "node:util";
import type { NativeContentBlock } from "./types.js";
import { deepClone, isRecord } from "./types.js";

type Block = Record<string, unknown>;
type Message = Record<string, unknown> & { role?: unknown; content?: unknown };

export type NativeContextStep =
  | "toolResultRestored"
  | "reminderDropped"
  | "openingReordered"
  | "breakpointPinned"
  | "trailingContextDropped"
  | "stepReminderDropped"
  | "startDateStated"
  | "turnStartMarked"
  | "turnEffortsPlaced";

export type NativeContextSkip =
  | "body is not a Messages request"
  | "queried frame is empty"
  | "queried tool results not uniquely matched"
  | "rewrite failed"
  | "trailing system message not recognized"
  | "turn efforts: no per-turn statement from the CLI"
  | "turn efforts: assistant messages do not match the replay";

/** Meta diagnostic outcome; never carries content. */
export interface NativeContextReport {
  applied: NativeContextStep[];
  skipped: NativeContextSkip[];
}

const UNCACHEABLE = new Set(["thinking", "redacted_thinking"]);
// Anthropic's cache lookup checks at most this many positions back from a
// breakpoint, itself included, and allows this many breakpoints per request.
const LOOKBACK = 20;
const MAX_BREAKPOINTS = 4;
// The only CLI text matched by wording; on Sonnet 5 it has its own reminder tags.
const DATE = String.raw`(?:Today's date is \d{4}-\d{2}-\d{2}\.|<system-reminder>\nToday's date is \d{4}-\d{2}-\d{2}\.\n</system-reminder>)`;
const DATE_LINE = new RegExp(`(?:^|\\n\\n)${DATE}$`);
const DATE_FIRST = new RegExp(`^${DATE}(?=$|\\n\\n)`);

function plain(block: unknown): unknown {
  if (!isRecord(block)) return block;
  const { cache_control: _ignored, ...rest } = block;
  return rest;
}

function plainEqual(a: unknown, b: unknown): boolean {
  return deepEqual(plain(a), plain(b));
}

function blockType(block: unknown): unknown {
  return isRecord(block) ? block["type"] : undefined;
}

function isBareText(block: unknown): block is { type: "text"; text: string } {
  return (
    isRecord(block) &&
    Object.keys(block).length === 2 &&
    block["type"] === "text" &&
    typeof block["text"] === "string"
  );
}

function lastAssistant(messages: Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return i;
  }
  return -1;
}

/**
 * The CLI's environment message: the system message it puts before the first
 * reply. Routes without one, such as Haiku 4.5, carry that text in the first
 * user message; they have no prefix check, and their context stays as built.
 */
function environmentMessage(messages: Message[]): Message | undefined {
  const system = messages.findIndex((message) => message.role === "system");
  const reply = messages.findIndex((message) => message.role === "assistant");
  return system >= 0 && (reply < 0 || system < reply) ? messages[system] : undefined;
}

interface Position {
  i: number;
  j: number;
  block: Block;
}

function blockPositions(messages: Message[]): Position[] {
  const positions: Position[] = [];
  messages.forEach((message, i) => {
    if (Array.isArray(message.content)) {
      message.content.forEach((block, j) => positions.push({ i, j, block: block as Block }));
    }
  });
  return positions;
}

function before(a: Position, b: Position): boolean {
  return a.i < b.i || (a.i === b.i && a.j < b.j);
}

function frameStarts(blocks: unknown[], frame: Block[]): number[] {
  const starts: number[] = [];
  for (let k = 0; k + frame.length <= blocks.length; k++) {
    if (frame.every((block, i) => plainEqual(blocks[k + i], block))) starts.push(k);
  }
  return starts;
}

function wellFormed(messages: unknown): messages is Message[] {
  return (
    Array.isArray(messages) &&
    messages.every(
      (message) =>
        isRecord(message) &&
        ["system", "user", "assistant"].includes(message["role"] as string) &&
        (typeof message["content"] === "string" ||
          (Array.isArray(message["content"]) &&
            message["content"].every(
              (block) =>
                isRecord(block) &&
                typeof block["type"] === "string" &&
                (block["type"] !== "text" || typeof block["text"] === "string"),
            ))),
    )
  );
}

/** Result of a restoration step that did not match exactly. */
const MISMATCH = Symbol("mismatch");
type Restored<T> = T | typeof MISMATCH;

function bareTexts(blocks: unknown[]): string {
  return (blocks as Array<{ text: string }>).map((block) => block.text).join("");
}

function joinedText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every(isBareText)) return bareTexts(value);
  return null;
}

// The CLI trims the newest tool result before appending its reminder.
function sentStartsWith(sent: string, host: string, trimmed: boolean): boolean {
  const core = host.trim();
  return sent.startsWith(host) || (trimmed && core !== "" && sent.startsWith(core));
}

/**
 * Match the blocks the CLI sent against the blocks Pi queried and return Pi's
 * blocks with the CLI's markers. Runs of bare text are compared as one string;
 * the final run may carry appended CLI text, and trailing bare text is dropped.
 * `trimmed` allows the final run to match Pi's text without its surrounding
 * whitespace; `newest` is the queried tool result whose content allows it.
 */
function restoreSequence(
  sent: unknown[],
  host: unknown[],
  newest: Block | undefined,
  trimmed = false,
): Restored<unknown[]> {
  const restored: unknown[] = [];
  let i = 0;
  let j = 0;
  while (i < host.length) {
    if (j >= sent.length) return MISMATCH;
    if (isBareText(host[i]) && isBareText(sent[j])) {
      let hostEnd = i + 1;
      let sentEnd = j + 1;
      while (hostEnd < host.length && isBareText(host[hostEnd])) hostEnd++;
      while (sentEnd < sent.length && isBareText(sent[sentEnd])) sentEnd++;
      const original = bareTexts(host.slice(i, hostEnd));
      const actual = bareTexts(sent.slice(j, sentEnd));
      const final = hostEnd === host.length;
      if (!(final ? sentStartsWith(actual, original, trimmed) : actual === original)) return MISMATCH;
      restored.push(...deepClone(host.slice(i, hostEnd)));
      i = hostEnd;
      j = sentEnd;
    } else {
      const block = restoreBlock(sent[j], host[i], newest);
      if (block === MISMATCH) return MISMATCH;
      restored.push(block);
      i++;
      j++;
    }
  }
  if (sent.slice(j).some((block) => !isBareText(block))) return MISMATCH;
  return restored;
}

const TOOL_RESULT_COMPARED_SEPARATELY = new Set(["content", "is_error", "cache_control"]);

/** One non-text block: Pi's block, with the CLI's marker if it placed one. */
function restoreBlock(sent: unknown, host: unknown, newest: Block | undefined): Restored<Block> {
  if (!isRecord(sent) || !isRecord(host)) return MISMATCH;
  const restored = deepClone(host);
  if (host["type"] === "tool_result") {
    const sentError = sent["is_error"] ?? false;
    const hostError = host["is_error"] ?? false;
    if (typeof sentError !== "boolean" || typeof hostError !== "boolean" || sentError !== hostError) {
      return MISMATCH;
    }
    const rest = (block: Block): Block =>
      Object.fromEntries(
        Object.entries(block).filter(([key]) => !TOOL_RESULT_COMPARED_SEPARATELY.has(key)),
      );
    if (!deepEqual(rest(sent), rest(host))) return MISMATCH;
    if (("content" in sent) !== ("content" in host)) return MISMATCH;
    if ("content" in host) {
      const content = restoreContent(sent["content"], host["content"], newest, host === newest);
      if (content === MISMATCH) return MISMATCH;
      restored["content"] = content;
    }
  } else if (!plainEqual(sent, host)) {
    return MISMATCH;
  }
  if ("cache_control" in sent) {
    if ("cache_control" in host && !deepEqual(sent["cache_control"], host["cache_control"])) {
      return MISMATCH;
    }
    restored["cache_control"] = deepClone(sent["cache_control"]);
  }
  return restored;
}

/** Tool-result content, which the CLI may send as a string or as blocks. */
function restoreContent(
  sent: unknown,
  host: unknown,
  newest: Block | undefined,
  trimmed: boolean,
): Restored<unknown> {
  if (typeof host === "string" || typeof sent === "string") {
    const left = joinedText(sent);
    const right = joinedText(host);
    if (left === null || right === null || !sentStartsWith(left, right, trimmed)) return MISMATCH;
    return deepClone(host);
  }
  if (Array.isArray(sent) && Array.isArray(host)) return restoreSequence(sent, host, newest, trimmed);
  return deepEqual(sent, host) ? deepClone(host) : MISMATCH;
}

/**
 * Strip CLI text appended to the queried tool results. Applies only when the
 * ordered tool-use IDs anchor the whole frame.
 */
function restoreQueriedTurn(
  messages: Message[],
  queried: Block[],
): "restored" | "unchanged" | "unmatched" {
  const results = queried.filter((block) => block["type"] === "tool_result");
  if (results.length === 0) return "unchanged";
  const newest = messages[lastAssistant(messages) + 1];
  const native = newest?.role === "user" ? newest.content : undefined;
  if (!Array.isArray(native)) return "unmatched";
  const hostIds = results.map((block) => block["tool_use_id"]);
  if (hostIds.some((id) => typeof id !== "string" || !id) || new Set(hostIds).size !== hostIds.length) {
    return "unmatched";
  }
  const nativeIds = native
    .filter((block) => blockType(block) === "tool_result")
    .map((block) => (block as Block)["tool_use_id"]);
  if (!deepEqual(hostIds, nativeIds)) return "unmatched";
  const restored = restoreSequence(native, queried, results[results.length - 1]);
  if (restored === MISMATCH) return "unmatched";
  if (deepEqual(native, restored)) return "unchanged";
  newest!.content = restored;
  return "restored";
}

/** A continuous native session carries this context once; replay would repeat it, and replays it nowhere. */
function dropReminder(messages: Message[], queried: Block[]): boolean {
  if (!queried.some((block) => block["type"] !== "tool_result")) return false;
  // Without an environment message, the opening's text also holds the environment.
  if (lastAssistant(messages) < 0 && !environmentMessage(messages)) return false;
  const newest = [...messages].reverse().find((message) => message.role === "user");
  const blocks = newest?.content;
  if (!Array.isArray(blocks)) return false;
  const starts = frameStarts(blocks, queried);
  const k = starts.length === 1 ? starts[0]! : 0;
  if (k === 0) return false;
  const prefix = blocks.slice(0, k) as Block[];
  if (!prefix.every((b) => b["type"] === "text" && Object.keys(b).every((key) => ["type", "text", "cache_control"].includes(key)))) {
    return false;
  }
  const mark = prefix.find((b) => "cache_control" in b)?.["cache_control"];
  blocks.splice(0, k);
  const first = blocks[0] as Block;
  if (mark !== undefined && !("cache_control" in first)) first["cache_control"] = mark;
  return true;
}

/** Opening request: move the prepended CLI text behind the queried frame. */
function frameFirst(messages: Message[], queried: Block[]): boolean {
  if (lastAssistant(messages) >= 0) return false;
  const first = messages.find((message) => message.role === "user");
  const content = first?.content;
  if (!Array.isArray(content) || content.length <= queried.length) return false;
  const starts = frameStarts(content, queried);
  if (starts.length !== 1 || starts[0] === 0) return false;
  const k = starts[0]!;
  if (!content.slice(0, k).every((b) => blockType(b) === "text")) return false;
  first!.content = [
    ...content.slice(k, k + queried.length),
    ...content.slice(0, k),
    ...content.slice(k + queried.length),
  ];
  return true;
}

/**
 * Fold later message markers onto the last block that the next request
 * replays. Before a changed tool result the span ends at the assistant
 * message: Hermes measured no hit on the unchanged results before it.
 */
function pinBreakpoint(
  messages: Message[],
  queried: Block[],
): { target?: Position; pinned: boolean } {
  const positions = blockPositions(messages);
  const marked = positions.filter((p) => "cache_control" in p.block);
  if (marked.length === 0) return { pinned: false };
  const last = lastAssistant(messages);
  const stable = positions.filter((p) => p.i <= last);
  const newest = messages[last + 1];
  if (newest?.role === "user" && Array.isArray(newest.content)) {
    const prefix: typeof positions = [];
    for (let j = 0; j < Math.min(newest.content.length, queried.length); j++) {
      if (!plainEqual(newest.content[j], queried[j])) break;
      prefix.push({ i: last + 1, j, block: newest.content[j] as Block });
    }
    const rest = newest.content[prefix.length];
    if (blockType(rest) !== "tool_result") stable.push(...prefix);
  }
  const target = [...stable].reverse().find((p) => !UNCACHEABLE.has(p.block["type"] as string));
  if (!target) return { pinned: false };
  const after = marked.filter((p) => before(target, p));
  if (after.length === 0) return { target, pinned: false };
  // The earliest later marker moves to the target; the others are removed.
  const moved = after[0]!.block["cache_control"];
  for (const p of after) delete p.block["cache_control"];
  if (!("cache_control" in target.block)) target.block["cache_control"] = moved;
  return { target, pinned: true };
}

/**
 * Drop the CLI's trailing system message: today's date, and on some models a
 * per-step reminder after it. The next request has neither, so keeping either
 * would invalidate the thinking written after it. The reminder is not matched
 * by wording, because Anthropic can change it remotely; it is reported. Runs
 * after the marker has moved to replayed content. A message that does not
 * start with the date, or holds a marker or a setting, is left as built.
 */
function dropTrailingContext(messages: Message[], report: NativeContextReport): void {
  const last = messages[messages.length - 1];
  if (last?.role !== "system" || last === environmentMessage(messages)) return;
  const content = last.content;
  const first = Array.isArray(content) ? (content[0] as Block | undefined)?.["text"] : content;
  const date = typeof first === "string" ? DATE_FIRST.exec(first)?.[0] : undefined;
  if (date === undefined || joinedText(content) === null || Object.keys(last).length !== 2) {
    report.skipped.push("trailing system message not recognized");
    return;
  }
  messages.pop();
  report.applied.push("trailingContextDropped");
  if (joinedText(content) !== date) report.applied.push("stepReminderDropped");
}

/**
 * End the environment message with the day the conversation started, in the
 * same form on every request. The opening's own date line is removed: it is
 * missing from the next request, and it would change at midnight (#69).
 */
function stateStartDate(messages: Message[], startDate: string): boolean {
  const environment = environmentMessage(messages);
  if (!environment || joinedText(environment.content) === null) return false;
  const content = environment.content;
  // joinedText accepts only a string or bare text blocks.
  const blocks = (typeof content === "string" ? [{ type: "text", text: content }] : content) as Array<{ type: "text"; text: string }>;
  const final = blocks[blocks.length - 1];
  if (final) final.text = final.text.replace(DATE_LINE, "");
  blocks.push({ type: "text", text: `This conversation started on ${startDate}. Today's date may be later.` });
  environment.content = blocks.filter((block) => block.text !== "");
  return true;
}

/** Every breakpoint the API counts, nested and top-level ones included. */
function breakpoints(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum: number, v) => sum + breakpoints(v), 0);
  if (!isRecord(value)) return 0;
  return Object.entries(value).reduce(
    (sum, [key, v]) => sum + (key === "cache_control" ? 1 : breakpoints(v)),
    0,
  );
}

/** A user message with more than tool results: a new turn, or text sent during a tool loop. */
function opensTurn(message: Message): boolean {
  const content = message.content;
  return (
    message.role === "user" &&
    (typeof content === "string" ||
      (Array.isArray(content) && content.some((b) => blockType(b) !== "tool_result")))
  );
}

/**
 * Keep the open turn's start readable for the next turn. Once a user message
 * carries more than tool results, Anthropic stops matching cache entries
 * written after the open turn's first thinking block; the next turn reads only
 * the newest entry before it. After a tool loop longer than the lookback, the
 * recurring breakpoint cannot reach that entry and the read falls back to
 * system and tools, so the block before that thinking keeps a mark of its own.
 * Positions are counted per block without the API's merging of tool_use and
 * tool_result runs, so an error only marks early. The mark copies the next
 * mark's TTL, keeping the CLI's TTL order.
 */
function keepTurnMark(body: Record<string, unknown>, messages: Message[], target: Position): boolean {
  const last = lastAssistant(messages);
  let opening = -1;
  for (let i = 0; i < last; i++) if (opensTurn(messages[i]!)) opening = i;
  if (opening < 0) return false;
  const thinks = (m: Message) =>
    m.role === "assistant" &&
    Array.isArray(m.content) &&
    m.content.some((b) => UNCACHEABLE.has(blockType(b) as string));
  const thought = messages.findIndex((m, i) => i > opening && i <= last && thinks(m));
  if (thought < 0) return false;
  let frame = thought - 1;
  while (frame > opening && messages[frame]!.role !== "user") frame--;
  const content = messages[frame]!.content;
  if (!Array.isArray(content)) return false;
  let j = content.length - 1;
  while (j >= 0 && UNCACHEABLE.has(blockType(content[j]) as string)) j--;
  if (j < 0) return false;
  const block = content[j] as Block;
  const mark: Position = { i: frame, j, block };
  if ("cache_control" in block || !before(mark, target)) return false;
  const span = messages
    .slice(frame, target.i)
    .reduce((sum, m) => sum + (Array.isArray(m.content) ? m.content.length : 1), 0);
  // The recurring breakpoint's own lookback still reaches it.
  if (span - j + target.j + 1 <= LOOKBACK) return false;
  const later = blockPositions(messages).filter((p) => "cache_control" in p.block && before(mark, p));
  if (later.length === 0) return false;
  if (breakpoints(body) < MAX_BREAKPOINTS) {
    block["cache_control"] = deepClone(later[0]!.block["cache_control"]);
    return true;
  }
  const spare = later.find((p) => before(p, target));
  if (!spare || !("cache_control" in target.block)) return false;
  block["cache_control"] = spare.block["cache_control"];
  delete spare.block["cache_control"];
  return true;
}

/**
 * Stabilize a parsed Messages request in place. Steps that do not match
 * exactly leave the body as the CLI built it; the report lists what applied.
 * `startDate` is the conversation's first day; without it the CLI's date
 * stays as built, and the request is not append-only.
 */
export function stabilizeNativeRequest(
  body: Record<string, unknown>,
  queried: readonly NativeContentBlock[],
  startDate?: string,
): NativeContextReport {
  const report: NativeContextReport = { applied: [], skipped: [] };
  const messages = body["messages"];
  const frame = queried.filter(isRecord) as Block[];
  if (!wellFormed(messages)) {
    report.skipped.push("body is not a Messages request");
    return report;
  }
  if (frame.length === 0 || frame.length !== queried.length) {
    report.skipped.push("queried frame is empty");
    return report;
  }
  const toolResults = restoreQueriedTurn(messages, frame);
  if (toolResults === "restored") report.applied.push("toolResultRestored");
  if (toolResults === "unmatched") report.skipped.push("queried tool results not uniquely matched");
  if (dropReminder(messages, frame)) report.applied.push("reminderDropped");
  // Reordering matters only for a request that caches; it never adds a marker.
  const hasMarks = messages.some(
    (m) => Array.isArray(m.content) && m.content.some((b) => isRecord(b) && "cache_control" in b),
  );
  if (hasMarks && frameFirst(messages, frame)) report.applied.push("openingReordered");
  const { target, pinned } = pinBreakpoint(messages, frame);
  if (pinned) report.applied.push("breakpointPinned");
  if (target && keepTurnMark(body, messages, target)) report.applied.push("turnStartMarked");
  // Both or neither: the model keeps today's date unless it gets the start date.
  if (startDate !== undefined && stateStartDate(messages, startDate)) {
    report.applied.push("startDateStated");
    dropTrailingContext(messages, report);
  }
  return report;
}
