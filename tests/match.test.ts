import assert from 'node:assert/strict';
import { test } from 'node:test';

import { samePattern, urlMatches } from '../src/match.ts';

test('** crosses slashes and * stays in one segment', () => {
  assert.equal(urlMatches('**/api/quote', 'https://example.com/api/quote'), true);
  assert.equal(urlMatches('**/api/quote', 'https://example.com/v1/api/quote'), true);
  assert.equal(urlMatches('**/api/quote', 'https://example.com/api/quote/extra'), false);
  assert.equal(urlMatches('https://example.com/api/*', 'https://example.com/api/quote'), true);
  assert.equal(urlMatches('https://example.com/api/*', 'https://example.com/api/a/b'), false);
});

test('a pattern with no query also matches that URL with a query or hash', () => {
  assert.equal(urlMatches('**/api/quote', 'https://example.com/api/quote?x=1'), true);
  assert.equal(urlMatches('**/api/quote', 'https://example.com/api/quote#top'), true);
  assert.equal(urlMatches('**/api/quote?x=*', 'https://example.com/api/quote?x=1'), true);
  assert.equal(urlMatches('**/api/quote?x=*', 'https://example.com/api/quote?y=1'), false);
});

test('braces choose one alternative and a RegExp is tested on the full URL', () => {
  assert.equal(urlMatches('**/*.{png,jpg}', 'https://cdn.test/a/b.png'), true);
  assert.equal(urlMatches('**/*.{png,jpg}', 'https://cdn.test/a/b.gif'), false);
  assert.equal(urlMatches(/\/api\/quote$/, 'https://example.com/api/quote'), true);
  assert.equal(urlMatches(/\/api\/quote$/, 'https://example.com/api/quote?x=1'), false);
});

test('unroute treats a RegExp as the same pattern by source and flags', () => {
  assert.equal(samePattern(/quote/i, /quote/i), true);
  assert.equal(samePattern(/quote/i, /quote/), false);
  assert.equal(samePattern('**/api/quote', '**/api/quote'), true);
  assert.equal(samePattern('**/api/quote', /quote/), false);
});
