import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AnyModel, RefreshModelsContext } from "@earendil-works/pi-ai";
import { createClaudeNativeProvider, withCatalogCompat } from "../src/provider.ts";
import { loadWebCatalog } from "../src/web-catalog.ts";

const ROOT = "https://platform.claude.com/docs/en";
const PAGES: Record<string, string> = {
  [`${ROOT}/about-claude/models/overview.md`]: [
    "[Claude Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview)",
    "",
    "| Feature | Claude Haiku 5.5 |",
    "|---|---|",
    "| Claude API ID | claude-haiku-5-5 |",
    "",
  ].join("\n"),
  [`${ROOT}/about-claude/pricing.md`]: [
    "| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |",
    "|---|---|---|---|---|---|",
    "| Claude Haiku 5.5 | $1 / MTok | $1.25 / MTok | $2 / MTok | $0.1 / MTok | $5 / MTok |",
    "",
  ].join("\n"),
  [`${ROOT}/build-with-claude/effort.md`]: [
    "| Level | Notes |",
    "|---|---|",
    "| max | Available on Claude Haiku 5.5. |",
    "| xhigh | Available on Claude Haiku 5.5. |",
    "| high | Default. |",
    "| medium | |",
    "| low | |",
    "",
  ].join("\n"),
  [`${ROOT}/models/haiku-5-5/overview.md`]: [
    "| Model | ID |",
    "|---|---|",
    "| Claude API | claude-haiku-5-5 |",
    "",
    "| Feature | Value |",
    "|---|---|",
    "| Input → output | Text and images → text |",
    "| Thinking | Adaptive |",
    "| Default effort | high |",
    "| Context window | 200K tokens |",
    "| Max output | 64K tokens |",
    "",
  ].join("\n"),
};

async function catalogWithout(
  t: test.TestContext,
  missing: (signal: AbortSignal) => Promise<Response>,
) {
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const page = PAGES[url];
    return page === undefined ? missing(init!.signal!) : new Response(page);
  });
  const result = await loadWebCatalog([], new AbortController().signal);
  assert.deepEqual(result.models.map((model) => model.id), ["claude-haiku-5-5"]);
  assert.equal(result.models[0]?.compat, undefined);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.withheld.length, 1);
  return result.withheld[0]!;
}

const MID_CONVERSATION = `${ROOT}/build-with-claude/mid-conversation-system-messages.md`;

// The shared pages plus Claude Opus 5.5, so a listed name enables every model it names.
const TWO_MODELS: Record<string, string> = {
  ...PAGES,
  [`${ROOT}/about-claude/models/overview.md`]: [
    "[Claude Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/overview)",
    "[Claude Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview)",
    "",
    "| Feature | Claude Opus 5.5 | Claude Haiku 5.5 |",
    "|---|---|---|",
    "| Claude API ID | claude-opus-5-5 | claude-haiku-5-5 |",
    "",
  ].join("\n"),
  [`${ROOT}/about-claude/pricing.md`]: PAGES[`${ROOT}/about-claude/pricing.md`]!.replace(
    "| Claude Haiku 5.5 |",
    "| Claude Opus 5.5 | $5 / MTok | $6.25 / MTok | $10 / MTok | $0.5 / MTok | $25 / MTok |\n| Claude Haiku 5.5 |",
  ),
  [`${ROOT}/models/opus-5-5/overview.md`]: PAGES[`${ROOT}/models/haiku-5-5/overview.md`]!.replace("claude-haiku-5-5", "claude-opus-5-5"),
};

async function catalogWithPage(t: test.TestContext, page: string) {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const body = url === MID_CONVERSATION ? page : TWO_MODELS[url];
    return body === undefined ? new Response("", { status: 404 }) : new Response(body);
  });
  return loadWebCatalog([], new AbortController().signal);
}

// As published on 2026-12-22.
const TOOL_CHANGES_BETA = "Tool changes are in beta on the [same models](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages#feature-availability) as mid-conversation system messages. To turn on tool changes, send a beta header.";
const midConversationPage = (models: string[], text = TOOL_CHANGES_BETA): string => [
  "---",
  "title: Mid-conversation system messages and tool changes",
  "featureMetadata:",
  "  status: stable",
  "  supportedModels:",
  ...models.map((id) => `    - ${id}`),
  "  supportedPlatforms:",
  "    Claude API: stable",
  "---",
  "",
  text,
  "",
].join("\n");

test("the mid-conversation page turns on tool changes for the models it lists, and no others", async (t) => {
  const result = await catalogWithPage(t, midConversationPage(["claude-fable-5-2", "claude-haiku-5-5"]));
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.withheld, []);
  assert.deepEqual(result.models.map((model) => [model.id, model.compat]), [
    ["claude-haiku-5-5", { supportsMidConvoToolChanges: true }],
    ["claude-opus-5-5", undefined],
  ]);
});

for (const status of ["in beta", "available", "now generally available", "supported"]) {
  test(`tool changes that are ${status} on the same models are on`, async (t) => {
    const text = TOOL_CHANGES_BETA.replace("in beta", status);
    const result = await catalogWithPage(t, midConversationPage(["claude-haiku-5-5"], text));
    assert.deepEqual(result.withheld, []);
    assert.deepEqual(result.models[0]?.compat, { supportsMidConvoToolChanges: true });
  });
}

for (const [name, page, reason] of [
  ["lists something other than model IDs", midConversationPage(["all models"]), "unrecognized model in mid-conversation availability: all models"],
  ["lists no models", midConversationPage([]), "missing mid-conversation model availability"],
  ["has no front matter", TOOL_CHANGES_BETA, "missing mid-conversation model availability"],
  ["no longer offers tool changes on the same models", midConversationPage(["claude-haiku-5-5"], "Tool changes are in beta."), "missing mid-conversation tool change availability"],
  ["says tool changes are unavailable", midConversationPage(["claude-haiku-5-5"], TOOL_CHANGES_BETA.replace("in beta", "no longer available")), "missing mid-conversation tool change availability"],
] as const) {
  test(`a mid-conversation page that ${name} withholds tool changes`, async (t) => {
    const result = await catalogWithPage(t, page);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.withheld, [`mid-conversation tool changes: ${reason}`]);
    assert.deepEqual(result.models.map((model) => model.compat), [undefined, undefined]);
  });
}

test("an unavailable mid-conversation page withholds tool changes but keeps the catalog", async (t) => {
  const warning = await catalogWithout(t, async () => new Response("", { status: 503 }));
  assert.match(warning, /^mid-conversation tool changes: Cannot load model metadata from .*: HTTP 503$/);
});

test("a stalled mid-conversation page times out on its own and keeps the catalog", async (t) => {
  // AbortSignal.timeout does not keep the event loop alive; a stalled fetch
  // would. The guard holds it open and ends the stall if the deadline is lost.
  const warning = await catalogWithout(t, (signal) =>
    new Promise((_, reject) => {
      const guard = setTimeout(() => reject(new Error("page deadline never fired")), 10_000);
      signal.addEventListener("abort", () => {
        clearTimeout(guard);
        reject(signal.reason);
      });
    }));
  assert.match(warning, /^mid-conversation tool changes: Cannot load model metadata from .*: The operation was aborted due to timeout$/);
});

/** Answers the discovery handshake with an empty picker. */
const FAKE_CLAUDE = `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => console.log(JSON.stringify({ type: "control_response",
  response: { subtype: "success", request_id: "pi-picker", response: { models: [
    { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "" }] } } })));
`;
const FLAG = { supportsMidConvoToolChanges: true };
type Stored = { models: AnyModel[]; checkedAt: number };

/** One Pi process: restores the stored catalog offline, then refreshes without force, as Pi 1.10.0 does. */
async function piProcess(t: test.TestContext, stored: Stored, page: () => Response) {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-native-catalog-"));
  const saved = process.env["PI_CLAUDE_NATIVE_COMMAND"];
  t.after(async () => {
    if (saved === undefined) delete process.env["PI_CLAUDE_NATIVE_COMMAND"];
    else process.env["PI_CLAUDE_NATIVE_COMMAND"] = saved;
    await rm(root, { recursive: true, force: true });
  });
  const executable = join(root, "claude");
  await writeFile(executable, FAKE_CLAUDE, "utf8");
  await chmod(executable, 0o755);
  process.env["PI_CLAUDE_NATIVE_COMMAND"] = executable;
  let fetches = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    fetches++;
    return url === MID_CONVERSATION ? page() : new Response(TWO_MODELS[url] ?? "", { status: TWO_MODELS[url] ? 200 : 404 });
  });
  const store = { ...stored };
  const provider = createClaudeNativeProvider(() => {});
  const refresh = async (allowNetwork: boolean) => {
    const before = fetches;
    await provider.refreshModels!({
      signal: new AbortController().signal, allowNetwork, force: false, stored: store,
      publish: async ({ persist, update }: { persist?: Stored; update: () => void }) => {
        if (persist) Object.assign(store, persist);
        update();
        return true;
      },
    } as unknown as RefreshModelsContext);
    return fetches - before;
  };
  const compat = (models: readonly AnyModel[]) => models.find((model) => model.id === "claude-haiku-5-5")?.compat;
  return { refresh, shown: () => compat(provider.getModels!()), stored: () => compat(store.models) };
}

const storedCatalog = async (t: test.TestContext, compat?: object): Promise<Stored> => {
  const { models } = await catalogWithPage(t, midConversationPage([]));
  return { models: models.map((model) => ({ ...model, ...(compat ? { compat } : {}) })) as AnyModel[], checkedAt: Date.now() - 60_000 };
};

test("#128 a recent stored catalog without tool changes is refreshed once, not after 15 minutes", async (t) => {
  const pi = await piProcess(t, await storedCatalog(t), () => new Response(midConversationPage(["claude-haiku-5-5"])));
  assert.equal(await pi.refresh(false), 0);
  assert.equal(pi.shown(), undefined);
  assert.ok(await pi.refresh(true) > 0);
  assert.deepEqual([pi.shown(), pi.stored()], [FLAG, FLAG]);
  assert.equal(await pi.refresh(true), 0);
});

test("a recent stored catalog with tool changes is not refreshed again", async (t) => {
  const pi = await piProcess(t, await storedCatalog(t, FLAG), () => new Response("", { status: 503 }));
  await pi.refresh(false);
  assert.equal(await pi.refresh(true), 0);
  assert.deepEqual(pi.shown(), FLAG);
});

test("tool changes survive a page that does not load, but not one that withdraws them", async (t) => {
  let page = () => new Response("", { status: 503 });
  const stored = { ...await storedCatalog(t, FLAG), checkedAt: 1 };
  const pi = await piProcess(t, stored, () => page());
  await pi.refresh(false);
  await pi.refresh(true);
  assert.deepEqual([pi.shown(), pi.stored()], [FLAG, FLAG]);
  page = () => new Response(midConversationPage(["claude-haiku-5-5"], "Tool changes were withdrawn."));
  assert.ok(await pi.refresh(true) > 0);
  assert.deepEqual([pi.shown(), pi.stored()], [undefined, undefined]);
});

test("#128 an open session's model takes the refreshed capability, and its own setting wins", () => {
  const model = (compat?: object) => ({ id: "claude-haiku-5-5", ...(compat ? { compat } : {}) }) as never;
  const compat = (own?: object, catalog?: object) => withCatalogCompat(model(own), [model(catalog)]).compat;
  assert.deepEqual(compat(undefined, FLAG), FLAG);
  assert.deepEqual(compat(FLAG, undefined), FLAG);
  assert.deepEqual(compat({ supportsMidConvoToolChanges: false }, FLAG), { supportsMidConvoToolChanges: false });
});
