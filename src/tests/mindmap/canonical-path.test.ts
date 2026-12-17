/**
 * canonical-path.test.ts — `canonicalPathOf` addresses the node it was GIVEN.
 *
 * Every log line written by `/mindmap patch` and by `rebuildPatches` carries a
 * path produced here, and replay resolves that path segment by segment with
 * `findChild` = `nodeSegment(child.title) === segment` (get-node.ts). A path whose
 * segments are ordered wrongly is therefore not a cosmetic bug: it resolves to a
 * DIFFERENT node or to nothing at all, and the live edit the user just saw is
 * silently reverted at the next load.
 *
 * The chain is built root-first. That is invisible at depth 1 and 2 (a two-segment
 * path is a leaf plus one ancestor, so any reversal still reads correctly for the
 * single ancestor), which is exactly why the defect survived: only depth 3+ exposes
 * it. Each case below is asserted by resolving the produced path BACK through
 * `get_node` and checking it lands on the same node.
 */
import { describe, it, expect } from 'vite-plus/test';
import { canonicalPathOf } from '../../mindmap/patch-jsonl.js';
import { get_node } from '../../mindmap/get-node.js';
import { nodeSegment } from '../../utils/sanitize.js';
import type { Mindmap, Node } from '../../mindmap/types.js';

/** A node whose id segment is `nodeSegment(title)`-consistent with `parentId`. */
function mk(parentId: string, segment: string, title: string, children: Node[] = [], level = 1): Node {
  return {
    id: parentId === '/' ? `/${segment}` : `${parentId}/${segment}`,
    title,
    text: `${title} body`,
    summary: '',
    level,
    children,
    links: []
  };
}

/** Build a live mindmap out of a root, the way the loader installs one. */
function mindmapOf(root: Node): Mindmap {
  return { root, dir: '.mycc', source_file: 'MYCC.md', hash: 'test-hash', compiled_at: '2026-12-17T00:00:00.000Z', updated_at: '2026-12-17T00:00:00.000Z' };
}

/**
 * root → Alpha → Beta → Deep.
 *
 * Written with the ids a real compile produces, so a path that resolves here is a
 * path the loader would resolve in a session.
 */
function deepTree(): { mindmap: Mindmap; root: Node; deep: Node } {
  const deep = mk('/alpha/beta', 'deep', 'Deep', [], 3);
  const beta = mk('/alpha', 'beta', 'Beta', [deep], 2);
  const alpha = mk('/', 'alpha', 'Alpha', [beta], 1);
  const root: Node = { id: '/', title: 'MYCC.md', text: '', summary: '', level: 0, links: [], children: [alpha] };
  return { mindmap: mindmapOf(root), root, deep };
}

describe('canonicalPathOf', () => {
  it('builds the chain root-first at depth 3 (the reversal that depth-1/2 tests miss)', () => {
    const { root, deep } = deepTree();
    expect(canonicalPathOf(root, deep.id, deep)).toBe('/alpha/beta/deep');
  });

  it('produces a path that resolves back to the very node it was given', () => {
    const { mindmap, root, deep } = deepTree();
    const path = canonicalPathOf(root, deep.id, deep);
    expect(path).not.toBeNull();
    expect(get_node(mindmap, path!)).toBe(deep);
  });

  it('keeps depth-1 and depth-2 paths root-first as well', () => {
    const { root } = deepTree();
    const alpha = root.children[0];
    const beta = alpha.children[0];
    expect(canonicalPathOf(root, alpha.id, alpha)).toBe('/alpha');
    expect(canonicalPathOf(root, beta.id, beta)).toBe('/alpha/beta');
  });

  it('rebuilds a DRIFTED id from the titles it resolves, not from the id segments', () => {
    // An id compiled under an older normalization: `deep` and `alpha` no longer
    // match any child title, so the chain must come from what DID resolve.
    const { root, deep } = deepTree();
    deep.id = '/alpha/beta/DEEP_OLD';
    expect(canonicalPathOf(root, deep.id, deep)).toBe('/alpha/beta/deep');
  });

  it('returns null when an ancestor segment no longer resolves', () => {
    const { root, deep } = deepTree();
    expect(canonicalPathOf(root, '/gone/beta/deep', deep)).toBeNull();
  });

  it('maps the root id to "/" — the root itself is not updatable', () => {
    const { root } = deepTree();
    expect(canonicalPathOf(root, '/', root)).toBe('/');
    expect(canonicalPathOf(root, '', root)).toBe('/');
  });

  it('gives a title with no safeNodeId segment the SAME segment the compile builds', () => {
    // "✔" normalizes to '' under safeNodeId; nodeSegment gives it a real, stable
    // segment, and the path must carry that segment or replay could never reach the
    // node. The segment is asserted through `nodeSegment` itself rather than spelled
    // out, so the test pins PARITY with the compile, not one hash value.
    const tick = mk('/', 'anything', '✔');
    const root: Node = { id: '/', title: 'root', text: '', summary: '', level: 0, links: [], children: [tick] };
    // `node` is REQUIRED: without it the function would have to guess which child the
    // id's leaf meant, and the sole-child fallback silently substitutes a DIFFERENT
    // node (`/alpha/deleted` → `/alpha/beta`).
    const path = canonicalPathOf(root, tick.id, tick);
    expect(path).toBe(`/${nodeSegment(tick.title)}`);
    expect(path).not.toBe('/');
    tick.id = path!;
    expect(get_node(mindmapOf(root), path!)).toBe(tick);
  });

  it('addresses the LEAF from the node, never from the id segment', () => {
    const { root, deep } = deepTree();
    const beta = root.children[0].children[0];
    // The parent chain resolves (`/alpha`) while the id's leaf names nothing. The
    // answer comes from the node the caller HOLDS: a stale leaf segment is rebuilt
    // from that node's position, so no other node can be substituted for it.
    expect(canonicalPathOf(root, '/alpha/deleted', beta)).toBe('/alpha/beta');
    // A node that is a grandchild of the resolved parent (`/alpha` → `/alpha/beta/deep`)
    // has no segment under it: `segmentOf` answers `undefined` and the path is null
    // rather than a guess.
    expect(canonicalPathOf(root, '/alpha/deleted', deep)).toBeNull();
    // Root's own child is addressed directly: the leaf is the root's child, and the
    // id's stale mid-segment is what fails to resolve — never a guess.
    const rootChild = root.children[0];
    expect(canonicalPathOf(root, '/alpha', rootChild)).toBe('/alpha');
  });
});
