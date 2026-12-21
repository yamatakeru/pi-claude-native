# Requests are append-only, with the conversation's start date

Every request of a conversation starts with the whole previous request: the same `system`, `tools` and messages, cache markers aside. To keep that true, the relay removes the context Claude Code adds to one request only, and states the day the conversation started instead of today's date.

Two things depend on what comes before a point in the conversation:

- **The prompt cache** needs the prefix up to a cache breakpoint to be unchanged.
- **Replayed thinking** needs everything before it to be unchanged. Models with [preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks) check each thinking block against the `system`, `tools` and messages it was written after. If the check fails, the request gets a 400 error or the thinking is lost.

The second is stricter, because context after the breakpoint counts too. v0.10.0 kept only the first and invalidated the replayed thinking on every request (#127).

## Decision

- **Per-request context is dropped.** This is Claude Code's session reminder before a new user turn, and its trailing system message with today's date and, on some models, a per-step reminder. On models with an environment message this now includes the opening request. The trailing message is dropped only when it starts with the date line; an unknown one stays and is reported.
- **The environment message ends with the start date**, on every request: `This conversation started on 2026-12-22. Today's date may be later.` The date is the local day of the first message in Pi's history, so it needs no stored state and is the same in every request and every branch.
- **Without a usable timestamp the date stays as Claude Code writes it.** The model then keeps a date, and the request is not append-only.
- **Routes without an environment message, such as Haiku 4.5, are left as they were.** They have no prefix check.

## Considered options

- **Move today's date into the environment message**, as before v0.10.0 and as Hermes does. Append-only within a day, but the message changes at midnight, which rewrites the whole cache (#69) and invalidates all thinking.
- **Leave the date where Claude Code puts it** (v0.10.0). Keeps the cache across midnight, but the date line is gone from the next request, so each request invalidates the thinking before it.
- **Turn the date off** with `CLAUDE_CODE_DISABLE_CURRENT_DATE=1`. Append-only, but the model gets no date, and Claude Code before 2.1.353 ignores it.
- **State each new date at the turn where it changes**, from the timestamps of Pi's messages. Also append-only, and the model would know the current day. Not done now: it adds a second kind of injected message that must keep its place in every later request. It can be added later without changing earlier requests' form, except in conversations that already crossed a day.
- **Keep the per-step reminder.** On Fable 5.1's tool-result steps, Claude Code asks the model to request independent items in one response. Sent once, it is gone from the next request and invalidates the thinking after it. Keeping it valid means repeating it at every past step, although Pi's history does not record which steps had it, and Anthropic can change its text remotely. Losing it may mean fewer parallel tool calls on Fable 5.1; this was not measured.
- **`prefix_mismatch_behavior: "drop_block"`.** It only hides the loss, and Claude Code does not send it by default. See #134.

## Consequences

- The model knows when the conversation started, not that the day has changed. A tool such as `date` gives the current one.
- After compaction, Pi's history starts with the summary, so the start date is the day of the compaction. The history changed anyway.
- The model no longer sees Claude Code's session reminder, such as the account's email address, on models with an environment message. Until now only the opening request carried it.
- The date line and, on Sonnet 5, its tags are matched by wording. If Claude Code rewords them, the `append-only-*` loopback checks fail.
- A model switch, an edited history or a time zone change still breaks the prefix. The meta diagnostic's `thinkingPrefixMismatch` shows when Anthropic reports it; without a report, the thinking may still have been lost.
