/**
 * What one Pi model call sends: the system prompt, the request body, the
 * native transcript plan for mid-conversation tool changes, and the replay
 * frames. Pure: no files, processes, or network.
 */

import {
  collapseSystemMessages,
  getCurrentSystemPrompt,
  getCurrentTools,
  getDeclaredTools,
  getInitialSystemMessage,
  getSystemMessageText,
} from "@earendil-works/pi-ai/compat";
import type { Api, Message, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai/compat";
import { replaceDocsSections } from "./docs-section.js";
import { supportsNativeToolChanges } from "./model-compat.js";
import { omitKeptThinking, prepareHistory, type ReplayAdjustment } from "./replay.js";
import { buildRequestBody, type RequestBuild } from "./request.js";
import { replayCacheControl } from "./prompt-cache.js";
import { prepareNativeTranscript, type NativeTranscriptPlan } from "./transcript.js";
import { recordedTurnEfforts } from "./turn-effort.js";
import type { NativeFrame } from "./types.js";

export interface RequestPlan {
  systemPrompt: string;
  /** The request body and inert MCP manifest; the body carries the native transcript's tools when there is one. */
  build: RequestBuild;
  /** Present when later system messages travel as native content. */
  nativeTranscript: NativeTranscriptPlan | undefined;
  /** Replay frames; the last one is the queried frame. */
  frames: NativeFrame[];
  /** The recorded effort of each replayed assistant frame; undefined where unknown. */
  turnEfforts: Array<string | undefined>;
  replayAdjustments: ReplayAdjustment[];
  /** Local day of the conversation's first message, `YYYY-MM-DD`; undefined without a usable timestamp. */
  startDate: string | undefined;
}

/**
 * The day the conversation started. It comes from Pi's history, so every
 * request of the conversation states the same one.
 */
function conversationStartDate(messages: readonly Message[]): string | undefined {
  return localDay(messages.find((message) => message.role !== "system")?.timestamp);
}

/** Local day of a timestamp, `YYYY-MM-DD`; undefined when it is unusable. */
function localDay(timestamp: unknown): string | undefined {
  if (typeof timestamp !== "number" || !(timestamp > 0)) return undefined;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return undefined;
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/**
 * State each new day at the user message that brings it, in a text block of
 * its own, as Anthropic asks of an append-only conversation. The days come from
 * Pi's timestamps, so every later request states the same ones at the same
 * place. A tool loop that crosses midnight waits for the next user message.
 * Turns kept through a compaction are older than its summary and state nothing.
 */
function stateNewDays(messages: Message[], startDate: string | undefined): Message[] {
  if (startDate === undefined) return messages;
  let stated = startDate;
  return messages.map((message) => {
    if (message.role !== "user") return message;
    const day = localDay(message.timestamp);
    if (day === undefined || day <= stated) return message;
    const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
    // Replay drops blank text; a date alone must not become a message.
    if (!content.some((block) => block.type !== "text" || block.text.trim() !== "")) return message;
    stated = day;
    return { ...message, content: [{ type: "text", text: `Environment update: today's date is now ${day}.` }, ...content] };
  });
}

export function planRequest(
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions,
  env: NodeJS.ProcessEnv,
  nativeModelId: string,
): RequestPlan {
  const cacheControl = options.cacheRetention === "none" ? undefined : replayCacheControl(env, nativeModelId);
  const startDate = conversationStartDate(context.messages);
  const kept = omitKeptThinking(replaceDocsSections(context.messages));
  const messages = stateNewDays(kept.messages, startDate);
  const nativeTranscript = options.toolChoice === "none"
    ? undefined
    : prepareNativeTranscript(messages, supportsNativeToolChanges(model.compat));
  const collapsed = collapseSystemMessages({ ...context, messages });
  const initialSystem = getInitialSystemMessage(messages);
  const systemPrompt = nativeTranscript && initialSystem
    ? getSystemMessageText(initialSystem)
    : getCurrentSystemPrompt(collapsed.messages);
  const history = (nativeTranscript ? messages : collapsed.messages)
    .filter((m) => m.role !== "system");
  // Pi's per-call override wins; otherwise the model's catalog limit must
  // reach the child. Claude Code replaces the request's max_tokens with its
  // own default (32,000 for models missing from its table), so a model limit
  // that never leaves Pi caps the turn far below the catalog value.
  const maxTokens =
    typeof options["maxTokens"] === "number" ? options["maxTokens"] : model.maxTokens;
  const build = buildRequestBody({
    tools: getCurrentTools(messages),
    toolChoice: options.toolChoice,
    reasoning: options.reasoning,
    thinkingLevelMap: model.thinkingLevelMap,
    maxTokens,
  });
  if (nativeTranscript) {
    build.body["tools"] = nativeTranscript.requestTools;
  }
  // A historical call to a tool outside these is replayed as text.
  const allowedToolNames = nativeTranscript
    ? new Set(getDeclaredTools(messages).map((tool) => tool.name))
    : new Set(build.toolNames);
  const { frames, replayAdjustments } = prepareHistory(history, allowedToolNames, cacheControl);
  if (kept.turns > 0) replayAdjustments.unshift({ kind: "keptThinkingOmitted", turns: kept.turns });
  const turnEfforts = recordedTurnEfforts(history, model.thinkingLevelMap);
  return { systemPrompt, build, nativeTranscript, frames, turnEfforts, replayAdjustments, startDate };
}
