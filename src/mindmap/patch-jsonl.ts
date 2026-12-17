/**
 * patch-jsonl.ts - Append-only JSONL log of mindmap patch actions
 *
 * The mindmap-patch.jsonl file is an independent on-disk line that records
 * structural changes (add/update/delete) produced by the mindmap-patch hook. It is replayed
 * at startup to rebuild the in-memory merged tree (mindmap.json + patches).
 *
 * Key properties:
 * - Append-only during a session (one line per patch action)
 * - Fully rewritten during `/mindmap compile` patch rebuild (BFS, one line per surviving node)
 * - Hash-gated: each action records the mindmap.json hash it was created
 *   against; only hash-matching actions are replayed
 *
 * @see docs/mindmap/mindmap-redesign.md
 */

import * as fs from 'fs';
import * as path from 'path';
import type { MindmapPatchAction, Node } from './types.js';
import { fileLineSink, type LineSink } from '../loop/triologue/transcript.js';
import { siblingSegments } from '../utils/sanitize.js';
import { segmentOf } from './get-node.js';

/**
 * Validate a patch action's structural integrity before it enters the jsonl.
 *
 * This is the "orphan-prevention" gate. The two causes of an `add` patch being
 * silently skipped at replay time are:
 *   1. empty `title` or empty `text` — `applyPatchAction` returns false on
 *      `!action.title || !action.text`, so the parent never enters the tree
 *      and every later child under it becomes an orphan;
 *   2. an `add` whose `path` is not "/" and is not a chain of non-empty
 *      segments — a malformed/relative parent path can never resolve.
 *
 * Rejecting such actions at the append boundary keeps the log clean: a bad
 * parent never lands in the file, so it can never orphan its descendants.
 * `update`/`delete` are also sanity-checked (non-root, non-empty path).
 *
 * @param action - The patch action to validate
 * @returns true if the action is structurally sound and safe to persist
 */
export function validatePatchAction(action: MindmapPatchAction): boolean {
  if (!action || typeof action.action !== 'string') return false;
  if (typeof action.path !== 'string' || action.path.length === 0) return false;

  switch (action.action) {
    case 'add':
      // 'add' needs a non-empty title and non-empty text, plus a valid parent path.
      if (!action.title || action.title.trim().length === 0) return false;
      if (!action.text || action.text.trim().length === 0) return false;
      // Parent path must be "/" or a "/a/b/..." chain of non-empty segments.
      return action.path === '/' || isWellFormedPath(action.path);

    case 'update':
      // Cannot update root; needs non-empty text and a non-root path.
      if (action.path === '/' || action.path === '') return false;
      if (!action.text || action.text.trim().length === 0) return false;
      return isWellFormedPath(action.path);

    case 'delete':
      // Cannot delete root; needs a non-root, well-formed path.
      if (action.path === '/' || action.path === '') return false;
      return isWellFormedPath(action.path);

    default:
      return false;
  }
}

/**
 * A well-formed node path is "/" or "/seg1/seg2/..." with non-empty segments
 * and no double slashes. Used to reject malformed parent paths on 'add'.
 */
function isWellFormedPath(p: string): boolean {
  if (!p.startsWith('/')) return false;
  if (p.length === 1) return true; // "/"
  if (p.endsWith('/')) return false; // no trailing slash (except root)
  if (p.includes('//')) return false; // no double slashes
  return p
    .slice(1)
    .split('/')
    .every((s) => s.length > 0);
}

/**
 * Get the default patch JSONL path for a project
 * @param projectDir - The project directory (default: current working directory)
 * @returns Path to .mycc/mindmap-patch.jsonl
 */
export function getPatchPath(projectDir?: string): string {
  const baseDir = projectDir || process.cwd();
  return path.join(baseDir, '.mycc', 'mindmap-patch.jsonl');
}

/**
 * Append a single patch action to the JSONL file (append-only).
 * Creates the file if it does not exist.
 *
 * Sanitizes the action through `validatePatchAction` first: structurally
 * invalid actions (empty title/text for 'add', malformed paths, root
 * update/delete) are rejected before they touch the log. This prevents
 * orphan-creating parents from ever entering the append-only file — a bad
 * parent skipped at write time cannot later orphan its descendants.
 *
 * @param action - The patch action to append
 * @param patchPath - Path to the JSONL file
 * @returns true if appended, false if rejected by validation
 */
export function appendPatch(
  action: MindmapPatchAction,
  patchPath: string,
  sink: LineSink = fileLineSink(patchPath)
): boolean {
  if (!validatePatchAction(action)) {
    return false;
  }
  const dir = path.dirname(patchPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  sink.append(`${JSON.stringify(action)}\n`, 'utf-8');
  return true;
}

/**
 * Read all patch actions from the JSONL file.
 * Malformed lines are skipped (logged to stderr).
 *
 * @param patchPath - Path to the JSONL file
 * @returns Array of patch actions in file order (oldest first)
 */
export function readAllPatches(patchPath: string): MindmapPatchAction[] {
  if (!fs.existsSync(patchPath)) {
    return [];
  }
  const content = fs.readFileSync(patchPath, 'utf-8');
  const lines = content.split('\n');
  const actions: MindmapPatchAction[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed = JSON.parse(trimmed) as MindmapPatchAction;
      // Accept only structurally valid actions so legacy/malformed entries
      // (e.g. an 'add' with empty text from an older writer) are dropped at
      // read time rather than replayed as doomed-to-skip orphans.
      if (parsed && validatePatchAction(parsed)) {
        actions.push(parsed);
      }
    } catch {
      // Skip malformed lines
    }
  }
  return actions;
}

/**
 * Write a complete set of patch actions to the JSONL file, replacing the old content.
 * Used during patch rebuild to produce a clean, minimal patch set.
 *
 * Filters out structurally invalid actions via `validatePatchAction` so a
 * rebuild (which BFS-walks the in-memory tree and may encounter a node with
 * empty text) cannot re-introduce orphan-creating 'add' actions back into the
 * log. This is the rebuild-path counterpart to `appendPatch`'s runtime gate.
 *
 * @param actions - The patch actions to write (in order)
 * @param patchPath - Path to the JSONL file
 */
export function writePatches(actions: MindmapPatchAction[], patchPath: string): void {
  const dir = path.dirname(patchPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const valid = actions.filter((a) => validatePatchAction(a));
  const content = valid.map((a) => JSON.stringify(a)).join('\n');
  // Trailing newline if non-empty
  const output = content.length > 0 ? `${content}\n` : '';
  fs.writeFileSync(patchPath, output, 'utf-8');
}

/**
 * Clear the patch JSONL file (write empty content).
 *
 * No production caller: nothing is ever baked into `mindmap.json`. A compile
 * PRESERVES patched text by re-emitting an `update` line (`rebuildPatches`), and the
 * reload replays it — which clears the node's summary again.
 *
 * @param patchPath - Path to the JSONL file
 */
export function clearPatches(patchPath: string): void {
  if (fs.existsSync(patchPath)) {
    fs.writeFileSync(patchPath, '', 'utf-8');
  }
}

/**
 * Rebuild the patch JSONL from the in-memory merged tree (BFS traversal).
 *
 * Produces a minimal, consistent patch set:
 * - One 'add' per surviving patch-added node (is_mycc=false)
 * - One 'update' per surviving text modification (is_mycc=true, is_patch=true)
 * - One 'add' per MYCC.md-deleted node (is_mycc=true, not in fresh baseTree):
 *   when MYCC.md removes a node that was previously compiled into mindmap.json,
 *   re-compile would drop it. To PRESERVE the content, the node is converted
 *   to an 'add' patch (is_mycc=false on replay) so it survives in the tree
 *   as patch-added knowledge. The entire deleted subtree is preserved this way
 *   because the BFS visits every node in the old merged tree.
 *
 * This eliminates duplicate/stale patches that accumulate over time, while
 * ensuring MYCC.md deletions do not silently discard agent-known knowledge.
 *
 * @param mergedTree - The in-memory merged tree (mindmap + patches applied)
 * @param baseTree - The freshly compiled mindmap.json tree (is_mycc only)
 * @param mindmapHash - Hash of the freshly compiled mindmap.json
 * @returns Array of clean patch actions
 */
export function rebuildPatches(mergedTree: Node, baseTree: Node, mindmapHash: string): MindmapPatchAction[] {
  const actions: MindmapPatchAction[] = [];
  const now = new Date().toISOString();

  // The BFS carries each node's CANONICAL path, derived from the TITLE CHAIN on the
  // way down. Resolving it from `node.id` after the fact cannot work for a drifted
  // node — the id's own segments are the vocabulary the resolver already failed on
  // — so the path is built where the titles are: parent path + `siblingSegments(...)[i]`.
  const queue: Array<{ node: Node; path: string }> = [{ node: mergedTree, path: '/' }];

  // Collect fresh-base paths once, for the deleted-node check.
  // A node in the old merged tree that is is_mycc=true but NOT in the fresh
  // base was removed from MYCC.md → preserve it as an 'add' patch.
  const basePaths = collectPaths(baseTree);

  // BFS traversal of the merged tree
  while (queue.length > 0) {
    const { node, path } = queue.shift()!;
    // Segments come from `siblingSegments` — the SAME rule `findChild`,
    // `canonicalPathOf` and `get_node` use — so two siblings that normalize alike
    // get DIFFERENT paths (`dup`, `dup-2`). Composing them from `nodeSegment` alone
    // would emit two children under one path, and the `update` line would then be
    // replayed onto the first sibling while the live tree edited the second.
    const childSegments = siblingSegments(node.children.map((c) => c.title));
    for (const [i, child] of node.children.entries()) {
      const segment = childSegments[i];
      queue.push({ node: child, path: path === '/' ? `/${segment}` : `${path}/${segment}` });
    }
    // The root has no line to emit; every other node is handled below.
    if (node === mergedTree) continue;
    const pathSegments = path.split('/').filter((s) => s.length > 0);
    // The leaf segment, carried from the same walk replay reproduces, so it is the
    // form a membership Set must be keyed by.
    const canonical = pathSegments.length === 0 ? '/' : `/${pathSegments.join('/')}`;
    const parentPath = pathSegments.length <= 1 ? '/' : `/${pathSegments.slice(0, -1).join('/')}`;

    if (!node.is_mycc) {
      // Patch-added node → emit 'add' action under its canonical parent.
      if (pathSegments.length === 0) continue;
      actions.push({
        action: 'add',
        path: parentPath,
        title: node.title,
        text: node.text,
        timestamp: now,
        reason: 'Rebuilt from in-memory state',
        mindmap_hash: mindmapHash
      });
    } else if (!basePaths.has(canonical)) {
      // MYCC.md-deleted node (was is_mycc, now absent from fresh base) →
      // PRESERVE as an 'add' patch. On replay it becomes is_mycc=false,
      // so the content survives even though MYCC.md no longer has it.
      // Skip root: root always exists and cannot be added/deleted.
      if (pathSegments.length === 0) {
        // root is always present — no action
      } else {
        actions.push({
          action: 'add',
          path: parentPath,
          title: node.title,
          text: node.text,
          timestamp: now,
          reason: 'Preserved from MYCC.md deletion',
          mindmap_hash: mindmapHash
        });
      }
    } else if (node.is_patch) {
      // MYCC.md node modified by patch → emit 'update' to preserve patched text,
      // addressed by the SAME canonical path the membership test just used.
      if (pathSegments.length === 0) continue;
      actions.push({
        action: 'update',
        path: canonical,
        text: node.text,
        timestamp: now,
        reason: 'Rebuilt from in-memory state',
        mindmap_hash: mindmapHash
      });
    }
    // else: is_mycc=true, is_patch=false, in base → pure MYCC.md node, no action
  }

  return actions;
}

/**
 * A node's CANONICAL path: the chain of segments the node it actually IS occupies,
 * rebuilt with the same rule `findChild` (get-node.ts) resolves with — `nodeSegment`
 * is the BASE of each segment, and siblings sharing a base are decorated `-2`, `-3`,
 * … by `siblingSegments`.
 *
 * `node.id` is NOT that vocabulary. An id compiled under an older normalization —
 * or hand-edited — resolves to nothing, and a log line carrying it is silently
 * skipped on the next load. The chain is therefore rebuilt from RESOLVED children
 * only: the caller passes the node itself, so every ancestor below `root` is found
 * by its own title. Nothing is copied from the id's unresolved segments — a middle
 * segment that no longer resolves has no title to normalize, and keeping it
 * verbatim would write a path that `rebuildPatches` (which carries title-derived
 * paths) never produces and that replay can never read back.
 *
 * Returns `'/'` for the root id and for `''` (the root is not updatable), and `null`
 * in the two cases where no honest path exists: an ANCESTOR segment that no longer
 * resolves (the id does not chain back to `root`), or a `node` that is not a child of
 * the resolved parent (`segmentOf` → `undefined`), which is the leaf's only source.
 * Every title has a segment, so no title alone can make this return null.
 */
export function canonicalPathOf(root: Node, id: string, node: Node): string | null {
  if (id === '/' || id === '') return '/';
  const segments = id.split('/').filter((s) => s.length > 0);
  const chain: string[] = [];
  // The LEAF is addressed by the node's POSITION under its parent, not by the stored
  // id's last segment: sibling decoration is positional (`dup`, `dup-2`), so a stored
  // id can be stale after a move or a sibling's removal while the node itself is
  // still exactly the one the caller resolved. `segmentOf` reads that position.
  let current: Node = root;
  for (const segment of segments.slice(0, -1)) {
    const siblings = siblingSegments(current.children.map((c) => c.title));
    const index = siblings.indexOf(segment);
    if (index === -1) return null;
    current = current.children[index];
    chain.push(segment);
  }
  // The LEAF is addressed by the node's POSITION under its parent — required, never
  // guessed. Deciding the leaf from the id's last segment alone would silently
  // substitute a DIFFERENT node whenever the parent has one child and the segment
  // no longer exists (`/alpha/deleted` → `/alpha/beta`); an id that names nothing
  // must answer `null` instead.
  const leaf = segmentOf(current, node);
  if (leaf === undefined) return null;
  chain.push(leaf);
  return `/${chain.join('/')}`;
}

/**
 * Collect every node's CANONICAL path into a Set (for fast membership lookup).
 *
 * Canonical, not `node.id`: replay resolves each segment by walking a parent's
 * children with `siblingSegments` (get-node.ts `findChild`), so an id that drifted
 * from its title chain can never be resolved again. Comparing a drifted `node.id`
 * against this set would report a node that MYCC.md still contains as DELETED — and
 * the 'add' emitted for it flips its provenance from [M] to [P] on the next replay.
 * Both sides of the comparison therefore speak the resolver's own vocabulary — and
 * they speak it through the SAME function, so an empty segment can never be kept on
 * one side and dropped on the other.
 */
function collectPaths(node: Node): Set<string> {
  const paths = new Set<string>();
  // The path is CARRIED down the walk, exactly as `rebuildPatches` carries it: a
  // child's canonical path is `parent path + siblingSegments(...)[i]` — the same
  // decoration `findChild` applies, so two same-titled siblings never share a path
  // here either. Keying the base set by an undecorated path would report a sibling
  // that MYCC.md still contains as deleted (flipping its provenance), or hide a real
  // deletion behind the sibling that owns the undecorated segment.
  function walk(n: Node, path: string) {
    paths.add(path);
    const segments = siblingSegments(n.children.map((c) => c.title));
    for (const [i, child] of n.children.entries()) {
      walk(child, path === '/' ? `/${segments[i]}` : `${path}/${segments[i]}`);
    }
  }
  paths.add('/');
  const topSegments = siblingSegments(node.children.map((c) => c.title));
  for (const [i, child] of node.children.entries()) {
    walk(child, `/${topSegments[i]}`);
  }
  return paths;
}
