/**
 * Request-scoped native HTTP admission relay.
 *
 * The relay binds an ephemeral loopback port with a random per-request route.
 * It forwards the first upstream Messages request, plus one retry after a 401
 * authentication error, and rejects other native recovery or retry attempts
 * locally. Native authentication and identity headers pass
 * through memory; they are never logged or persisted.
 *
 * Only HTTP transfer encoding changes. Request identity and payload stay
 * native.
 */

import { ClientRequest, IncomingMessage, Server, ServerResponse, createServer } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { Socket } from "node:net";
import { deepClone, isRecord } from "./types.js";
import type { NativeAssistantMessage, NativeUsage } from "./types.js";
import type { JsonValue } from "@earendil-works/pi-ai/compat";

import { upstreamAgent } from "./upstream-agent.js";

const ERROR_BODY_CAP = 64 * 1024;
const REQUEST_BODY_CAP = 512 * 1024 * 1024;

/** Blank line ending an SSE frame. Not global, so `exec` always searches from the start. */
const FRAME_END = /\r?\n\r?\n/;

/** Block field each streamed text-like delta appends to. */
const DELTA_FIELDS = new Map<unknown, "text" | "thinking" | "signature">([
  ["text_delta", "text"],
  ["thinking_delta", "thinking"],
  ["signature_delta", "signature"],
]);

/** JSON's short escapes for control characters; the rest become `\u00XX`. */
const CONTROL_ESCAPES: Record<string, string> = { "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r" };

/**
 * Escape raw control characters (U+0000 to U+001F) inside JSON strings, the
 * leniency of Python's `json.loads(strict=False)`. Characters outside strings
 * are left alone, so JSON that is otherwise invalid or cut off still fails.
 */
function escapeControlCharsInStrings(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of raw) {
    if (inString && !escaped && ch < " ") {
      out += CONTROL_ESCAPES[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
      continue;
    }
    if (escaped) escaped = false;
    else if (inString && ch === "\\") escaped = true;
    else if (ch === '"') inString = !inString;
    out += ch;
  }
  return out;
}

/**
 * Parse streamed tool input. The API can stream a raw control character, such
 * as a tab, inside an argument string, which strict `JSON.parse` rejects; such
 * input is parsed again with those characters escaped. A no-argument tool call
 * streams one input_json_delta with empty partial_json.
 */
export function parseStreamedToolInput(raw: string): JsonValue {
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw) as JsonValue;
  } catch (error) {
    const escaped = escapeControlCharsInStrings(raw);
    if (escaped === raw) throw error;
    return JSON.parse(escaped) as JsonValue;
  }
}

/** Reconstructed upstream assistant message from the SSE stream. */
export class SseCapture {
  message: NativeAssistantMessage | null = null;
  complete = false;
  private pending = "";
  private decoder = new TextDecoder();
  private arguments: Map<number, string> = new Map();
  /**
   * Names of tool calls whose streamed arguments are not valid JSON. Anthropic
   * does not validate streamed tool input, so a reply cut off at max_tokens can
   * end inside one. Such a call is dropped from the message, never run with
   * guessed arguments.
   */
  readonly unparsed: string[] = [];
  private cut = new Set<number>();

  feed(chunk: Buffer): void {
    this.pending += this.decoder.decode(chunk, { stream: true });
    for (let match = FRAME_END.exec(this.pending); match; match = FRAME_END.exec(this.pending)) {
      const frame = this.pending.slice(0, match.index);
      this.pending = this.pending.slice(match.index + match[0].length);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) {
        this.event(JSON.parse(data) as Record<string, unknown>);
      }
    }
  }

  private event(event: Record<string, unknown>): void {
    switch (event["type"]) {
      case "message_start":
        this.onStart(event);
        break;
      case "content_block_start":
        this.onBlockStart(event);
        break;
      case "content_block_delta":
        this.onBlockDelta(event);
        break;
      case "content_block_stop":
        this.onBlockStop(event);
        break;
      case "message_delta":
        this.onDelta(event);
        break;
      case "message_stop":
        this.onStop();
        break;
      default:
        break;
    }
  }

  private onStart(event: Record<string, unknown>): void {
    this.message = deepClone(event["message"] as NativeAssistantMessage);
  }

  private onBlockStart(event: Record<string, unknown>): void {
    if (!this.message) {
      return;
    }
    this.message.content.push(
      deepClone(event["content_block"] as NativeAssistantMessage["content"][number]),
    );
  }

  private onBlockDelta(event: Record<string, unknown>): void {
    if (!this.message) {
      return;
    }
    const delta = event["delta"] as Record<string, unknown>;
    const index = event["index"] as number;
    const block = this.message.content[index] as Record<string, unknown> | undefined;
    if (!block || !isRecord(delta)) {
      return;
    }
    const field = DELTA_FIELDS.get(delta["type"]);
    if (field) {
      block[field] = `${block[field] ?? ""}${delta[field] ?? ""}`;
    } else if (delta["type"] === "input_json_delta") {
      const prev = this.arguments.get(index) ?? "";
      this.arguments.set(index, prev + String(delta["partial_json"] ?? ""));
    } else if (delta["type"] === "citations_delta") {
      const citations = Array.isArray(block["citations"])
        ? (block["citations"] as unknown[])
        : [];
      citations.push(deepClone(delta["citation"]));
      block["citations"] = citations;
    }
  }

  private onBlockStop(event: Record<string, unknown>): void {
    if (!this.message) {
      return;
    }
    const index = event["index"] as number;
    const raw = this.arguments.get(index);
    if (raw !== undefined) {
      this.arguments.delete(index);
      const block = this.message.content[index] as Record<string, unknown>;
      try {
        block["input"] = parseStreamedToolInput(raw);
      } catch {
        this.cut.add(index);
      }
    }
  }

  private onDelta(event: Record<string, unknown>): void {
    if (!this.message) {
      return;
    }
    const delta = event["delta"];
    if (isRecord(delta)) {
      Object.assign(this.message, deepClone(delta));
    }
    const usage = event["usage"];
    if (isRecord(usage) && isRecord(this.message.usage)) {
      Object.assign(this.message.usage, deepClone(usage));
    }
  }

  private onStop(): void {
    if (this.message && this.cut.size > 0) {
      const content = this.message.content as Array<Record<string, unknown>>;
      if (this.message.stop_reason !== "max_tokens") {
        throw new Error(
          `Upstream tool input is not valid JSON (stop_reason ${String(this.message.stop_reason)})`,
        );
      }
      for (const index of this.cut) this.unparsed.push(String(content[index]?.["name"] ?? ""));
      this.message.content = content.filter((_, index) => !this.cut.has(index)) as typeof this.message.content;
      // Leave onStop safe to repeat: the indices no longer match the filtered content.
      this.cut.clear();
    }
    this.complete = Boolean(
      this.message?.stop_reason && this.arguments.size === 0,
    );
  }
}

export interface RelayRequestOptions {
  /** Rewrite the admitted request body before it reaches the upstream. */
  transformRequest?: ((body: Buffer) => Buffer) | undefined;
  /** Extra `anthropic-beta` values for the admitted request. */
  betas?: string[] | undefined;
}

export interface UpstreamTarget {
  scheme: "https:" | "http:";
  host: string;
  port: number;
  path: string;
}

/** Parse and validate the upstream. HTTP is allowed only for loopback fixtures. */
export function parseUpstream(raw: string): UpstreamTarget {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid native upstream URL: ${raw}`);
  }
  const host = url.hostname.toLowerCase();
  const loopback =
    host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    !host ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Native upstream must be HTTPS or a loopback HTTP fixture",
    );
  }
  const defaultPort = url.protocol === "https:" ? 443 : 80;
  return {
    scheme: url.protocol as "https:" | "http:",
    host: url.hostname,
    port: url.port ? Number(url.port) : defaultPort,
    path: url.pathname.replace(/\/$/, ""),
  };
}

/** Relay stage reached when a failure was first recorded. */
export type RelayFailurePhase =
  /** Reading the native request body, before any upstream contact. */
  | "request-body"
  /** Before the upstream socket connected: no request bytes reached upstream. */
  | "connect"
  /** Connected, before upstream response headers arrived. */
  | "request"
  /** After upstream response headers arrived. */
  | "response";

/** One address-level connection error, e.g. from an `AggregateError`. */
export type RelayFailureCause = {
  code: string | null;
  syscall: string | null;
  address: string | null;
  port: number | null;
};

/**
 * Structured, bounded relay failure. It carries error names, system error
 * codes, and the upstream addresses Node tried, never request or response
 * content. Messages are kept only for errors the relay raises itself.
 */
export type RelayFailure = RelayFailureCause & {
  name: string;
  phase: RelayFailurePhase;
  message: string | null;
  /** Inner errors of an `AggregateError` (at most MAX_FAILURE_CAUSES). */
  causes: RelayFailureCause[];
};

const MAX_FAILURE_CAUSES = 8;
const MAX_FAILURE_FIELD = 200;

/** Errors the relay raises itself; their fixed messages are safe to report. */
class RelayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayError";
  }
}

function bounded(value: unknown): string | null {
  return typeof value === "string" && value ? value.slice(0, MAX_FAILURE_FIELD) : null;
}

function failureCause(error: unknown): RelayFailureCause {
  const record = isRecord(error) ? error : {};
  const port = record["port"];
  return {
    code: bounded(record["code"]),
    syscall: bounded(record["syscall"]),
    address: bounded(record["address"]),
    port: typeof port === "number" && Number.isInteger(port) ? port : null,
  };
}

/**
 * Describe a relay failure without request or response content. Whether it
 * is an unsent failure is judged from every inner error, before the record
 * keeps only the first MAX_FAILURE_CAUSES.
 */
export function describeRelayFailure(
  error: unknown,
  phase: RelayFailurePhase,
): { failure: RelayFailure; unsent: boolean } {
  const inner =
    error instanceof AggregateError && Array.isArray(error.errors) ? error.errors : [];
  const full: RelayFailure = {
    name: error instanceof Error ? bounded(error.name) ?? "Error" : typeof error,
    phase,
    message: error instanceof RelayError ? error.message : null,
    ...failureCause(error),
    causes: inner.map(failureCause),
  };
  return {
    failure: { ...full, causes: full.causes.slice(0, MAX_FAILURE_CAUSES) },
    unsent: isUnsentFailure(full),
  };
}

/** Message of the relay's own upstream timeout. */
const UPSTREAM_TIMEOUT = "Upstream request timed out";

/** Socket and DNS error codes of a connection attempt that may succeed later. */
const TRANSIENT_CONNECT_CODES = new Set([
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
]);

/**
 * True for an unsent failure: a transient error while connecting, before any
 * request bytes reached upstream. TLS, configuration, unknown and local
 * errors are excluded, and an `AggregateError` counts only when every address
 * failed transiently. Pass the failure before its causes are capped.
 */
export function isUnsentFailure(failure: RelayFailure): boolean {
  if (failure.phase !== "connect") return false;
  if (failure.name === "RelayError") return failure.message === UPSTREAM_TIMEOUT;
  const transient = (code: string | null): boolean => code !== null && TRANSIENT_CONNECT_CODES.has(code);
  if (failure.causes.length === 0) return transient(failure.code);
  // An `AggregateError` may carry no code of its own; each address must have one.
  return (failure.code === null || transient(failure.code)) &&
    failure.causes.every((cause) => transient(cause.code));
}

/** One-line form for error messages, e.g. `AggregateError ECONNREFUSED during connect [...]`. */
export function formatRelayFailure(failure: RelayFailure): string {
  const endpoint = ({ address, port }: RelayFailureCause): string => {
    if (address === null) return "";
    const host = address.includes(":") ? `[${address}]` : address;
    return port === null ? host : `${host}:${port}`;
  };
  const describe = (cause: RelayFailureCause): string =>
    [cause.code, cause.syscall, endpoint(cause)].filter(Boolean).join(" ");
  const own = describe(failure);
  return (
    failure.name +
    (failure.message ? ` (${failure.message})` : "") +
    (own ? ` ${own}` : "") +
    ` during ${failure.phase}` +
    (failure.causes.length > 0
      ? ` [${failure.causes.map((cause) => describe(cause) || "unknown").join("; ")}]`
      : "")
  );
}

/** Response header Anthropic sets when replayed thinking no longer matches the history before it. */
const PREFIX_MISMATCH_HEADER = "anthropic-thinking-prefix-mismatch";

/** What the header names; null for a field that is missing or not a plain identifier. */
export type ThinkingPrefixMismatch = {
  kind: string | null;
  pattern: string | null;
  block: string | null;
};

/**
 * Read `kind=…; pattern=…; block=messages.5.content.0; …`. The header is
 * undocumented, so only these fields are kept, and only as identifiers.
 */
export function parsePrefixMismatch(value: string | string[] | undefined): ThinkingPrefixMismatch | null {
  if (value === undefined) return null;
  const parts = (Array.isArray(value) ? value.join(";") : value).split(";").map((part) => part.trim());
  const field = (name: string): string | null => {
    const raw = parts.find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
    return raw !== undefined && /^[A-Za-z0-9_.-]{1,80}$/.test(raw) ? raw : null;
  };
  return { kind: field("kind"), pattern: field("pattern"), block: field("block") };
}

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "proxy-authorization",
  "proxy-connection",
  "accept-encoding",
]);

export class AdmissionRelay {
  readonly url: string;
  readonly ready: Promise<void>;
  /** Admitted requests: 1, or 2 after an auth-refresh retry. */
  admitted = 0;
  denied = 0;
  /** Requests to this call's route under `/v1/messages/`; answered 404, never forwarded. */
  rejectedSubpaths = 0;
  /** The admitted response's prefix-mismatch header, if any. */
  thinkingPrefixMismatch: ThinkingPrefixMismatch | null = null;
  status: number | null = null;
  requestId: string | null = null;
  /** First relay failure, if any; later failures do not replace it. */
  failure: RelayFailure | null = null;
  /** Whether `failure` is an unsent failure, judged from all its inner errors. */
  unsentFailure = false;
  capture = new SseCapture();
  errorBody = Buffer.alloc(0);
  /** Fired when the admitted upstream response headers arrive. */
  onUpstreamResponse: ((status: number, headers: Record<string, string>) => void) | null = null;
  /** Fired when the request is handed to the upstream HTTP client. */
  onUpstreamRequestStarted: (() => void) | null = null;
  /** Fired on the first upstream response data chunk. */
  onUpstreamFirstData: (() => void) | null = null;
  /** Fired when the upstream response ends. */
  onUpstreamResponseEnded: (() => void) | null = null;
  requestBodyBytes: number | null = null;
  upstreamConnectionReused: boolean | null = null;

  private server: Server;
  private readonly target: UpstreamTarget;
  private readonly timeoutMs: number;
  private readonly route: string;
  private readonly transformRequest: ((body: Buffer) => Buffer) | undefined;
  private readonly betas: string[];
  private cancelled = false;
  private sockets = new Set<Socket>();
  private activeUpstream: ClientRequest | null = null;
  private closing: Promise<void> | null = null;
  private phase: RelayFailurePhase = "request-body";
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;

  private constructor(
    target: UpstreamTarget,
    timeoutMs: number,
    options: RelayRequestOptions,
  ) {
    this.target = target;
    this.timeoutMs = timeoutMs;
    this.transformRequest = options.transformRequest;
    this.betas = options.betas ?? [];
    this.route = `/admit/${randomBytes(32).toString("base64url")}`;
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server.on("connection", (socket) => {
      this.track(socket);
    });
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.server.once("error", (error) => this.rejectReady(error as Error));
    this.server.listen(0, "127.0.0.1", () => {
      const address = this.server.address();
      if (address === null || typeof address === "string") {
        this.rejectReady(new Error("Admission relay failed to bind"));
        return;
      }
      this.resolveReady();
    });
    // The relay must never keep the Pi process alive on its own.
    this.server.unref();
    this.url = "";
  }

  /** Bind the relay. `transformRequest` is the only payload hook (`src/native-rewrite.ts`). */
  static async create(
    upstream: string,
    timeoutMs: number,
    options: RelayRequestOptions = {},
  ): Promise<AdmissionRelay> {
    const relay = new AdmissionRelay(parseUpstream(upstream), timeoutMs, options);
    await relay.ready;
    const address = relay.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Admission relay failed to bind");
    }
    (relay as { url: string }).url =
      `http://127.0.0.1:${address.port}${relay.route}`;
    return relay;
  }

  get used(): boolean {
    return this.admitted > 0;
  }

  /** The upstream's own message for a non-200 answer, "" when none was captured. */
  errorText(): string {
    const message = this.upstreamError()?.["message"];
    return typeof message === "string" ? message : this.errorBody.toString("utf-8");
  }

  private upstreamError(): Record<string, unknown> | undefined {
    try {
      const answer = JSON.parse(this.errorBody.toString("utf-8")) as unknown;
      return isRecord(answer) && isRecord(answer["error"]) ? answer["error"] : undefined;
    } catch {
      return undefined;
    }
  }

  abort(): void {
    this.cancelled = true;
    this.activeUpstream?.destroy(new RelayError("Admission relay aborted"));
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // Peer may have closed between the read and cancellation.
      }
    }
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.abort();
      this.closing = new Promise((resolve, reject) => {
        this.server.close((error) => error ? reject(error) : resolve());
      });
    }
    return this.closing;
  }

  private recordFailure(error: unknown): void {
    if (this.failure) return;
    const { failure, unsent } = describeRelayFailure(error, this.phase);
    this.failure = failure;
    this.unsentFailure = unsent;
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => {
      this.sockets.delete(socket);
    });
  }

  /**
   * After a 401 `authentication_error`, Claude Code refreshes its login and
   * re-issues the request once. Admit that retry once the 401 has ended
   * cleanly, and report only the retry's outcome.
   */
  private admitAuthRetry(): boolean {
    if (
      this.admitted !== 1 ||
      this.activeUpstream !== null ||
      this.failure !== null ||
      this.status !== 401 ||
      // A body past the cap was not read whole, so it cannot be judged.
      this.errorBody.length >= ERROR_BODY_CAP ||
      this.upstreamError()?.["type"] !== "authentication_error"
    ) {
      return false;
    }
    this.status = null;
    this.requestId = null;
    this.thinkingPrefixMismatch = null;
    this.failure = null;
    this.unsentFailure = false;
    this.capture = new SseCapture();
    this.errorBody = Buffer.alloc(0);
    this.phase = "request-body";
    this.requestBodyBytes = null;
    this.upstreamConnectionReused = null;
    return true;
  }

  private deny(res: ServerResponse): void {
    this.denied += 1;
    const body = Buffer.from(
      '{"type":"error","error":{"type":"invalid_request_error","message":"PI_MODEL_ADMISSION_CONSUMED"}}',
    );
    res.writeHead(400, {
      "Content-Type": "application/json",
      "Content-Length": body.length,
      Connection: "close",
    });
    res.end(body);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let path = "";
    try {
      path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      res.writeHead(404, { Connection: "close" });
      res.end();
      return;
    }
    const messages = `${this.route}/v1/messages`;
    if (path.length > messages.length + 1 && safeEqualPath(path.slice(0, messages.length + 1), `${messages}/`)) {
      this.rejectedSubpaths += 1;
    }
    if (
      req.method !== "POST" ||
      !safeEqualPath(path, messages) ||
      req.headers["origin"] !== undefined
    ) {
      req.resume();
      res.writeHead(404, { Connection: "close" });
      res.end();
      return;
    }
    // Synchronous check-and-set: atomic on the event loop.
    if (this.cancelled || (this.used && !this.admitAuthRetry())) {
      // Drain the body so the child sees a clean denial.
      req.resume();
      this.deny(res);
      return;
    }
    this.admitted += 1;

    let body: Buffer;
    try {
      body = await readBody(req, REQUEST_BODY_CAP);
    } catch (error) {
      this.recordFailure(error);
      res.writeHead(400, { Connection: "close" });
      res.end();
      return;
    }

    if (this.transformRequest) {
      try {
        body = this.transformRequest(body);
      } catch (error) {
        // Still before any upstream contact; a partial rewrite must not be sent.
        this.recordFailure(error);
        res.writeHead(500, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "Native request rewrite failed" } }));
        return;
      }
    }

    try {
      await this.forward(req, res, body);
    } catch (error) {
      this.recordFailure(error);
      if (!res.headersSent) {
        res.writeHead(502, { Connection: "close" });
      }
      try {
        res.end();
      } catch {
        // Child is gone; the failure field carries the diagnosis.
      }
    }
  }

  private forward(
    req: IncomingMessage,
    res: ServerResponse,
    body: Buffer,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.cancelled || res.destroyed) {
        reject(new RelayError("Admission relay closed before forwarding"));
        return;
      }
      this.phase = "connect";
      let settled = false;
      let responseEnded = false;
      const onTimeout = (): void => {
        upstream.destroy(new RelayError(UPSTREAM_TIMEOUT));
      };
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        upstream.removeListener("timeout", onTimeout);
        req.removeListener("aborted", onAborted);
        res.removeListener("close", onDownstreamClose);
        if (this.activeUpstream === upstream) this.activeUpstream = null;
        if (error) reject(error);
        else resolve();
      };
      const onAborted = (): void => {
        upstream.destroy(new RelayError("Native request aborted"));
      };
      const onDownstreamClose = (): void => {
        if (!responseEnded) {
          upstream.destroy(new RelayError("Native response closed before upstream completion"));
        }
      };
      this.requestBodyBytes = body.length;
      const headers: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) {
          continue;
        }
        headers[key] = value;
      }
      headers["accept-encoding"] = "identity";
      if (this.betas.length > 0) {
        const existing = Array.isArray(headers["anthropic-beta"])
          ? headers["anthropic-beta"].join(",")
          : String(headers["anthropic-beta"] ?? "");
        headers["anthropic-beta"] = [
          ...new Set([
            ...existing.split(",").map((value) => value.trim()).filter(Boolean),
            ...this.betas,
          ]),
        ].join(",");
      }
      const send =
        this.target.scheme === "https:" ? httpsRequest : httpRequest;
      const upstream = send(
        {
          host: this.target.host,
          port: this.target.port,
          path: `${this.target.path}/v1/messages`,
          method: "POST",
          agent: upstreamAgent(this.target.scheme),
          headers: { ...headers, "content-length": body.length },
          timeout: this.timeoutMs,
        },
        (upstreamRes) => {
          this.phase = "response";
          this.status = upstreamRes.statusCode ?? null;
          this.requestId =
            (upstreamRes.headers["request-id"] as string | undefined) ??
            (upstreamRes.headers["x-request-id"] as string | undefined) ??
            null;
          this.thinkingPrefixMismatch = parsePrefixMismatch(upstreamRes.headers[PREFIX_MISMATCH_HEADER]);
          const passthrough: Record<string, string | string[]> = {};
          for (const [key, value] of Object.entries(upstreamRes.headers)) {
            if (
              value === undefined ||
              ["connection", "transfer-encoding", "server", "date"].includes(
                key.toLowerCase(),
              )
            ) {
              continue;
            }
            passthrough[key] = value;
          }
          try {
            if (this.onUpstreamResponse) {
              const flat: Record<string, string> = {};
              for (const [key, value] of Object.entries(passthrough)) {
                flat[key] = Array.isArray(value) ? value.join(", ") : value;
              }
              this.onUpstreamResponse(this.status ?? 502, flat);
            }
            res.writeHead(this.status ?? 502, passthrough);
          } catch (error) {
            upstream.destroy(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          let receivedData = false;
          upstreamRes.on("data", (chunk: Buffer) => {
            if (!receivedData) {
              receivedData = true;
              this.onUpstreamFirstData?.();
            }
            if (this.status === 200) {
              try {
                this.capture.feed(chunk);
              } catch (error) {
                this.recordFailure(error);
              }
            } else if (this.errorBody.length < ERROR_BODY_CAP) {
              // Bounded: keeps the rejection reason, never the whole stream.
              this.errorBody = Buffer.concat([
                this.errorBody,
                chunk.subarray(0, ERROR_BODY_CAP - this.errorBody.length),
              ]);
            }
            if (!res.write(chunk)) {
              upstreamRes.pause();
              res.once("drain", () => upstreamRes.resume());
            }
          });
          upstreamRes.on("end", () => {
            responseEnded = true;
            // Relinquish request ownership before callbacks or cleanup can run.
            finish();
            this.onUpstreamResponseEnded?.();
            try {
              res.end();
            } catch {
              // Child went away; capture still holds the diagnosis.
            }
          });
          // Settle from the response side too: once the response has started,
          // a dropped connection closes the request before the response
          // reports the error, and a closed request emits no `error`.
          const failResponse = (error: Error): void => {
            upstream.destroy(error);
            finish(error);
          };
          upstreamRes.on("error", failResponse);
          upstreamRes.on("close", () => {
            if (!responseEnded) failResponse(new RelayError("Upstream response ended prematurely"));
          });
        },
      );
      this.activeUpstream = upstream;
      upstream.once("socket", (socket: Socket) => {
        this.upstreamConnectionReused = upstream.reusedSocket;
        // A pooled socket is already connected. A new one is ready only after
        // TCP connect, and for HTTPS after the TLS handshake: no request bytes
        // reach upstream before then.
        const connected = (): void => {
          if (this.phase === "connect") this.phase = "request";
        };
        if (upstream.reusedSocket) connected();
        else if (this.target.scheme === "https:") socket.once("secureConnect", connected);
        else if (socket.connecting) socket.once("connect", connected);
        else connected();
      });
      upstream.once("timeout", onTimeout);
      upstream.on("error", finish);
      req.once("aborted", onAborted);
      res.once("close", onDownstreamClose);
      this.onUpstreamRequestStarted?.();
      upstream.end(body);
    });
  }
}

function readBody(req: IncomingMessage, cap: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > cap) {
        reject(new RelayError("Request body exceeds relay cap"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function safeEqualPath(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export type { NativeUsage };
