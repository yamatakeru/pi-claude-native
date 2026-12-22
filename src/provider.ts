/** Register an empty catalog; refresh only after Pi allows network work. */
import type {
  Api, AssistantMessageEventStream, Model, SimpleStreamOptions, TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import type { Provider } from "@earendil-works/pi-ai";
import { nativeModel, PROVIDER_ID } from "./models.js";
import { lazyStream } from "./lazy-stream.js";
import { supportsNativeToolChanges } from "./model-compat.js";
import { declaredPromptCache } from "./prompt-cache.js";

export { PROVIDER_ID };

export function createClaudeNativeProvider(report: (message: string) => void): Provider {
  let models: Model<Api>[] = [];
  let refreshedAt = 0;
  const current = (model: Model<Api>): Model<Api> => withCatalogCompat(model, models);
  return {
    id: PROVIDER_ID,
    name: "Claude Native",
    baseUrl: "process://claude-native",
    auth: {
      apiKey: {
        name: "Claude CLI authentication",
        resolve: async () => ({ auth: { apiKey: "[REDACTED]" }, source: "Claude CLI" }),
      },
    },
    getModels: () => models,
    async refreshModels(context) {
      // This path must not import discovery, run a child, or contact the web.
      if (context.signal.aborted) return;
      if (!context.allowNetwork) {
        if (!models.length && context.stored?.checkedAt) {
          await context.publish({ update: () => {
            // The store is typed for every model type; this provider only persists chat models.
            models = context.stored!.models
              .filter((model): model is Model<Api> => (model.type ?? "chat") === "chat")
              .map(model => withPromptCache({ ...model, name: `${model.name} (last verified snapshot)` }));
            // Without any tool-change model, the page was not readable then (#128): try again soon.
            refreshedAt = models.some(model => supportsNativeToolChanges(model.compat)) ? context.stored!.checkedAt! : 0;
          } });
        }
        return;
      }
      if (!context.force && Date.now() - refreshedAt < 15 * 60_000) return;
      // Discovery fails by itself after 10 silent seconds, or later while Claude
      // Code refreshes the login. This deadline only ends what neither covers.
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(60_000)]);
      try {
        const [{ discoverModels }, { loadWebCatalog }] = await Promise.all([
          import("./discovery.js"), import("./web-catalog.js"),
        ]);
        const picker = await discoverModels(signal);
        const result = await loadWebCatalog(picker, AbortSignal.any([signal, AbortSignal.timeout(12_000)]));
        signal.throwIfAborted();
        // A page that did not load keeps the last confirmed answer: losing it would
        // change the request shape of running conversations. A page that loaded
        // and no longer confirms the feature turns it off.
        const confirmed = new Set(result.toolChangesUnread
          ? models.filter(model => supportsNativeToolChanges(model.compat)).map(model => model.id) : []);
        const refreshed = result.models.map((model): Model<Api> =>
          confirmed.has(model.id) ? { ...model, compat: { supportsMidConvoToolChanges: true } } : model);
        const accepted = await context.publish({ persist: { models: refreshed, checkedAt: Date.now() }, update: () => {
          models = refreshed.map(withPromptCache);
          refreshedAt = result.toolChangesUnread ? 0 : Date.now();
        } });
        if (!accepted) return;
        if (result.warnings.length) {
          report(`Claude Native excluded models with incomplete metadata:\n${result.warnings.join("\n")}`);
        }
        const withheld = [
          ...(result.toolChangesWithheld === null ? []
            : [`mid-conversation tool changes ${confirmed.size ? "left as last confirmed" : "off"}: ${result.toolChangesWithheld}`]),
          ...(result.levelsWithheld === null ? [] : [result.levelsWithheld]),
        ];
        if (withheld.length) report(`Claude Native could not confirm optional features:\n${withheld.join("\n")}`);
        if (!result.models.length) throw new Error("No Claude models have complete, verified metadata");
      } catch (error) {
        if (context.signal.aborted) throw error;
        await context.publish({ persist: null, update: () => { models = []; refreshedAt = 0; } });
        const message = `Claude Native catalog refresh failed: ${error instanceof Error ? error.message : error}. No pinned fallback is used.`;
        report(message);
        throw new Error(message, { cause: error });
      }
    },
    stream: (model, context, options) => streamSimple(current(model), context, options as SimpleStreamOptions),
    streamSimple: (model, context, options) => streamSimple(current(model), context, options),
  };
}

/**
 * Pi keeps the model object a session started with, so a refreshed capability
 * would reach an open session only when the user selects the model again. The
 * model's own settings, such as an override in models.json, win. So a session
 * that started with the capability keeps it when a refresh withdraws it:
 * turning it off would change `system` and `tools` in a running conversation.
 */
export function withCatalogCompat(model: Model<Api>, catalog: readonly Model<Api>[]): Model<Api> {
  const compat = catalog.find(({ id }) => id === model.id)?.compat;
  return compat ? { ...model, compat: { ...compat, ...model.compat } } : model;
}

function withPromptCache(model: Model<Api>): Model<Api> {
  const { promptCache: _stale, ...rest } = model;
  const promptCache = declaredPromptCache(process.env, nativeModel(model.id, model.contextWindow));
  return promptCache ? { ...rest, promptCache } : rest;
}

export function streamSimple(
  model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  return lazyStream(model, async () => {
    const { streamClaudeNative } = await import("./stream.js");
    return streamClaudeNative(model, context, options);
  });
}
