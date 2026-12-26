import { MobileMockError } from './errors.ts';
import type { MobileRequest, MultipartPart, RequestBodyPart } from './types.ts';

/**
 * Request-body helpers for both route handlers and the request log:
 * UTF-8 classification, bounded text extraction, `multipart/form-data`
 * parsing, and `application/x-www-form-urlencoded` parsing.
 *
 * `parseMultipartParts` (used by the request log) is best-effort and never
 * throws. `parseMultipart` and `parseFormUrlEncoded` are the public APIs for
 * route handlers and tests.
 */

/** Per-part text cap in bytes, independent of the 4 KB whole-body log limit. */
const PART_TEXT_LIMIT = 2048;
/** Parts parsed per body at most; a body with more stops is treated as malformed. */
const MAX_PARTS = 1000;

const CRLF = Buffer.from('\r\n', 'utf8');
const HEADER_END = Buffer.from('\r\n\r\n', 'utf8');
const CLOSING_DASHES = Buffer.from('--', 'utf8');

/** Mutable view of a log part; the public `RequestBodyPart` exposes it readonly. */
type MutableLogPart = { -readonly [K in keyof RequestBodyPart]: RequestBodyPart[K] };

interface RawMultipartPart {
  readonly name: string;
  readonly filename?: string;
  readonly contentType?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: Buffer;
}

/** True when the bytes decode to UTF-8 and back without change. */
export function isLosslessUtf8(raw: Buffer): boolean {
  return Buffer.from(raw.toString('utf8'), 'utf8').equals(raw);
}

/** The longest UTF-8-valid prefix within the byte limit, so a cut never splits a code point. */
export function truncateUtf8Prefix(raw: Buffer, limit: number): string {
  for (let end = Math.min(raw.length, limit); end > 0; end--) {
    const slice = raw.subarray(0, end);
    if (isLosslessUtf8(slice)) return slice.toString('utf8');
  }
  return '';
}

/**
 * Parses a `multipart/form-data` request body for route handlers and tests,
 * preserving raw binary payload bytes.
 *
 * Accepts a `MobileRequest` (preferring `postDataBase64` over `postData` and
 * reading `content-type` from `request.headers`), a raw `Buffer`, or a UTF-8
 * `string`. When `contentType` is omitted or lacks a `boundary` parameter,
 * falls back to inferring the boundary from the first `--<boundary>` line
 * (matching OkHttp uploads).
 */
export function parseMultipart(input: MobileRequest | Buffer | string, contentType?: string): MultipartPart[] {
  let raw: Buffer;
  let resolvedContentType = contentType;
  if (isMobileRequest(input)) {
    if (input.postDataBase64 !== undefined) {
      raw = Buffer.from(input.postDataBase64, 'base64');
    } else if (input.postData !== undefined) {
      raw = Buffer.from(input.postData, 'utf8');
    } else {
      throw new MobileMockError('multipart request has no body');
    }
    resolvedContentType ??= headerValue(input.headers, 'content-type');
  } else if (Buffer.isBuffer(input)) {
    raw = input;
  } else {
    raw = Buffer.from(input, 'utf8');
  }

  const boundary = extractBoundary(resolvedContentType) ?? boundaryFromBody(raw);
  if (!boundary) {
    throw new MobileMockError('failed to parse multipart body: missing boundary');
  }
  const parsed = parseRawParts(raw, Buffer.from(`--${boundary}`, 'utf8'));
  if (!parsed) {
    throw new MobileMockError('failed to parse multipart body: invalid boundary structure');
  }
  return parsed.map((part) => {
    const body = Buffer.from(part.payload);
    const result: MultipartPart = {
      name: part.name,
      ...(part.filename !== undefined ? { filename: part.filename } : {}),
      ...(part.contentType !== undefined ? { contentType: part.contentType } : {}),
      headers: part.headers,
      body,
      text: () => body.toString('utf8'),
    };
    return result;
  });
}

/**
 * Parses an `application/x-www-form-urlencoded` body into key/value pairs.
 * Accepts either a `MobileRequest` or a raw body string.
 */
export function parseFormUrlEncoded(input: MobileRequest | string): Record<string, string> {
  const body = isMobileRequest(input) ? (input.postData ?? '') : input;
  const form: Record<string, string> = {};
  for (const pair of body.split('&')) {
    if (pair.length === 0) continue;
    const eq = pair.indexOf('=');
    if (eq === -1) {
      form[decodeFormComponent(pair)] = '';
      continue;
    }
    const key = decodeFormComponent(pair.slice(0, eq));
    const value = decodeFormComponent(pair.slice(eq + 1));
    form[key] = value;
  }
  return form;
}

/**
 * Parses a `multipart/form-data` body into its summarized parts for the request log.
 * Returns undefined when the content type is not `multipart/form-data` or
 * the body does not follow the boundary structure. Never throws.
 */
export function parseMultipartParts(
  contentType: string | undefined,
  raw: Buffer,
): readonly RequestBodyPart[] | undefined {
  const boundary = extractBoundary(contentType);
  if (!boundary) return undefined;
  try {
    const parsed = parseRawParts(raw, Buffer.from(`--${boundary}`, 'utf8'));
    if (!parsed) return undefined;
    return parsed.map((part) => {
      const entry: MutableLogPart = {
        name: part.name,
        size: part.payload.length,
      };
      if (part.filename) entry.filename = part.filename;
      if (part.contentType) entry.contentType = part.contentType;
      Object.assign(entry, describePayload(part.payload));
      return entry;
    });
  } catch {
    return undefined;
  }
}

/** Falls back to inferring the boundary from the leading `--<boundary>` line. */
export function boundaryFromBody(raw: Buffer): string | undefined {
  const end = raw.indexOf(CRLF);
  if (end <= 2) return undefined;
  const firstLine = raw.subarray(0, end).toString('latin1');
  if (!firstLine.startsWith('--') || firstLine.endsWith('--')) return undefined;
  return firstLine.slice(2);
}

/** The boundary parameter of a `multipart/form-data` content type, quotes stripped. */
function extractBoundary(contentType: string | undefined): string | undefined {
  if (!contentType) return undefined;
  const mediaType = contentType.split(';', 1)[0]!.trim().toLowerCase();
  if (mediaType !== 'multipart/form-data') return undefined;
  for (const rawParam of contentType.split(';').slice(1)) {
    const param = rawParam.trim();
    const equals = param.indexOf('=');
    if (equals <= 0) continue;
    if (param.slice(0, equals).trim().toLowerCase() !== 'boundary') continue;
    let value = param.slice(equals + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    return value.length > 0 ? value : undefined;
  }
  return undefined;
}

/**
 * Splits the body on the delimiter: every part runs from the CRLF after one
 * delimiter to the CRLF before the next, and the closing `--boundary--`
 * terminator must be present for the structure to count as complete.
 */
function parseRawParts(raw: Buffer, delimiter: Buffer): RawMultipartPart[] | undefined {
  const stops = boundaryStops(raw, delimiter);
  const parts: RawMultipartPart[] = [];
  let closed = false;
  for (let i = 0; i < stops.length; i++) {
    const after = stops[i]! + delimiter.length;
    if (hasBytes(raw, after, CLOSING_DASHES)) {
      closed = true;
      break; // Anything past the closing delimiter is epilogue.
    }
    // A part delimiter must be followed by CRLF, and a closing delimiter
    // must exist for the structure to be complete.
    if (!hasBytes(raw, after, CRLF) || i + 1 >= stops.length) return undefined;
    const part = parsePart(raw.subarray(after + CRLF.length, stops[i + 1]! - CRLF.length));
    if (!part) return undefined;
    parts.push(part);
    if (parts.length > MAX_PARTS) return undefined;
  }
  if (!closed || parts.length === 0) return undefined;
  return parts;
}

/** Positions where the delimiter starts a boundary: at offset 0 or right after CRLF. */
function boundaryStops(raw: Buffer, delimiter: Buffer): number[] {
  const stops: number[] = [];
  let index = raw.indexOf(delimiter);
  while (index !== -1 && stops.length <= MAX_PARTS) {
    if (index === 0 || (raw[index - 1] === 0x0a && raw[index - 2] === 0x0d)) stops.push(index);
    index = raw.indexOf(delimiter, index + delimiter.length);
  }
  return stops;
}

function hasBytes(raw: Buffer, at: number, bytes: Buffer): boolean {
  return at + bytes.length <= raw.length && raw.subarray(at, at + bytes.length).equals(bytes);
}

/** One part = headers, a blank line, then the payload, all within the content slice. */
function parsePart(content: Buffer): RawMultipartPart | undefined {
  const headerEnd = content.indexOf(HEADER_END);
  if (headerEnd < 0) return undefined;
  const headers = parseHeaders(content.subarray(0, headerEnd).toString('utf8'));
  const disposition = headers['content-disposition'] ?? '';
  const payload = content.subarray(headerEnd + HEADER_END.length);

  const part: RawMultipartPart = {
    name: dispositionParam(disposition, 'name') ?? '',
    filename: dispositionFilename(disposition),
    contentType: headers['content-type'],
    headers,
    payload,
  };
  return part;
}

/** Part payload fields: text within the per-part limit, or a binary flag. */
function describePayload(payload: Buffer): Partial<RequestBodyPart> {
  if (!isLosslessUtf8(payload)) return { isBinary: true };
  if (payload.length <= PART_TEXT_LIMIT) return { text: payload.toString('utf8') };
  return { text: truncateUtf8Prefix(payload, PART_TEXT_LIMIT), truncated: true };
}

function parseHeaders(block: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of block.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return headers;
}

/** Matches a `name="value"` (or `name=value`) parameter of a Content-Disposition header. */
const DISPOSITION_PARAM = '([a-zA-Z0-9_*-]+)\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^";\\s]+))';

/** A Content-Disposition parameter value, unquoted and unescaped. */
function dispositionParam(disposition: string, param: string): string | undefined {
  const pattern = new RegExp(DISPOSITION_PARAM, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(disposition)) !== null) {
    if (match[1]!.toLowerCase() !== param) continue;
    return match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3];
  }
  return undefined;
}

/** The part filename: plain `filename`, or the RFC 5987 `filename*` form when only that is present. */
function dispositionFilename(disposition: string): string | undefined {
  const plain = dispositionParam(disposition, 'filename');
  if (plain) return plain;
  const extended = dispositionParam(disposition, 'filename*');
  if (!extended) return undefined;
  return decodeRfc5987(extended);
}

/** RFC 5987 `charset''percent-encoded` value; only UTF-8 (or a missing charset) decodes. */
function decodeRfc5987(value: string): string | undefined {
  const match = /^([^']*)'[^']*'(.*)$/.exec(value);
  if (!match) return undefined;
  const charset = match[1]!.toLowerCase();
  if (charset !== '' && charset !== 'utf-8' && charset !== 'utf8') return undefined;
  try {
    return decodeURIComponent(match[2]!);
  } catch {
    return undefined;
  }
}

function decodeFormComponent(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, ' '));
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function isMobileRequest(input: unknown): input is MobileRequest {
  return (
    typeof input === 'object' &&
    input !== null &&
    !Buffer.isBuffer(input) &&
    'headers' in input &&
    'url' in input &&
    'method' in input
  );
}
