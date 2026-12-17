/**
 * Tests for rebuildPatches — patch JSONL rebuild from in-memory merged tree.
 *
 * Key behavior verified:
 * - Patch-added nodes (is_mycc=false) → emit 'add'
 * - MYCC.md nodes modified by patch (is_mycc=true, is_patch=true) → emit 'update'
 * - Pure MYCC.md nodes (is_mycc=true, is_patch=false, in base) → no action
 * - MYCC.md-DELETED nodes (is_mycc=true, NOT in fresh base) → preserved as 'add'
 *   (so content survives even though MYCC.md no longer has it)
 */

import { describe, it, expect } from 'vite-plus/test';
import { rebuildPatches } from '../../mindmap/patch-jsonl.js';
import { nodeSegment } from '../../utils/sanitize.js';
import type { Node } from '../../mindmap/types.js';

// Helper to create a node with explicit in-memory flags
function makeNode(
  id: string,
  text: string,
  children: Node[] = [],
  opts: { is_mycc?: boolean; is_patch?: boolean; title?: string } = {}
): Node {
  const segments = id.split('/').filter((s) => s.length > 0);
  return {
    id,
    text,
    title: opts.title ?? segments[segments.length - 1] ?? '',
    summary: '',
    level: segments.length,
    children,
    links: [],
    is_mycc: opts.is_mycc ?? true,
    is_patch: opts.is_patch ?? false
  };
}

const HASH = 'newhash123';

describe('rebuildPatches', () => {
  it('emits no actions when merged tree == base tree (all pure MYCC.md)', () => {
    const base = makeNode('/', 'root', [makeNode('/A', 'a text'), makeNode('/B', 'b text')]);
    // merged is identical (same structure, all is_mycc=true, is_patch=false)
    const merged = makeNode('/', 'root', [makeNode('/A', 'a text'), makeNode('/B', 'b text')]);

    const actions = rebuildPatches(merged, base, HASH);
    expect(actions).toHaveLength(0);
  });

  it('emits add for patch-added nodes (is_mycc=false)', () => {
    const base = makeNode('/', 'root', [makeNode('/A', 'a text')]);
    const merged = makeNode('/', 'root', [
      makeNode('/A', 'a text'),
      makeNode('/P1', 'patch text', [], { is_mycc: false, is_patch: true })
    ]);

    const actions = rebuildPatches(merged, base, HASH);
    expect(actions).toHaveLength(1);
    expect(actions[0].action).toBe('add');
    expect(actions[0].path).toBe('/');
    expect(actions[0].title).toBe('P1');
    expect(actions[0].text).toBe('patch text');
    expect(actions[0].mindmap_hash).toBe(HASH);
  });

  it('emits update for MYCC.md nodes modified by patch (is_mycc=true, is_patch=true)', () => {
    const base = makeNode('/', 'root', [makeNode('/A', 'original a')]);
    const merged = makeNode('/', 'root', [makeNode('/A', 'patched a', [], { is_mycc: true, is_patch: true })]);

    const actions = rebuildPatches(merged, base, HASH);
    expect(actions).toHaveLength(1);
    expect(actions[0].action).toBe('update');
    // The path is the CANONICAL one (title chain through `safeNodeId`), not the raw
    // `node.id`: replay resolves a segment by `safeNodeId(child.title)`, so an id
    // that drifted from its title can never be resolved again.
    expect(actions[0].path).toBe('/a');
    expect(actions[0].text).toBe('patched a');
  });

  it('PRESERVES MYCC.md-deleted nodes as add patches (is_mycc=true, absent from base)', () => {
    // base (fresh compile, MYCC.md no longer has /B): only /A
    const base = makeNode('/', 'root', [makeNode('/A', 'a text')]);
    // merged (old in-memory): /A and /B, where /B is is_mycc=true (was in MYCC.md)
    const merged = makeNode('/', 'root', [
      makeNode('/A', 'a text'),
      makeNode('/B', 'b text that should be preserved', [], { is_mycc: true, is_patch: false })
    ]);

    const actions = rebuildPatches(merged, base, HASH);
    // /A is pure MYCC.md (in base) → no action
    // /B is is_mycc=true but NOT in base → preserved as 'add'
    expect(actions).toHaveLength(1);
    expect(actions[0].action).toBe('add');
    expect(actions[0].path).toBe('/');
    expect(actions[0].title).toBe('B');
    expect(actions[0].text).toBe('b text that should be preserved');
    expect(actions[0].reason).toContain('Preserved');
  });

  it('preserves an entire deleted subtree (parent + children) as add patches', () => {
    // base: only /A (MYCC.md deleted /B and its child /B/C)
    const base = makeNode('/', 'root', [makeNode('/A', 'a text')]);
    // merged: /A, /B (is_mycc), /B/C (is_mycc)
    const merged = makeNode('/', 'root', [
      makeNode('/A', 'a text'),
      makeNode('/B', 'b text', [makeNode('/B/C', 'c text', [], { is_mycc: true })], { is_mycc: true })
    ]);

    const actions = rebuildPatches(merged, base, HASH);
    // Both /B and /B/C should be preserved as 'add'
    expect(actions).toHaveLength(2);
    const adds = actions.filter((a) => a.action === 'add');
    expect(adds).toHaveLength(2);

    const bAdd = adds.find((a) => a.title === 'B');
    const cAdd = adds.find((a) => a.title === 'C');
    expect(bAdd).toBeDefined();
    expect(bAdd!.path).toBe('/');
    expect(cAdd).toBeDefined();
    // The parent path is the CANONICAL title chain (`safeNodeId('B')` = 'b'), the
    // vocabulary replay resolves with — not the fixture's raw `/B` id.
    expect(cAdd!.path).toBe('/b');
  });

  it('handles mixed scenario: add + update + preserved-deletion', () => {
    // base (fresh): /A, /C
    const base = makeNode('/', 'root', [makeNode('/A', 'a text'), makeNode('/C', 'c text')]);
    // merged (old in-memory):
    //   /A — is_mycc=true, is_patch=true (was updated by patch)
    //   /B — is_mycc=true, NOT in base (deleted from MYCC.md) → preserve as add
    //   /C — is_mycc=true, is_patch=false (pure, in base) → no action
    //   /P1 — is_mycc=false (patch-added) → add
    const merged = makeNode('/', 'root', [
      makeNode('/A', 'patched a', [], { is_mycc: true, is_patch: true }),
      makeNode('/B', 'deleted from mycc', [], { is_mycc: true, is_patch: false }),
      makeNode('/C', 'c text'),
      makeNode('/P1', 'patch added', [], { is_mycc: false, is_patch: true })
    ]);

    const actions = rebuildPatches(merged, base, HASH);
    // Expect: update /A, add /B, add /P1 (3 actions); /C produces nothing
    expect(actions).toHaveLength(3);

    const updateAction = actions.find((a) => a.action === 'update');
    expect(updateAction).toBeDefined();
    // Canonical (title-derived) path — the vocabulary replay resolves with.
    expect(updateAction!.path).toBe('/a');

    const addActions = actions.filter((a) => a.action === 'add');
    expect(addActions).toHaveLength(2);
    const titles = addActions.map((a) => a.title).sort();
    expect(titles).toEqual(['B', 'P1']);
  });

  it('never emits delete actions (deleted nodes are preserved, not removed)', () => {
    const base = makeNode('/', 'root', [makeNode('/A', 'a text')]);
    const merged = makeNode('/', 'root', [makeNode('/A', 'a text'), makeNode('/B', 'deleted', [], { is_mycc: true })]);

    const actions = rebuildPatches(merged, base, HASH);
    expect(actions.some((a) => a.action === 'delete')).toBe(false);
  });

  it('keeps a node whose title normalizes to nothing — nodeSegment gives it a real segment', () => {
    // `safeNodeId('!!!')` is '', but `nodeSegment` gives the title a stable
    // non-empty segment, so the node IS addressable: replay computes the same
    // segment it was compiled with. Dropping its line would silently discard
    // content the tree still holds.
    const base = makeNode('/', 'root', [makeNode('/A', 'a text')]);
    const merged = makeNode('/', 'root', [
      makeNode('/A', 'a text'),
      makeNode('/B', 'b text', [makeNode('/B/!!!', 'child text', [], { is_mycc: false })], { is_mycc: false })
    ]);

    const actions = rebuildPatches(merged, base, HASH);
    expect(actions.map((a) => a.title)).toEqual(['B', '!!!']);
    expect(actions[0]).toMatchObject({ action: 'add', path: '/' });
    expect(actions[1]).toMatchObject({ action: 'add', path: '/b' });
  });

  it('keeps the descendants of such a node under it, not re-parented onto its parent', () => {
    // The carried path decides the parent of every emitted line, so a segment the
    // reader cannot rebuild would re-parent the whole subtree one level up.
    const base = makeNode('/', 'root', []);
    const merged = makeNode('/', 'root', [
      makeNode('/parent', 'parent text', [
        makeNode('/parent/!!!', 'uncanonicalizable', [makeNode('/parent/!!!/X', 'grandchild text')], {
          is_mycc: false
        })
      ])
    ]);

    const actions = rebuildPatches(merged, base, HASH);
    expect(actions.map((a) => a.title)).toEqual(['parent', '!!!', 'X']);
    expect(actions[0].path).toBe('/');
    expect(actions[1].path).toBe('/parent');
    expect(actions[2].path).toBe(`/parent/${nodeSegment('!!!')}`);
  });

  it('gives colliding siblings distinct carried paths (Dup / DUP → dup / dup-2)', () => {
    // Both siblings normalize to the SAME base. Composed from `nodeSegment` alone
    // they would share one path, so the second `update` line would be replayed onto
    // the first sibling while the live tree edited the second — a silent
    // divergence between what the log says and what the tree holds.
    // The titles must come from `opts.title`: `makeNode` otherwise derives them from
    // the id, and ids `/dup` + `/dup-2` are two DIFFERENT bases, so the fixture would
    // not collide at all and the case would pass under plain `nodeSegment` too.
    const base = makeNode('/', 'root', [makeNode('/a', 'a text')]);
    const merged = makeNode('/', 'root', [
      makeNode('/a', 'a text'),
      makeNode('/dup', 'first', [], { is_mycc: false, title: 'Dup' }),
      makeNode('/dup-2', 'second', [], { is_mycc: false, title: 'DUP' })
    ]);

    const actions = rebuildPatches(merged, base, HASH);
    const dupAdds = actions.filter((a) => a.action === 'add');
    // The authored titles travel verbatim — the decoration lives in the path, not
    // in the title.
    expect(dupAdds.map((a) => a.title)).toEqual(['Dup', 'DUP']);
    // Same parent for both — the sibling decoration lives in the path replay
    // rebuilds, not in the parent path.
    expect(dupAdds.map((a) => a.path)).toEqual(['/', '/']);
  });

  it('emits an update for each colliding sibling under its own decorated path', () => {
    const base = makeNode('/', 'root', [
      makeNode('/dup', 'first', [], { title: 'Dup' }),
      makeNode('/dup-2', 'second', [], { title: 'DUP' })
    ]);
    const merged = makeNode('/', 'root', [
      makeNode('/dup', 'first patched', [], { is_mycc: true, is_patch: true, title: 'Dup' }),
      makeNode('/dup-2', 'second patched', [], { is_mycc: true, is_patch: true, title: 'DUP' })
    ]);

    const actions = rebuildPatches(merged, base, HASH);
    expect(actions).toHaveLength(2);
    expect(actions.map((a) => a.action)).toEqual(['update', 'update']);
    expect(actions.map((a) => a.path)).toEqual(['/dup', '/dup-2']);
  });

  it('carries the path one segment per level (depth-2 update)', () => {
    // The carried path is the whole point of the R10 rewrite: it must accumulate,
    // or a nested update would be addressed by its LEAF segment only.
    // Ids must be the RESOLVED form (`safeNodeId` per segment) — that is what replay
    // addresses with, and what `canonicalPathOf` walks the chain with. The tree is
    // built child-first so every node is a real child of its parent: a fixture that
    // only *looks* like a chain (nodes constructed with children already attached)
    // is rebuilt bottom-up and can never be reached from the root.
    const base = makeNode('/', 'root');
    const baseLeaf = makeNode('/a/b', 'original b');
    const baseMid = makeNode('/a', 'a text', [baseLeaf]);
    base.children.push(baseMid);

    const merged = makeNode('/', 'root');
    const mergedLeaf = makeNode('/a/b', 'patched b', [], { is_patch: true });
    const mergedMid = makeNode('/a', 'a text', [mergedLeaf]);
    merged.children.push(mergedMid);

    const actions = rebuildPatches(merged, base, HASH);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ action: 'update', path: '/a/b', text: 'patched b' });
  });
});
