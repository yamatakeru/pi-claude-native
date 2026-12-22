# Architecture

One Pi model call spawns one request-scoped `claude` process and admits one upstream Messages request, plus at most one retry after an authentication error.

```mermaid
flowchart TD
    A["Pi calls streamSimple(model, transcript)"] --> B["Provider reads system prompt + tools from transcript messages"]
    B --> C["Provider writes private files: system.md, settings.json (CLAUDE_CODE_EXTRA_BODY), tools.json when tools are active"]
    C --> D["Provider starts admission relay on 127.0.0.1 with per-request token route"]
    D --> E["Provider spawns one request-scoped claude process (ANTHROPIC_BASE_URL points at relay, child env only)"]
    E --> F["Provider replays history on child stdin (shouldQuery: false, final frame queries)"]
    F --> G["CLI sends POST /v1/messages through relay"]
    G -->|first request| H["Relay forwards to api.anthropic.com, captures SSE"]
    G -->|later requests, except one retry after a 401 authentication error| I["Relay denies locally, no upstream contact"]
    E --> J["Provider converts child stdout stream-json to Pi events"]
    H --> K["Provider publishes tool calls only after upstream completes and child exits"]
    K --> L["Pi executes tools (inert MCP advertises them, never executes)"]
    L --> M["done with exact usage, or error"]
```

## Components

### Provider entry (`src/provider.ts`, `extensions/claude-native/index.ts`)

The extension registers a complete Pi provider with id `claude-native` and an initially empty catalog. Cache-only refresh restores verified snapshots from Pi’s model store without CLI probes or network work. Live refresh runs after editor startup and reports failures instead of returning pinned models.

Each published model declares the prompt cache lifetime the child writes, or none when caching is off, so Pi's cache warming plans refreshes against the real lifetime ([ADR 0003](adr/0003-prompt-cache-lifetime.md)).

`streamSimple` uses `src/lazy-stream.ts` to return a stream immediately. The wrapper loads `src/stream.ts` asynchronously and preserves the model, transcript, and request options. See [startup.md](startup.md).

### History replay (`src/replay.ts`)

Pi owns the transcript. Each call replays prior assistant, user, and tool-result frames in native `stream-json` form through a fresh child.

Replay follows the input contract in [ADR 0001](adr/0001-replay-input-contract.md): it accepts every history that pi-ai's Anthropic provider can send. Parts the native form cannot represent are adjusted without losing text, tool calls or results, and each adjustment is listed in the meta diagnostic (`replayAdjustments`).

Rules:

- Historical user frames carry `shouldQuery: false` and expect a zero-turn acknowledgment. Only the final frame may generate.
- Every user frame carries `text_not_typed: true`, Claude Code's marker for text not typed at its prompt. Without it, Claude Code reads the file named by `@/abs/path` or `@~/path` into the request, also in replayed frames, without a Pi tool call. A final frame starting with a built-in command such as `/cost` is answered locally with no upstream request, and an unknown command gets a reminder that it did not run. The marker leaves the upstream request otherwise unchanged. Claude Code honours it from 2.1.300, the floor of `QUALIFIED_CLI_RANGE` ([#115](https://github.com/yamatakeru/pi-claude-native/issues/115)).
- An assistant turn with nothing left to send is omitted (`turnOmitted`). Such turns come from failed and aborted responses, from edits, and from turns that held nothing but thinking that is left out. Whitespace-only text is never sent.
- A tool call without a result gets the result `No result provided`, marked as an error (`toolResultAdded`), or as text for a call replayed as text. Failed and aborted turns keep their text and tool calls, unlike in pi-ai, which drops them. It is added after the call's turn: before the next user message, before the next assistant turn, or at the end of the history.
- Tool-call IDs that Claude cannot accept are mapped to valid native IDs. Tool results use the same mapping. Stored Pi IDs remain unchanged.
- Thinking without a matching native carrier is left out (`thinkingOmitted`): another provider's, and that of an edited, failed or aborted turn. As text, Claude would read it as its own words ([ADR 0001](adr/0001-replay-input-contract.md), [#141](https://github.com/yamatakeru/pi-claude-native/issues/141)).
- After a compaction, the thinking of the kept turns is left out (`keptThinkingOmitted`, with the number of turns), also in a tool loop that is still open. It was signed for the messages the summary replaced. This applies to thinking from models with a prefix check, Claude 5.1 and later. The summary is recognized by the text the running Pi puts before it, and the kept turns are the messages right after it that are older than it ([ADR 0005](adr/0005-append-only-requests.md), [#140](https://github.com/yamatakeru/pi-claude-native/issues/140)).
- The first user message of each later day starts with a text block that states the day, from Pi's timestamps ([ADR 0005](adr/0005-append-only-requests.md), [#138](https://github.com/yamatakeru/pi-claude-native/issues/138)). `src/request-plan.ts` adds it before replay.
- A historical call to a tool outside the declared tools, in a turn without a matching carrier, is replayed as assistant text (`[Tool call: <name>, id <id>] <arguments>`; `toolCallAsText`), and its result as user text (`[Tool result: <name>, id <id>]` or `[Tool error: …]`). Calls to declared tools stay native.
- A tool result without an open call, for example one that arrives after a user message, is replayed as user text in the same form (`toolResultAsText`).
- In each user frame, native tool results come first, then added results, then content replayed as text, then user content, in history order. Images from an error tool result follow the turn's tool results, and a placeholder takes their place in the result (`errorImagesMoved`). An image without data becomes the text `[Image omitted: no data]` (`imageOmitted`).
- The history must not end in an assistant turn without tool calls: assistant prefill is unsupported. Replay also rejects tool calls with empty IDs and content types outside Pi's message types.
- Signed native thinking survives only inside a durable carrier (`pi-claude-native/native`) attached to the Pi assistant message. The carrier is restored only when the visible projection (text, thinking, tool calls) still matches. Any edit drops the native blocks. Session files persist the carrier, so resumed turns replay exactly. A restored frame keeps the carrier's `model`: the CLI drops thinking from an assistant message without one, as written by another model (see [transport-measurements.md](transport-measurements.md#replayed-thinking-and-the-assistant-model)).
- Models with verified mid-conversation tool-change support keep later system messages. The initial system message supplies the system prompt and initial tools. Later tool additions and removals are injected as native system content at their assistant boundaries, and historical calls to any tool declared earlier in the transcript remain replayable. Response validation still uses the active tools.

### Request assembly (`src/request-plan.ts`, `src/request.ts`)

`planRequest` decides what one call sends without touching files, processes, or the network: the system prompt, the request body, the native transcript plan, and the replay frames. `src/request.ts` builds the parts.

Before the request is built, every `docs` section in the transcript's system messages is replaced with Claude Native's prose version (`src/docs-section.ts`, see [Plan usage metering](usage.md#plan-usage-metering)), whichever provider was active when Pi recorded it. A later update that the replacement leaves unchanged is dropped, so switching providers adds no mid-conversation section update.

The system prompt and tool schemas travel through per-request private files with owner-only permissions. Later system messages in the transcript travel through the relay rewrite when the model supports mid-conversation tool changes:

- `system.md`: the system prompt.
- `settings.json`: carries `CLAUDE_CODE_EXTRA_BODY`.
- `tools.json`, `inert-mcp.mjs`: the inert MCP manifest and server source, only when Pi has active tools.

Files avoid OS argument and environment-string limits. Authentication and identity headers are never replaced. The relay preserves them.

When the model supports mid-conversation tool changes, the request body carries the initial tools and a deferred placeholder, and this list never changes. Later tools are defined by value in `tool_addition` blocks, including a tool redefined under the same name, and withdrawn by `tool_removal`. The relay adds the `inline-tools-2026-09-15` beta value to the admitted request and injects these native system messages before their assistant boundaries; a system message with no assistant message after it goes at the end of the request. The collapsed system message and current tool set are used instead when the model is unsupported, when the leading system message declares no tools (Anthropic rejects a tool list where every tool is deferred), or when the request sets `toolChoice: "none"`.

The child argv (`buildArgv`) runs the CLI with `--input-format stream-json`, `--output-format stream-json`, `--verbose`, `--include-partial-messages`, `--max-turns 1`, `--permission-mode dontAsk`, `--no-session-persistence`, `--strict-mcp-config`, `--disable-slash-commands`, and an empty `--setting-sources`. When the request body carries an effort level, the argv also passes it as `--effort`. `--max-turns 1` is accepted by the qualified CLI even though recent `--help` output hides it. The installed-Pi harness verifies the request path with the user’s real CLI.

The child environment (`buildChildEnv`) points `ANTHROPIC_BASE_URL` at the relay. It sets native isolation flags (`ENABLE_TOOL_SEARCH=false`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `CLAUDE_CODE_MAX_RETRIES=0`, `CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE=1`, `DISABLE_AUTO_COMPACT=1`, `DISABLE_COMPACT=1`, `CLAUDE_CODE_TOTAL_TOKENS_REMINDER=off`, `CLAUDE_CODE_DISABLE_ARTIFACT=1`). It removes an inherited `CLAUDE_CODE_EXTRA_BODY` and `CLAUDE_CODE_EFFORT_LEVEL`; on Windows the match ignores case, because the child reads environment names case-insensitively. The `PI_CLAUDE_NATIVE_ENTRYPOINT` override is read the same way. Sampling controls from Pi options (`temperature`, `top_p`) are dropped because subscription routes reject them.

### Admission relay (`src/admission.ts`)

The relay binds an ephemeral loopback port with a random per-request route (`/admit/<token>`). It forwards only the first upstream Messages request and rejects later native recovery or retry attempts locally with `PI_MODEL_ADMISSION_CONSUMED`. The one exception: after a 401 with error type `authentication_error`, such as a revoked OAuth token, Claude Code refreshes its login and retries, and the relay forwards that one retry and reports only its outcome. Other statuses, other 401 bodies, and a second 401 stay denied (#91). The relay changes HTTP transfer encoding. Request identity stays native. The transport may rewrite the request body for replay-stable native context and mid-conversation system messages, both described below, and add beta values to `anthropic-beta`; the payload otherwise stays native.

### Replay-stable native context (`src/native-context.ts`)

Every Pi model call replays history through a fresh child, and the CLI adds per-request context: its session-context reminder on the final user or tool-result frame, and today's date split out of its environment message into a trailing system message. Its message cache breakpoint lands on that context. None of it recurs in the next request, so the prefix cached there would never be read, and thinking written after it would fail Anthropic's prefix check when replayed.

Before forwarding, the relay's payload hook (`src/native-rewrite.ts`) parses the admitted body once, applies `stabilizeNativeRequest` and then, on supported models, the tool-change system messages, and serializes once. It restores one invariant: request N+1 starts with all of request N, cache markers aside ([ADR 0005](adr/0005-append-only-requests.md)). Pi-owned content is identified structurally, as the final frame `prepareHistory` built. The date line is the only CLI text matched by wording.

- Tool results: text the CLI appended to the queried tool results is removed, only when the ordered tool-use IDs anchor the whole frame. The CLI also trims surrounding whitespace from the newest tool result before appending, so Pi's original text is restored there too.
- Later user turns: plain text the CLI placed before the queried frame is dropped, only when the frame occurs exactly once. A continuous native session carries this context once; per-call replay would otherwise repeat it on every call and replay it nowhere.
- Opening request: the text is dropped there too when the CLI sends an environment message, since no later request has it. Without one, as on Haiku 4.5, the text holds the environment itself and is moved after the frame instead, so the opening turn is cached once.
- Trailing system message: the CLI ends every later request with one that holds today's date and, on Fable 5.1's tool-result steps, a per-step reminder after it. It is removed after its breakpoint has moved, only when it starts with the date line and holds nothing but text. The reminder's own wording is not matched, because Anthropic can change it remotely; dropping one is reported as `stepReminderDropped`. Any other trailing system message stays, and is reported as `trailing system message not recognized`.
- Date: the environment message ends with the day the conversation started, from the first message in Pi's history, on every request. The date line the CLI puts there on the opening request alone is removed. So the date never changes the prefix, within a day (#127) or at midnight ([#69](https://github.com/yamatakeru/pi-claude-native/issues/69)). Without a usable timestamp, the CLI's own date and trailing message stay.
- Message breakpoints after the replay-stable span move onto its last cacheable block.
- After a tool loop longer than the cache lookback (20 blocks), the block before the open turn's first thinking keeps a marker of its own. Once a later user message carries more than tool results, the API stops matching cache entries written after that thinking, so without this marker the next turn would read only system and tools. The marker is added only within the four-breakpoint limit; at the limit a CLI marker between it and the recurring breakpoint moves there instead.

Pi content, assistant blocks (including signed thinking), the top-level system prompt, and tools are never edited. Markers only move earlier, except the turn-start marker above, which adds at most one. A request that does not match exactly is forwarded as the CLI built it; this step never fails a call. The `nativeContext` field of the meta diagnostic lists the applied steps and skip reasons, never content. These are CLI-version-sensitive behaviours; see [transport-measurements.md](transport-measurements.md#replay-stable-native-context).

The relay reconstructs the upstream assistant message from the SSE stream (`SseCapture`) and records status, request id, the first relay failure, and an error body (capped at 64 KiB). It also reads Anthropic's undocumented `anthropic-thinking-prefix-mismatch` response header, keeping only its `kind`, `pattern` and `block` identifiers (`thinkingPrefixMismatch` in the meta diagnostic). The header is evidence of a mismatch; its absence does not prove that the thinking was kept. Requests to paths under its own `/v1/messages/` get a 404 like any other path, and are counted as `rejectedSubpaths` ([#133](https://github.com/yamatakeru/pi-claude-native/issues/133)); the path itself is not kept.

The failure record (`relayFailure` in the `pi-claude-native/meta` diagnostic, also summarized in the error text) holds the error name, the Node `code`, `syscall`, address, and port. For an `AggregateError`, such as a failed connection to every resolved address, it also holds each inner error's code and address (at most eight). It also records the phase: `request-body`, `connect` (no request bytes reached upstream), `request`, or `response`. It never contains request or response content. Messages are kept only for the relay's own fixed errors. Upstream targets must be HTTPS, except loopback HTTP endpoints. Request bodies are capped at 512 MiB.

Pi, not the relay or Claude Code, retries a failed call, and it decides from the error text alone, not from the diagnostic. So the error text of an unsent failure ends with `[upstream connect failed before the request was sent]`, which Pi's classifier treats as transient (#99). An unsent failure is a `connect`-phase failure whose codes are all transient (`ETIMEDOUT`, `ECONNREFUSED`, `ECONNRESET`, `EHOSTUNREACH`, `ENETUNREACH`, `EAI_AGAIN`, `ENOTFOUND`), including every address of an `AggregateError`, or the relay's own timeout. The retried call starts a new child, and nothing reached Anthropic, so it cannot generate output twice. TLS and certificate errors, unknown codes, and failures in later phases get no note. A failure after a 401 retry counts the same way, since the 401 generated nothing.

Failures after the request is sent get no mark, and Pi's classifier decides; it already retries a reply dropped after it began, for every provider ([ADR 0004](adr/0004-pi-owns-retries.md), #106). Pi retries the relay's own timeout and Claude Code's timeout because their text says `timed out` (#100). The relay's timeout fires only after the upstream socket has been idle for the whole request timeout, 180 seconds by default, while Anthropic sends pings throughout a stream, so the connection is almost certainly dead. From Pi 1.6.0, Pi also retries a reset or a dropped response, because the text names the socket code, such as `ECONNRESET`. Anthropic may already have been generating, so such a retry can use plan allowance twice. It cannot run a tool twice: tool calls are published only after a complete response, and Pi leaves the failed attempt out of the retried request. Claude Code's own retries stay off (`CLAUDE_CODE_MAX_RETRIES=0`, `CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE=1`, and the relay's admission), so each Pi attempt sends at most one request, plus the retry after a 401.

The relay's upstream agents give each resolved address 2 seconds to connect before Node tries the next one (`autoSelectFamilyAttemptTimeout`, #101). Node's default of 250 ms abandons the slower attempt instead of racing it. When IPv4 was slow to connect and IPv6 was unreachable, every connection then failed within about a second, as an `AggregateError` of `ETIMEDOUT` on the IPv4 address and `EHOSTUNREACH` on the IPv6 one. 2 seconds outlasts one lost SYN, which is resent after 1 second. If the first address is dead and a later one works, connecting takes up to 2 seconds longer, and only for a new connection, since connections are pooled. Pi's other providers keep Node's default.

### Tool-change injection boundaries

The relay inserts the mid-conversation system messages (`src/transcript.ts`) after the native-context steps, in the same hook. Insertion points count the assistant frames the CLI sends. A carried assistant frame that holds only empty text is not counted, because the CLI drops it. The plan also records the expected number of assistant frames; a request with a different number throws, and the relay answers 500 before contacting upstream rather than inserting at a shifted boundary.

### Per-turn effort (`src/turn-effort.ts`)

Within one session, Claude Code states the effort inside the conversation, at each turn where it changes, so a level change keeps the cached prefix. Replayed history reaches a fresh child without those levels, so the CLI states only the current level, on its environment message. The relay restores the CLI's own placement last in the same hook, after the native-context steps and the tool-change system messages, from the effort each replayed turn ran at: the `providerThinkingLevel` this provider recorded, or Pi's `thinkingLevel` mapped for the model. A request the CLI did not build that way is forwarded as built. The `nativeContext` field reports `turnEffortsPlaced` or the skip reason; this step never fails a call. [ADR 0002](adr/0002-per-turn-effort-placement.md) records the placement, the skip conditions, one intended difference from the CLI, and why this follows Claude Code instead of pi-ai's managed-effort design.

### Child supervision (`src/process.ts`)

Each Pi model call owns one child in its own process group. Abort and failure kill the full tree. This matters on Windows, where the npm `claude` shim is `cmd.exe` -> `node` and a plain `kill()` would orphan the node child that holds the request open. Stdout is consumed as newline-delimited JSON with an idle deadline that resets on every received line. Each stdin write and child-closure wait also has a deadline, using the request's `timeoutMs`. These are phase limits, not one total runtime limit. Timeout kills the process tree and preserves the first failure. Cancellation rejects pending reads, writes and the exit wait at once. Expired read waiters are removed by identity, and every completed operation clears its timer.

The caller receives the child final exit status after its output streams close. Executable tool calls still wait for that exit and the complete upstream response. Discovery cleanup attempts every resource release even if observing child closure fails.

#### Login refresh (`src/login-refresh.ts`)

Anthropic replaces the refresh token when Claude Code uses it. A Claude Code that ends before it has saved the new one leaves a spent token, and the user has to log in again ([#143](https://github.com/yamatakeru/pi-claude-native/issues/143)). A refresh runs before the first model request, or after a 401. While it runs, Claude Code holds `.oauth_refresh.lock` in its config directory and touches it every 5 seconds. The provider reads only the lock's modification time, never the login, and counts a lock touched in the last 15 seconds as a running refresh. Then:

- **The kill waits** until the lock is gone, for at most 35 seconds. Claude Code itself gives up after 30. The caller gets the cancellation or error at once. `SIGTERM` is no way out: Claude Code exits about 2 seconds after it, refresh or not.
- **The relay and the request files stay** until the child is gone. Claude Code exits when it cannot read its request files, and it sends its request right after the refresh. The relay denies that request; a released port could belong to another program by then.
- **The idle deadline starts again** when it ends during a refresh. Discovery waits for the refresh, and the deadline rests until that wait is over.
- **Discovery closes stdin only after the refresh**, because Claude Code exits about 2 seconds after the end of its input.

Another Claude Code that shares the config directory can hold the lock too. The child then lives a little longer than it needs to.

Not covered: a token request that Anthropic accepts but never answers, a computer that sleeps or loses power during the refresh, and a Pi that exits while it waits. In the last case the child goes on alone and can still save the login. Claude Code removes a lock that a killed process left behind by itself, so the provider never touches it.

### Native working directory (`src/child-cwd.ts`)

Native model-request children share an empty, persistent directory. Its path remains stable across Pi processes, avoiding a changing native working-directory prefix after restart. Request files, credentials, and transcripts are not stored there.

- Linux: `${XDG_CACHE_HOME:-~/.cache}/pi-claude-native/child`.
- macOS: `~/Library/Caches/pi-claude-native/child`.
- Windows: `%LOCALAPPDATA%/pi-claude-native/child`, with the user's local app-data directory as the fallback.

On POSIX, the provider verifies that its cache root and child directory belong to the current effective user and have mode `0700`. It rejects symlinks and nonempty child directories instead of reading unexpected project instructions or deleting files. Windows uses the access controls inherited from the user's cache parent. Relative cache-directory settings fail with the setting name and a remedy.

The first request after this directory change can miss a previously cached native prefix. A stable path removes this source of cache invalidation; legitimate Pi prompt and tool changes still affect reuse. Linux verification resumed the same session in a new Pi process and measured 99.84% cache-read share with stable Pi prompt and tool hashes. See [transport-measurements.md](transport-measurements.md#linux-lifecycle-and-cross-restart-verification).

### Stream conversion (`src/stream.ts`, `src/native-output.ts`, `src/completion.ts`)

The provider converts child stdout `stream-json` to Pi events. `src/stream.ts` runs the call from setup to cleanup. `src/native-output.ts` publishes text and thinking as the child prints them. `src/completion.ts` is the completion gate: it chooses the response, from the relay capture or the child's stdout, maps failures to typed errors, and then publishes the rest of the message and its tool calls. Native result errors are preserved even when stderr is empty. Prompt-length errors report the selected route and configured context window. Native tool calls are published only after the first upstream response is complete and the child has exited. A tool call whose streamed arguments are not valid JSON when the response stops at `max_tokens` or `model_context_window_exceeded` is dropped, never run with guessed arguments. The turn ends as `length` when the reply already has text or another call; otherwise the error names the tool that was cut off. Pi compacts the conversation and retries once after a `length` reply below the model's output limit, and after an error it recognizes as a context overflow, when auto-compaction is on. The error for a full context window therefore carries the stop reason's name, which Pi looks for ([#132](https://github.com/yamatakeru/pi-claude-native/issues/132)). Anthropic does not validate streamed tool input, so a cut-off reply can end inside one. A raw control character, such as a tab, inside an argument string is accepted, as Python's `json.loads(strict=False)` accepts it: the capture parses the input again with those characters escaped ([#116](https://github.com/yamatakeru/pi-claude-native/issues/116)). Usage and stop reason come from the authoritative native usage. Incomplete native or upstream responses produce `incomplete` or `upstream` errors.

The provider reads `rate_limit_event.rate_limit_info`. If the authoritative response reports usage-credit overage and `PI_CLAUDE_NATIVE_ALLOW_USAGE_CREDITS` is not enabled, the turn fails with a non-retryable `billing` error after usage is captured. Completed and failed turns carry a `pi-claude-native/rate-limit` diagnostic. Upstream usage-credit rejection text maps to the same error.

### Inert MCP (`src/inert-mcp.ts`)

The MCP server name in the native child is `pi`. Tool names are `mcp__pi__<name>`. The server advertises Pi tools so the CLI can call them. It never executes them. The model sometimes drops the server segment and calls `mcp__<name>` or the bare `<name>`. Such a call is accepted when it names an active Pi tool, since Claude Code declares no tools of its own here, and the stored response names it `mcp__pi__<name>`, so the next request replays it under the declared name ([#118](https://github.com/yamatakeru/pi-claude-native/issues/118)). Pi alone executes tools. A request with no active Pi tools, such as a compaction summary or `toolChoice: "none"`, mounts no server; the native request is unchanged, even with replayed `mcp__pi__` calls (#93).

The helper uses `process.execPath`. Under Bun, its MCP configuration sets `BUN_BE_BUN=1` only for that helper, so a compiled Pi executable runs the JavaScript rather than starting another agent. Node launches remain unchanged.

### Catalog discovery (`src/discovery.ts`, `src/web-catalog.ts`)

Discovery runs the Claude Code `initialize` handshake through an asynchronous supervised child. It never calls synchronous authentication or version probes.

Claude Code serves the account's own picker only first-party and only with its nonessential traffic and feature flags on. Behind another `ANTHROPIC_BASE_URL` it logs `[servedCatalog] off (not_first_party)`, and with either switch off it answers a generic list of each family's current model. The served picker also lists older models the account still runs and models gated per account. The handshake therefore talks to Anthropic directly, and its child does not set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` or `DISABLE_TELEMETRY`. A value the user exports is kept. The child sets `DISABLE_ERROR_REPORTING=1` and `DISABLE_AUTOUPDATER=1`. Only the first-party handshake differs: model calls, `auth status`, and request-time probes keep nonessential traffic off.

Discovery never starts a model turn. It writes only `initialize` and then closes stdin, so there is no user turn, and an `assistant`, `stream_event`, or `result` record on stdout fails discovery. That check finds model turns, not every request Claude Code makes: on 2.1.322 the handshake's own traffic is its catalog, feature-flag, telemetry, and MCP-directory requests, and none of them is a Messages request.

When the environment points Claude Code at another backend (`ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`) or at the test upstream, the served picker is out of reach anyway. The handshake then keeps nonessential traffic off, drops the backend switches, which would take Claude Code to its own cloud client, and points `ANTHROPIC_BASE_URL` at a loopback guard. The guard denies all HTTP requests and detects attempted Messages requests.

Cleanup closes the guard's connections, then closes the server only if it is still listening. Bun can stop the server when closing connections; Node leaves it listening. Other cleanup failures remain errors.

Public Anthropic Markdown documents supply current model IDs, model pages, prices, and effort levels. Model pages must confirm the canonical Claude API ID, input modalities, context window, output limit, and thinking capability. The account picker supplies resolved aliases and effort constraints. Current public models can appear even before the CLI picker includes them; their labels state that account availability is unverified.

Missing required metadata excludes only the affected model with a warning. The thinking levels come from the picker. For a model whose levels it does not state, they come from Anthropic's effort page, and `xhigh` and `max` are on only when that page names the model. Wording such as "most models" confirms nothing for a single model: the model stays in the list without the two levels, and a warning says so ([#131](https://github.com/yamatakeru/pi-claude-native/issues/131)). Mid-conversation tool changes are optional too: when the mid-conversation page loads but no longer confirms them, they are off on every model, under a separate warning, and the catalog is kept. When the page does not load, each model keeps its last confirmed answer, so a slow fetch does not change the request shape of a running conversation, and the next refresh tries again. A stored catalog without any such model is refreshed at the next opportunity instead of after 15 minutes ([#128](https://github.com/yamatakeru/pi-claude-native/issues/128)). Pi keeps the model object a session started with, so the provider adds a newly confirmed capability on each call. A session that started with the capability keeps it until the model is selected again, even if a refresh withdraws it, because turning it off would change `system` and `tools` in a running conversation. Shared-source failures reject refresh and remove the snapshot. The deadlines are listed in [startup.md](startup.md#catalog-initialization). Pi owns persistence and generation-checked publication.

### Request-time probes (`src/setup.ts`)

CLI resolution and version qualification run only when a model call needs them. They are not part of catalog discovery or editor startup.

## Guarantees

- The provider never executes native tools.
- The provider never manages login or reads credentials.
- The provider never falls back to another billing route.
- A turn that Claude Code reports as charged to usage credits stops later turns unless the user explicitly allows usage credits.
- Missing CLI and logged-out CLI fail with actionable errors. See [troubleshooting.md](troubleshooting.md).

## Model routing

The catalog has no hand-written model inventory, aliases, limits, or price table. Its sources are:

- Claude Code’s account picker for resolved aliases and account-visible models.
- [Anthropic’s model overview](https://platform.claude.com/docs/en/about-claude/models/overview) and linked model pages for canonical routes and capabilities.
- [Anthropic’s pricing documentation](https://platform.claude.com/docs/en/about-claude/pricing) for token prices and request-wide tiers.
- [Anthropic’s effort documentation](https://platform.claude.com/docs/en/build-with-claude/effort) for web-only model effort levels.
- [Anthropic’s mid-conversation documentation](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages) for the models that accept mid-conversation tool additions and removals.

No imported model table sets a capability. `supportsNativeToolChanges` reads the flag the catalog writes on the model; a model that Anthropic does not list, or that no loaded page has confirmed, keeps the collapsed request shape. The model IDs come from the page's front matter, the only place that lists API IDs; its text must also say that tool changes are offered on the same models.

Verified context windows control native `[1m]` selection. Claude Code owns thinking mode; the request body sends only an effort level that the catalog supports. The CLI also puts a per-turn effort statement on the environment message after the first user message (`per-turn-control` beta) at its own session level, and that statement overrides the request-level `output_config.effort`. The provider therefore passes the same level as `--effort` and drops an inherited `CLAUDE_CODE_EFFORT_LEVEL`, which the CLI would read ahead of the flag. Without a Pi reasoning level, neither is sent and the CLI default applies. For earlier turns' levels, see [Per-turn effort](#per-turn-effort-srcturn-effortts). Levels that map to the same effort, such as `minimal` and `low`, send the same request. Missing metadata is never replaced with a guessed limit or a zero price.

`QUALIFIED_CLI_RANGE` in `src/models.ts` still controls transport qualification. Run the installed-Pi harness with fresh and complete-session scenarios before widening it.

## Tool transport

Pi owns tool execution. The native child advertises Pi tools through the inert MCP server and never executes them. The authority is `src/request.ts` (`buildRequestBody`, `normalizeInputSchema`). The stable rules:

- Only `tool_choice` `auto` and `none` are supported.
- Constrained decoding is not enforced. Grammar and best-effort (`strict: "prefer"`) annotations fall back to normal JSON-schema tool calling. Required strict (`strict: "require"`) stays rejected. Malformed native tool input still fails downstream.
- Native tool calls reach Pi only after the upstream response is complete and the child has exited.
- On models with verified mid-conversation tool-change support, historical calls to tools declared earlier in the transcript are replayed natively, including tools no longer active. Pi never executes a tool outside the active tools.
