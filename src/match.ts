/**
 * URL patterns for Android routes, matching the web `browser.route` rules:
 * a string is a glob tested against the full URL (`*` stays inside one
 * segment, `**` crosses `/`), and a `RegExp` is tested against the full URL.
 * A pattern with no query also matches that URL with a query or hash appended,
 * so a glob for /api/quote catches https://host/api/quote?x=1.
 */

const GLOB_SPECIAL = /[\\^$+?.()|[\]{}]/g;

function escapeRegExp(text: string): string {
  return text.replace(GLOB_SPECIAL, '\\$&');
}

/** Compiles one glob. `?` is literal: in a URL it starts the query. */
export function globToRegExp(glob: string): RegExp {
  let source = '^';
  let inGroup = false;
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === '\\' && i + 1 < glob.length) {
      source += escapeRegExp(glob[++i]!);
      continue;
    }
    if (char === '*') {
      const start = i;
      while (glob[i + 1] === '*') i++;
      const next = glob[i + 1];
      const previous = start === 0 ? undefined : glob[start - 1];
      const deep = i > start && (previous === undefined || previous === '/') && (next === undefined || next === '/');
      if (deep) {
        // Whole-segment `**`. The group eats each segment and its slash, and
        // the slash that follows `**` in the pattern is the same slash.
        source += '((?:[^/]*(?:/|$))*)';
        if (next === '/') i++;
        continue;
      }
      source += '([^/]*)';
      continue;
    }
    if (char === '{') {
      inGroup = true;
      source += '(';
      continue;
    }
    if (char === '}' && inGroup) {
      inGroup = false;
      source += ')';
      continue;
    }
    if (char === ',' && inGroup) {
      source += '|';
      continue;
    }
    source += escapeRegExp(char);
  }
  source += '$';
  return new RegExp(source);
}

function stripQueryAndHash(url: string): string {
  const query = url.indexOf('?');
  const hash = url.indexOf('#');
  let end = url.length;
  if (query >= 0) end = Math.min(end, query);
  if (hash >= 0) end = Math.min(end, hash);
  return url.slice(0, end);
}

export function urlMatches(pattern: string | RegExp, url: string): boolean {
  if (pattern instanceof RegExp) {
    const flags = pattern.flags.replaceAll('g', '');
    return new RegExp(pattern.source, flags).test(url);
  }
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new TypeError('route pattern must be a non-empty string or a RegExp');
  }
  const regex = globToRegExp(pattern);
  if (regex.test(url)) return true;
  if (!pattern.includes('?') && !pattern.includes('#')) {
    const bare = stripQueryAndHash(url);
    if (bare !== url && regex.test(bare)) return true;
  }
  return false;
}

/** Same notion of equality `unroute` uses: source and flags, or the string. */
export function samePattern(left: string | RegExp, right: string | RegExp): boolean {
  if (typeof left === 'string' || typeof right === 'string') return left === right;
  return left.source === right.source && left.flags === right.flags;
}
