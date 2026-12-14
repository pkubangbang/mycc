/**
 * tail-slug-registry-parity.test.ts — the CLIENT's copy of the registry must
 * equal the server's `END_TAIL_SLUGS` keys.
 *
 * WHY THIS EXISTS: `src/web/src/submitted-text.ts` keeps its own
 * `REGISTERED_TAIL_SLUGS` set for echo matching — the page bundle cannot import
 * the server module, so the rule is duplicated by necessity. That duplication
 * is a silent-failure seam: add a tailslug to `END_TAIL_SLUGS` and forget the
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
import { END_TAIL_SLUGS } from '../../utils/tail-slug.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SOURCE = path.resolve(__dirname, '..', '..', 'web', 'src', 'submitted-text.ts');

/** The names inside the client's `new Set([...])` registry literal. */
function clientRegisteredTailSlugs(source: string): string[] {
  const decl = /const REGISTERED_TAIL_SLUGS\s*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(source);
  if (!decl) throw new Error('REGISTERED_TAIL_SLUGS = new Set([...]) not found in submitted-text.ts');
  return [...decl[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2]).sort();
}

describe('tail-slug registry parity (server END_TAIL_SLUGS vs WebUI client copy)', () => {
  it('the client registers EXACTLY the server registry keys', () => {
    const client = clientRegisteredTailSlugs(fs.readFileSync(CLIENT_SOURCE, 'utf-8'));
    const server = Object.keys(END_TAIL_SLUGS).sort();
    // A mismatch means "adding a tailslug" has a second step nobody remembers:
    // add the name to submitted-text.ts REGISTERED_TAIL_SLUGS.
    expect(client).toEqual(server);
  });

  it('the client copy was found at all (guards the scan itself)', () => {
    // Without this, a refactor that renames the declaration silently turns the
    // parity assertion above into a vacuous pass on an empty list.
    const source = fs.readFileSync(CLIENT_SOURCE, 'utf-8');
    expect(clientRegisteredTailSlugs(source).length).toBeGreaterThan(0);
  });
});
