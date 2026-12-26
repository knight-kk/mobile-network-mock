export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | { [key: string]: JsonValue } | JsonValue[];

/**
 * One of `json`, `body`, or `path`, or none for an empty body. `path` is read
 * from the project root. Its `Content-Type` follows the extension unless
 * `contentType` or a `content-type` header sets one.
 */
export type RouteFulfillResponse = {
  status?: number;
  headers?: Record<string, string>;
  /** Sets the `Content-Type` response header. */
  contentType?: string;
} & (
  | { json: JsonValue; body?: never; path?: never }
  | { body: string; json?: never; path?: never }
  | { path: string; json?: never; body?: never }
  | { body?: never; json?: never; path?: never }
);

/** What `continue` changes about the request before it goes to the network. */
export interface RouteContinueOverrides {
  /**
   * Resolved against the intercepted URL. Must stay `http:` or `https:` and
   * must keep the request's scheme.
   */
  url?: string;
  /** Request method. */
  method?: string;
  /** Replaces every request header. */
  headers?: Record<string, string>;
  /** Request body. Omitted, the original body is kept. */
  postData?: string;
}

export interface AndroidRoute {
  /** The intercepted request. */
  readonly request: AndroidRequest;
  /** Fulfills the intercepted request once. */
  fulfill(response?: RouteFulfillResponse): Promise<void>;
  /** Sends the intercepted request to the network once, skipping every other route. */
  continue(overrides?: RouteContinueOverrides): Promise<void>;
  /** Hands the intercepted request to the route registered before this one, or the network when none matches. */
  fallback(): Promise<void>;
  /** Aborts the intercepted request once. */
  abort(): Promise<void>;
}

export interface AndroidRequest {
  readonly url: string;
  readonly method: string;
  /** Header names are lower-case. */
  readonly headers: Readonly<Record<string, string>>;
  /** UTF-8 body. Absent when the request has no body or the body is not UTF-8. */
  readonly postData?: string;
  /**
   * Base64 of the raw body, provided when the body exists but is not lossless
   * UTF-8 (multipart uploads, binary payloads). In that case `postData` is
   * absent because decoding to text would corrupt the bytes.
   */
  readonly postDataBase64?: string;
}

export interface AndroidResponse {
  /** Response URL. */
  readonly url: string;
  /** HTTP status. */
  readonly status: number;
  /** Response headers, lower-case names. */
  readonly headers: Readonly<Record<string, string>>;
  /** Parses the body as JSON. */
  json<T = unknown>(): Promise<T>;
  /** Reads the body as text. */
  text(): Promise<string>;
}

export type RouteHandler = (route: AndroidRoute) => void | Promise<void>;

/** Attempt-scoped network mock, shaped like the web `browser` route API. */
export interface AndroidNetwork {
  /** Adds a route. The newest route runs first. */
  route(pattern: string | RegExp, handler: RouteHandler): Promise<void>;
  /** Removes every route registered with this pattern. */
  unroute(pattern: string | RegExp): Promise<void>;
  /**
   * Resolves with the next matching response. Start it before the action
   * that sends the request. `timeout` is milliseconds.
   */
  waitForResponse(pattern: string | RegExp, options?: { timeout?: number }): Promise<AndroidResponse>;
  /** Snapshot copy of every request recorded in this attempt, oldest first. */
  getRequestLog(): RequestLogEntry[];
}

/** What the mitmproxy addon applies. Bodies are base64. */
export type ProxyDecision =
  | { action: 'fulfill'; status: number; headers: Record<string, string>; body: string }
  | {
      action: 'continue';
      url?: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    }
  | { action: 'abort' };

export interface ProxyRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Base64 body, or null when the request has no body. */
  readonly body: string | null;
  /** mitmproxy flow id, so the Node side can pair a request with its observed response. */
  readonly flowId?: string;
}

export interface ProxyObservedResponse {
  readonly url: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** Base64 body. Empty when the response has no body. */
  readonly body: string;
  /** mitmproxy flow id of the request this response answers. */
  readonly flowId?: string;
}

/** One parsed part returned by `parseMultipart`, preserving the raw payload bytes. */
export interface MultipartPart {
  /** Form field name from the part's Content-Disposition. Empty string when absent. */
  readonly name: string;
  /** Original filename for file parts (supports plain `filename` and RFC 5987 `filename*`). */
  readonly filename?: string;
  /** The part's own Content-Type. */
  readonly contentType?: string;
  /** Part headers with lower-case names. */
  readonly headers: Readonly<Record<string, string>>;
  /** Raw payload bytes of the part. */
  readonly body: Buffer;
  /** Decodes `body` as UTF-8 text. */
  text(): string;
}

/** Options for `session.createNetwork()`. */
export interface StandaloneNetworkOptions {
  /** Default timeout for `waitForResponse` in milliseconds. Default: 30000. */
  responseTimeout?: number;
  /** Enable interactive certificate assist on TLS failure. Default: TTY without CI. */
  interactive?: boolean;
}

/** Standalone network mock handle returned by `session.createNetwork()`. */
export interface StandaloneNetwork extends MobileNetwork {
  /** Deactivates this route table, drains in-flight handlers, and closes waiters. */
  close(): Promise<void>;
  /** Enables `await using network = session.createNetwork()`. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** One parsed part of a `multipart/form-data` request body, for the request log. */
export interface RequestBodyPart {
  /** Form field name from the part's Content-Disposition. Empty string when absent. */
  readonly name: string;
  /** Original filename for file parts. */
  readonly filename?: string;
  /** The part's own Content-Type. */
  readonly contentType?: string;
  /** Part payload size in bytes. */
  readonly size: number;
  /** Text of a UTF-8 part, up to 2048 bytes per part (longer values are truncated and flagged). */
  readonly text?: string;
  readonly truncated?: boolean;
  /** True when the part payload is not lossless UTF-8 (images, zip, ...). */
  readonly isBinary?: boolean;
}

/** One recorded request of an attempt, as returned by `getRequestLog`. */
export interface RequestLogEntry {
  /** Flow id from mitmproxy, or a fallback `req-<n>` counter id when absent. */
  readonly id: string;
  /** ISO timestamp when the proxy saw the request. */
  readonly startedAt: string;
  /** Request-to-response latency; undefined when no response was observed. */
  readonly durationMs?: number;
  readonly method: string;
  readonly url: string;
  /** Lower-case header names. */
  readonly requestHeaders: Readonly<Record<string, string>>;
  /**
   * UTF-8 request body; undefined when the body is binary or absent. Bodies
   * over 4 KB are cut to the limit and flagged with `requestBodyTruncated`.
   */
  readonly requestBody?: string;
  readonly requestBodyIsBinary?: boolean;
  readonly requestBodyTruncated?: boolean;
  /** Parsed parts of a multipart/form-data request body. Absent when the body is not multipart or cannot be parsed. */
  readonly requestBodyParts?: readonly RequestBodyPart[];
  /** True when a route fulfilled the request. */
  readonly mocked: boolean;
  /**
   * 'fulfilled' | 'continued' | 'aborted'. A continued request with no
   * observed response keeps status undefined.
   */
  readonly action: 'fulfilled' | 'continued' | 'aborted';
  /**
   * Description of the route pattern that handled the request; undefined when
   * it went straight to the network.
   */
  readonly matchedPattern?: string;
  readonly status?: number;
  /** Lower-case header names. */
  readonly responseHeaders?: Readonly<Record<string, string>>;
  /**
   * UTF-8 response body; undefined when the body is binary or absent. Bodies
   * over 4 KB are cut to the limit and flagged with `responseBodyTruncated`.
   */
  readonly responseBody?: string;
  readonly responseBodyIsBinary?: boolean;
  readonly responseBodyTruncated?: boolean;
}

export type MobileRoute = AndroidRoute;
export type MobileRequest = AndroidRequest;
export type MobileResponse = AndroidResponse;
export type MobileNetwork = AndroidNetwork;
