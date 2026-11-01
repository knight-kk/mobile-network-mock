import type { RequestBodyPart } from './types.ts';

/**
 * Request-body helpers for the request log: UTF-8 classification, bounded
 * text extraction, and `multipart/form-data` part parsing. Parsing is
 * best-effort — a malformed body only means no parts are recorded, so the
 * log can never break mock traffic.
 */

/** Per-part text cap in bytes, independent of the 4 KB whole-body log limit. */
const PART_TEXT_LIMIT = 2048;
/** Parts parsed per body at most; a body with more stops is treated as malformed. */
const MAX_PARTS = 1000;

const CRLF = Buffer.from('\r\n', 'utf8');
const HEADER_END = Buffer.from('\r\n\r\n', 'utf8');
const CLOSING_DASHES = Buffer.from('--', 'utf8');

/** Mutable view of a part; the public `RequestBodyPart` exposes it readonly. */
type MutablePart = { -readonly [K in keyof RequestBodyPart]: RequestBodyPart[K] };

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
 * Parses a `multipart/form-data` body into its parts for the request log.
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
    return parseParts(raw, Buffer.from(`--${boundary}`, 'utf8'));
  } catch {
    return undefined;
  }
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
function parseParts(raw: Buffer, delimiter: Buffer): readonly RequestBodyPart[] | undefined {
  const stops = boundaryStops(raw, delimiter);
  const parts: RequestBodyPart[] = [];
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
function parsePart(content: Buffer): RequestBodyPart | undefined {
  const headerEnd = content.indexOf(HEADER_END);
  if (headerEnd < 0) return undefined;
  const headers = parseHeaders(content.subarray(0, headerEnd).toString('utf8'));
  const disposition = headers['content-disposition'] ?? '';
  const payload = content.subarray(headerEnd + HEADER_END.length);

  const part: MutablePart = {
    name: dispositionParam(disposition, 'name') ?? '',
    size: payload.length,
  };
  const filename = dispositionFilename(disposition);
  if (filename) part.filename = filename;
  const contentType = headers['content-type'];
  if (contentType) part.contentType = contentType;
  Object.assign(part, describePayload(payload));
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
