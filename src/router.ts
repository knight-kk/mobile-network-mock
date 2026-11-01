import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { AndroidMockError, asError } from './errors.ts';
import { samePattern, urlMatches } from './match.ts';
import { isLosslessUtf8, parseMultipartParts, truncateUtf8Prefix } from './multipart.ts';
import type {
  AndroidRequest,
  AndroidResponse,
  AndroidRoute,
  ProxyDecision,
  ProxyObservedResponse,
  ProxyRequest,
  RequestLogEntry,
  RouteContinueOverrides,
  RouteFulfillResponse,
  RouteHandler,
} from './types.ts';

const FULFILL_KEYS = new Set(['status', 'headers', 'contentType', 'json', 'body', 'path']);
const CONTINUE_KEYS = new Set(['url', 'method', 'headers', 'postData']);

/** Bodies longer than this are cut in the request log; the device gets them in full. */
const LOG_BODY_LIMIT = 4 * 1024;
/** Recorded requests kept per attempt; the oldest are dropped past this. */
const MAX_LOG_ENTRIES = 2000;

const MIME: Record<string, string> = {
  json: 'application/json',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xml: 'application/xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
};

interface Registered {
  readonly pattern: string | RegExp;
  readonly handler: RouteHandler;
}

interface Waiter {
  readonly pattern: string | RegExp;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (response: AndroidResponse) => void;
  readonly reject: (error: Error) => void;
}

/** Mutable view of a log entry; the public `RequestLogEntry` exposes it readonly. */
type MutableLogEntry = { -readonly [K in keyof RequestLogEntry]: RequestLogEntry[K] };

/** A `continued` request still waiting for `observeResponse` to record its response. */
interface PendingResponse {
  readonly entry: MutableLogEntry;
  readonly flowId?: string;
  /** URL a response for this request carries: the continue override, or the request URL. */
  readonly url: string;
  readonly startedAtMs: number;
}

/**
 * Attempt-scoped route stack. Newest route runs first. `continue` leaves the
 * stack; `fallback` tries the route registered before this one.
 */
export class RouteTable {
  private readonly routes: Registered[] = [];
  private readonly waiters: Waiter[] = [];
  private readonly log: MutableLogEntry[] = [];
  private readonly pendingResponses: PendingResponse[] = [];
  private fallbackIds = 0;
  private warnedOverflow = false;
  private handlerError: Error | undefined;
  private inflight = 0;
  private idle: (() => void) | undefined;

  route(pattern: string | RegExp, handler: RouteHandler): void {
    this.assertPattern(pattern);
    if (typeof handler !== 'function') throw new AndroidMockError('route handler must be a function');
    this.routes.unshift({ pattern, handler });
  }

  unroute(pattern: string | RegExp): void {
    this.assertPattern(pattern);
    for (let i = this.routes.length - 1; i >= 0; i--) {
      if (samePattern(this.routes[i]!.pattern, pattern)) this.routes.splice(i, 1);
    }
  }

  /** Runs the stack for one intercepted request. Always returns a decision the proxy can apply. */
  async intercept(incoming: ProxyRequest): Promise<ProxyDecision> {
    this.inflight++;
    const startedAtMs = Date.now();
    const entry = this.startRecord(incoming, startedAtMs);
    try {
      const request = toRequest(incoming);
      const snapshot = this.routes.slice();
      for (const registered of snapshot) {
        if (!urlMatches(registered.pattern, request.url)) continue;
        const pattern = describePattern(registered.pattern);
        let decision: HandlerDecision;
        try {
          decision = await runHandler(registered, request);
        } catch (error) {
          this.note(asError(error));
          this.finishAborted(entry, pattern);
          return { action: 'abort' };
        }
        if (decision.kind === 'invalid') {
          this.note(decision.error);
          this.finishAborted(entry, pattern);
          return { action: 'abort' };
        }
        if (decision.kind === 'fallback') continue;
        if (decision.decision.action === 'fulfill') {
          this.finishFulfilled(entry, pattern, decision.decision, startedAtMs);
          // The addon does not report a response it synthesized, so waiters
          // hear about it here.
          this.observe({
            url: request.url,
            status: decision.decision.status,
            headers: lowerHeaders(decision.decision.headers),
            body: Buffer.from(decision.decision.body, 'base64'),
          });
          return decision.decision;
        }
        if (decision.decision.action === 'continue') {
          this.finishContinued(entry, pattern);
          this.trackPending(entry, incoming.flowId, decision.decision.url ?? request.url, startedAtMs);
          return decision.decision;
        }
        this.finishAborted(entry, pattern);
        return decision.decision;
      }
      this.finishContinued(entry, undefined);
      this.trackPending(entry, incoming.flowId, request.url, startedAtMs);
      return { action: 'continue' };
    } finally {
      this.inflight--;
      if (this.inflight === 0) this.idle?.();
    }
  }

  observeResponse(observed: ProxyObservedResponse): void {
    let body: Buffer;
    try {
      body = Buffer.from(observed.body, 'base64');
    } catch {
      body = Buffer.alloc(0);
    }
    this.observe({
      url: observed.url,
      status: observed.status,
      headers: lowerHeaders(observed.headers),
      body,
    });
    const pending = this.takePending(observed);
    if (!pending) return;
    const entry = pending.entry;
    const headers = lowerHeaders(observed.headers);
    entry.status = observed.status;
    entry.responseHeaders = headers;
    Object.assign(entry, describeResponseBody(body, headers));
    entry.durationMs = Date.now() - pending.startedAtMs;
  }

  waitForResponse(pattern: string | RegExp, timeoutMs: number): Promise<AndroidResponse> {
    this.assertPattern(pattern);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new AndroidMockError('waitForResponse timeout must be a positive number');
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        pattern,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.removeWaiter(waiter);
          reject(
            new AndroidMockError(
              `waitForResponse timed out waiting for ${describePattern(pattern)}. ` +
                'If mock routes are not being applied at all, the device may not trust the proxy: ' +
                'check that the mitmproxy CA certificate is installed and trusted (see the guidance prepareDevice prints).',
            ),
          );
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  takeError(): Error | undefined {
    const error = this.handlerError;
    this.handlerError = undefined;
    return error;
  }

  /**
   * Snapshot copy of every request recorded this attempt, oldest first. The
   * copy is detached from the table, so a caller can mutate it freely; the
   * table keeps filling the internal log until the attempt ends.
   */
  getRequestLog(): RequestLogEntry[] {
    return this.log.map((entry) => ({
      ...entry,
      requestHeaders: { ...entry.requestHeaders },
      ...(entry.responseHeaders ? { responseHeaders: { ...entry.responseHeaders } } : {}),
      ...(entry.requestBodyParts
        ? { requestBodyParts: entry.requestBodyParts.map((part) => ({ ...part })) }
        : {}),
    }));
  }

  /** Drops waiters and unmatched pending responses so a timed-out attempt leaves nothing behind. History is kept for the caller to drain. */
  close(): void {
    for (const waiter of this.waiters.splice(0)) clearTimeout(waiter.timer);
    this.pendingResponses.length = 0;
  }

  /** Resolves when no intercept is in the handler. Rejects if one is still running at the deadline. */
  drain(timeoutMs: number): Promise<void> {
    if (this.inflight === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.idle = undefined;
        reject(new AndroidMockError('a route handler was still running when the test ended'));
      }, timeoutMs);
      this.idle = () => {
        clearTimeout(timer);
        this.idle = undefined;
        resolve();
      };
    });
  }

  private observe(response: { url: string; status: number; headers: Record<string, string>; body: Buffer }): void {
    const matched = this.waiters.filter((waiter) => urlMatches(waiter.pattern, response.url));
    for (const waiter of matched) {
      this.removeWaiter(waiter);
      waiter.resolve(toResponse(response));
    }
  }

  private removeWaiter(waiter: Waiter): void {
    clearTimeout(waiter.timer);
    const index = this.waiters.indexOf(waiter);
    if (index >= 0) this.waiters.splice(index, 1);
  }

  private note(error: Error): void {
    this.handlerError ??= error;
  }

  private startRecord(incoming: ProxyRequest, startedAtMs: number): MutableLogEntry {
    const entry: MutableLogEntry = {
      id: incoming.flowId ?? `req-${++this.fallbackIds}`,
      startedAt: new Date(startedAtMs).toISOString(),
      method: incoming.method,
      url: incoming.url,
      requestHeaders: lowerHeaders(incoming.headers),
      mocked: false,
      action: 'continued',
    };
    Object.assign(entry, describeRequestBody(incoming.body, incoming.headers));
    this.pushRecord(entry);
    return entry;
  }

  private pushRecord(entry: MutableLogEntry): void {
    this.log.push(entry);
    if (this.log.length <= MAX_LOG_ENTRIES) return;
    this.log.splice(0, this.log.length - MAX_LOG_ENTRIES);
    if (this.warnedOverflow) return;
    this.warnedOverflow = true;
    console.warn(`[mobile-network-mock] the request log passed ${MAX_LOG_ENTRIES} entries; the oldest were dropped`);
  }

  private trackPending(entry: MutableLogEntry, flowId: string | undefined, url: string, startedAtMs: number): void {
    this.pendingResponses.push({ entry, flowId, url, startedAtMs });
  }

  /** Pairs an observed response with the earliest pending request, by flow id first, then by URL. */
  private takePending(observed: ProxyObservedResponse): PendingResponse | undefined {
    let index = -1;
    if (observed.flowId !== undefined) {
      index = this.pendingResponses.findIndex((pending) => pending.flowId === observed.flowId);
    }
    if (index < 0) index = this.pendingResponses.findIndex((pending) => pending.url === observed.url);
    if (index < 0) return undefined;
    return this.pendingResponses.splice(index, 1)[0];
  }

  private finishFulfilled(
    entry: MutableLogEntry,
    pattern: string,
    decision: Extract<ProxyDecision, { action: 'fulfill' }>,
    startedAtMs: number,
  ): void {
    const headers = lowerHeaders(decision.headers);
    entry.action = 'fulfilled';
    entry.mocked = true;
    entry.matchedPattern = pattern;
    entry.status = decision.status;
    entry.responseHeaders = headers;
    Object.assign(entry, describeResponseBody(Buffer.from(decision.body, 'base64'), headers));
    entry.durationMs = Date.now() - startedAtMs;
  }

  private finishContinued(entry: MutableLogEntry, pattern: string | undefined): void {
    entry.action = 'continued';
    if (pattern !== undefined) entry.matchedPattern = pattern;
  }

  private finishAborted(entry: MutableLogEntry, pattern: string): void {
    entry.action = 'aborted';
    entry.matchedPattern = pattern;
  }

  private assertPattern(pattern: string | RegExp): void {
    if (pattern instanceof RegExp) return;
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new AndroidMockError('route pattern must be a non-empty string or a RegExp');
    }
  }
}

type HandlerDecision =
  | { kind: 'done'; decision: ProxyDecision }
  | { kind: 'fallback' }
  | { kind: 'invalid'; error: AndroidMockError };

async function runHandler(registered: Registered, request: AndroidRequest): Promise<HandlerDecision> {
  let outcome: HandlerDecision | undefined;
  // Set synchronously on the first decision call, so a handler that fires
  // `void route.fulfill(...)` is still waited on after it returns.
  let trailing: Promise<void> | undefined;

  function claim(work: () => Promise<HandlerDecision>): Promise<void> {
    if (trailing) {
      const error = new AndroidMockError('route handler must call fulfill, continue, fallback, or abort exactly once');
      outcome = { kind: 'invalid', error };
      throw error;
    }
    trailing = work().then((decision) => {
      outcome = decision;
    });
    return trailing;
  }

  const route: AndroidRoute = {
    request,
    fulfill: (response) => claim(async () => ({ kind: 'done', decision: await buildFulfill(response) })),
    continue: (overrides) => claim(async () => ({ kind: 'done', decision: buildContinue(request, overrides) })),
    fallback: () => claim(async () => ({ kind: 'fallback' })),
    abort: () => claim(async () => ({ kind: 'done', decision: { action: 'abort' } })),
  };

  let handlerError: unknown;
  try {
    await registered.handler(route);
  } catch (error) {
    handlerError = error;
  }
  if (trailing) {
    try {
      await trailing;
    } catch (error) {
      handlerError ??= error;
    }
  }
  if (handlerError) throw asError(handlerError);
  if (!outcome) {
    throw new AndroidMockError(
      `route handler for ${describePattern(registered.pattern)} returned without fulfill, continue, fallback, or abort`,
    );
  }
  if (outcome.kind === 'invalid') throw outcome.error;
  return outcome;
}

async function buildFulfill(response: RouteFulfillResponse | undefined): Promise<ProxyDecision> {
  const options = response ?? {};
  rejectUnknown(options, FULFILL_KEYS, 'fulfill');
  const kinds = (['json', 'body', 'path'] as const).filter((key) => options[key] !== undefined);
  if (kinds.length > 1) {
    throw new AndroidMockError('fulfill takes only one of json, body, or path');
  }
  const status = options.status ?? 200;
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new AndroidMockError(`fulfill status must be an integer from 100 to 599, got ${String(options.status)}`);
  }
  const headers = copyHeaders(options.headers);

  let bytes = Buffer.alloc(0);
  let fallbackType: string | undefined;
  if (options.json !== undefined) {
    const encoded = JSON.stringify(options.json);
    if (encoded === undefined) throw new AndroidMockError('fulfill json must be JSON');
    bytes = Buffer.from(encoded, 'utf8');
    fallbackType = 'application/json';
  } else if (options.body !== undefined) {
    if (typeof options.body !== 'string') throw new AndroidMockError('fulfill body must be a string');
    bytes = Buffer.from(options.body, 'utf8');
    fallbackType = 'text/plain; charset=utf-8';
  } else if (options.path !== undefined) {
    if (typeof options.path !== 'string' || options.path.length === 0) {
      throw new AndroidMockError('fulfill path must be a file path');
    }
    const file = path.resolve(options.path);
    // Bytes, not text: a fixture image has to reach the app unchanged.
    bytes = await readFile(file);
    fallbackType = MIME[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream';
  }

  if (!hasHeader(headers, 'content-type')) {
    const contentType = options.contentType ?? fallbackType;
    if (contentType) headers['content-type'] = contentType;
  }
  stripHopByHop(headers);
  // Marks the response as mock-synthesized; an explicit `x-mock` from the
  // caller wins. The device ignores it, the request log and tests read it.
  if (!hasHeader(headers, 'x-mock')) headers['x-mock'] = 'hit';
  return { action: 'fulfill', status, headers, body: bytes.toString('base64') };
}

function buildContinue(request: AndroidRequest, overrides: RouteContinueOverrides | undefined): ProxyDecision {
  const options = overrides ?? {};
  rejectUnknown(options, CONTINUE_KEYS, 'continue');
  const decision: Extract<ProxyDecision, { action: 'continue' }> = { action: 'continue' };
  if (options.url !== undefined) {
    if (typeof options.url !== 'string' || options.url.length === 0) {
      throw new AndroidMockError('continue url must be a non-empty string');
    }
    decision.url = resolveContinueUrl(request.url, options.url);
  }
  if (options.method !== undefined) {
    if (typeof options.method !== 'string' || !/^[A-Za-z]+$/.test(options.method)) {
      throw new AndroidMockError('continue method must be an HTTP method token');
    }
    decision.method = options.method.toUpperCase();
  }
  if (options.headers !== undefined) decision.headers = copyHeaders(options.headers);
  if (options.postData !== undefined) {
    if (typeof options.postData !== 'string') throw new AndroidMockError('continue postData must be a string');
    decision.body = Buffer.from(options.postData, 'utf8').toString('base64');
  }
  return decision;
}

function resolveContinueUrl(current: string, override: string): string {
  let next: URL;
  let previous: URL;
  try {
    previous = new URL(current);
    next = new URL(override, current);
  } catch {
    throw new AndroidMockError(`continue url is not a URL: ${override}`);
  }
  if (next.protocol !== 'http:' && next.protocol !== 'https:') {
    throw new AndroidMockError(`continue url scheme ${next.protocol} is not allowed`);
  }
  // The proxy certificate and the allow-list are per scheme. Switching
  // http to https (or the reverse) would leave the device talking to a
  // different transport than the one the app opened.
  if (next.protocol !== previous.protocol) {
    throw new AndroidMockError(`continue url must keep the request scheme ${previous.protocol}`);
  }
  return next.toString();
}

function toRequest(incoming: ProxyRequest): AndroidRequest {
  const headers = lowerHeaders(incoming.headers);
  const request: AndroidRequest = {
    url: incoming.url,
    method: incoming.method.toUpperCase(),
    headers,
  };
  if (incoming.body === null) return request;
  const raw = Buffer.from(incoming.body, 'base64');
  if (isLosslessUtf8(raw)) return { ...request, postData: raw.toString('utf8') };
  return { ...request, postDataBase64: incoming.body };
}

/**
 * Request body fields for the log: UTF-8 text when lossless, binary flag
 * otherwise, cut past the limit. A multipart body is additionally parsed
 * into `requestBodyParts` from the full body, before any truncation.
 */
function describeRequestBody(body: string | null, headers: Readonly<Record<string, string>>): Partial<MutableLogEntry> {
  if (body === null || body.length === 0) return {};
  let raw: Buffer;
  try {
    raw = Buffer.from(body, 'base64');
  } catch {
    return { requestBodyIsBinary: true };
  }
  if (raw.length === 0) return {};
  // Bodies past the addon's 8 MB cap arrive as null above, so this parse
  // always sees the complete body.
  const parts = parseMultipartParts(headerValue(headers, 'content-type'), raw);
  const recorded = parts ? { requestBodyParts: parts } : {};
  if (!isLosslessUtf8(raw)) return { requestBodyIsBinary: true, ...recorded };
  if (raw.length > LOG_BODY_LIMIT) {
    return { requestBody: truncateUtf8Prefix(raw, LOG_BODY_LIMIT), requestBodyTruncated: true, ...recorded };
  }
  return { requestBody: raw.toString('utf8'), ...recorded };
}

/**
 * Response body fields for the log. Only a text-like `content-type` is kept
 * as text; anything else (or text that is not valid UTF-8) is flagged binary.
 */
function describeResponseBody(bytes: Buffer, headers: Readonly<Record<string, string>>): Partial<MutableLogEntry> {
  if (bytes.length === 0) return {};
  if (!isTextualContentType(headers['content-type'])) return { responseBodyIsBinary: true };
  if (bytes.length > LOG_BODY_LIMIT) {
    return { responseBody: truncateUtf8Prefix(bytes, LOG_BODY_LIMIT), responseBodyTruncated: true };
  }
  if (!isLosslessUtf8(bytes)) return { responseBodyIsBinary: true };
  return { responseBody: bytes.toString('utf8') };
}

function isTextualContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const base = contentType.split(';', 1)[0]!.trim().toLowerCase();
  if (base.startsWith('text/')) return true;
  return base.endsWith('+json') || base.endsWith('+xml') || TEXTUAL_TYPES.has(base);
}

const TEXTUAL_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-www-form-urlencoded',
]);

function toResponse(response: { url: string; status: number; headers: Record<string, string>; body: Buffer }): AndroidResponse {
  return {
    url: response.url,
    status: response.status,
    headers: response.headers,
    async json<T>(): Promise<T> {
      const text = response.body.toString('utf8');
      try {
        return JSON.parse(text) as T;
      } catch (error) {
        throw new AndroidMockError(`response body is not JSON: ${asError(error).message}`);
      }
    },
    async text(): Promise<string> {
      return response.body.toString('utf8');
    },
  };
}

function copyHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  if (headers === undefined) return {};
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new AndroidMockError('headers must be an object of strings');
  }
  const copy: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string') throw new AndroidMockError(`header ${name} must be a string`);
    if (name.length === 0 || /[\r\n:]/.test(name) || /[\r\n]/.test(value)) {
      throw new AndroidMockError(`header ${name} is not a single header line`);
    }
    copy[name] = value;
  }
  return copy;
}

function lowerHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const copy: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) copy[name.toLowerCase()] = value;
  return copy;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const wanted = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === wanted);
}

/** Case-insensitive single header lookup; undefined when absent. */
function headerValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function stripHopByHop(headers: Record<string, string>): void {
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'content-length' || lower === 'transfer-encoding') delete headers[name];
  }
}

function rejectUnknown(options: object, allowed: Set<string>, what: string): void {
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) throw new AndroidMockError(`${what} does not take \`${key}\``);
  }
}

function describePattern(pattern: string | RegExp): string {
  return pattern instanceof RegExp ? pattern.toString() : pattern;
}
