/**
 * mindmap-patcher.ts — the ONE operation entry point for structural writes on a mindmap tree.
 *
 * The RULES themselves live in `src/utils/sanitize.ts` (`nodeSegment` for a segment's
 * base, `siblingSegment` / `siblingSegments` for the positional `-2`, `-3` decoration).
 * They are consumed by THREE id producers, and this file is the entry point for only
 * two of them:
 *
 *  - `build_children` (compile-utils.ts) builds a compiled tree's ids STRAIGHT from
 *    `sanitize.ts`, with no patcher in the path;
 *  - this class is the operation entry point for the two PATCH writers — the loader
 *    REPLAYS the patch log at startup (mindmap-loader.ts) and the segment archiver
 *    APPLIES a fresh patch to the live tree (segment-archive.ts) — so neither of
 *    THOSE two re-derives a rule inline.
 *
 * Changing `sanitize.ts` therefore moves all three producers together; changing this
 * file moves only the patch writers. Rule 3 below states the strictest caller's
 * question; `isDuplicate`'s own docblock gives the per-caller narrowing.
 *
 * The rules (all of them restated here because every caller depends on them):
 *
 *  1. A child's segment is `nodeSegment(title)`, decorated `-2`, `-3`, … when an
 *     earlier sibling normalizes to the same base (`siblingSegment`). Ids are
 *     POSITIONAL: `dup-2` exists only because another sibling owns `dup`.
 *  2. Therefore every structural edit that removes or moves a child must
 *     RE-ADDRESS the siblings it leaves behind — their decoration shifts down.
 *     The injected index and `recall` print the stored id verbatim, so a stale
 *     decoration is a dead path handed to the agent every turn.
 *  3. A duplicate `add` is decided by TITLE **AND** TEXT equality, never by the
 *     decorated id and never by the base. `siblingSegment` RENAMES a collision
 *     away, so an id comparison sees every duplicate as free (under-kill); a base
 *     comparison drops a legitimate second heading `Dup` / `DUP` (over-kill); and a
 *     title-only comparison swallows a rebuilt `add` whose title matches a compiled
 *     heading (see `isDuplicate`). The same line replayed twice is the only thing
 *     that must be a no-op.
 *
 * The archiver owns WHEN to write (serial, one chapter at a time, fork and
 * jsonl gate); this object owns WHAT the tree looks like afterwards. It is pure
 * — no IO, no LLM, no ordering requirement — so both the replay loop and the
 * live applier can hold it.
 *
 * @see docs/mindmap/mindmap-redesign.md
 */

import type { Node } from './types.js';
import { siblingSegment, siblingSegments } from '../utils/sanitize.js';

/** The addressing rules above, as the two operations every writer needs. */
export class MindmapPatcher {
  /**
   * The segment a NEW child titled `title` would occupy under `parent`.
   *
   * Decorated exactly as `siblingSegments` decorates the existing children —
   * the reader (`findChild`) replays that rule, so a segment produced any other
   * way names a node nothing can open.
   */
  segmentFor(parent: Node, title: string): string {
    const taken = new Set(siblingSegments(parent.children.map((c) => c.title)));
    return siblingSegment(title, taken);
  }

  /** The id `segmentFor` implies, under `parent`. */
  idFor(parent: Node, title: string): string {
    const segment = this.segmentFor(parent, title);
    return parent.id === '/' ? `/${segment}` : `${parent.id}/${segment}`;
  }

  /**
   * Is this `add` the very line already reflected in the tree — i.e. a replay no-op?
   *
   * TITLE EQUALITY, narrowed to TITLE **AND** TEXT when `text` is passed. The
   * narrowing is not symmetry: the two callers ask different questions.
   *
   * - `patch.ts`'s replay guard asks "is this the very line already applied" and
   *   MUST pass `text`. Title-only is wrong there, and wrong invisibly:
   *   `rebuildPatches` emits an `add` for every patch-added node unconditionally, so
   *   once MYCC.md gains a heading whose title matches a patch-added one (or two
   *   same-titled nodes are both dropped from the source), the second line would be
   *   swallowed as "already present" — applied, counted, and gone on the next load.
   *   Same title with DIFFERENT text is a second node.
   * - `segment-archive.ts`'s pre-write gate asks "does a sibling with this title
   *   already exist", and MUST NOT pass `text`: a chapter re-establishing a heading
   *   the memory already holds is a duplicate however its prose differs. It runs
   *   before the line is appended, so it can only be STRICTER than replay — never
   *   disagree with it about a line both see.
   *
   * Rule 3 at the top of this file is about the first question only. Do not "unify"
   * the two call sites by giving both the third argument — they are not one question.
   */
  isDuplicate(parent: Node, title: string, text?: string): boolean {
    return parent.children.some((c) => c.title === title && (text === undefined || c.text === text));
  }

  /**
   * The index of the child whose segment is `segment`, or -1.
   *
   * `findChild` resolves a path segment by rebuilding the sibling segment list, so
   * resolving an id (to delete or move a node) must use the SAME rule; spelled
   * inline at each call site it drifts.
   */
  indexOf(parent: Node, segment: string): number {
    return siblingSegments(parent.children.map((c) => c.title)).indexOf(segment);
  }

  /**
   * Re-address `node` and its whole subtree below `newId`.
   *
   * Children are rebuilt from `siblingSegments` rather than from their stored
   * ids, so a subtree moved under a new parent carries a chain `findChild` can
   * actually replay, and a node whose title normalizes to `''` still gets a real
   * segment.
   */
  readdress(node: Node, newId: string, newLevel: number): void {
    node.id = newId;
    node.level = newLevel;
    const segments = siblingSegments(node.children.map((c) => c.title));
    node.children.forEach((child, i) => this.readdress(child, `${newId}/${segments[i]}`, newLevel + 1));
  }

  /**
   * Re-address a parent's remaining children after one of them was removed or
   * moved away.
   *
   * See rule 2: the survivors slid down one place, so their decoration is stale
   * the instant the splice happens. The prefix comes from `parent.id` — the
   * parent's OWN id is the only prefix that cannot lie; a caller-supplied string
   * could stamp the whole row of survivors with a path that resolves nowhere.
   */
  renumber(parent: Node): void {
    const segments = siblingSegments(parent.children.map((c) => c.title));
    parent.children.forEach((child, i) => {
      const id = parent.id === '/' ? `/${segments[i]}` : `${parent.id}/${segments[i]}`;
      this.readdress(child, id, parent.level + 1);
    });
  }
}

/**
 * The patcher every writer shares.
 *
 * A single stateless instance is enough — the class holds no fields — and one
 * object is what makes "there is exactly one addressing rule" checkable instead
 * of aspirational.
 */
export const mindmapPatcher = new MindmapPatcher();
