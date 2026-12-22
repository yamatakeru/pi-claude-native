# Verification

Verification has two layers. The offline regression suite runs in seconds on Node 22 and covers transport contracts with a fake `claude` child and loopback endpoints. The installed-Pi harness runs the operator’s real `pi` executable with real settings, credentials, tools, and extensions. It uses a private copy of the user’s configuration and replaces only the Claude Native extension source with the local checkout. This prevents the installed package from overwriting the local code during extension loading.

## Offline regression suite

```sh
npm test
```

Run it on Node 22. The suite uses `node:test` and needs no subscription credentials. It covers contracts that the installed-Pi harness cannot guard cheaply:

- The admission relay forwards one upstream Messages request and rejects a second locally, including the tool-change beta and request rewrite. After a 401 authentication error it forwards one retry and reports only that attempt; other failures and a second 401 stay denied.
- An unsent failure, a transient connection error before the request is sent, ends with a note that Pi's own retry classifier accepts. TLS errors, unknown codes, local aborts, and failures after the request is sent keep their text.
- After the request is sent, Pi's classifier retries the relay's timeout, Claude Code's timeout, and a reset ([ADR 0004](adr/0004-pi-owns-retries.md)). The relay's agents wait 2 seconds for each resolved address.
- The signed-thinking carrier restores only while the visible projection matches.
- Backend overrides are rejected and API credentials are left out of the Claude Code environment without the test bypass.
- The usage-credit guard stops an overage turn, permits it with `PI_CLAUDE_NATIVE_ALLOW_USAGE_CREDITS=1`, and marks the error non-retryable.
- A login refresh is never cut short: the kill, the relay, the request files and the end of discovery's input wait for it, within a limit, while the caller gets its result at once.
- Discovery reads the served picker first-party with Claude Code's feature flags on, keeps a user's opt-out and the loopback guard behind another backend, and fails on a model-turn record.
- A thinking-level change states each replayed turn's effort where Claude Code places it in its own sessions, keeps the previous request as the prefix of the next, and forwards any other request shape as built.
- The tool-change plan emits by-value additions (including redefinitions), removals, and assistant-boundary injections only when model metadata supports them.

The tests use a temporary fake executable in the stream tests. They do not prove real Claude generation, native cache reuse, or upstream acceptance of the beta fields. The installed-Pi harness remains the end-to-end gate.

## Real-CLI loopback checks

```sh
npm run verify:loopback
```

These checks run the real `claude` through `streamClaudeNative` against a loopback upstream that records each Messages request and answers with a scripted stream. A dummy API key and a scratch config directory keep every request off Anthropic, so they use no subscription and need no login. They refuse to run while a backend selector such as `CLAUDE_CODE_USE_BEDROCK` is set, because the selected backend would bypass the loopback. Unlike the installed-Pi harness, they call the provider directly instead of going through Pi. They cover what the offline suite's fake child cannot: how the real CLI treats the frames this provider writes and the replies the relay passes through.

Each scenario prints `PASS` or `FAIL`; the command exits with 1 when any fails. Name scenarios to run a subset (`npm run verify:loopback -- mention cost`). `PI_CLAUDE_NATIVE_COMMAND` selects another `claude` executable.

- `mention`, `mention-replayed`: `@/abs/path` in a final or replayed user message reaches upstream as text, with no file read and no note about a mention ([#115](https://github.com/yamatakeru/pi-claude-native/issues/115)).
- `cost`, `help`, `unknown-command`: a user message starting with a built-in or unknown command reaches upstream as text, with no slash-command reminder.
- `bytes-hello`, `bytes-history`, `bytes-tool-result`: the upstream request is identical with and without `text_not_typed`, apart from `metadata`, compared as parsed JSON.
- `control-char`: a complete tool call whose argument string holds a raw tab reaches Pi with the tab ([#116](https://github.com/yamatakeru/pi-claude-native/issues/116)).
- `append-only-<model>`: one conversation, twelve requests, with signed thinking in every reply. Each request must start with the whole previous one: `system`, `tools` and all messages, cache markers aside. It covers tool results, new user turns, a change of Claude Code's own date (through the child's `TZ`), an effort change, and an instruction update with an added tool ([#127](https://github.com/yamatakeru/pi-claude-native/issues/127), [#69](https://github.com/yamatakeru/pi-claude-native/issues/69)). Replayed thinking must equal the replies' blocks, in order, every request must carry a message cache breakpoint, and the update must be in the request. The first user message of a later day must state it once ([#138](https://github.com/yamatakeru/pi-claude-native/issues/138)). That covers two such days on one prefix, one of them in the same message as a tool result. The ninth request follows a compaction inside a tool loop: it starts a new prefix without the earlier thinking, and the three after it must keep what was written since ([#140](https://github.com/yamatakeru/pi-claude-native/issues/140)). On Sonnet 5, which has no prefix check, the earlier thinking must stay. It runs on the models with preserved thinking and on Sonnet 5. The tool-change capability is set by the scenario, not read from the catalog: on for every model except Sonnet 5, which Anthropic does not list. There the update must change `system` and `tools` once, and nothing else. `tests/web-catalog.test.ts` covers how the capability gets from Anthropic's page to a call.
- `uncached-summary`: a request with `cacheRetention: "none"` carries no cache marker, and the same request with `short` does ([#142](https://github.com/yamatakeru/pi-claude-native/issues/142)).
- `context-window`: a reply that stops at `model_context_window_exceeded` ends as `length` with its text, and a tool call cut off there fails with the cause and is never published ([#132](https://github.com/yamatakeru/pi-claude-native/issues/132)).
- `tool-name-slip`: a call named `mcp__read` reaches Pi as `read`, and the next request replays it as `mcp__pi__read` ([#118](https://github.com/yamatakeru/pi-claude-native/issues/118)).

Run them when a Claude Code update is recorded under [Verified environments](#verified-environments), before a release, and in pull requests that change user frames or the upstream request.

## Harness requirements

- Python 3 and the user’s installed Pi on `PATH`.
- Claude Code installed and authenticated for paid scenarios.
- A discovered model in the user’s Pi configuration or verified model snapshot.

Use `--pi /absolute/path/to/pi` or `PI_VERIFY_PI` to select another installed executable. The harness excludes repository `node_modules` directories from automatic executable lookup.

## Verified environments

The current maintainer installation is Pi 1.9.1 with Claude Code 2.1.346 on macOS arm64, confirmed with `pi --version` and `claude --version`. On these versions, these checks passed:

- Offline startup (`npm run verify`): no stderr and no observed Claude child starts.
- Fresh model request (`fresh --paid`): a successful response with the user's full extension set. The system prompt carried Pi 1.9's `codemode` and `model` sections, and the request carried the client label in `metadata` too (see [Client label in request metadata](transport-measurements.md#client-label-in-request-metadata)).
- Real-CLI loopback checks (`npm run verify:loopback`): every scenario. They also passed on 2.1.300, the floor of the qualified range. The `append-only-*` scenarios came later; on 2026-12-22 every scenario, including them, passed on 2.1.354 and 2.1.300.
- Replayed thinking, as a temporary loopback check on Opus 5.5 and Haiku 5.5: signed thinking restored from the carrier was sent in the next request. Whether the API accepts it on this version was not checked.
- `npm run check` and `npm test` with the development dependencies on Pi 1.9.1.

Warm cache (`warm --paid`, no prior session) last ran on Pi 1.10.0 with Claude Code 2.1.354: three successful requests, one upstream request each, stable Pi prompt and tool hashes, and cache reads of 0%, 64.46% and 65.25%. Each request read everything the earlier ones had written; the rest was a system prompt update that arrived during the run (see [Append-only requests](transport-measurements.md#append-only-requests)). On Pi 1.9.1 with Claude Code 2.1.345, without such an update, the reads were 0%, 97.86% and 98.96%.

Claude Code 2.1.263, 2.1.281, 2.1.290, 2.1.296 and 2.1.299 accept `text_not_typed` but ignore it: with the marker set, `@path` was still read and `/cost` still answered locally. That is why the floor is 2.1.300.

A maintainer session on Opus 5.5 last ran on Pi 1.8.0 with Claude Code 2.1.335, as a temporary check: 28 consecutive tool-loop requests, whose replies carried signed thinking in 22 of their carriers, replayed in the later requests. Each request admitted one upstream request with none denied, `nativeContext` applied its steps with none skipped, and each request read everything the previous one had read and written. Whether Claude Code sent the replayed thinking was not captured.

Model discovery from the served picker last ran on Pi 1.6.1 with Claude Code 2.1.332, as a temporary check: `discoverModels` returned 14 picker rows without a model turn, and the catalog built from them included Claude Fable 5.2.

The remaining checks last ran on Pi 1.5.2 with Claude Code 2.1.322:

- Model discovery from the served picker, as a temporary check. The real CLI handshake with discovery's own arguments returned 14 picker rows, and stdout carried only `control_response`. Models built from those rows by discovery and the catalog were then called directly through `streamClaudeNative`, twice each, with a one-tool system message: Haiku 4.5 and Sonnet 5 both replied `OK` with status 200.
- Complete existing-session replay (`session --paid`): a session written by `openai-codex/gpt-6.1-sol` (18 assistant turns) continued on Haiku 5.5, with 17 replay acknowledgments.
- Thinking-level change (direct calls through `streamClaudeNative`, Haiku 5.5, one session at high, high, medium, with a 15K-token system prompt): two runs. In each, the third request read everything the second request had read and written, and `nativeContext` reported `turnEffortsPlaced`.
  - First run: 15,137 tokens read and 12 written; the replies had no thinking.
  - Second run, with replayed signed thinking: 15,233 tokens read and 402 written. Every reply carried signed thinking, and the third, at medium, was accepted with the first two turns' thinking replayed. It answered from both earlier results (346 + 427 = 773).

Replayed thinking was last checked on Claude Code 2.1.318, as a temporary check: signed thinking from an earlier turn was still sent and accepted; conversations started on 2.1.286 or earlier were not tested (see [Replayed thinking and the assistant model](transport-measurements.md#replayed-thinking-and-the-assistant-model)).

After the replacement `<docs>` section was updated for Pi 1.5.0, a navigation check ran on Claude Code 2.1.316 as temporary checks with `--tools read,bash`. Asked how a script calls a classifier and whether Pi can generate images, Haiku 5.5 opened `docs/docs.json`, then `codemode.md`, and answered correctly. Both requests were accepted as plan usage.

The replacement `<docs>` section depends on Anthropic's undocumented classification (see [Plan usage metering](usage.md#plan-usage-metering)). Repeat the fresh request after each Pi or Claude Code update, and after any change to Pi's default system prompt or to the replacement text.

Before v0.1.7 was released, both compiled-Pi fixes passed these checks on macOS arm64 with compiled Pi 1.2.0 / Bun 1.3.14 and Claude Code 2.1.281:

- The emitted MCP helper command completed initialization and tool listing, and denied native tool execution. The pre-fix command started Pi instead and failed in an empty offline configuration.
- The real CLI discovery flow returned seven picker models under Node 26.10.0 and compiled Pi. The pre-fix compiled runtime failed during server cleanup.
- The compiled Pi model picker completed live catalog refresh in a private configuration. A separate offline process listed 13 Claude Native entries, including aliases.
- Six paid calls to `claude-haiku-4-5-20251001` covered a fresh response and a four-turn conversation. The conversation remembered a marker, read a real file through Pi's `read` tool, recalled both values, and recalled them again after restarting Pi and resuming.
- Each model call in the four-turn conversation admitted one upstream request with none blocked. The conversation produced no unintended Pi sessions or stderr errors.

The paid conversation checks used both fixes together. The protocol, discovery, model-picker, and multi-turn conversation checks used temporary verification scripts, not permanent harness scenarios. They do not add repeatable tool-round-trip coverage to the repository. The short paid conversations reported no cache reads and do not verify warm-cache reuse. Separate long-session cache measurements are recorded in [transport-measurements.md](transport-measurements.md).

The two compiled-Pi fixes have not been verified locally on Linux. Earlier Linux lifecycle and cache measurements remain separate evidence; they do not cover these fixes.

## Scenarios

### Offline startup

```sh
npm run verify
```

Equivalent command:

```sh
python3 scripts/verify.py startup
```

The harness runs offline model listing through the installed Pi. It checks the process result and verifies that no Claude child starts. This is not an interactive editor-readiness benchmark.

### Fresh model request

```sh
python3 scripts/verify.py fresh --paid
```

The harness starts a real Pi session and requests a short greeting from Haiku 5.5. It requires a successful terminal response, nonempty visible text, and output usage. It does not require exact model wording. Pi can exit successfully after a model error.

### Complete existing-session replay

```sh
python3 scripts/verify.py session --paid --session /absolute/path/to/session.jsonl
```

The harness copies every session entry into a private temporary snapshot. Pi forks that snapshot and submits the verification prompt. It does not filter errors, replace tools, remove thinking, shorten history, or write to the original session. The user’s working directory, credential values, tools, and other extensions remain in effect. Configuration and credentials are copied privately, not written back.

This is the primary regression check for provider switching and accumulated session history. A fresh request passing does not establish that an existing session works.

### Same-process warm-cache measurement

Check RPC setup without model requests:

```sh
python3 scripts/verify.py warm --dry-run
```

After approving three paid model requests, run:

```sh
python3 scripts/verify.py warm --paid --session /absolute/path/to/session.jsonl
```

Omit `--session` to start without existing history. The scenario keeps one Pi RPC process alive for exactly three greeting prompts. It disables Pi auto-retry, auto-compaction, and idle cache warming. It snapshots an existing session once and retains the original tool declarations and other extensions.

A private benchmark extension blocks tool execution and allows at most one agent provider request per prompt and three in total. An unexpected provider call stops Pi with exit code `78` before the provider runs. This guard applies only to the benchmark, not normal provider behavior. Do not use extensions that independently make model calls outside Pi's agent request path.

Each turn must produce one successful assistant response and admit exactly one upstream request. The harness rejects unexpected tools, retries, compaction, changed Pi prompt/tool hashes, or mismatched native-child counts. Model-discovery children are counted separately because their initialize handshake does not make a model request.

The summary reports wall time, token usage, cache-read share, phase timings, replay counts, request bytes, connection reuse, and Pi prefix hashes. It does not save model response text or native request bodies. It reports reuse without asserting a universal percentage: cache size thresholds, lifetime, model, and actual prompt changes affect results. The hashes cover Pi inputs, not CLI-added context.

`--dry-run` initializes RPC, checks the model and guard, and sends no model prompts. A discovery child can still start. Dry-run success does not establish successful generation or warm-cache reuse. For this scenario, `--timeout` bounds each prompt; initialization commands have a maximum of 30 seconds, followed by bounded shutdown.

## Options and safety

- `--model provider/model` selects the model. The default is `claude-native/claude-haiku-5-5`.
- `--extension PATH` selects the extension. The default is this checkout’s entry point.
- `--timeout SECONDS` bounds the scenario. The default is 120 seconds.
- `--paid` explicitly approves real model requests. Without it, paid scenarios refuse to run.

Run from the same project directory as the original session. Existing tool permissions and extension behavior still apply. The verification prompt asks the model not to call tools, but the harness does not replace the user’s tools.

Private artifacts go to `/tmp/pi-claude-native-verify-*`. The harness removes copied configuration, credentials, input snapshots, and Pi-generated test sessions after the run. It retains summaries and bounded native error diagnostics. It does not save model responses, credentials, or successful native transcript records. Native errors can quote input fragments; inspect the diagnostics before sharing them.

The observer records real Claude process starts, replay acknowledgments, terminal result errors, and exits. It does not substitute native responses or alter the provider request. For the fresh and session scenarios, automatic Pi retries can consume additional allowance if enabled in the user's settings. The warm scenario explicitly disables them and installs its request-budget guard.

## Build checks and CI

```sh
npm run check
npm run build
npm test
```

The first two commands check types and compilation. `npm test` runs the offline regression suite on Node 22, including fixture tests for the request rewrites and relay failure handling, grouped by issue. End-to-end provider tests run each call through a fake `claude` child and an optional loopback upstream from `tests/support/native.ts`. Branch and pull request CI run all three checks. Paid runtime verification stays local because CI is not the user’s Pi installation and has no approved subscription credentials.

The permanent harness does not yet exercise an in-process `/reload`, forced subprocess stalls, cancellation, or an explicit tool round trip. Temporary checks described above do not extend the supported scenarios.


Separate temporary Linux supervisor checks verified forced write/read/exit stalls and cancellation using real subprocesses and process groups. A three-request installed-Pi check verified cache reuse after restarting Pi. These checks are recorded in [transport-measurements.md](transport-measurements.md#linux-lifecycle-and-cross-restart-verification); they are not additional scenarios in the supported harness.
