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
import { defaultDeps, streamClaudeNative, type CallDeps } from "../src/stream.ts";
import { PROVIDER_ID } from "../src/models.ts";
import { CONFLICTING_BACKEND_VARS } from "../src/request.ts";

type Json = Record<string, unknown>;
interface Upstream { status: number; headers: Record<string, string>; body: string }
interface Run { final: Json | undefined; bodies: Json[] }

const MODEL = "claude-haiku-4-5";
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
const textAnswer = answer({ type: "text", text: "" }, { type: "text_delta", text: "ok" }, "end_turn");
const readAnswer = (partialJson: string, name = "mcp__pi__read") => answer(
  { type: "tool_use", id: "toolu_loopback", name, input: {} },
  { type: "input_json_delta", partial_json: partialJson },
  "tool_use",
);

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
const assistant = (content: Json[], stopReason = "stop") => ({
  role: "assistant", content, api: "claude-native", provider: PROVIDER_ID, model: MODEL, usage: zero, stopReason, timestamp: 0,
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
}

async function run(messages: Json[], options: RunOptions = {}): Promise<Run> {
  const reply = options.reply ?? textAnswer;
  const bodies: Json[] = [];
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
    ...(model.reasoning ? { reasoning: "medium" } : {}),
  } as any, deps);
  let final: Json | undefined;
  try {
    for await (const event of stream as AsyncIterable<Json>) {
      if (event["type"] === "done" || event["type"] === "error") final = event;
    }
  } finally {
    server.close();
  }
  return { final, bodies };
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

/** The last message cache breakpoint, as [message, block]. */
function lastMessageMark(body: Json): [number, number] | undefined {
  let mark: [number, number] | undefined;
  (body["messages"] as Json[]).forEach((message, i) => {
    const content = message["content"];
    if (Array.isArray(content)) {
      content.forEach((block: Json, j) => { if (block["cache_control"]) mark = [i, j]; });
    } else if (message["cache_control"]) {
      mark = [i, 0];
    }
  });
  return mark;
}

/** Tools, system and messages through [message, block], without markers. */
function prefixThrough(body: Json, [i, j]: [number, number]): string {
  const messages = (body["messages"] as Json[]).slice(0, i + 1).map((message, k) => {
    const content = typeof message["content"] === "string"
      ? [{ type: "text", text: message["content"] }]
      : (message["content"] as Json[]);
    return { ...message, content: k === i ? content.slice(0, j + 1) : content };
  });
  return JSON.stringify({ tools: body["tools"], system: body["system"], messages }, (key, value: unknown) =>
    key === "cache_control" ? undefined : value);
}

// Haiku 5.5 sends an environment system message, which holds the date on the
// opening request; Haiku 4.5, the default above, does not.
const HAIKU_5_5 = {
  id: "claude-haiku-5-5", reasoning: true,
  thinkingLevelMap: { off: null, minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
};

/**
 * A conversation that crosses midnight keeps its cache: a tool-result step on
 * one date, then the next user turn on the next. The step's prefix through
 * its message breakpoint must start the next request (#69).
 */
async function dateChange(): Promise<void> {
  const step = [
    user("read x"),
    assistant([{ type: "toolCall", id: "toolu_a", name: "read", arguments: { path: "x" } }], "toolUse"),
    { role: "toolResult", toolCallId: "toolu_a", toolName: "read", content: [{ type: "text", text: "contents" }], isError: false, timestamp: 0 },
  ];
  // UTC-11 and UTC+14 are on different dates at any moment.
  const before = await run(step, { model: HAIKU_5_5, tz: "Pacific/Pago_Pago" });
  const after = await run([...step, assistant([{ type: "text", text: "done" }]), user("and then?")], { model: HAIKU_5_5, tz: "Pacific/Kiritimati" });
  for (const [label, r] of [["before", before], ["after", after]] as const) {
    if (r.final?.["type"] !== "done" || r.bodies.length !== 1) fail(`${label}: ${String(r.final?.["type"])}, ${r.bodies.length} upstream requests`);
  }
  const dates = [before, after].map((r) => /Today's date is [\d-]+/.exec(JSON.stringify(r.bodies[0]))?.[0]);
  if (!dates[0] || !dates[1] || dates[0] === dates[1]) fail(`the dates did not differ: ${dates.join(", ")}`);
  const mark = lastMessageMark(before.bodies[0]!);
  if (!mark) fail("the tool-result step has no message breakpoint");
  if (prefixThrough(before.bodies[0]!, mark!) !== prefixThrough(after.bodies[0]!, mark!)) {
    fail(`the next request does not start with the step's prefix through message ${mark![0]}`);
  }
}

/**
 * A call whose name dropped the server segment (`mcp__read`) reaches Pi as
 * `read`, and the next request replays it under the declared name (#118).
 */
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
  "date-change": dateChange,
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
