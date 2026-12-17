/**
 * sibling-segments.test.ts — siblings never share an id.
 *
 * `nodeSegment` is NOT injective: `safeNodeId` lowercases, so headings `Dup` and
 * `DUP` both contribute `dup`, and the same heading repeated contributes it twice.
 * Two children with one id are not two nodes to any reader — `findChild` answers
 * with the FIRST match — so the second would be unreachable by `recall`, and a
 * patch line addressed to it would replay onto the first.
 *
 * The compile therefore disambiguates the SEGMENT ONLY (`dup`, `dup-2`, …) and leaves
 * the title exactly as authored: titles are what `recall` shows, and a renamed title
 * would change the memory's content to fix an addressing problem.
 *
 * Sibling uniqueness belongs to `build_children`, the one entry point every compile
 * path uses for a parent's children. `build_node` builds ONE node and knows nothing
 * about its siblings, so a fixture that calls it per heading must go through
 * `build_children` — which is what the real compile does.
 */
import { describe, it, expect } from 'vite-plus/test';
import { build_children, build_node } from '../../mindmap/compile-utils.js';
import { get_node } from '../../mindmap/get-node.js';
import type { MarkdownSection, Mindmap, Node } from '../../mindmap/types.js';

/** A heading with optional children, as `parse_markdown` produces one. */
function section(title: string, children: MarkdownSection[] = []): MarkdownSection {
  return { level: 2, title, text: `${title} body`, children };
}

/** Build a root whose children are the given headings, then wrap it as a mindmap. */
function buildRoot(titles: string[]): { root: Node; mindmap: Mindmap } {
  const root: Node = {
    id: '/',
    title: 'MYCC.md',
    text: '',
    summary: '',
    level: 0,
    links: [],
    children: build_children(
      titles.map((t) => section(t)),
      '/',
      1
    )
  };
  const mindmap: Mindmap = {
    dir: '.mycc',
    source_file: 'MYCC.md',
    hash: 'h',
    compiled_at: '2026-12-17T00:00:00.000Z',
    updated_at: '2026-12-17T00:00:00.000Z',
    root
  };
  return { root, mindmap };
}

describe('build_children — sibling segments', () => {
  it('gives case-colliding siblings distinct ids', () => {
    const { root } = buildRoot(['Dup', 'DUP']);
    expect(root.children.map((c) => c.id)).toEqual(['/dup', '/dup-2']);
  });

  it('gives repeated headings distinct ids', () => {
    const { root } = buildRoot(['Dup', 'Dup', 'Dup']);
    expect(root.children.map((c) => c.id)).toEqual(['/dup', '/dup-2', '/dup-3']);
  });

  it('leaves the titles untouched — a collision is an addressing fact, not a rename', () => {
    const { root } = buildRoot(['Dup', 'DUP']);
    expect(root.children.map((c) => c.title)).toEqual(['Dup', 'DUP']);
  });

  it('makes every sibling resolvable by its own id', () => {
    const { root, mindmap } = buildRoot(['Dup', 'DUP']);
    for (const child of root.children) {
      expect(get_node(mindmap, child.id)).toBe(child);
    }
  });

  it('does not reuse a suffixed segment a later title legitimately owns', () => {
    // `DUP` takes `/dup-2`, so the heading titled `Dup 2` must NOT also get `/dup-2`.
    const { root, mindmap } = buildRoot(['Dup', 'DUP', 'Dup 2']);
    expect(root.children.map((c) => c.id)).toEqual(['/dup', '/dup-2', '/dup-2-2']);
    for (const child of root.children) {
      expect(get_node(mindmap, child.id)).toBe(child);
    }
  });

  it('applies the same rule one level down, under a real parent id', () => {
    const parent = build_node(section('Parent', [section('Dup'), section('DUP')]), '/', 1);
    expect(parent.children.map((c) => c.id)).toEqual(['/parent/dup', '/parent/dup-2']);
  });

  it('keeps three levels addressable end to end', () => {
    const deep = build_node(section('Deep'), '/alpha/beta', 3);
    expect(deep.id).toBe('/alpha/beta/deep');
  });
});
