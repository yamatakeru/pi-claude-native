/**
 * Real-CLI loopback checks: the installed `claude` driven through
 * `streamClaudeNative`, against a loopback upstream that records each
 * Messages request and answers with a scripted stream. A dummy API key and a
 * scratch config directory keep every request off Anthropic, so no scenario
 * uses a subscription.
 *
 * These checks cover Claude Code behaviour that the offline suite's fake child
 * cannot: what the real CLI does with the frames this provider writes. See
 * docs/testing.md ("Real-CLI loopback checks").
 *
 * Usage (from the repository root):
 *   npm run verify:loopback [-- scenario ...]
 * PI_CLAUDE_NATIVE_COMMAND selects another `claude` executable.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { defaultDeps, streamClaudeNative, type CallDeps } from "../src/stream.ts";
import { PROVIDER_ID } from "../src/models.ts";
import { CONFLICTING_BACKEND_VARS } from "../src/request.ts";

type Json = Record<string, unknown>;
interface Upstream { status: number; headers: Record<string, string>; body: string }
/** `bodies` reached the upstream; `built` is what Claude Code sent the relay, before the rewrite. */
interface Run { final: Json | undefined; bodies: Json[]; built: Json[] }

const MODEL = "claude-haiku-4-5";
/** When every conversation here started. */
const STARTED = Date.UTC(2026, 11, 1, 12);
const SECRET = "SECRET-FILE-CONTENT-115";

const usage = { input_tokens: 3, output_tokens: 5 };
const sse = (events: Json[]) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
/** A streamed reply with one content block, built from one delta. */
const answer = (block: Json, delta: Json, stopReason: string): Upstream => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: sse([
    { type: "message_start", message: { id: "msg_loopback", type: "message", role: "assistant", model: MODEL, content: [], usage } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage },
    { type: "message_stop" },
  ]),
});
/** The thinking block of reply `n`, as the next requests must replay it. */
const thinkingBlock = (n: number): Json => ({ type: "thinking", thinking: `thought ${n}`, signature: `c2lnbmF0dXJl${n}` });
/** A reply of signed thinking and one more block, as the model that wrote it streams them. */
const thinkingAnswer = (model: string, n: number, block: Json): Upstream => {
  const isCall = block["type"] === "tool_use";
  return {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: sse([
      { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model, content: [], usage } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thinkingBlock(n)["thinking"] } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: thinkingBlock(n)["signature"] } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: isCall ? { ...block, input: {} } : { ...block, text: "" } },
      { type: "content_block_delta", index: 1, delta: isCall
        ? { type: "input_json_delta", partial_json: JSON.stringify(block["input"]) }
        : { type: "text_delta", text: block["text"] } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: isCall ? "tool_use" : "end_turn" }, usage },
      { type: "message_stop" },
    ]),
  };
};
const textAnswer = answer({ type: "text", text: "" }, { type: "text_delta", text: "ok" }, "end_turn");
const readAnswer = (partialJson: string, name = "mcp__pi__read") => answer(
  { type: "tool_use", id: "toolu_loopback", name, input: {} },
  { type: "input_json_delta", partial_json: partialJson },
  "tool_use",
);

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (text: string, timestamp = STARTED) => ({ role: "user", content: [{ type: "text", text }], timestamp });
const DAY = 86_400_000;
/** What replay adds before the first user message of a later day. */
const newDay = (timestamp: number): string => {
  const date = new Date(timestamp);
  const two = (value: number) => String(value).padStart(2, "0");
  return `Environment update: today's date is now ${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}.`;
};
const assistant = (content: Json[], stopReason = "stop") => ({
  role: "assistant", content, api: "claude-native", provider: PROVIDER_ID, model: MODEL, usage: zero, stopReason, timestamp: STARTED,
});
const tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];

// Test mode lets backend selectors through, and a selected backend such as
// Bedrock ignores ANTHROPIC_BASE_URL, so the request would leave the loopback.
const selectors = CONFLICTING_BACKEND_VARS.filter((name) => process.env[name]);
if (selectors.length > 0) {
  console.error(`Refusing to run: ${selectors.join(", ")} would route Claude Code past the loopback upstream. Unset it first.`);
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), "pi-claude-native-loopback-"));
const secretPath = join(root, "secret.txt");
writeFileSync(secretPath, `${SECRET}\n`);
// One child directory for every run, so two runs differ only in what they send.
const cwd = join(root, "cwd");
mkdirSync(cwd);

interface RunOptions {
  stripTextNotTyped?: boolean;
  reply?: Upstream;
  /** Model metadata in place of the Haiku 4.5 default. */
  model?: Json;
  /** The child's time zone, which sets the date Claude Code writes. */
  tz?: string;
  /** Pi's thinking level; "medium" by default on a reasoning model. */
  reasoning?: string;
  cacheRetention?: string;
}

async function run(messages: Json[], options: RunOptions = {}): Promise<Run> {
  const reply = options.reply ?? textAnswer;
  const bodies: Json[] = [];
  const built: Json[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if ((req.url ?? "").includes("/v1/messages")) {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json);
      }
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const deps: CallDeps = {
    ...defaultDeps,
    makeRequestDir: () => mkdtempSync(join(root, "request-")),
    childCwd: () => cwd,
    createRelay: (upstream, timeoutMs, relayOptions) => defaultDeps.createRelay(upstream, timeoutMs, {
      ...relayOptions,
      transformRequest: (raw) => {
        built.push(JSON.parse(raw.toString("utf8")) as Json);
        return relayOptions?.transformRequest?.(raw) ?? raw;
      },
    }),
    spawn: (spawnOptions) => {
      const child = defaultDeps.spawn(spawnOptions);
      if (options.stripTextNotTyped) {
        const writeLine = child.writeLine.bind(child);
        child.writeLine = (line) => {
          const frame = JSON.parse(line) as Json;
          delete frame["text_not_typed"];
          return writeLine(JSON.stringify(frame));
        };
      }
      return child;
    },
  };
  const model = {
    id: MODEL, name: "Haiku", api: "claude-native", provider: PROVIDER_ID, baseUrl: "process://claude-native",
    reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 4096,
    ...options.model,
  };
  const context = { messages: [{ role: "system", content: "You are a test.", toolsAdded: tools, timestamp: 0 }, ...messages] };
  const stream = streamClaudeNative(model as any, context as any, {
    timeoutMs: 60_000,
    env: {
      ...process.env,
      PI_CLAUDE_NATIVE_TEST_UPSTREAM: "1",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      ANTHROPIC_API_KEY: "sk-ant-loopback",
      PI_CLAUDE_NATIVE_CONFIG_DIR: join(root, "config"),
      ...(options.tz ? { TZ: options.tz } : {}),
    },
    ...(model.reasoning ? { reasoning: options.reasoning ?? "medium" } : {}),
    ...(options.cacheRetention ? { cacheRetention: options.cacheRetention } : {}),
  } as any, deps);
  let final: Json | undefined;
  try {
    for await (const event of stream as AsyncIterable<Json>) {
      if (event["type"] === "done" || event["type"] === "error") final = event;
    }
  } finally {
    server.close();
  }
  return { final, bodies, built };
}

/** Text of the user messages in a Messages request body. */
const userTexts = (body: Json | undefined): string[] =>
  ((body?.["messages"] ?? []) as Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>)
    .filter((message) => message.role === "user")
    .flatMap((message) => typeof message.content === "string"
      ? [message.content]
      : message.content.flatMap((block) => block.type === "text" && block.text !== undefined ? [block.text] : []));

const withoutMetadata = (body: Json | undefined) => {
  const { metadata: _metadata, ...rest } = body ?? {};
  return JSON.stringify(rest);
};
const fail = (reason: string) => { throw new Error(reason); };

/**
 * User text must reach the model as typed text: one upstream request, holding
 * the text, with no file read for `@path` and no note about a mention or a
 * command (#115).
 */
async function reachesUpstreamAsText(messages: Json[], text: string): Promise<void> {
  const { final, bodies } = await run(messages);
  if (final?.["type"] !== "done") {
    const error = final?.["error"] as { errorMessage?: string } | undefined;
    fail(`ended with ${String(final?.["type"])}: ${error?.errorMessage ?? ""}`);
  }
  if (bodies.length !== 1) fail(`${bodies.length} upstream requests, expected 1`);
  const body = JSON.stringify(bodies[0]);
  if (!userTexts(bodies[0]).some((t) => t.includes(text))) fail("no user message holds the text");
  if (body.includes(SECRET)) fail("the mentioned file was read into the request");
  if (/@-mentioned/.test(body)) fail("the request notes an @-mention");
  if (/slash command/i.test(body)) fail("the request notes a slash command");
}

/**
 * `text_not_typed` must not change the request Claude Code sends (#115).
 * Bodies are compared as parsed JSON: the prompt cache depends on content,
 * not on how the JSON is spaced.
 */
async function byteNeutral(messages: Json[]): Promise<void> {
  const marked = await run(messages);
  const plain = await run(messages, { stripTextNotTyped: true });
  for (const [label, r] of [["with the field", marked], ["without the field", plain]] as const) {
    if (r.final?.["type"] !== "done" || r.bodies.length !== 1) fail(`${label}: ${String(r.final?.["type"])}, ${r.bodies.length} upstream requests`);
  }
  if (withoutMetadata(marked.bodies[0]) !== withoutMetadata(plain.bodies[0])) {
    fail("the upstream request differs with and without text_not_typed");
  }
}

/**
 * A complete tool call whose argument string holds a raw control character
 * reaches Pi with that character (#116).
 */
async function rawControlCharInToolInput(): Promise<void> {
  const { final } = await run([user("read a\tb.txt")], { reply: readAnswer('{"path":"a\tb.txt"}') });
  const message = (final?.["message"] ?? final?.["error"]) as { stopReason?: string; errorMessage?: string; content?: Json[] } | undefined;
  if (final?.["type"] !== "done") fail(`ended with ${String(final?.["type"])}: ${message?.errorMessage ?? ""}`);
  const calls = (message?.content ?? []).filter((block) => block["type"] === "toolCall");
  const args = JSON.stringify(calls.map((call) => [call["name"], call["arguments"]]));
  if (args !== JSON.stringify([["read", { path: "a\tb.txt" }]])) fail(`published ${args}`);
}

/**
 * `system`, `tools` and messages as Anthropic's prefix check compares them:
 * cache markers and request-level settings do not count, and string content
 * equals one text block. A message's own `output_config` does count.
 */
function comparable(body: Json): { head: unknown; messages: Json[] } {
  const plain = JSON.parse(JSON.stringify(body, (key, value: unknown) => (key === "cache_control" ? undefined : value))) as Json;
  const messages = (plain["messages"] as Json[]).map((message) => typeof message["content"] === "string"
    ? { ...message, content: [{ type: "text", text: message["content"] }] }
    : message);
  return { head: { system: plain["system"], tools: plain["tools"] }, messages };
}

/** The content blocks of every message of one type. */
const blocksOf = (messages: Json[], type: string): Json[] => messages
  .flatMap((message) => Array.isArray(message["content"]) ? (message["content"] as Json[]) : [])
  .filter((block) => block["type"] === type);

/**
 * One conversation, request by request: each must start with the whole
 * previous request, or replayed thinking becomes invalid and the cache misses
 * (#127, #69). It covers tool results, new user turns, day changes, an
 * effort change, and an instruction update with an added tool. On a model
 * without mid-conversation tool changes, that update must change `system` and
 * `tools` once, and nothing else. Then Pi compacts inside a tool loop: the
 * thinking from before it must be gone on a model with a prefix check, and the
 * thinking after it must stay (#140). A new day is stated once (#138).
 */
async function appendOnly(id: string, toolChanges: boolean): Promise<void> {
  const model = {
    id, reasoning: true, contextWindow: 1_000_000, ...(toolChanges ? { compat: { supportsMidConvoToolChanges: true } } : {}),
    thinkingLevelMap: { off: null, minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  };
  // UTC-11 and UTC+14 are on different dates at any moment.
  const [day, nextDay] = ["Pacific/Pago_Pago", "Pacific/Kiritimati"];
  const call = (n: number): Json => ({ type: "tool_use", id: `toolu_${n}`, name: "mcp__pi__read", input: { path: "x" } });
  // Only Sonnet 5's thinking is not tied to what came before it.
  const checked = id !== "claude-sonnet-5";
  const result = (n: number, timestamp = STARTED) => ({ role: "toolResult", toolCallId: `toolu_${n}`, toolName: "read", content: [{ type: "text", text: `contents ${n}` }], isError: false, timestamp });
  const text: Json = { type: "text", text: "done" };
  const update = "The write server is connected.";
  const added = { role: "system", content: update, toolsAdded: [{ ...tools[0], name: "write", description: "Write a file" }], timestamp: STARTED };
  const [second, third, fourth, fifth] = [STARTED + DAY, STARTED + 2 * DAY, STARTED + 3 * DAY, STARTED + 4 * DAY] as [number, number, number, number];
  const steps: Array<{ name: string; send: Json[]; reply: Json; tz: string; reasoning: string; compact?: boolean }> = [
    { name: "opening", send: [user("read x")], reply: call(1), tz: day!, reasoning: "high" },
    { name: "tool result", send: [result(1)], reply: call(2), tz: day!, reasoning: "high" },
    { name: "second tool result", send: [result(2)], reply: text, tz: day!, reasoning: "high" },
    { name: "user turn on the next day", send: [user("and then?", second)], reply: call(3), tz: nextDay!, reasoning: "high" },
    { name: "tool result with a tool added", send: [result(3), added], reply: text, tz: nextDay!, reasoning: "high" },
    { name: "user turn at another effort", send: [user("go on", second)], reply: call(4), tz: nextDay!, reasoning: "medium" },
    { name: "tool result with a user message of the third day", send: [result(4, second), user("wait", third)], reply: call(5), tz: nextDay!, reasoning: "medium" },
    { name: "tool result after it", send: [result(5, third)], reply: call(6), tz: nextDay!, reasoning: "medium" },
    { name: "compaction inside the tool loop", send: [result(6, third)], reply: call(7), tz: nextDay!, reasoning: "medium", compact: true },
    { name: "tool result after the compaction", send: [result(7, fourth)], reply: text, tz: nextDay!, reasoning: "medium" },
    { name: "user turn on the fifth day", send: [user("and now?", fifth)], reply: text, tz: nextDay!, reasoning: "medium" },
    { name: "user turn after it", send: [user("thanks", fifth)], reply: text, tz: nextDay!, reasoning: "medium" },
  ];
  // Pi compacts on the fourth day, so that is the day the conversation starts from then on.
  let clock = STARTED;
  let history: Json[] = [];
  let thoughts: Json[] = [];
  let days: string[] = [];
  const dates = new Set<string>();
  let previous: ReturnType<typeof comparable> | undefined;
  let updated = false;
  for (const [n, step] of steps.entries()) {
    history.push(...step.send);
    clock = Math.max(clock, ...step.send.map((message) => Number(message["timestamp"])));
    for (const message of step.send) {
      const sentAt = Number(message["timestamp"]);
      if (message["role"] === "user" && sentAt !== STARTED) days.push(newDay(sentAt));
    }
    if (step.compact) {
      // Pi keeps the last user turn, with its loop still open, and leaves system messages out.
      const kept = history.findLastIndex((message) => message["role"] === "user");
      clock = fourth;
      const [summary] = convertToLlm([{ role: "compactionSummary", summary: "earlier work", tokensBefore: 1, timestamp: clock }]);
      history = [summary as unknown as Json, ...history.slice(kept)];
      // The turn of the third day holds two replies.
      thoughts = checked ? [] : thoughts.slice(-2);
      [days, updated, previous] = [[], false, undefined];
    }
    const { final, bodies, built } = await run(history, {
      model, tz: step.tz, reasoning: step.reasoning,
      reply: thinkingAnswer(id, n, step.reply),
    });
    const reply = final?.["message"] as Json | undefined;
    if (final?.["type"] !== "done" || !reply || bodies.length !== 1) {
      fail(`${step.name}: ended with ${String(final?.["type"])}, ${bodies.length} upstream requests: ${String((final?.["error"] as Json | undefined)?.["errorMessage"] ?? "")}`);
    }
    // The provider stamps a reply with the real time; the scenario has its own.
    history.push({ ...reply!, timestamp: clock });
    // The check proves nothing unless the CLI wrote its dates and sent the earlier thinking.
    const date = /Today's date is ([\d-]+)/.exec(JSON.stringify(built[0]))?.[1];
    if (date) dates.add(date);
    const current = comparable(bodies[0]!);
    const thinking = blocksOf(current.messages, "thinking");
    if (!isDeepStrictEqual(thinking, thoughts)) fail(`${step.name}: replayed thinking differs from the replies: ${JSON.stringify(thinking)}`);
    thoughts.push(thinkingBlock(n));
    const stated = userTexts(bodies[0]).filter((line) => line.startsWith("Environment update"));
    // Two messages of one day state it once.
    if (!isDeepStrictEqual(stated, [...new Set(days)])) fail(`${step.name}: stated days ${JSON.stringify(stated)}, expected ${JSON.stringify([...new Set(days)])}`);
    if (!JSON.stringify(bodies[0]!["messages"]).includes('"cache_control"')) fail(`${step.name}: no message cache breakpoint`);
    // Equal prefixes prove nothing if the update never reached the request.
    const updates = step.send.includes(added);
    updated ||= updates;
    const inMessages = [blocksOf(current.messages, "tool_addition").length, blocksOf(current.messages, "text").filter((block) => block["text"] === update).length];
    const head = JSON.stringify(current.head);
    const inHead = [head.includes('"mcp__pi__write"'), head.includes(update)];
    const native = updated && toolChanges;
    const collapsed = updated && !toolChanges;
    if (!isDeepStrictEqual([inMessages, inHead], [native ? [1, 1] : [0, 0], [collapsed, collapsed]])) {
      fail(`${step.name}: the update is in the wrong place: ${JSON.stringify({ inMessages, inHead })}`);
    }
    if (previous) {
      if (JSON.stringify(previous.head) !== head && !(updates && collapsed)) fail(`${step.name}: system or tools changed`);
      const changed = previous.messages.findIndex((message, k) => !isDeepStrictEqual(message, current.messages[k]));
      if (changed >= 0) fail(`${step.name}: messages[${changed}] (${String(previous.messages[changed]!["role"])}) of the previous request changed or is gone`);
    }
    previous = current;
  }
  if (dates.size !== 2) fail(`Claude Code wrote ${dates.size} different dates, expected 2`);
}

/**
 * Pi asks for no caching on a one-off summary, whose prompt no later request
 * reads. The same request without that option must carry cache markers, or
 * this proves nothing (#142).
 */
async function uncachedSummary(): Promise<void> {
  const ask = [user("Summarize this conversation: ...")];
  const model = { id: "claude-opus-5-6", reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: { off: null, medium: "medium" } };
  for (const [cacheRetention, cached] of [["none", false], ["short", true]] as const) {
    const { final, bodies } = await run(ask, { model, cacheRetention });
    if (final?.["type"] !== "done" || bodies.length !== 1) fail(`${cacheRetention}: ended with ${String(final?.["type"])}, ${bodies.length} upstream requests`);
    if (JSON.stringify(bodies[0]).includes('"cache_control"') !== cached) fail(`${cacheRetention}: the request is ${cached ? "not " : ""}marked for the cache`);
  }
}

/**
 * A call whose name dropped the server segment (`mcp__read`) reaches Pi as
 * `read`, and the next request replays it under the declared name (#118).
 */
/**
 * A reply that fills the context window ends as `length` with its text, or
 * fails with the cause, and its cut-off tool call is never published (#132).
 */
async function contextWindow(): Promise<void> {
  const cutCall = readAnswer('{"path":"/a');
  const reply = (upstream: Upstream) => ({ ...upstream, body: upstream.body.replace(/"stop_reason":"\w+"/, '"stop_reason":"model_context_window_exceeded"') });
  const text = await run([user("go")], { reply: reply(textAnswer) });
  const message = text.final?.["message"] as { stopReason?: string; content?: Json[] } | undefined;
  if (message?.stopReason !== "length" || message.content?.[0]?.["text"] !== "ok") fail(`a cut-off text ended as ${JSON.stringify(text.final)}`);
  const call = await run([user("go")], { reply: reply(cutCall) });
  const error = call.final?.["error"] as { errorMessage?: string; content?: Json[] } | undefined;
  if (!/model_context_window_exceeded.*so the call was not run/.test(error?.errorMessage ?? "") || error?.content?.length !== 0) {
    fail(`a cut-off call ended as ${JSON.stringify(call.final)}`);
  }
}

async function toolNameSlip(): Promise<void> {
  const ask = user("read x");
  const first = await run([ask], { reply: readAnswer('{"path":"x"}', "mcp__read") });
  const reply = first.final?.["message"] as { content?: Json[] } | undefined;
  if (first.final?.["type"] !== "done" || !reply) fail(`first call ended with ${String(first.final?.["type"])}`);
  const calls = (reply!.content ?? []).filter((block) => block["type"] === "toolCall");
  if (JSON.stringify(calls.map((call) => call["name"])) !== JSON.stringify(["read"])) fail(`published ${JSON.stringify(calls)}`);
  const result = { role: "toolResult", toolCallId: calls[0]!["id"], toolName: "read", content: [{ type: "text", text: "contents" }], isError: false, timestamp: 0 };
  const next = await run([ask, reply as Json, result]);
  if (next.final?.["type"] !== "done" || next.bodies.length !== 1) fail(`next call ended with ${String(next.final?.["type"])}`);
  const names = ((next.bodies[0]!["messages"] as Json[]) ?? [])
    .flatMap((message) => Array.isArray(message["content"]) ? (message["content"] as Json[]) : [])
    .filter((block) => block["type"] === "tool_use")
    .map((block) => block["name"]);
  if (JSON.stringify(names) !== JSON.stringify(["mcp__pi__read"])) fail(`replayed tool names ${JSON.stringify(names)}`);
}

const mention = `please see @${secretPath} and summarize`;
const toolCall = assistant([{ type: "toolCall", id: "toolu_a", name: "read", arguments: { path: "x" } }], "toolUse");
const scenarios: Record<string, () => Promise<void>> = {
  "mention": () => reachesUpstreamAsText([user(mention)], mention),
  "mention-replayed": () => reachesUpstreamAsText([user(mention), assistant([{ type: "text", text: "sure" }]), user("go on")], mention),
  "cost": () => reachesUpstreamAsText([user("/cost of this design is too high, explain")], "/cost of this design is too high, explain"),
  "help": () => reachesUpstreamAsText([user("/help")], "/help"),
  "unknown-command": () => reachesUpstreamAsText([user("/foo bar")], "/foo bar"),
  "bytes-hello": () => byteNeutral([user("hello")]),
  "bytes-history": () => byteNeutral([
    user("first"), assistant([{ type: "text", text: "one" }]),
    // A missing file: without the field an existing one would be read here.
    user(`second /cost @${join(root, "missing.txt")}`), assistant([{ type: "text", text: "two" }]),
    user("third"),
  ]),
  "bytes-tool-result": () => byteNeutral([
    user("read x"), toolCall,
    { role: "toolResult", toolCallId: "toolu_a", toolName: "read", content: [{ type: "text", text: "contents" }], isError: false, timestamp: 0 },
  ]),
  "control-char": rawControlCharInToolInput,
  // Models with preserved thinking, and Sonnet 5 for the cache. Fable 5.1 also gets a
  // per-step reminder from Claude Code. Sonnet 5 gets its date in reminder tags, and
  // Anthropic does not list it for mid-conversation tool changes.
  ...Object.fromEntries(["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-sonnet-5"]
    .map((id) => [`append-only-${id.slice("claude-".length)}`, () => appendOnly(id, id !== "claude-sonnet-5")])),
  "uncached-summary": uncachedSummary,
  "context-window": contextWindow,
  "tool-name-slip": toolNameSlip,
};

const selected = process.argv.slice(2);
const unknown = selected.filter((name) => !Object.hasOwn(scenarios, name));
if (unknown.length > 0) {
  console.error(`Unknown scenario: ${unknown.join(", ")}. Scenarios: ${Object.keys(scenarios).join(", ")}`);
  process.exit(2);
}
let failed = 0;
try {
  for (const name of selected.length > 0 ? selected : Object.keys(scenarios)) {
    try {
      await scenarios[name]!();
      console.log(`PASS ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(failed > 0 ? 1 : 0);
