# Changelog

Pi shows the entries newer than the last version it saw on the first fresh launch after an update. The [release notes](https://github.com/yamatakeru/pi-claude-native/releases) start from the same text and add details and how to pin a release.

## [0.10.4] - 2026-12-22

Verified with Pi 1.11.0 and Claude Code 2.1.355.

### Fixed

- Claude Opus 4.6 is in the model list again, with the thinking levels that Claude Code reports for it: `low`, `medium`, `high` and `max`. A new wording on Anthropic's page had hidden it ([#131](https://github.com/yamatakeru/pi-claude-native/issues/131), [#151](https://github.com/yamatakeru/pi-claude-native/pull/151)).
- When neither Claude Code nor Anthropic's page confirms `xhigh` and `max` for a model, a warning now says that they are off. Before, they disappeared without a word. Models whose levels Claude Code reports are not affected ([#131](https://github.com/yamatakeru/pi-claude-native/issues/131), [#151](https://github.com/yamatakeru/pi-claude-native/pull/151)).

## [0.10.3] - 2026-12-22

Verified with Pi 1.11.0 and Claude Code 2.1.355.

### Fixed

- Cancelling a turn no longer risks your Claude login. If Claude Code was refreshing the login at that moment, it was stopped before it had saved the new one, and you had to log in again. It now finishes first, in the background, for at most 35 seconds. The cancelled turn still ends at once ([#143](https://github.com/yamatakeru/pi-claude-native/issues/143), [#149](https://github.com/yamatakeru/pi-claude-native/pull/149)).
- Loading the model list no longer risks the login either when Anthropic takes several seconds to refresh it. The list also waits for the refresh now, instead of coming up empty ([#143](https://github.com/yamatakeru/pi-claude-native/issues/143), [#149](https://github.com/yamatakeru/pi-claude-native/pull/149)).
- A reply that fills the context window keeps its text and ends as truncated, instead of failing with `Unhandled stop reason`. A tool call that was cut off there is never run. With auto-compaction on, Pi compacts the conversation and tries once more ([#132](https://github.com/yamatakeru/pi-claude-native/issues/132), [#149](https://github.com/yamatakeru/pi-claude-native/pull/149)).

## [0.10.2] - 2026-12-22

Verified with Pi 1.10.0 and Claude Code 2.1.354. Start new conversations after this update, or run `/compact` in the ones you want to continue. Conversations from earlier versions are not kept compatible: they can miss the prompt cache once and lose Claude's earlier thinking.

### Fixed

- After Pi compacts a conversation, Claude Native no longer sends the thinking that Claude wrote before it. That thinking is no longer valid, and Anthropic documents an error for it on newer models such as Opus 5.6. Thinking written after the compaction is kept ([#140](https://github.com/yamatakeru/pi-claude-native/issues/140), [#146](https://github.com/yamatakeru/pi-claude-native/pull/146)).
- Compaction and branch summaries no longer write their prompt to the 1-hour cache, which nothing read. At API prices such a write costs twice the input ([#142](https://github.com/yamatakeru/pi-claude-native/issues/142), [#146](https://github.com/yamatakeru/pi-claude-native/pull/146)).

### Changed

- Claude is told when the day changes: your first message of a new day carries the date. During a long run of tool calls past midnight, it learns the date from your next message ([#138](https://github.com/yamatakeru/pi-claude-native/issues/138), [#146](https://github.com/yamatakeru/pi-claude-native/pull/146)).
- Thinking from another provider's model, or from a reply that you edited or that failed, is no longer sent to Claude as text. Claude read it as something it had said, which Anthropic lists as a possible cause of refusals. After a switch from another provider, Claude no longer sees that model's thinking; replies and tool calls are still sent ([#141](https://github.com/yamatakeru/pi-claude-native/issues/141), [#146](https://github.com/yamatakeru/pi-claude-native/pull/146)).

## [0.10.1] - 2026-12-22

Verified with Pi 1.10.0 and Claude Code 2.1.354. This release fixes a regression in 0.10.0 that could make Claude lose its earlier thinking. A conversation that is already running misses the prompt cache and loses its earlier thinking once more after the update, or twice if the model list refreshes while it is open.

### Fixed

- Claude's earlier thinking stays valid from one request to the next. 0.10.0 changed the end of the previous request every time, and newer models such as Opus 5.6, Sonnet 5.6 and Fable 5.2 reject or drop thinking when anything before it changed ([#127](https://github.com/yamatakeru/pi-claude-native/issues/127), [#137](https://github.com/yamatakeru/pi-claude-native/pull/137)).
- Adding or removing a tool, or an MCP server that finishes connecting, no longer rewrites the start of the conversation on models that support such changes. Anthropic had reworded the page Claude Native reads this from, so it was off for every model. It comes back with the model list refresh when Pi starts, also for the open session ([#128](https://github.com/yamatakeru/pi-claude-native/issues/128), [#137](https://github.com/yamatakeru/pi-claude-native/pull/137)).

### Changed

- Claude is told the day the conversation started, not today's date. In a conversation that runs past midnight, it has to check the date itself, for example with `date` ([#127](https://github.com/yamatakeru/pi-claude-native/issues/127), [#138](https://github.com/yamatakeru/pi-claude-native/issues/138)).
- On most models, Claude no longer sees the context Claude Code adds to a single request, such as your account's email address. On Fable 5.1 this includes a reminder to request independent items together, so it may make fewer parallel tool calls ([#137](https://github.com/yamatakeru/pi-claude-native/pull/137)).
- The `pi-claude-native/meta` diagnostic shows when Anthropic reports that earlier thinking no longer matches the conversation (`thinkingPrefixMismatch`), and counts requests to paths the relay does not forward (`rejectedSubpaths`) ([#129](https://github.com/yamatakeru/pi-claude-native/issues/129), [#137](https://github.com/yamatakeru/pi-claude-native/pull/137)).

## [0.10.0] - 2026-12-12

Verified with Pi 1.9.1 and Claude Code 2.1.346. Claude Native now needs Claude Code 2.1.300 or later. Each conversation reads less from the prompt cache once, on its first request after the update.

### Changed

- Claude Code 2.1.300 or later is required. Older versions fail with `Unsupported claude version`; update with `claude update`. 2.1.300 is the first version that honours the marker in the next item ([#115](https://github.com/yamatakeru/pi-claude-native/issues/115), [#121](https://github.com/yamatakeru/pi-claude-native/pull/121)).

### Fixed

- Claude Code no longer treats your messages as typed at its own prompt. Before, `@/path/to/file` in a message made Claude Code read that file into the request without a Pi tool call or approval, on every later turn too, and a message starting with `/cost` or `/help` failed with `Incomplete native response` ([#115](https://github.com/yamatakeru/pi-claude-native/issues/115), [#121](https://github.com/yamatakeru/pi-claude-native/pull/121)).
- A tool call whose argument holds a raw tab or newline is accepted. Before, the turn failed with `Incomplete upstream response … relay failure Error during response` ([#116](https://github.com/yamatakeru/pi-claude-native/issues/116), [#122](https://github.com/yamatakeru/pi-claude-native/pull/122)).
- A conversation that continues past midnight keeps its prompt cache. Before, the first request after the date changed wrote the whole conversation to the cache again. The fix changes the cached start of each conversation once, so its first request after this update does the same ([#69](https://github.com/yamatakeru/pi-claude-native/issues/69), [#123](https://github.com/yamatakeru/pi-claude-native/pull/123)).
- A tool call named `mcp__read` or `read` instead of `mcp__pi__read` runs the tool. Before, the turn failed with `Native returned a tool outside the active tools` ([#118](https://github.com/yamatakeru/pi-claude-native/issues/118), [#124](https://github.com/yamatakeru/pi-claude-native/pull/124)).

## [0.9.5] - 2026-12-03

Verified with Pi 1.8.0 and Claude Code 2.1.335.

### Changed

- From 2.1.334, when Anthropic answers with an unexplained 400 or 422 error, Claude Code resends the request, then resends it again without earlier thinking. Claude Native already blocked these resends before they reached Anthropic, so they never used your plan and the error you see is unchanged. Claude Native now turns this off in Claude Code, as it does for Claude Code's other retries ([#112](https://github.com/yamatakeru/pi-claude-native/pull/112)).

## [0.9.4] - 2026-11-21

On Pi 1.6.0, a connection that breaks after the request was sent is now retried. This release documents why and how to turn it off.

### Changed

- Pi 1.6.0 retries Claude Native's errors that name a socket code, such as `ECONNRESET` or `ETIMEDOUT`, including a connection that broke after the request was sent. 0.9.3 said such a connection is not retried; on Pi 1.6.0 it is, the same as with Pi's own Anthropic provider. Claude Native now leaves this decision to Pi instead of wording errors to avoid it. A retry never runs a tool twice. If Anthropic had already started on the broken request, the retry can use your plan twice. To avoid such retries, set `retry.enabled` to `false` in Pi's settings. The decision and the measurements are in [ADR 0004](docs/adr/0004-pi-owns-retries.md) ([#106](https://github.com/yamatakeru/pi-claude-native/issues/106), [#107](https://github.com/yamatakeru/pi-claude-native/pull/107), [#108](https://github.com/yamatakeru/pi-claude-native/pull/108)).

## [0.9.3] - 2026-11-20

Calls on a poor network connection now recover on their own instead of failing.

### Fixed

- The relay gives each address of `api.anthropic.com` 2 seconds to connect, instead of Node's 250 ms. When IPv4 connected slowly and IPv6 was unreachable, calls failed within a second with `AggregateError ETIMEDOUT during connect` ([#101](https://github.com/yamatakeru/pi-claude-native/issues/101), [#104](https://github.com/yamatakeru/pi-claude-native/pull/104)).
- Pi's auto-retry now retries a connection that failed before the request was sent. Its error ends with `[upstream connect failed before the request was sent]`. A connection that breaks after the request was sent is still not retried, because Anthropic may already be generating and a retry could use your plan twice. A timeout is the exception, because a silent connection is already dead. Error responses from Anthropic, such as overloaded or server errors, are retried as before ([#99](https://github.com/yamatakeru/pi-claude-native/issues/99), [#100](https://github.com/yamatakeru/pi-claude-native/issues/100), [#102](https://github.com/yamatakeru/pi-claude-native/pull/102), [#104](https://github.com/yamatakeru/pi-claude-native/pull/104)).

## [0.9.2] - 2026-11-13

Pi's cache warming now follows the 1-hour prompt cache Claude Code writes, a revoked access token recovers without starting Claude Code by hand, and error messages say what to do next.

### Changed

- Refusal errors show the reason and category Anthropic gives, and the request id. Logged-out errors name the `claude` command and config directory Pi used. A rejection for third-party use points to the `PI_CLAUDE_NATIVE_ENTRYPOINT` fallback in [troubleshooting](docs/troubleshooting.md) ([#92](https://github.com/yamatakeru/pi-claude-native/issues/92), [#95](https://github.com/yamatakeru/pi-claude-native/pull/95)).
- A request without tools, such as a compaction summary, no longer starts the inert MCP helper, so it finishes about 0.1 s sooner. The request sent to Anthropic is unchanged ([#93](https://github.com/yamatakeru/pi-claude-native/issues/93), [#97](https://github.com/yamatakeru/pi-claude-native/pull/97)).
- The README lists a known upstream issue: text Claude writes before a tool call often arrives as thinking that paraphrases it, so Pi shows it as thinking ([#90](https://github.com/yamatakeru/pi-claude-native/issues/90), [#95](https://github.com/yamatakeru/pi-claude-native/pull/95)).

### Fixed

- Models declare the prompt cache lifetime Claude Code actually writes, 1 hour by default. Pi assumed 5 minutes and scheduled a cache refresh 4.5 minutes after each request. A refresh could also fail, because a one-token reply that ended in thinking was reported as an error; it now ends as `length`. The design is recorded in [ADR 0003](docs/adr/0003-prompt-cache-lifetime.md) ([#89](https://github.com/yamatakeru/pi-claude-native/issues/89), [#94](https://github.com/yamatakeru/pi-claude-native/pull/94)).
- After a 401 `authentication_error`, such as a revoked access token, Claude Code refreshes its login and sends the request again. That one retry is now let through instead of every turn failing until Claude Code is started interactively ([#91](https://github.com/yamatakeru/pi-claude-native/issues/91), [#96](https://github.com/yamatakeru/pi-claude-native/pull/96)).

## [0.9.1] - 2026-11-12

Claude Native is now published on npm as `pi-claude-native` and can be installed with `pi install npm:pi-claude-native`. Nothing else changed.

### Changed

- To move a Git installation to npm, run `pi remove git:github.com/yamatakeru/pi-claude-native`, then `pi install npm:pi-claude-native`. Installing from both loads the extension twice.

## [0.9.0] - 2026-11-12

Checked with Pi 1.5.2 and Claude Code 2.1.322. `/model` lists the models your account can use, and changing the thinking level during a session keeps the prompt cache.

### Changed

- The model list comes from the picker Claude Code serves your account, so `/model` also shows the older models the account still runs and the `fable` alias. To get that picker, discovery talks to Anthropic directly with Claude Code's nonessential traffic and feature flags left on; error reports and self-updates stay off, and a value you export is kept. Discovery never starts a model turn. Behind `ANTHROPIC_BASE_URL` or another backend it keeps the generic list ([#57](https://github.com/yamatakeru/pi-claude-native/issues/57), [#84](https://github.com/yamatakeru/pi-claude-native/pull/84)).
- The `pi-claude-native/meta` diagnostic keeps the upstream HTTP status as `upstreamStatus`, so a saved session shows whether a failed turn was, for example, a 429 or a 400 ([#64](https://github.com/yamatakeru/pi-claude-native/issues/64), [#83](https://github.com/yamatakeru/pi-claude-native/pull/83)).

### Fixed

- Changing the thinking level during a session no longer makes the next request miss the whole prompt cache, on models where Claude Code states the effort per turn. Each earlier turn's level is stated where Claude Code places it in its own sessions, and `nativeContext` reports `turnEffortsPlaced`. The design is recorded in [ADR 0002](docs/adr/0002-per-turn-effort-placement.md) ([#5](https://github.com/yamatakeru/pi-claude-native/issues/5), [#85](https://github.com/yamatakeru/pi-claude-native/pull/85)).
- On Windows, `PI_CLAUDE_NATIVE_ENTRYPOINT` is read under any letter case instead of being ignored ([#29](https://github.com/yamatakeru/pi-claude-native/issues/29), [#83](https://github.com/yamatakeru/pi-claude-native/pull/83)).

## [0.8.0] - 2026-11-11

Checked with Pi 1.5.2 and Claude Code 2.1.322 (a fresh request, and a session written by another provider continued on Claude Native). Replay now accepts every history that Pi's own Anthropic provider can send. Switching models during a session, extensions that edit the history, and side requests such as an advisor no longer fail replay.

### Changed

- Parts of a history that Claude cannot take natively are adjusted without losing content, and each adjustment is listed under `replayAdjustments` in the `pi-claude-native/meta` diagnostic. The rule is recorded in [ADR 0001](docs/adr/0001-replay-input-contract.md) ([#76](https://github.com/yamatakeru/pi-claude-native/issues/76), [#78](https://github.com/yamatakeru/pi-claude-native/pull/78)).

### Fixed

- A request that declares fewer tools than the history used no longer fails with "Tool call outside the current inventory". This covers a tool-less side request, a session that started on another provider, and a removed tool on a model without mid-conversation tool changes. Those calls and their results are replayed as text ([#72](https://github.com/yamatakeru/pi-claude-native/issues/72), [#73](https://github.com/yamatakeru/pi-claude-native/pull/73)).
- An assistant turn with nothing left to send is omitted instead of failing with "Empty assistant message cannot be replayed". For example, an advisor called with no text before it leaves such a turn ([#74](https://github.com/yamatakeru/pi-claude-native/issues/74), [#78](https://github.com/yamatakeru/pi-claude-native/pull/78)).
- A tool call left without a result, as after a failed or interrupted turn, gets the result `No result provided` instead of making the request invalid. A result that arrives after a user message is kept as text ([#75](https://github.com/yamatakeru/pi-claude-native/issues/75), [#78](https://github.com/yamatakeru/pi-claude-native/pull/78)).
- Pi's docs section is replaced in every request, including sessions that started on another provider and side requests made while another model is active ([#28](https://github.com/yamatakeru/pi-claude-native/issues/28), [#77](https://github.com/yamatakeru/pi-claude-native/pull/77)).

## [0.7.1] - 2026-11-10

### Fixed

- On Fable 5.1, switching between a tool-result step and a new user turn no longer writes the whole conversation to the prompt cache again. On tool-result steps Claude Code sends a batching reminder after the date line, and the date was then left out of the start of the conversation. The same applies on any model where Anthropic turns that reminder on ([#41](https://github.com/yamatakeru/pi-claude-native/issues/41), [#70](https://github.com/yamatakeru/pi-claude-native/pull/70)).

## [0.7.0] - 2026-11-06

Checked with Pi 1.5.0 and Claude Code 2.1.318 (startup, a fresh request, warm cache and replayed thinking). An `ANTHROPIC_API_KEY` set for Pi's own Anthropic provider no longer blocks Claude Native, and on models that support them, mid-conversation tool changes work again and keep the cache when a tool is redefined.

### Changed

- API credentials in Pi's environment (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_FOUNDRY_API_KEY`) are left out of Claude Code instead of refusing every turn, so Claude Code always signs in with your subscription ([#55](https://github.com/yamatakeru/pi-claude-native/issues/55), [#65](https://github.com/yamatakeru/pi-claude-native/pull/65)). Backend overrides such as `ANTHROPIC_BASE_URL` are still refused.
- On models that support mid-conversation tool changes, a tool redefined under the same name no longer makes the next request miss the whole cache. Later tools are now sent by value, as Pi's own Anthropic provider does ([#56](https://github.com/yamatakeru/pi-claude-native/issues/56), [#66](https://github.com/yamatakeru/pi-claude-native/pull/66)).

### Fixed

- Mid-conversation tool changes were turned off, with a warning on every catalog refresh, after Anthropic reworded the page that lists the supported models ([#51](https://github.com/yamatakeru/pi-claude-native/issues/51), [#59](https://github.com/yamatakeru/pi-claude-native/pull/59)).
- A reply cut off at the output limit inside a tool call no longer fails with a JSON error. The turn ends as `length` when the reply already has text or another call; otherwise the error names the tool that was cut off ([#52](https://github.com/yamatakeru/pi-claude-native/issues/52), [#60](https://github.com/yamatakeru/pi-claude-native/pull/60)).
- When a failed upstream request makes Claude Code end without a result, for example at a usage limit, the error shows Anthropic's reason instead of "Expected exactly one native result" ([#54](https://github.com/yamatakeru/pi-claude-native/issues/54), [#62](https://github.com/yamatakeru/pi-claude-native/pull/62)).

## [0.6.0] - 2026-11-02

Verified with Pi 1.5.0 and Claude Code 2.1.316. Sessions saved by pi-claude-directsdk no longer replay their signed thinking.

### Changed

- The prose that replaces Pi's `<docs>` section again says that the codemode guide covers classifiers and image models, and that Pi's docs are needed only for questions about Pi itself. Both were in Pi's section but had been dropped ([#47](https://github.com/yamatakeru/pi-claude-native/pull/47)).
- Pi shows this changelog on the first fresh launch after an update ([#48](https://github.com/yamatakeru/pi-claude-native/pull/48)).

### Removed

- Signed thinking saved by pi-claude-directsdk (carrier type `pi-claude-directsdk/native`) is no longer restored, as announced in 0.4.0. Such sessions still continue: their earlier turns replay as the visible text and tool calls, without the thinking.

## [0.5.0] - 2026-11-01

Replayed thinking now reaches the model, and the cache keeps the conversation after long thinking loops.

### Changed

- Signed thinking from earlier turns is sent again ([#42](https://github.com/yamatakeru/pi-claude-native/issues/42), [#43](https://github.com/yamatakeru/pi-claude-native/pull/43)). Through v0.4.0 the extension restored it from the session but Claude Code dropped it before the request, so in a tool loop the model did not see its earlier reasoning.
- After a tool loop longer than the cache lookback, the next user turn reads the conversation before the loop from the cache instead of only the system prompt and tools ([#10](https://github.com/yamatakeru/pi-claude-native/issues/10), [#44](https://github.com/yamatakeru/pi-claude-native/pull/44)).

### What to expect

Requests in tool loops now carry the earlier thinking, so their input grows by those tokens. After the first write they are mostly read from the cache. The net effect on subscription usage has not been measured.

## [0.4.0] - 2026-11-01

First release under the name pi-claude-native. It continues pi-claude-directsdk v0.3.1 with the direct `claude -p` transport.

### Moving from pi-claude-directsdk

- Remove the old package (`pi remove npm:pi-claude-directsdk` or `pi remove git:github.com/yamatakeru/pi-claude-directsdk`), then run `pi install git:github.com/yamatakeru/pi-claude-native`.
- The provider id is now `claude-native`. Select the model again in `/model` when you resume an older session.
- Environment variables are now `PI_CLAUDE_NATIVE_*`. The old `CLAUDE_DIRECTSDK_*` and `PI_DIRECTSDK_*` names are not read.
- Signed thinking saved by the old extension still replays for now. A later version removes this.

### Changed since pi-claude-directsdk v0.3.1

- Cache reuse across calls ([#1](https://github.com/yamatakeru/pi-claude-native/issues/1), [#13](https://github.com/yamatakeru/pi-claude-native/pull/13)).
- Pi's thinking level passed to Claude Code as `--effort` ([#2](https://github.com/yamatakeru/pi-claude-native/issues/2)).
- Clearer relay failures ([#4](https://github.com/yamatakeru/pi-claude-native/issues/4), [#7](https://github.com/yamatakeru/pi-claude-native/issues/7)).
- Tool changes placed on the right assistant boundary ([#18](https://github.com/yamatakeru/pi-claude-native/issues/18)).
- Pi's docs guidance kept in the replacement `<docs>` section ([#30](https://github.com/yamatakeru/pi-claude-native/issues/30)).
- Quoted rejection text no longer fails a successful turn as a billing error ([#20](https://github.com/yamatakeru/pi-claude-native/issues/20), [#33](https://github.com/yamatakeru/pi-claude-native/pull/33)).
- Claude Code runs with native artifacts off, so its scratchpad line cannot reach requests under the custom client label ([#34](https://github.com/yamatakeru/pi-claude-native/issues/34), [#36](https://github.com/yamatakeru/pi-claude-native/pull/36)).
- `PI_CLAUDE_NATIVE_ALLOW_USAGE_CREDITS` allows charges only when set to `1`. Before, a typo or `disabled` turned the guard off ([#21](https://github.com/yamatakeru/pi-claude-native/issues/21), [#37](https://github.com/yamatakeru/pi-claude-native/pull/37)).
- The model catalog survives a failed or stalled fetch of the mid-conversation page. Only tool changes are withheld ([#25](https://github.com/yamatakeru/pi-claude-native/issues/25), [#39](https://github.com/yamatakeru/pi-claude-native/pull/39)).
- The docs match the code for the thinking-only truncation error and for failed-request cost reporting ([#26](https://github.com/yamatakeru/pi-claude-native/issues/26), [#38](https://github.com/yamatakeru/pi-claude-native/pull/38)).
