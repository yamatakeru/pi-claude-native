# Long-session transport measurement baseline

The historical cache-anchor repair achieved **99.59% and 99.71% cache-read share on two warm turns** in a three-request same-process verification. Both warm turns also reused the upstream HTTPS connection.

This report records the original timing baseline, the cache investigation, and the post-fix verification. Workloads differ between batches, so their timings do not establish a transport speedup.

## Original 30-run timing result

The median provider-call completion time was **2,345.663 ms**. The nearest-rank p95 was **4,037.668 ms**. The upstream request-to-first-data interval had a median of **1,415.731 ms** and a p95 of **3,328.727 ms**.

| Measurement | Median | p95, nearest rank |
|---|---:|---:|
| Whole Pi process wall time | 3,704 ms | 5,631 ms |
| Provider call to completion | 2,345.663 ms | 4,037.668 ms |
| History preparation | 1.785 ms | 2.827 ms |
| Setup after history | 18.849 ms | 27.932 ms |
| Child spawn to replay complete | 436.408 ms | 704.098 ms |
| Replay complete to upstream request | 28.647 ms | 42.274 ms |
| Upstream request to first response data | 1,415.731 ms | 3,328.727 ms |
| First response data to upstream response end | 274.013 ms | 332.143 ms |
| Upstream request to response end | 1,743.929 ms | 3,478.182 ms |
| Upstream response end to child exit | 79.919 ms | 94.986 ms |
| Child exit to Pi completion | 0.427 ms | 0.711 ms |

The nearest-rank p95 for 30 samples is the 29th value, or the second-slowest sample. Treat it as an exploratory estimate from this one workload.

## Workload and method

- Model: `claude-directsdk/claude-haiku-5-5`.
- Runs: 30 sequential replays of the same saved session; all 30 succeeded.
- Session: 32 tool calls and 467,954 bytes on disk.
- Per replay: 69 prepared frames, including 68 historical frames and 34 historical user acknowledgments.
- Upstream request body: 347,888 bytes in every run.
- Percentiles: median and nearest-rank p95, calculated separately for each measurement.

The batch ran with opt-in prefix hashing enabled. The measured system-prompt hash differed in all 30 runs; the tool-definition hash was the same in all 30. This shows that the Pi-supplied prompt input was not byte-identical across runs. The hashes do not identify the cause or which prompt portion changed. This report does not include hashes, prompts, or tool arguments.

## Cache counters

The median cache-read share was **2.2028%**; its nearest-rank p95 was **2.2030%**. Across all runs, reported usage counters summed to 60 input tokens, 377 output tokens, 88,530 cache-read tokens, and 3,930,250 cache-write tokens.

These counters describe token usage and reuse. They do not state subscription allowance deductions or billed cost. Because the system-prompt hash changed between runs, do not treat this result as a fixed-prefix cache benchmark without first identifying the changing prompt input.

## Limits

This is one long-session scenario for one model. It is not a before-and-after comparison, and it does not show that a proposed transport change would improve latency.

The upstream request-to-first-data interval combines transport setup and upstream response delay. The measurement does not isolate DNS, connection establishment, response headers, or model processing. First response data is not necessarily the first generated token.

A separate single fresh-request check is not part of these N=30 statistics and is not a short-session cohort. This report also does not cover image-heavy requests, failed-call diagnostics, or end-to-end multi-turn task duration.


## Same-process cache investigation

Three additional paid requests ran sequentially through one Pi RPC process, using a private fork of an existing session and a fixed agent directory. All three succeeded, each admitted one upstream request, and the process produced no stderr. Auto-retry and auto-compaction were disabled. This measurement ran before connection pooling was implemented.

The starting session was 746,001 bytes, not the 467,954-byte session used in the earlier 30-run baseline. Do not compare their timings as a transport improvement.

| Turn | RPC prompt to settled | Provider completion | Cache-read tokens | Cache-write tokens | Cache-read share |
|---|---:|---:|---:|---:|---:|
| 1 | 3,620.861 ms | 3,510.288 ms | 2,951 | 196,674 | 1.4783% |
| 2 | 3,097.597 ms | 3,082.145 ms | 7,298 | 192,399 | 3.6545% |
| 3 | 2,365.867 ms | 2,350.713 ms | 7,298 | 192,460 | 3.6534% |

The Pi system prompt, native system blocks, and native tool definitions had identical content hashes across all three calls. Request bodies were 530,509, 530,844, and 531,134 bytes. Replay required 59, 60, and 61 historical user acknowledgments. History preparation took 0.930–2.542 ms, child spawn to replay completion took 531.599–602.012 ms, and replay completion to upstream request took 33.959–52.514 ms.

The earlier fresh-process benchmark changed paths that Pi includes in its system prompt. The same-process run removes that confound, but cache reuse remains low. Stable system and tool content alone does not explain the missing history reuse.

### Native prefix observations

A private observer recorded content hashes, byte counts, and cache-control positions at the native request boundary. It did not save prompt text, tool arguments, or authentication headers.

- Native requests contained 121, 123, and 125 messages.
- Two system text blocks had explicit one-hour cache controls.
- There were no tool breakpoints or top-level cache controls.
- Each request had one message breakpoint, on the first block of its final system-role message. That block had identical content across the three calls.
- For each consecutive pair, earlier history was identical. Differences began at the former final user message: its replay lost tail blocks, and the former final system-message position became an assistant message.

Thus, the conversation cache breakpoint was after native tail content that the next replay did not reproduce. There was no explicit conversation anchor in the unchanged historical prefix. The official [prompt-caching guidance](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) requires exact matching prefixes and describes the distinction between cache-writing breakpoints and the limited backward lookup window. A stable earlier prefix does not, by itself, establish that the API cached that prefix.

These observations support adding an explicit anchor to stable historical replay content. Do not remove legitimate Pi instructions or freeze the system prompt to improve cache reuse.

### Cache-anchor repair

`src/replay.ts` now places one explicit cache control on the last nonempty block of the latest historical user/tool-result frame. It does not mark the final user frame: the CLI inserts transient reminder content inside that frame. The historical anchor lets the API write a reusable prefix before that transient content.

The change affects replay metadata only. It does not edit Pi messages, tool arguments, tool-result associations, system instructions, or signed thinking. If there is no historical user frame, it adds no anchor. The native completion gate and one-request admission limit remain unchanged.

Replay and native breakpoints use matching cache lifetimes. The transport defaults to `1h`, matching the original measured subscription requests. Set `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` for a five-minute lifetime. `FORCE_PROMPT_CACHING_5M` takes precedence. Invalid TTL values produce an error that names the setting. Global and model-family cache-disable flags suppress the replay anchor.

The existing benchmark was run against a loopback-only, refused upstream to inspect real CLI request generation without paid requests. The CLI preserved the historical anchor before the final user and system-tail messages. Requests had four breakpoints: two system blocks, the historical anchor, and the native tail. Both one-hour and forced five-minute settings produced compatible cache controls.

Those model calls failed as expected because the upstream was blocked. That check verified native marker emission only. The subsequent paid verification below confirmed successful generation and high warm-cache reuse with one-hour controls. Longer gaps or more than the API's backward lookup window between anchors can still prevent reuse.

### Replay-stable native context

The historical anchor still left the previous call's final frame uncached. On Claude Code 2.1.303, a loopback capture of real CLI requests (structure and hashes only) showed three causes:

- The CLI's session-context reminder, which carries the account email in an empty child directory, is added to the final frame. It appears in three places: as text before the user message, as a suffix of a string tool result, or as trailing text after parallel tool results and a user message.
- From the second request on, today's date moves from the end of the environment system message to a trailing system message. That changes the conversation's second message after call 1, so call 2 missed everything after it.
- The CLI's message breakpoint sits on that trailing date message, which never recurs.

`CLAUDE_CODE_DISABLE_ATTACHMENTS=1` did not change the request. No setting was found that removes the reminder while keeping OAuth.

The relay now restores a replay-stable prefix (see [architecture.md](architecture.md#replay-stable-native-context-srcnative-contextts)). This ports the Hermes reference relay's `restore_queried_turn`, `stable_request_context`, `_frame_first`, and `pin_message_breakpoint` ([hermes-official-plugins#83](https://github.com/NousResearch/hermes-official-plugins/pull/83) and earlier changes). After the change, the same capture showed every request's prefix through its message breakpoint replayed unchanged in the next request. This held for user turns, a tool round, and parallel tools followed by text. Each request still had at most four breakpoints.

A paid three-request `warm` run then went through installed Pi 1.3.0 with Claude Code 2.1.303 and `claude-haiku-5-5`. It used no prior session and short prompts. All three requests succeeded, each admitted one upstream request, and the Pi prompt and tool hashes stayed stable:

| Request | Cache-read tokens | Cache-write tokens | Cache-read share |
|---|---:|---:|---:|
| 1 | 19,431 | 9,109 | 66.93% |
| 2 | 28,540 | 376 | 98.69% |
| 3 | 28,916 | 56 | 99.79% |

Request 1 read the system and tools prefix cached by earlier runs. Requests 2 and 3 read the whole previous request and wrote only the new turn. Before this change, the previous call's final frame was written again on every call, and call 2 re-wrote the opening turn.

After the upstream v0.2.0 merge (fork #19, commit `0700cf7`), the same run on installed Pi 1.4.0 with Claude Code 2.1.310 started from an empty cache and read 0%, 98.76% and 99.85% (28,705 / 357 / 41 cache-write tokens). Each request again admitted one upstream request with stable Pi prompt and tool hashes. After the upstream v0.3.0 merge, with Claude Code 2.1.312 and the CLI's own `sdk-cli` label ([fork #23](https://github.com/yamatakeru/pi-claude-directsdk/issues/23)), it read 0%, 98.64% and 99.87% (25,953 / 353 / 30 cache-write tokens), again with stable hashes. After the upstream v0.3.1 merge, with upstream's default `pi-claude-directsdk` label and its replacement `<docs>` section, it read 0%, 98.64% and 99.87% (25,588 / 349 / 30 cache-write tokens), again with stable hashes. On installed Pi 1.5.0 with Claude Code 2.1.316, after v0.5.0 and with the replacement `<docs>` section updated for Pi 1.5.0, it read 0%, 98.68% and 99.85% (26,607 / 353 / 37 cache-write tokens), again with stable hashes.

Three options were considered for the reminder:

- **Drop it after the opening call (adopted, as in Hermes).** Native Claude Code attaches this context only when the history lacks it, so a continuous session carries it once. Dropping it keeps every replay in the context its signed thinking was generated against. In this transport it carries only the account email.
- **Move it after the frame on every call (rejected).** The model would see it on every call, but each call's thinking would be generated with context that its replay lacks.
- **Pin it after the conversation's first frame (not adopted).** This is closest to native behaviour, but it has no reference measurements, and it requires normalizing CLI text that differs by placement.

Limits:

- Routes without a mid-conversation environment message, such as Haiku 4.5, still miss once on call 2: the CLI changes its opening-turn text between the first and second request.
- After a tool loop that contains thinking, the next user turn can still miss entries written after the first thinking block. That is a separate API-side behaviour. The relay now ports the Hermes turn-start marker ([hermes-official-plugins#36](https://github.com/NousResearch/hermes-official-plugins/issues/36), `_keep_turn_mark`), where the next turn's read rose from 54% to 94% in Hermes' live run. A loopback capture with Claude Code 2.1.316 after a 14-round thinking loop showed the marker on the opening frame within four breakpoints; this transport has no paid measurement of it yet. Until replayed thinking reached the request (see below), this miss did not apply here.
- A later CLI that changes these placements disables the affected step and shows up in `nativeContext`, not as a failed call.

#### Fable batching reminder

On Claude Code 2.1.322, the same kind of loopback capture ran through the provider and a real CLI, with no upstream contact. It covered an opening request, a tool-result step and a later user turn on Fable 5.1, Fable 5.2 and Opus 5.5. On Fable 5.1 only, the tool-result step's trailing system message held the date line, with the CLI's marker, followed by a batching reminder (`tengu_toasty_thimble`). Before the change for [#41](https://github.com/yamatakeru/pi-claude-native/issues/41), the environment message lacked the date on that step and had it on the user turn, so the user turn did not replay the step's prefix. After it, every request's prefix through its message breakpoint was replayed unchanged on all three models.

The CLI enables the reminder by default only for models with the `fable_5_1_prompt_bundle` capability, which Fable 5.2 lacks. Anthropic can still enable it, and a second reminder (`tengu_gentle_parasol`), for any model through client data. With both forced on Fable 5.2 through their environment variables (`CLAUDE_CODE_TOASTY_THIMBLE`, `CLAUDE_CODE_GENTLE_PARASOL`), the CLI joined them into one block after the date, and the result matched Fable 5.1 before and after the change.

Two options were considered at the time:

- **Move only the leading date block (adopted then, as in Hermes).** It extended the existing step to the layout observed, and left the opening request and every other route as the CLI builds them. Hermes merged the same change ([hermes-official-plugins#253](https://github.com/NousResearch/hermes-official-plugins/pull/253)).
- **Move the date out of the environment message instead (deferred then).** First proposed in [hermes-official-plugins#243](https://github.com/NousResearch/hermes-official-plugins/issues/243), where Hermes did not adopt it and gave no reason. Superseded by the next section, which removes the date move altogether.

#### Append-only requests

Leaving the date where the CLI puts it (next section) kept the cached prefix but not the whole request: the date line sits after the breakpoint and is gone from the next request. Models with preserved thinking compare everything before a thinking block, so replayed thinking became invalid on every request ([#127](https://github.com/yamatakeru/pi-claude-native/issues/127), [ADR 0005](adr/0005-append-only-requests.md)).

- **Loopback, 2026-12-22, Claude Code 2.1.354.** Opus 5.5, Opus 5.6, Sonnet 5.6 and Fable 5.2, five requests each. Requests that start with the whole previous one: 16 of 16 before v0.10.0, 0 of 16 on v0.10.0. With the change, the `append-only-*` checks pass on 2.1.354 and 2.1.300. They also cover a date change, an effort change, and an instruction update with an added tool. Sonnet 5 does not support tool changes, so there that update changes `system` and `tools` once.
- **Subscription login.** The bodies the CLI builds with a real login, captured before anything was sent, also carry a session reminder with the account's email address. With the change they are append-only on Opus 5.6, Fable 5.1 and Sonnet 5.
- **Local sessions, an estimate.** After a reply with at least 1,000 thinking tokens, the next request on Fable 5.2 had grown by too little to contain that thinking in 28 of 30 steps on v0.10.0, and in none of 24 steps before. The two groups are weeks apart, and no response header was recorded, so this does not prove the cause.

- **Paid requests, 2026-12-22.** `warm --paid` on Haiku 5.5, Pi 1.10.0 and Claude Code 2.1.354, on a catalog with tool changes on. The second and third requests read 29,535 and 29,929 tokens, which is everything the earlier requests had written. The read shares were 64.46% and 65.25%, because the second request grew by about 45 KB. In a loopback run of the same scenario, that growth was a system prompt update appended when an MCP server finished connecting.

Not measured: whether the API keeps the replayed thinking after the change.

### Compaction, new days and uncached summaries

Five paid requests on Haiku 5.5, Claude Code 2.1.354, on 2026-12-22, sent through `streamClaudeNative` with a subscription login. All returned 200 with one upstream request each, no denied retry and no prefix-mismatch header.

| Request | Uncached input | Cache read | Cache write |
|---|---|---|---|
| Opening, signed thinking and a tool call | 354 | 0 | 568 |
| Tool result, signed thinking and a second call | 2 | 568 | 17,581 |
| Summary with `cacheRetention: "none"` | 17,559 | 0 | 0 |
| After a compaction inside that tool loop, without the thinking of its two turns | 2 | 0 | 18,246 |
| Next user turn, dated a day later | 4 | 18,246 | 409 |

- The API accepted the open tool loop without its thinking, and the model finished the task.
- Asked for the date, the model gave the later day, which only the stated new day carried.
- Not shown: whether thinking written after the compaction was read, and how Opus, Sonnet and Fable answer the same requests.

#### Date line and date changes

This placement shipped in v0.10.0 and is superseded by the section above.


The date move above kept the environment message equal between requests on the same day, but put the date into it, so the first request after midnight missed everything after `messages[1]` ([#69](https://github.com/yamatakeru/pi-claude-native/issues/69)). On Claude Code 2.1.345, a loopback capture through the provider and a real CLI, with no upstream contact, covered Haiku 5.5, Sonnet 5.5, Sonnet 5, Opus 5.5, Fable 5.1, Fable 5.2 and Haiku 4.5. It recorded the body the CLI built and the body sent after the rewrite, for an opening request, a tool-result step, a second tool-result step, a later user turn, and a later user turn with an effort change. A date change was simulated with the child's `TZ`.

- The opening request ends with the environment message, which carries the date. The relay already moves the opening's message breakpoint onto the user message, so the environment message is outside the opening's cached prefix.
- From the second request on, the CLI sends the environment message without the date, and the date in a trailing system message (on Fable 5.1 tool-result steps, followed by the batching reminder).
- With the date moved back, a request after the date change missed at the environment message on Haiku 5.5, Sonnet 5.5, Opus 5.5, Fable 5.1 and Fable 5.2. With the date left where the CLI puts it, every request's prefix through its message breakpoint replayed unchanged in the next on every route, on the same day and across the date change. The existing breakpoint step moves the CLI's marker off the trailing message. Every request kept at most four breakpoints.
- With an effort change, the current level's statement is merged into the trailing date message, as Claude Code merges it into a system message already at that position ([ADR 0002](adr/0002-per-turn-effort-placement.md)).
- Haiku 4.5 still misses once on call 2 (see Limits above), with or without the change.

Three options were considered:

- **Leave the date where the CLI puts it (adopted).** The relay no longer moves the date, so no request takes a shape the CLI does not build itself. This departs from Hermes, which keeps moving the date into the environment message; later Hermes fixes in this area need adapting rather than porting as they are. Each conversation misses the cache once after the update, because `messages[1]` loses the date.
- **Strip the date from the opening's environment message and add a trailing date message (rejected).** Proposed in #69. The opening's environment message is not in its cached prefix, so the change gains nothing, and the opening would carry two system messages in a row, a layout the CLI does not send.
- **Split the opening's environment message into two blocks, the date last (rejected).** Same reason: it changes the opening without changing what is cached.

### Client label in request metadata

Claude Code 2.1.346 "Added `cc_entrypoint`, the name of the Claude Code app in use, to `metadata.user_id` in requests through an LLM gateway". The child's `ANTHROPIC_BASE_URL` is the relay, so Claude Code treats this transport as a gateway. A loopback capture of the opening request on Haiku 5.5 showed the field from 2.1.346 on:

| Claude Code | `metadata.user_id` keys | Billing header |
|---|---|---|
| 2.1.337 | `device_id`, `account_uuid`, `session_id` | `cc_entrypoint=pi-claude-native` |
| 2.1.341 | `device_id`, `account_uuid`, `session_id` | `cc_entrypoint=pi-claude-native` |
| 2.1.346 | `device_id`, `account_uuid`, `session_id`, `cc_entrypoint` (`pi-claude-native`) | `cc_entrypoint=pi-claude-native` |

The metadata repeats the label the billing header already carries; the relay forwards both unchanged. A paid `fresh` request on Pi 1.9.1 with Claude Code 2.1.346 then succeeded, and the usage-credit guard, which relies on what Claude Code reports, did not detect usage credits. Anthropic's classification itself is not visible to this check. The changelog names `CLAUDE_CODE_ATTRIBUTION_HEADER=0` as the way to leave the field out; Claude Native neither sets nor removes it, so a value in Pi's environment reaches the child.

### Artifact scratchpad line under the custom label

A loopback server recorded `/v1/messages` bodies from Claude Code 2.1.312 and 2.1.316 on macOS, run with this extension's child arguments and environment. No paid requests were made.

| Child environment | Scratchpad line |
|---|---|
| As `buildChildEnv` sets it (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`), label `pi-claude-native` | Absent; the body matches the `sdk-cli` one apart from the label and `session_id` |
| Without `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, label `pi-claude-native` or `claude-desktop` | Present, in the Environment reminder at `messages[1]`, with a per-process UUID path |
| Same, plus `CLAUDE_CODE_DISABLE_ARTIFACT=1` | Absent; the body matches the `sdk-cli` one apart from the label and `session_id` |
| Label `sdk-cli` | Absent in every case |

The gate the CLI applies before adding the line was not identified, so other accounts or CLI versions may add it even with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. The child therefore also sets `CLAUDE_CODE_DISABLE_ARTIFACT=1`, which left these bodies unchanged where the line was absent. The extension does not use native tools, so turning off native artifacts removes nothing it relies on.

### Replayed thinking and the assistant model

Through v0.4.0 the replay restored signed thinking from the carrier, but Claude Code did not send it. A loopback capture with Claude Code 2.1.312 and 2.1.316, Opus 5.5 at effort `high`, and a signature taken from a real session replayed a 14-round tool loop. All 15 thinking blocks were in the replayed frames, and none were in the `/v1/messages` body.

The cause is the assistant frame's `model`. `prepareHistory` sent only `role` and `content`. In the 2.1.316 binary, an assistant message without a string `model` counts as written by another model. The CLI keeps such thinking only when its "foreign thinking" setting allows it. That setting is the `tengu_rustling_pixel` feature flag, overridable with `CLAUDE_CODE_RUSTLING_PIXEL` (`all`, `upgrade` or `none`). It is `none` when `ANTHROPIC_BASE_URL` is not a first-party URL, as with this transport's relay. With the carrier's `model` on each restored frame, the same capture sent all 15 blocks.

Prompt caching was not affected: the stripping was the same on every call, so the warm-turn measurements above still read the previous request. The model, however, did not see its earlier reasoning, as in [hermes-official-plugins#40](https://github.com/NousResearch/hermes-official-plugins/issues/40). Hermes replays the stored native message, `model` included, so it does not hit this.

A paid run through the real API then checked the fix: Claude Code 2.1.316, `claude-haiku-5-5` at effort `high`, and a two-round tool loop calling `streamClaudeNative` directly. A logging proxy recorded only status and counts.

| Call | Status | Earlier assistant messages | Thinking blocks sent | Cache-read tokens | Cache-write tokens |
|---|---:|---:|---:|---:|---:|
| 1 | 200 | 0 | 0 | 0 | 0 |
| 2 | 200 | 1 | 1 | 0 | 901 |
| 3 | 200 | 2 | 2 | 901 | 360 |

The API accepted the replayed signed thinking, and call 3 read call 2's whole request. Call 1 wrote nothing, which suggests its prompt was below the model's minimum cacheable length.

Claude Code 2.1.318 "Removed the 2.1.288 fix that kept the model's earlier thinking when resuming a conversation started on 2.1.286 or earlier; that thinking can now be dropped." The paid check was repeated on 2.1.318 on 2026-11-05, with the same model, effort and proxy. A fourth call asked a follow-up question after the tool loop.

| Call | Status | Earlier assistant messages | Thinking blocks sent | Thinking blocks returned | Cache-read tokens | Cache-write tokens |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 200 | 0 | 0 | 0 | 545 | 0 |
| 2 | 200 | 1 | 0 | 0 | 919 | 0 |
| 3 | 200 | 2 | 0 | 1 | 979 | 0 |
| 4 | 200 | 3 | 1 | 1 | 979 | 175 |

Calls 1 and 2 returned no thinking, so calls 2 and 3 had none to send. The thinking returned by call 3 was sent with call 4 and accepted. Call 1 read a prefix that an earlier attempt with the same transcript had written.

So on 2.1.318, replayed signed thinking is still sent and accepted. The transcript was built for this check, not started on Claude Code 2.1.286 or earlier, so the case the change names was not tested. This transport replays history over stdin on every call instead of resuming a Claude Code session file, so the change most likely does not apply to it; that is an inference, not a measurement.

### Replayed-thinking probe

Claude Code 2.1.334 "Fixed sessions stuck behind a gateway that rewrites API errors: an unknown 400 or 422 is silently resent, then without earlier thinking; `CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE=1` turns it off". In the 2.1.335 binary the probe runs when the request sends earlier thinking and `ANTHROPIC_BASE_URL` is not a first-party URL, as with this transport's relay.

On 2026-12-03, `streamClaudeNative` ran with the real `claude` executable and the real relay, pointed through the test upstream mode at a loopback server that answered every request with an unexplained 400. The transcript replayed one assistant turn, with or without a signed thinking block in its carrier. No paid requests were made. Each case ran with a dummy API key and an empty configuration directory. The three 2.1.335 cases were repeated with the maintainer's subscription login (claude.ai, Max) and gave the same counts.

| Claude Code | Earlier thinking | Child environment | Upstream requests | Requests the relay denied |
|---|---|---|---:|---:|
| 2.1.335 | Yes | Without the switch | 1 | 4 |
| 2.1.335 | Yes | `CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE=1` | 1 | 2 |
| 2.1.335 | No | Without the switch | 1 | 2 |
| 2.1.332 | Yes or no | Either | 1 | 2 |

The probe's two resends reached only the relay, which denied them, and the error kept the upstream's own message. Turning the probe off therefore changes no outcome; it keeps Claude Code's own retries off, as `CLAUDE_CODE_MAX_RETRIES=0` does, and removes the extra denials. The child sets the switch. The other two denied attempts were present on 2.1.332 as well, and their source was not identified; `CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1` did not change them.

### Mid-conversation system messages (earlier fork rewrite)

These measurements used the fork's former opt-in relay rewrite (`PI_DIRECTSDK_MID_CONVERSATION_SYSTEM=1`, fork #12). It was removed in fork #18 in favour of upstream v0.2.0's tool changes, which send the same kind of request: the initial prompt and tools, a deferred placeholder, and later changes as `role: system` messages. The numbers below were not re-measured with upstream's implementation.

Without either, a later Pi prompt or tool change rewrites the leading prompt and tool list, and the next call misses the whole cache. On Claude Code 2.1.303, the CLI ignored `type: "system"` lines on stream-json input and rejected `role: "system"` inside a user line, so the change cannot reach the API through the CLI, and the admitted request has to be rewritten in the relay.

A loopback capture covered three changes after the first call: a section update with an added tool, a removed tool, and a redefined tool. For additions and removals, the leading system blocks and the tool-list prefix stayed identical across calls, and each request's prefix through its message breakpoint replayed unchanged. A redefined tool fell back to the current tool list, as designed. Haiku 4.5, which has no mid-conversation system messages, was forwarded collapsed.

Three approved paid requests went through the provider path with `claude-haiku-5-5`. A prompt section change and an added tool came between calls 1 and 2:

| Request | What happened | Cache-read tokens | Cache-write tokens | Uncached input |
|---|---|---:|---:|---:|
| 1 | Initial tools | 0 | 7,795 | 493 |
| 2 | Section changed, tool added; the model called the added tool | 7,795 | 350 | 151 |
| 3 | Tool result returned; final answer | 8,145 | 215 | 2 |

The added tool was declared with `defer_loading` and activated by `tool_addition`; the model called it through the inert MCP server. Each request admitted one upstream request. Opus 5.5 and Sonnet 5.5 produced the same request shape in the loopback capture, but only Haiku 5.5 was measured on the subscription route.

### Tools defined by value (`inline-tools-2026-09-15`)

Since #56, later tools are defined by value in `tool_addition` blocks instead of being declared up front with `defer_loading`, and the admitted request carries the `inline-tools-2026-09-15` beta value. The tool list is the initial tools plus the placeholder for the whole conversation, so a tool redefined under the same name no longer falls back to the current tool list.

A loopback capture with Claude Code 2.1.318 showed that the CLI sends `mid-conversation-tool-changes-2026-07-01` on its own and forwards the request body unchanged; the relay appends `inline-tools-2026-09-15`.

Three approved paid requests ran on 2026-11-05 with `claude-haiku-5-5` and Claude Code 2.1.318, through `streamClaudeNative`, first on this change and then with the same transcript on `main`. The initial tools were `alpha` and `gamma`. Before request 2, `alpha` was redefined with a new required `mode` field and `beta` was added; before request 3, `gamma` was removed.

| Request | What happened | This change: cache read / write | `main`: cache read / write |
|---|---|---:|---:|
| 1 | Initial tools | 0 / 623 | 623 / 0 |
| 2 | `alpha` redefined, `beta` added; the model called `alpha` with `mode` | 623 / 344 | 0 / 984 |
| 3 | Tool result returned, `gamma` removed; final answer | 967 / 546 | 0 / 996 |

The model's call used the new required field, so the redefinition reached it. On `main`, request 1 read the prefix the first run wrote, and requests 2 and 3 each missed the whole cache. With this change, each request read everything the previous one wrote. The prompts were small, so the token counts are small; the read/miss pattern is the result.

### Interactive sessions after the trimmed-result fix

At commit `1fa1c48`, two fresh interactive Pi 1.3.0 sessions ran with the earlier mid-conversation opt-in enabled and Claude Code 2.1.303, driven through the Herdr terminal multiplexer. Across 31 requests, `nativeContext` reported no skipped restoration and `midConversation` reported no fallback. The first user turn after a tool loop read 99.4% from cache after 12 Haiku 5.5 tool calls, and 99.0% after 10 Sonnet 5.5 tool calls.

These sessions did not reproduce the long thinking/tool-loop miss ([#10](https://github.com/yamatakeru/pi-claude-directsdk/issues/10)), but they were too short to rule it out. They were one-off checks and are not part of the permanent harness.

### Paid verification of the repair

Three approved requests ran sequentially through one Pi RPC process with the historical anchor and shared connection pools enabled. All three succeeded, each admitted one upstream request, and the process produced no stderr. Auto-retry and auto-compaction remained disabled.

| Turn | RPC prompt to settled | Provider completion | Cache-read tokens | Cache-write tokens | Cache-read share | HTTPS connection reused |
|---|---:|---:|---:|---:|---:|---|
| 1 | 3,312.022 ms | 3,192.764 ms | 2,951 | 111,010 | 2.59% | No |
| 2 | 3,154.486 ms | 3,139.958 ms | 113,576 | 464 | 99.59% | Yes |
| 3 | 1,731.962 ms | 1,714.062 ms | 113,772 | 332 | 99.71% | Yes |

The Pi system prompt, native system blocks, and native tool definitions had identical content hashes across these three calls. Native requests contained 93, 95, and 97 messages. Each had four one-hour breakpoints, including the historical anchor before the final user frame and native tail.

The first turn wrote the large prefix. The following turns read almost all input from cache and wrote only a small suffix. This confirms that the repaired request path can reuse historical content, rather than only system instructions and tool definitions.

The starting session file had grown to 1,520,559 bytes. Its replay prepared 91, 93, and 95 frames, compared with 119, 121, and 123 frames in the earlier cache investigation. Request bodies were 264,370, 264,730, and 265,028 bytes, not the earlier approximately 530 KB bodies. These are different replay workloads, not a controlled before-and-after latency comparison.

The earlier warm cache-read share was approximately 3.65%; the repaired workload achieved more than 99.5% on both warm turns. Treat this as evidence of successful warm reuse, not an exact workload-matched improvement ratio. Output counts also differed: 210, 235, and 21 tokens. Neither cache reuse nor connection pooling alone explains the timing differences.

### Connection reuse and remaining lifecycle verification

The relay now uses shared HTTP and HTTPS agents, with at most two idle sockets per destination and no shared admission state or request headers. Request cleanup destroys an active upstream request, not pooled sockets from completed requests. Downstream-close listeners are removed when upstream forwarding settles, and the stream removes its relay-abort listener on failure as well as success.

Diagnostics now report whether Node reused an upstream socket and separate response-header arrival from first response data. These measurements do not isolate DNS or TLS time, and headers-to-first-data is not necessarily time to the first generated token.

TypeScript checking, whitespace checking, and the existing offline startup verification passed. The paid batch verified normal successful HTTPS reuse across request-scoped child processes. Dedicated cancellation and late-cleanup checks have not run. The post-fix batch used exactly the three additional approved paid requests; no further paid calls were made.


## Subsequent lifecycle and benchmark changes

Subprocess writes and child-closure waits now have request-timeout bounds. Read timeouts remove the correct waiter and terminate the child. Cancellation rejects pending reads and writes, and discovery cleanup releases its server and temporary directory even after an exit-observation failure. The completion gate before executable tool calls is unchanged.

Model-request children now use a persistent, empty, private cache directory rather than a new temporary directory per Pi process. See [architecture.md](architecture.md#native-working-directory-srcchild-cwdts) for paths and validation. This removes a changing directory path from native context. The Linux cross-restart verification below measured successful reuse.

The supported `warm` scenario now reproduces the three-turn same-process measurement through installed Pi. It has an explicit three-request budget, private configuration and session cleanup, no-tool enforcement, and a no-model-request dry run. See [testing.md](testing.md#same-process-warm-cache-measurement).

TypeScript checking, compilation, Python and observer syntax checks, offline startup, and RPC dry-run preparation passed. A complete-session loopback-only refusal probe completed 86 historical acknowledgments and reached the deliberately blocked upstream. Both native children exited, and the persistent child directory stayed empty with mode `0700`. That probe verifies replay and failure cleanup, not successful generation. Its model call failed as expected; no paid request was made.

The earlier measured 99.59% and 99.71% warm-cache shares are from before these subsequent changes. Subsequent Linux verification covered deadlines, cancellation, and successful cache reuse across a Pi restart, as described below.


## Linux lifecycle and cross-restart verification

The background verification completed successfully in 19.7 seconds. It used temporary verification programs outside the repository and exactly three approved paid requests.

### Forced stalls and cancellation

Temporary Node child programs exercised the public subprocess supervisor with real Linux pipes and process groups. They did not emulate model responses or contact an API.

- Stalled stdin writes, silent stdout reads, and child-exit waits timed out with a 300 ms supervisor limit.
- Whole-case durations, including child startup and cleanup, were 409, 393, and 405 ms, respectively.
- Cancellation during a blocked write, pending read, and exit wait completed each whole case in 103, 101, and 103 ms.
- Each case confirmed that the parent and its descendant were no longer running.
- The pre-fix supervisor lacked the write and exit deadlines. Those two regression controls reached the independent 800 ms safety guard instead, then were terminated.

These checks verify the Linux supervisor's timeout and cancellation behavior. They are not a complete Pi tool-execution cancellation test or a dedicated relay late-cleanup test.

### Cache reuse after restarting Pi

One installed Pi RPC process forked a private snapshot and completed two requests. It then exited. A second Pi RPC process resumed the saved private session and completed the third request. Both processes used the same copied agent directory, working folder, model, and empty native working directory. Auto-retry, auto-compaction, idle warming, and tool execution were disabled for verification.

| Request | Phase | Cache-read tokens | Cache-write tokens | Cache-read share | HTTPS connection reused | RPC prompt to settled |
|---|---|---:|---:|---:|---|---:|
| 1 | Cold | 2,951 | 194,728 | 1.49% | No | 3,347.356 ms |
| 2 | Same-process warm | 197,137 | 610 | 99.69% | Yes | 5,193.948 ms |
| 3 | After Pi restart | 197,491 | 310 | 99.84% | No | 3,134.302 ms |

All three requests succeeded and admitted exactly one upstream request each. Pi system-prompt and tool-definition hashes were identical across the restart. Replay prepared 205, 207, and 209 frames, with 102, 103, and 104 historical acknowledgments. Request bodies were 492,536, 492,868, and 493,155 bytes.

The restarted process opened a new HTTPS connection but still read 99.84% of input from the API cache. This verifies that prompt-cache reuse survives a Pi restart under these stable inputs; it does not depend on keeping the old connection or Pi process alive.

Cache hits do not guarantee lower latency. The same-process warm request waited 3,944.553 ms for response headers, despite 99.69% cache-read share. These three timings are not a controlled latency comparison. Legitimate instruction or tool changes, cache lifetime expiry, and upstream eviction can still prevent reuse.

## Connect failures within a second (#101)

Four calls on 2026-11-18 and 2026-11-19 failed before sending, each with `AggregateError ETIMEDOUT during connect [ETIMEDOUT connect 160.79.104.10:443; EHOSTUNREACH connect [2607:6bc0::10]:443]`. In the subagent transcripts, each error came 0.82 to 1.11 seconds after the previous message, including the start of the Claude Code child. That rules out a kernel TCP connect timeout, which takes about 75 seconds on macOS, and the relay's 180-second timeout. The machine had no IPv6 default route, and its IPv4 traffic went through a VPN tunnel.

Node's `autoSelectFamilyAttemptTimeout`, 250 ms by default, explains the timing. A local reproduction on macOS with Node 24.22.3 resolved a host to `127.0.0.2`, which drops SYNs there, and `::1`, which refuses. Node abandoned the IPv4 attempt at 256 ms, recording `ETIMEDOUT`. The IPv6 attempt was refused at once, and the connection failed with the same `AggregateError` shape at 257 ms. With the relay's agents and their 2-second setting, the same resolution failed at 2,010 ms over HTTP and 2,011 ms over HTTPS. That shows the setting reaches both agents' connections.

Not measured: the IPv4 handshake time on the failing network, and whether 2 seconds was enough there. The VPN on the test machine terminates TCP locally, so a slow handshake that eventually succeeds could not be reproduced. See [architecture.md](architecture.md) for the reasoning behind 2 seconds.

## Ending Claude Code during a login refresh (#143)

Measured on 2026-12-22 with Claude Code 2.1.355 and 2.1.300, in a Linux container without a network. A made-up expired login, a local token endpoint that accepts each refresh token once, and a delay before its answer stood in for Anthropic. Both versions behaved the same. "Lost" means the saved token was one the endpoint no longer accepted.

| What ended Claude Code | Login |
|---|---|
| Nothing; token answer after 3 s | saved |
| `SIGKILL` 0.5 s after the token request | lost |
| `SIGTERM` or `SIGINT` 0.5 s after it; Claude Code exited 2 s later | lost |
| Request files removed at the start of the refresh; it exited with 1 | lost |
| Relay closed at the start of the refresh | saved |
| Stdin closed after `initialize`; token answer after 9 s or more | lost |
| Stdin held open; token answer after 9 s and 14 s | saved |
| Stdin held open; no token answer | lost; Claude Code gave up after 30 s |

With `initialize` alone, Claude Code exited about 2 seconds after it had answered: after 3.7 s on 2.1.300 and 5.6 s on 2.1.355. A 5-second token answer was therefore lost on 2.1.300 and saved on 2.1.355.

The provider's own code then ran against the same setup, v0.10.2 and the fix:

| Case | v0.10.2 | With the fix |
|---|---|---|
| Turn cancelled 1 s into a 9 s refresh | lost | saved |
| Turn cancelled in the refresh after a 401 | lost | saved |
| Discovery, 14 s refresh | lost | saved, catalog read after 14.2 s |
| Discovery aborted 1 s into a 9 s refresh | lost | saved |

Cancelling returned to the caller within 1 ms each time, no request reached the upstream afterwards, and no child or file was left.

Do not repeat this on macOS with a scratch `HOME`: Claude Code looks for a login keychain there, and macOS shows a dialog that offers to reset the keychain. Not checked: Windows, and a real login.

## Whether Anthropic processes a request whose connection broke (#106)

Pi 1.6.0 retries a relay failure after the request was sent ([ADR 0004](adr/0004-pi-owns-retries.md)). Whether Anthropic still processed the broken request was measured on 2026-11-20 (UTC), with prompt caching as the signal. A loopback proxy sat between the relay and `api.anthropic.com` (`PI_CLAUDE_NATIVE_TEST_UPSTREAM=1`) and cut only the first Messages request. Pi's auto-retry then sent the same request again, unmodified. Each run used installed Pi 1.6.0 and Claude Code 2.1.327, Claude Opus 5.5 at low effort, no tools, and a new prompt of about 24,000 tokens of random filler with a unique nonce, asking for `OK`. When Anthropic finishes reading a request's input, it writes that input to the cache, and the retry then reads it instead of writing it.

| Where the first request was cut | Error Pi saw | Retry cache read | Retry cache write | Retry found the cut request's input |
|---|---|---:|---:|---|
| Not cut (control, no retry; its own request) | none | 0 | 26,928 | yes |
| Reset right after the body was written | `ECONNRESET during request` | 2,653 | 24,336 | no |
| Reset 200 ms after sending, before response headers | `ECONNRESET during request` | 2,653 | 24,258 | no |
| Reset 1,000 ms after sending, before response headers | `ECONNRESET during request` | 2,653 | 24,275 | no |
| Reset right after the body was written; retry about 22 s later | `ECONNRESET during request` | 2,653 | 24,270 | no |
| Reset 1,000 ms after sending, before response headers; retry about 22 s later | `ECONNRESET during request` | 2,653 | 24,276 | no |
| Reset on response headers | `ECONNRESET during request` | 26,905 | 0 | yes |
| Reset after the first text delta | `status 200`, `ECONNRESET during response` | 26,938 | 0 | yes |
| Relay side reset 200 ms after sending; Anthropic side kept open and unread | `ECONNRESET during request` | 26,966 | 0 | yes |

Response headers came 1.5 to 2.3 seconds after sending. The 2,653 cache-read tokens are the shared system prompt, which the control wrote. Without a delay, Pi's retry reached Anthropic about 2.5 seconds after the cut. For the two delayed rows the proxy held the first retry for 20 seconds; Anthropic closed that idle connection, and Pi's second retry, about 22 seconds after the cut, is the one shown. In the last row Anthropic answered the cut request with status 200 and a request id, as if nothing had happened, and its response had started before the retry was sent.

In these runs the outcome depended on whether Anthropic saw the connection close. When it did before the response started, no retry found the cut request's input, even 22 seconds later, long after the response would have started. So Anthropic most likely stopped the request; whether it kept a partial record was not measured. When the network failed silently, as with the `read ETIMEDOUT` that led to #106, or the connection closed after the response started, Anthropic processed the request, and the retry duplicated it, reading the input from the cache instead of processing it again. A retry sent before the cut request's response starts, for example after a long prefill, would not find the cache entry, and both requests would process the input.

Not measured: whether plan usage counts these requests. The `anthropic-ratelimit-unified-5h-utilization` header has two decimals and rose from 0.21 to 0.23 during the runs while other sessions shared the account, so no single request can be told apart. Each case ran once, with a 4-token answer and Claude Opus 5.5 only; how far generation continues after a close during a long answer was not measured.
