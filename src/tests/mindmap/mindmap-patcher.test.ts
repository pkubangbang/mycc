/**
 * mindmap-patcher.test.ts - The ONE structural addressing authority, pinned.
 *
 * `MindmapPatcher` is the single place the codebase answers three questions:
 * what segment a new child gets, whether an incoming `add` is the one already
 * present, and what the survivors' ids are after a splice. Both writers (the
 * loader's replay and the archiver's live apply) delegate here, so a change to
 * any of these answers must fail THIS file — not silently reach the tree.
 *
 * The invariants under test are stated at the top of `src/mindmap/mindmap-patcher.ts`.
 */

import { describe, it, expect } from 'vite-plus/test';

import { mindmapPatcher } from '../../mindmap/mindmap-patcher.js';
import { get_node } from '../../mindmap/get-node.js';
import { nodeSegment } from '../../utils/sanitize.js';
import type { Mindmap, Node } from '../../mindmap/types.js';

function node(id: string, title: string, level: number, children: Node[] = []): Node {
  return { id, title, text: `#${level} ${title}`, summary: '', level, children, links: [] };
}

function mindmapOf(root: Node): Mindmap {
  return {
    dir: '/test/dir',
    source_file: 'MYCC.md',
    hash: 'test-hash',
    compiled_at: '2024-01-15T10:00:00Z',
    updated_at: '2024-01-15T10:00:00Z',
    root
  };
}

describe('MindmapPatcher.isDuplicate', () => {
  it('is true only for an EXACT title match, never for a same-base one', () => {
    const parent = node('/p', 'P', 1, [node('/p/dup', 'Dup', 2)]);

    // The replayed line is a no-op only when the very same title is present.
    expect(mindmapPatcher.isDuplicate(parent, 'Dup')).toBe(true);

    // `DUP` normalizes to the same base (`dup`) but is a DIFFERENT heading: a
    // base-based answer would drop legitimate knowledge here. This is the
    // over-kill direction the extraction was made to prevent.
    expect(mindmapPatcher.isDuplicate(parent, 'DUP')).toBe(false);

    // And an id-based answer would under-kill: `Dup` collides but its decorated
    // id (`dup-2`) is free, so "is the computed id taken?" never fires.
    expect(mindmapPatcher.segmentFor(parent, 'Dup')).toBe('dup-2');
  });
});

describe('MindmapPatcher.isDuplicate — the two-arg and three-arg questions', () => {
  it('narrows to title AND text when text is given — a same-title add with new prose is a SECOND node', () => {
    const parent = node('/p', 'P', 1, [node('/p/dup', 'Dup', 2)]);
    parent.children[0].text = 'original prose';

    // Two args: the archiver's pre-write question ("does a sibling with this title
    // already exist") — the prose is irrelevant, so a re-established heading is a
    // duplicate however it is worded.
    expect(mindmapPatcher.isDuplicate(parent, 'Dup')).toBe(true);

    // Three args, same text: replay of the very line already applied — a no-op.
    expect(mindmapPatcher.isDuplicate(parent, 'Dup', 'original prose')).toBe(true);

    // Three args, different text: same title but NEW prose is a second node. Without
    // this direction `rebuildPatches`' unconditional `add` for a patch-added node
    // would be swallowed the moment MYCC.md gains a heading with that title —
    // applied, counted, and gone on the next load.
    expect(mindmapPatcher.isDuplicate(parent, 'Dup', 'brand new prose')).toBe(false);
  });
});

describe('MindmapPatcher.indexOf', () => {
  it('resolves a DECORATED segment through the same rule findChild uses', () => {
    const parent = node('/p', 'P', 1, [node('/p/dup', 'Dup', 2), node('/p/dup-2', 'DUP', 2)]);

    expect(mindmapPatcher.indexOf(parent, 'dup')).toBe(0);
    // The decorated segment must resolve, or a `dup-2` sibling can be neither
    // deleted nor moved — the renumber only works on what it can index.
    expect(mindmapPatcher.indexOf(parent, 'dup-2')).toBe(1);
    expect(mindmapPatcher.indexOf(parent, 'nope')).toBe(-1);
  });
});

describe('MindmapPatcher.idFor', () => {
  it('decorates a second same-base sibling and leaves an unrelated title alone', () => {
    const parent = node('/p', 'P', 1, [node('/p/dup', 'Dup', 2)]);

    expect(mindmapPatcher.idFor(parent, 'DUP')).toBe('/p/dup-2');
    expect(mindmapPatcher.idFor(parent, 'Alpha')).toBe('/p/alpha');
  });

  it('joins the root without doubling the slash, and gives "✔" a resolvable id', () => {
    const root = node('/', 'Root', 0);

    expect(mindmapPatcher.idFor(root, 'Alpha')).toBe('/alpha');

    // A title whose `safeNodeId` is empty must still land on a real segment, or
    // the new child would collide with the root's own id (`/`).
    const id = mindmapPatcher.idFor(root, '✔');
    expect(id).toBe(`/${nodeSegment('✔')}`);
    expect(id).not.toBe('/');
  });
});

describe('MindmapPatcher.renumber', () => {
  it('slides a survivor and its whole subtree into the freed segment', () => {
    const mm = mindmapOf(
      node('/', 'Root', 0, [
        node('/alpha', 'Alpha', 1, [
          node('/alpha/dup', 'Dup', 2),
          node('/alpha/dup-2', 'DUP', 2, [node('/alpha/dup-2/kid', 'Kid', 3)])
        ])
      ])
    );

    const parent = get_node(mm, '/alpha')!;
    const survivor = parent.children[1];
    expect(survivor.id).toBe('/alpha/dup-2');

    // Removing the FIRST `Dup` is what the splice does; the renumber is the part
    // under test here. Its prefix comes from the parent's OWN id, so the parent's
    // id must already be the live one (`/alpha`) — the earlier `/a` fixture id was
    // the test's bug, not the code's.
    parent.children.splice(0, 1);
    mindmapPatcher.renumber(parent);

    // The decoration is positional: the survivor now owns `dup`, and its subtree
    // follows — a stale `/alpha/dup-2` would be a dead path in the injected index.
    expect(survivor.id).toBe('/alpha/dup');
    expect(survivor.children[0].id).toBe('/alpha/dup/kid');
    expect(survivor.children[0].level).toBe(3);

    // The rebuilt ids must be the ids the reader resolves.
    expect(get_node(mm, '/alpha/dup')).toBe(survivor);
    expect(get_node(mm, '/alpha/dup/kid')).toBe(survivor.children[0]);
    expect(get_node(mm, '/alpha/dup-2')).toBeNull();
  });

  it('renumbers at the root level without producing a double slash', () => {
    const mm = mindmapOf(node('/', 'Root', 0, [node('/dup', 'Dup', 1), node('/dup-2', 'DUP', 1)]));

    mm.root.children.splice(0, 1);
    mindmapPatcher.renumber(mm.root);

    expect(mm.root.children[0].id).toBe('/dup');
    expect(mm.root.children[0].id.startsWith('//')).toBe(false);
    expect(get_node(mm, '/dup')?.title).toBe('DUP');
  });
});

describe('MindmapPatcher.readdress', () => {
  it('rebuilds a moved subtree from titles, so an empty-safeNodeId title still resolves', () => {
    const moved = node('/alpha/check', '✔', 2, [node('/alpha/check/kid', 'Kid', 3)]);

    mindmapPatcher.readdress(moved, `/beta/${nodeSegment('✔')}`, 2);

    expect(moved.id).toBe(`/beta/${nodeSegment('✔')}`);
    expect(moved.children[0].id).toBe(`/beta/${nodeSegment('✔')}/kid`);
    expect(moved.children[0].level).toBe(3);
  });
});
