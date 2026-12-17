/**
 * patch.test.ts - Patch application + A-N-C-E cascade tests for mindmap
 *
 * Binds to the REAL src/mindmap/patch.ts and src/mindmap/get-node.ts.
 *
 * The previous revision defined a local `patch_mindmap` / `generateSummary` /
 * `collectAncestors` / `collectDescendants` and asserted on those, so deleting
 * the production cascade (`applyPatchAction`, `summarize_node`'s ancestor /
 * descendant refresh) left every test green.
 *
 * Only the outbound LLM boundary is mocked: `summarizeWithExplorer` is the one
 * call that leaves the process, so it is the one seam stubbed here.
 */

import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';

const summarize = vi.hoisted(() => ({
  calls: [] as Array<{ title: string; text: string; ancestorContext: string; workDir: string }>
}));

vi.mock('../../mindmap/explorer-agent.js', () => ({
  summarizeWithExplorer: vi.fn(async (title: string, text: string, ancestorContext: string, workDir: string) => {
    summarize.calls.push({ title, text, ancestorContext, workDir });
    // Echo the inputs so a cascade bug shows up as wrong summary TEXT, not
    // merely as a missing call.
    return { summary: `S(${title}) [anc:${ancestorContext.split('\n')[0] || ''}]` };
  })
}));

import {
  patch_mindmap,
  summarize_node,
  add_child_node,
  applyPatchAction,
  applyTextPatchLocally,
  remove_node,
  move_node
} from '../../mindmap/patch.js';
import { get_node, get_ancestors, get_descendants } from '../../mindmap/get-node.js';
import { nodeSegment } from '../../utils/sanitize.js';
import type { Link, Mindmap, MindmapPatchAction, Node } from '../../mindmap/types.js';

/**
 * Every MindmapPatchAction carries provenance (timestamp / reason /
 * mindmap_hash) in the real type — build fixtures through this helper so the
 * optional-vs-required split stays honest instead of `as never`.
 */
function patchAction(
  partial: Pick<MindmapPatchAction, 'action' | 'path'> & Partial<MindmapPatchAction>
): MindmapPatchAction {
  return {
    timestamp: '2024-01-15T10:00:00Z',
    reason: 'test',
    mindmap_hash: 'test-hash',
    ...partial
  };
}

function node(id: string, title: string, level: number, children: Node[] = []): Node {
  return { id, text: `#${level} ${title}`, title, summary: `${title} summary`, level, children, links: [] };
}

function createTestMindmap(): Mindmap {
  return {
    dir: '/test/dir',
    source_file: 'MYCC.md',
    hash: 'test-hash',
    compiled_at: '2024-01-15T10:00:00Z',
    updated_at: '2024-01-15T10:00:00Z',
    root: node('/', 'Root', 0, [
      node('/parent', 'Parent', 1, [
        node('/parent/child', 'Child', 2, [node('/parent/child/grandchild', 'Grandchild', 3)])
      ])
    ])
  };
}

describe('patch_mindmap (real implementation)', () => {
  let mindmap: Mindmap;

  beforeEach(() => {
    summarize.calls.length = 0;
    mindmap = createTestMindmap();
  });

  it('updates the target node text and returns it', async () => {
    const updated = await patch_mindmap(mindmap, '/parent/child', 'New child text');
    expect(updated?.id).toBe('/parent/child');
    expect(get_node(mindmap, '/parent/child')?.text).toBe('New child text');
  });

  it('appends feedback as an HTML comment', async () => {
    await patch_mindmap(mindmap, '/parent/child', 'Body', 'make it shorter');
    expect(get_node(mindmap, '/parent/child')?.text).toBe('Body\n\n<!-- Feedback: make it shorter -->');
  });

  it('returns null for a missing node and mutates nothing', async () => {
    const before = JSON.stringify(mindmap);
    expect(await patch_mindmap(mindmap, '/nope', 'x')).toBeNull();
    expect(JSON.stringify(mindmap)).toBe(before);
  });

  it('cascades to ANCESTORS (root last, deepest parent first)', async () => {
    await patch_mindmap(mindmap, '/parent/child', 'Patched');
    const titles = summarize.calls.map((c) => c.title);
    // The cascade RE-SUMMARIZES THE WHOLE SUBTREE below the target (not just
    // its ancestors): bottom-up descendants first (Grandchild), then the
    // target (Child), then ancestors deepest-first (Parent → Root).
    expect(titles).toEqual(['Grandchild', 'Child', 'Parent', 'Root']);
    expect(get_node(mindmap, '/parent')?.summary).toMatch(/^S\(Parent\)/);
    expect(mindmap.root.summary).toMatch(/^S\(Root\)/);
  });

  it('cascades to DESCENDANTS bottom-up (deepest first)', async () => {
    await patch_mindmap(mindmap, '/parent', 'Patched parent');
    const titles = summarize.calls.map((c) => c.title);
    // grandchild (level 3) before child (level 2), then the target, then root.
    expect(titles).toEqual(['Grandchild', 'Child', 'Parent', 'Root']);
    expect(get_node(mindmap, '/parent/child/grandchild')?.summary).toMatch(/^S\(Grandchild\)/);
  });

  it('passes the parent text as ancestorContext for a descendant', async () => {
    await patch_mindmap(mindmap, '/parent', 'Patched parent');
    const grandchildCall = summarize.calls.find((c) => c.title === 'Grandchild')!;
    expect(grandchildCall.ancestorContext).toBe('#2 Child');
    expect(grandchildCall.workDir).toBe('/test/dir');
  });

  it('bumps updated_at', async () => {
    const before = mindmap.updated_at;
    await patch_mindmap(mindmap, '/parent/child', 'x');
    expect(mindmap.updated_at).not.toBe(before);
  });
});

describe('summarize_node (real implementation)', () => {
  let mindmap: Mindmap;
  beforeEach(() => {
    summarize.calls.length = 0;
    mindmap = createTestMindmap();
  });

  it('regenerates the node summary and writes it in place', async () => {
    const s = await summarize_node(mindmap, '/parent/child');
    expect(s).toMatch(/^S\(Child\)/);
    expect(get_node(mindmap, '/parent/child')?.summary).toBe(s);
  });

  it('feeds ancestor texts as context', async () => {
    await summarize_node(mindmap, '/parent/child/grandchild');
    const call = summarize.calls[0];
    expect(call.ancestorContext).toContain('#0 Root');
    expect(call.ancestorContext).toContain('#1 Parent');
    expect(call.ancestorContext).toContain('#2 Child');
  });

  it('returns null for a missing node', async () => {
    expect(await summarize_node(mindmap, '/nope')).toBeNull();
    expect(summarize.calls).toHaveLength(0);
  });
});

describe('add_child_node (real implementation)', () => {
  let mindmap: Mindmap;
  beforeEach(() => {
    summarize.calls.length = 0;
    mindmap = createTestMindmap();
  });

  it('adds a child at parent.level + 1 and returns it', async () => {
    const added = await add_child_node(mindmap, '/parent', 'New Kid', 'text');
    expect(added).not.toBeNull();
    expect(get_node(mindmap, '/parent')!.children.map((c) => c.title)).toContain('New Kid');
    expect(added!.level).toBe(2);
  });

  it('returns null when the parent is missing', async () => {
    expect(await add_child_node(mindmap, '/nope', 'X')).toBeNull();
  });
});

describe('applyTextPatchLocally (the live twin of an `update` replay)', () => {
  let mindmap: Mindmap;
  beforeEach(() => {
    mindmap = createTestMindmap();
  });

  it('sets exactly what replaying the same update line sets — no summary regeneration', () => {
    const node = get_node(mindmap, '/parent/child')!;
    node.is_mycc = true;
    const before = summarize.calls.length;

    expect(applyTextPatchLocally(mindmap, node, 'NEW TEXT')).toBe(true);

    expect(node.text).toBe('NEW TEXT');
    // Cleared, not regenerated: the log records text only, so a patched node
    // carries no summary until its patch line leaves the log.
    expect(node.summary).toBe('');
    expect(node.is_patch).toBe(true);
    // Preserved — an is_mycc node that is patched is still is_mycc. Flipping it
    // would render a source-document chapter as [P] on every read surface.
    expect(node.is_mycc).toBe(true);
    // The whole reason this helper exists: the explorer must NOT be called.
    expect(summarize.calls.length).toBe(before);
  });

  it('refuses the root, which an update line cannot address', () => {
    expect(applyTextPatchLocally(mindmap, mindmap.root, 'x')).toBe(false);
    expect(mindmap.root.text).not.toBe('x');
  });
});

describe('applyPatchAction (real implementation)', () => {
  let mindmap: Mindmap;
  beforeEach(() => {
    mindmap = createTestMindmap();
  });

  it('add: creates a node whose id is safeNodeId(title) and flags it as a patch node', () => {
    expect(
      applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'Code Cleanup', text: 't' }))
    ).toBe(true);
    const added = get_node(mindmap, '/parent/code-cleanup');
    expect(added?.title).toBe('Code Cleanup');
    expect(added?.is_patch).toBe(true);
    expect(added?.is_mycc).toBe(false);
    expect(added?.level).toBe(2);
  });

  it('add: is idempotent (replaying the same line does not duplicate)', () => {
    const action = patchAction({ action: 'add', path: '/parent', title: 'Dup', text: 't' });
    applyPatchAction(mindmap, action);
    applyPatchAction(mindmap, action);
    const parent = get_node(mindmap, '/parent')!;
    // A broken idempotency guard pushes the second node at the DECORATED id
    // (`/parent/dup-2`), so counting by title — not by id — is what catches it.
    const dups = parent.children.filter((c) => c.title === 'Dup');
    expect(dups).toHaveLength(1);
    expect(parent.children.map((c) => c.id)).toEqual(['/parent/child', '/parent/dup']);
  });

  it('add: the SAME title with DIFFERENT text is a second node, not a replay no-op', () => {
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'Dup', text: 'first' }));
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'Dup', text: 'second' }));
    // The replay guard narrows to title + text exactly for this case: drop the third
    // argument and the second line is swallowed as "already present" — applied,
    // counted, and gone on the next load.
    expect(get_node(mindmap, '/parent')!.children.filter((c) => c.title === 'Dup')).toHaveLength(2);
    expect(get_node(mindmap, '/parent/dup-2')?.text).toBe('second');
  });

  it('add: a second title colliding with a sibling gets the DECORATED id, not a silent no-op', () => {
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'Dup', text: 'first' }));
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'DUP', text: 'second' }));
    const parent = get_node(mindmap, '/parent')!;
    const ids = parent.children.map((c) => c.id);
    // Two headings that normalize to the same base are BOTH real siblings; the
    // second is addressed by the positional decoration, exactly as `findChild`
    // resolves it. Dropping it (a base-only duplicate check) would lose knowledge.
    expect(ids).toContain('/parent/dup');
    expect(ids).toContain('/parent/dup-2');
    expect(parent.children.filter((c) => c.title === 'DUP')).toHaveLength(1);
  });

  it('add: a title of "✔" never produces the root id', () => {
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/', title: '✔', text: 'x' }));
    const added = mindmap.root.children.find((c) => c.title === '✔');
    expect(added).toBeDefined();
    expect(added!.id).not.toBe('/');
    expect(added!.id).toBe(`/${nodeSegment('✔')}`);
    expect(get_node(mindmap, added!.id)).toBe(added);
  });

  it('delete: renumbers the surviving siblings, so no stored id outlives its decoration', () => {
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'Dup', text: 'a' }));
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'DUP', text: 'b' }));
    expect(get_node(mindmap, '/parent/dup-2')?.title).toBe('DUP');

    applyPatchAction(mindmap, patchAction({ action: 'delete', path: '/parent/dup' }));

    const parent = get_node(mindmap, '/parent')!;
    // The survivor slid into the first slot: its decoration moved with it. The
    // injected index and `recall` print the stored id, so a stale `/parent/dup-2`
    // would hand the agent a path nothing resolves.
    const dupIds = parent.children.map((c) => c.id).filter((id) => id.startsWith('/parent/dup'));
    expect(dupIds).toEqual(['/parent/dup']);
    expect(get_node(mindmap, '/parent/dup')?.title).toBe('DUP');
  });

  it('add: rejects a missing parent or empty title/text', () => {
    expect(applyPatchAction(mindmap, patchAction({ action: 'add', path: '/nope', title: 'X', text: 't' }))).toBe(false);
    expect(applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: '', text: 't' }))).toBe(
      false
    );
    expect(applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'X', text: '' }))).toBe(
      false
    );
  });

  it('add: sanitizes optional links, keeping only well-formed ones', () => {
    applyPatchAction(
      mindmap,
      patchAction({
        action: 'add',
        path: '/parent',
        title: 'Linked',
        text: 't',
        // Deliberately malformed entries: sanitizeLinks must drop the two bad
        // ones. They are cast because the Link union correctly refuses them.
        links: [
          { target_type: 'term', term_name: 'letter-box', comment: 'ok' },
          { target_type: 'url', comment: 'missing url' },
          { target_type: 'bogus', comment: 'bad type' }
        ] as unknown as Link[]
      })
    );
    expect(get_node(mindmap, '/parent/linked')?.links).toEqual([
      { target_type: 'term', term_name: 'letter-box', comment: 'ok' }
    ]);
  });

  it('update: rewrites text, clears the summary, and marks is_patch', () => {
    expect(applyPatchAction(mindmap, patchAction({ action: 'update', path: '/parent/child', text: 'NEW' }))).toBe(true);
    const n = get_node(mindmap, '/parent/child')!;
    expect(n.text).toBe('NEW');
    expect(n.summary).toBe('');
    expect(n.is_patch).toBe(true);
  });

  it('update: refuses the root, an empty text, and a missing path', () => {
    expect(applyPatchAction(mindmap, patchAction({ action: 'update', path: '/', text: 'x' }))).toBe(false);
    expect(applyPatchAction(mindmap, patchAction({ action: 'update', path: '/parent/child', text: '' }))).toBe(false);
    expect(applyPatchAction(mindmap, patchAction({ action: 'update', path: '/nope', text: 'x' }))).toBe(false);
  });

  it('delete: removes a node and refuses the root', () => {
    expect(applyPatchAction(mindmap, patchAction({ action: 'delete', path: '/parent/child/grandchild' }))).toBe(true);
    expect(get_node(mindmap, '/parent/child/grandchild')).toBeNull();
    expect(applyPatchAction(mindmap, patchAction({ action: 'delete', path: '/' }))).toBe(false);
  });

  it('delete: rematches by segment, not by literal title', () => {
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'Code Cleanup', text: 't' }));
    expect(applyPatchAction(mindmap, patchAction({ action: 'delete', path: '/parent/code-cleanup' }))).toBe(true);
    expect(get_node(mindmap, '/parent/code-cleanup')).toBeNull();
  });

  it('delete: renumbers the survivors in the incremental-compile path too', async () => {
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'Dup', text: 'a' }));
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'DUP', text: 'b' }));
    expect(get_node(mindmap, '/parent/dup-2')?.title).toBe('DUP');

    // `remove_node` is the ONLY way a MYCC.md deletion reaches the tree
    // (diff-mindmap's incremental compile), so leaving it un-renumbered would
    // hand the injected index a dead path on a plain source edit.
    expect(await remove_node(mindmap, 'dup')).toBe(false); // a segment alone addresses no child of root
    expect(await remove_node(mindmap, '/parent/dup')).toBe(true);

    expect(get_node(mindmap, '/parent/dup')?.title).toBe('DUP');
    expect(get_node(mindmap, '/parent/dup-2')).toBeNull();
  });

  it('move: renumbers the OLD parent and re-addresses the moved subtree under the new one', async () => {
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'Dup', text: 'a' }));
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'DUP', text: 'b' }));
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent/dup-2', title: 'Kid', text: 'k' }));

    // Move the FIRST `Dup` away: the sibling left behind slides into `dup`, and the
    // moved node is re-addressed under the new parent's own children.
    const moved = await move_node(mindmap, '/parent/dup', '/');
    expect(moved).not.toBeNull();
    expect(moved!.id).toBe('/dup');
    expect(moved!.level).toBe(1);
    expect(get_node(mindmap, '/parent/dup')?.title).toBe('DUP');
    expect(get_node(mindmap, '/parent/dup/kid')?.title).toBe('Kid');
  });

  it('move: within the SAME parent renumbers the survivors and re-addresses the moved node', async () => {
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'Dup', text: 'a' }));
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'DUP', text: 'b' }));

    // `newParent === oldParent`: the splice removes the node first, so the renumber
    // re-addresses only the survivors, and `idFor` then sees exactly those — the node
    // lands last with a segment no sibling owns.
    const moved = await move_node(mindmap, '/parent/dup-2', '/parent');
    expect(moved).not.toBeNull();
    // Asserted over the DUPLICATE pair only: the fixture's own `/parent/child` is a
    // sibling too, and it keeps its untouched id at the head of the children list.
    const dupIds = get_node(mindmap, '/parent')!.children.map((c) => c.id).filter((id) => id.startsWith('/parent/dup'));
    expect(dupIds).toEqual(['/parent/dup', '/parent/dup-2']);
    expect(get_node(mindmap, '/parent/dup-2')?.title).toBe('DUP');
  });

  it('move: a DESCENDANT of a slid sibling is re-addressed too', async () => {
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'Dup', text: 'a' }));
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'DUP', text: 'b' }));
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent/dup-2', title: 'Kid', text: 'k' }));

    // Moving the FIRST `Dup` away slides `DUP` from `dup-2` onto `dup`; `readdress`
    // rebuilds the whole subtree, so the child follows its parent — a stale
    // `/parent/dup-2/kid` would be a dead path in the injected index.
    expect(await move_node(mindmap, '/parent/dup', '/')).not.toBeNull();
    expect(get_node(mindmap, '/parent/dup/kid')?.title).toBe('Kid');
    expect(get_node(mindmap, '/parent/dup-2/kid')).toBeNull();
  });

  it('move: a collision with an existing same-base child of the NEW parent is decorated', async () => {
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/', title: 'Dup', text: 'existing' }));
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent', title: 'DUP', text: 'moving' }));

    const moved = await move_node(mindmap, '/parent/dup', '/');
    expect(moved!.id).toBe('/dup-2');
    expect(get_node(mindmap, '/dup')?.text).toBe('existing');
    expect(get_node(mindmap, '/dup-2')?.text).toBe('moving');
  });

  it('move: a refused move leaves the tree byte-identical', async () => {
    // A refusal must be decided BEFORE the splice. If validation ran after it, the
    // return of null would report "nothing happened" while the subtree had already
    // been detached from its old parent — unreachable from the root, silently lost.
    applyPatchAction(mindmap, patchAction({ action: 'add', path: '/parent/child', title: 'Grand', text: 'g' }));
    const before = structuredClone(mindmap);

    // Into its own subtree, and onto itself.
    expect(await move_node(mindmap, '/parent', '/parent/child')).toBeNull();
    expect(await move_node(mindmap, '/parent', '/parent')).toBeNull();
    // Unknown ids.
    expect(await move_node(mindmap, '/parent', '/nope')).toBeNull();
    expect(await move_node(mindmap, '/nope', '/parent')).toBeNull();

    expect(mindmap).toEqual(before);
    expect(get_node(mindmap, '/parent/child/grand')?.title).toBe('Grand');
    expect(get_node(mindmap, '/parent')!.children.map((c) => c.id)).toEqual(['/parent/child']);
  });

  it('returns false for an unknown action', () => {
    expect(
      applyPatchAction(mindmap, {
        ...patchAction({ action: 'add', path: '/parent' }),
        action: 'nope'
      } as unknown as MindmapPatchAction)
    ).toBe(false);
  });
});

describe('traversal helpers used by the cascade are the real ones', () => {
  it('get_descendants flattens DFS and get_ancestors walks root→parent', () => {
    const mm = createTestMindmap();
    expect(get_descendants(mm.root).map((n) => n.id)).toEqual(['/parent', '/parent/child', '/parent/child/grandchild']);
    expect(get_ancestors(mm, '/parent/child/grandchild').map((n) => n.title)).toEqual(['Root', 'Parent', 'Child']);
  });
});
