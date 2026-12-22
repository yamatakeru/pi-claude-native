import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssistantMessageEvent, TranscriptContext } from "@earendil-works/pi-ai/compat";
import { discoverModels } from "../src/discovery.ts";
import { isLoginRefreshing, loginRefreshLock } from "../src/login-refresh.ts";
import { spawnSupervised } from "../src/process.ts";
import { defaultDeps, streamClaudeNative } from "../src/stream.ts";
import { nativeModel } from "./support/native.ts";

// #143: Claude Code that ends during a login refresh loses the login.

/**
 * Refreshes its login the way Claude Code 2.1.300 and 2.1.355 do: takes the
 * lock, touches it while the token request runs, saves the new login, and lets
 * the lock go. Like them, it exits soon after the end of its input when no
 * prompt is open, exits when a request file is gone, and sends its request
 * right after the refresh. `saved` in the login file tells whether it got that far.
 */
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const config = process.env.CLAUDE_CONFIG_DIR;
const lock = path.join(config, ".oauth_refresh.lock");
const log = (text) => fs.appendFileSync(path.join(config, "log"), text + "\\n");
log("pid " + process.pid);
log("cwd " + process.cwd());
fs.mkdirSync(lock);
const touch = setInterval(() => fs.utimesSync(lock, new Date(), new Date()), 50);
const settings = process.argv[process.argv.indexOf("--settings") + 1];
const turn = process.argv.includes("--settings");
if (turn) setTimeout(() => { if (!fs.existsSync(settings)) { log("request files gone"); process.exit(1); } }, 200);
process.stdin.once("data", () => {
  if (!turn) console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "pi-picker",
    response: { models: [{ value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku" }] } } }));
});
process.stdin.on("end", () => { log("end of input"); if (!turn) setTimeout(() => process.exit(0), 50); });
if (process.env.REFRESH_MS !== "never") setTimeout(async () => {
  clearInterval(touch);
  fs.writeFileSync(path.join(config, "login"), "saved");
  const asked = turn && fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", body: "{}" })
    .then((response) => log("relay " + response.status), () => log("relay gone"));
  await asked;
  fs.rmSync(lock, { recursive: true });
  setTimeout(() => console.log("after the refresh"), Number(process.env.ANSWER_MS ?? 0));
  if (process.env.THEN_EXIT) process.exit(0);
}, Number(process.env.REFRESH_MS));
setInterval(() => {}, 1000);
`;

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-claude-native-login-")));
  const config = join(root, "config");
  mkdirSync(config);
  const command = join(root, "claude");
  writeFileSync(command, FAKE_CLAUDE, { mode: 0o755 });
  const log = (): string => existsSync(join(config, "log")) ? readFileSync(join(config, "log"), "utf8") : "";
  const alive = (): boolean => {
    try {
      process.kill(Number(/^pid (\d+)/.exec(log())?.[1]), 0);
      return true;
    } catch {
      return false;
    }
  };
  t.after(() => {
    if (alive()) process.kill(Number(/^pid (\d+)/.exec(log())![1]), "SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root, config, command, log, alive,
    lock: join(config, ".oauth_refresh.lock"),
    saved: () => existsSync(join(config, "login")),
    env: (extra: Record<string, string>) => ({ PATH: process.env["PATH"], CLAUDE_CONFIG_DIR: config, ...extra }),
  };
}

async function until(what: string, done: () => boolean, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; !done();) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("finds the lock of the login the child uses, and only a live one counts", (t) => {
  const { config, lock } = setup(t);
  assert.equal(loginRefreshLock({ CLAUDE_CONFIG_DIR: config }, "/"), lock);
  assert.equal(loginRefreshLock({ CLAUDE_CONFIG_DIR: "config" }, "/work"), "/work/config/.oauth_refresh.lock");
  if (process.platform !== "win32") {
    assert.equal(loginRefreshLock({ HOME: "/home/a" }, "/"), "/home/a/.claude/.oauth_refresh.lock");
  }
  assert.equal(isLoginRefreshing(lock), false);
  mkdirSync(lock);
  assert.equal(isLoginRefreshing(lock), true);
  // Left behind by a killed Claude Code: nobody touches it any more.
  const old = new Date(Date.now() - 20_000);
  utimesSync(lock, old, old);
  assert.equal(isLoginRefreshing(lock), false);
});

/** One provider call against the fake, cancelled once the refresh runs. */
async function cancelledTurn(t: test.TestContext, env: Record<string, string>) {
  const lab = setup(t);
  let upstreamRequests = 0;
  const upstream = createServer((_, response) => { upstreamRequests += 1; response.end(); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const controller = new AbortController();
  const context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as unknown as TranscriptContext;
  const stream = streamClaudeNative(nativeModel(), context, {
    signal: controller.signal,
    env: {
      PI_CLAUDE_NATIVE_TEST_UPSTREAM: "1", PI_CLAUDE_NATIVE_COMMAND: lab.command, PI_CLAUDE_NATIVE_CONFIG_DIR: lab.config,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ...env,
    },
  }, { ...defaultDeps, checkCli: () => true, makeRequestDir: () => mkdtempSync(join(lab.root, "request-")), childCwd: () => lab.root });
  const events: AssistantMessageEvent[] = [];
  const ended = (async () => { for await (const event of stream) events.push(event); })();
  await until("the refresh runs", () => existsSync(lab.lock));
  const cancelled = Date.now();
  controller.abort();
  await ended;
  const last = events.at(-1);
  assert.ok(last?.type === "error" && last.reason === "aborted");
  return {
    ...lab, waited: Date.now() - cancelled, upstreamRequests: () => upstreamRequests,
    requestDirs: () => readdirSync(lab.root).filter((name) => name.startsWith("request-")),
  };
}

test("a cancelled turn ends at once, and its child only after the login is saved", async (t) => {
  const turn = await cancelledTurn(t, { REFRESH_MS: "900" });
  assert.ok(turn.waited < 500, `the caller waited ${turn.waited} ms`);
  assert.equal(turn.saved(), false);
  assert.equal(turn.alive(), true);
  assert.equal(turn.requestDirs().length, 1);

  await until("the child is gone", () => !turn.alive());
  assert.equal(turn.saved(), true);
  // Its request met the closed gate of its own relay, not a free port.
  assert.match(turn.log(), /^relay 400$/m);
  assert.equal(turn.upstreamRequests(), 0);
  await until("the request files are removed", () => turn.requestDirs().length === 0);
});

test("a cancelled child that exits by itself after the refresh is cleaned up too", async (t) => {
  const turn = await cancelledTurn(t, { REFRESH_MS: "300", THEN_EXIT: "1" });
  await until("the request files are removed", () => turn.requestDirs().length === 0);
  assert.equal(turn.saved(), true);
  assert.equal(turn.alive(), false);
});

function supervised(lab: ReturnType<typeof setup>, refreshMs: string, options: { timeoutMs?: number; loginRefreshLimitMs?: number } = {}, answerMs = 0) {
  return spawnSupervised({ command: lab.command, args: [], env: lab.env({ REFRESH_MS: refreshMs, ANSWER_MS: String(answerMs) }), cwd: lab.root, timeoutMs: 5_000, ...options });
}

test("a refresh that never ends puts the kill off up to the limit, however often the call is cancelled", async (t) => {
  const lab = setup(t);
  const child = supervised(lab, "never", { loginRefreshLimitMs: 600 });
  await until("the refresh runs", () => existsSync(lab.lock));
  const cancelled = Date.now();
  child.cancel();
  await assert.rejects(child.wait(), /cancelled/i);
  await assert.rejects(child.nextLine(), /cancelled/i);
  assert.equal(child.finishingLogin, true);
  const again = setInterval(() => child.cancel(), 50);
  await child.closed;
  clearInterval(again);
  const lived = Date.now() - cancelled;
  assert.ok(lived >= 500 && lived < 2_000, `killed after ${lived} ms`);
  assert.equal(child.finishingLogin, false);
  assert.equal(child.exitInfo?.signal, "SIGKILL");
});

test("without a refresh, or with a lock nobody touches, a cancelled child is killed at once", async (t) => {
  for (const stale of [false, true]) {
    const lab = setup(t);
    if (stale) {
      mkdirSync(lab.lock);
      const old = new Date(Date.now() - 60_000);
      utimesSync(lab.lock, old, old);
    }
    const child = spawnSupervised({
      command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: lab.env({}), cwd: lab.root, timeoutMs: 5_000,
    });
    child.cancel();
    assert.equal(child.finishingLogin, false);
    const cancelled = Date.now();
    await child.closed;
    assert.ok(Date.now() - cancelled < 1_000);
  }
});

test("the idle deadline starts again after a refresh, and a refresh that never ends still times out", async (t) => {
  const lab = setup(t);
  const child = supervised(lab, "900", { timeoutMs: 300 });
  await until("the refresh runs", () => existsSync(lab.lock));
  assert.equal(await child.nextLine(), "after the refresh");
  child.cancel();
  await child.closed;

  const stuck = setup(t);
  const never = supervised(stuck, "never", { timeoutMs: 300, loginRefreshLimitMs: 600 });
  await until("the refresh runs", () => existsSync(stuck.lock));
  await assert.rejects(never.nextLine(), /no native output within the request timeout/);
  await never.closed;
});

test("the idle deadline counts from the end of a refresh that the caller waited for", async (t) => {
  const lab = setup(t);
  // The refresh ends inside the first deadline, the answer comes after it.
  const child = supervised(lab, "500", { timeoutMs: 1_000 }, 800);
  await until("the refresh runs", () => existsSync(lab.lock));
  const line = child.nextLine();
  await child.loginSettled();
  assert.equal(await line, "after the refresh");
  child.cancel();
  await child.closed;
});

test("the idle deadline never ends a call while the caller waits for a refresh", async (t) => {
  const lab = setup(t);
  mkdirSync(lab.lock);
  // Deadlines come far more often than the lock is looked at, so some fall
  // between the end of the refresh and its discovery.
  const child = spawnSupervised({
    command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: lab.env({}), cwd: lab.root, timeoutMs: 20,
  });
  let settled = false;
  const waited = child.loginSettled().then(() => { settled = true; });
  const ended = assert.rejects(child.nextLine(), /no native output/).then(() => settled);
  setTimeout(() => rmSync(lab.lock, { recursive: true }), 250);
  assert.equal(await ended, true);
  await waited;
  await child.closed;
});

test("cancelling ends the descendants of a child that a signal ended", { skip: process.platform === "win32" }, async (t) => {
  const lab = setup(t);
  // The descendant keeps stdout open, so the child does not count as closed.
  const child = spawnSupervised({
    command: process.execPath,
    args: ["-e", `require("node:child_process").spawn(process.execPath, ["-e", "console.log('up'); setTimeout(() => {}, 4000)"], { stdio: "inherit" });
      setTimeout(() => process.kill(process.pid, "SIGTERM"), 300);`],
    env: lab.env({}), cwd: lab.root, timeoutMs: 5_000,
  });
  assert.equal(await child.nextLine(), "up");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(child.exitInfo, null);
  const cancelled = Date.now();
  child.cancel();
  await child.closed;
  assert.ok(Date.now() - cancelled < 1_000);
});

const pickerCwd = (lab: ReturnType<typeof setup>) => /^cwd (.+)$/m.exec(lab.log())![1]!;
const discover = (lab: ReturnType<typeof setup>, signal: AbortSignal, refreshMs: string) =>
  discoverModels(signal, lab.env({ REFRESH_MS: refreshMs, PI_CLAUDE_NATIVE_COMMAND: lab.command, PI_CLAUDE_NATIVE_CONFIG_DIR: lab.config }));

test("discovery keeps Claude Code's input open until the login is saved", async (t) => {
  const lab = setup(t);
  const models = await discover(lab, AbortSignal.timeout(10_000), "700");
  assert.deepEqual(models.map(({ id }) => id), ["claude-haiku-5-5"]);
  assert.equal(lab.saved(), true);
  assert.match(lab.log(), /end of input/);
});

test("aborted discovery fails at once and lets the refresh finish", async (t) => {
  const lab = setup(t);
  const controller = new AbortController();
  const run = discover(lab, controller.signal, "900");
  const failed = assert.rejects(run, /cancelled/i);
  await until("the refresh runs", () => existsSync(lab.lock));
  const aborted = Date.now();
  controller.abort();
  await failed;
  assert.ok(Date.now() - aborted < 500);
  assert.equal(lab.saved(), false);
  assert.equal(existsSync(pickerCwd(lab)), true);
  await until("the child is gone", () => !lab.alive());
  assert.equal(lab.saved(), true);
  await until("its directory is removed", () => !existsSync(pickerCwd(lab)));
});
