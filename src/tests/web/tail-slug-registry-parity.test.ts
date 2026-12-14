/**
 * end-keyword-registry-parity.test.ts — the CLIENT's copy of the registry must
 * equal the server's `END_KEYWORDS` keys.
 *
 * WHY THIS EXISTS: `src/web/src/submitted-text.ts` keeps its own
 * `REGISTERED_KEYWORDS` set for echo matching — the page bundle cannot import
 * the server module, so the rule is duplicated by necessity. That duplication
 * is a silent-failure seam: add a keyword to `END_KEYWORDS` and forget the
 * client, and every send ending in the new token gets a durable row the echo no
 * longer matches, so the prompt renders TWICE (the echo re-appended at the tail,
 * beside the journaled row). Nothing else catches it — both sides are internally
 * consistent, only unequal.
 *
 * The client set is module-private and the file is browser-targeted, so this is
 * a SOURCE SCAN rather than an import (same approach as
 * src/tests/loop/steering-boundary.test.ts). When the two lists are meant to
 * diverge, this test is the place that decision has to be written down.
 */
import { describe, it, expect } from 'vite-plus/test';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { END_KEYWORDS } from '../../utils/end-keyword.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SOURCE = path.resolve(__dirname, '..', '..', 'web', 'src', 'submitted-text.ts');

/** The names inside the client's `new Set([...])` registry literal. */
function clientRegisteredKeywords(source: string): string[] {
  const decl = /const REGISTERED_KEYWORDS\s*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(source);
  if (!decl) throw new Error('REGISTERED_KEYWORDS = new Set([...]) not found in submitted-text.ts');
  return [...decl[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2]).sort();
}

describe('end-keyword registry parity (server END_KEYWORDS vs WebUI client copy)', () => {
  it('the client registers EXACTLY the server registry keys', () => {
    const client = clientRegisteredKeywords(fs.readFileSync(CLIENT_SOURCE, 'utf-8'));
    const server = Object.keys(END_KEYWORDS).sort();
    // A mismatch means "adding a keyword" has a second step nobody remembers:
    // add the name to submitted-text.ts REGISTERED_KEYWORDS.
    expect(client).toEqual(server);
  });

  it('the client copy was found at all (guards the scan itself)', () => {
    // Without this, a refactor that renames the declaration silently turns the
    // parity assertion above into a vacuous pass on an empty list.
    const source = fs.readFileSync(CLIENT_SOURCE, 'utf-8');
    expect(clientRegisteredKeywords(source).length).toBeGreaterThan(0);
  });
});
