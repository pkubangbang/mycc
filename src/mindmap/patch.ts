/**
 * patch.ts - Update mindmap nodes with cascading summaries
 * @see docs/mindmap/mindmap-design.md
 *
 * Patch process:
 * 1. Find the target node by id
 * 2. Update the node's text (and optionally incorporate feedback)
 * 3. Update descendants' summaries bottom-up
 * 4. Update ancestors' summaries bottom-up (from deepest to root)
 * 5. Return the updated node
 */

import type { Mindmap, Node } from './types.js';
import type { MindmapPatchAction, Link } from './types.js';
import { get_node, get_ancestors, get_descendants } from './get-node.js';
import { mindmapPatcher } from './mindmap-patcher.js';
import { summarizeWithExplorer } from './explorer-agent.js';

/**
 * Patch a node in the mindmap with new text
 * @param mindmap - The mindmap to modify
 * @param id - The node id to update
 * @param newText - The new text content
 * @param feedback - Optional feedback to incorporate
 * @returns The updated node, or null if not found
 */
export async function patch_mindmap(
  mindmap: Mindmap,
  id: string,
  newText: string,
  feedback?: string
): Promise<Node | null> {
  // Find the target node
  const targetNode = get_node(mindmap, id);
  if (!targetNode) {
    return null;
  }

  // Get workDir from mindmap
  const workDir = mindmap.dir;

  // Update the node's text
  targetNode.text = feedback ? `${newText}\n\n<!-- Feedback: ${feedback} -->` : newText;

  // Get all descendants (for bottom-up summary update)
  const descendants = get_descendants(targetNode);

  // Get all ancestors (for top-down summary update)
  const ancestors = get_ancestors(mindmap, id);

  // Step 1: Update descendant summaries bottom-up
  // Sort by level (deepest first)
  descendants.sort((a, b) => b.level - a.level);

  for (const desc of descendants) {
    // Get parent for context
    const parentPath = desc.id.split('/').slice(0, -1).join('/') || '/';
    const parent = get_node(mindmap, parentPath);

    if (parent) {
      const ancestorContext = parent.text;
      const result = await summarizeWithExplorer(desc.title, desc.text, ancestorContext, workDir);
      desc.summary = result.summary;
    }
  }

  // Step 2: Update target node's summary
  const ancestorTexts = ancestors.map((a) => a.text).join('\n\n---\n\n');
  const targetResult = await summarizeWithExplorer(targetNode.title, targetNode.text, ancestorTexts, workDir);
  targetNode.summary = targetResult.summary;

  // Step 3: Update ancestors' summaries bottom-up (from deepest to root)
  // Reverse to get from target's parent to root
  const ancestorsToUpdates = [...ancestors].reverse();

  for (const ancestor of ancestorsToUpdates) {
    const ancestorAncestors = get_ancestors(mindmap, ancestor.id);
    const ancestorAncestorTexts = ancestorAncestors.map((a) => a.text).join('\n\n---\n\n');

    const ancestorResult = await summarizeWithExplorer(ancestor.title, ancestor.text, ancestorAncestorTexts, workDir);
    ancestor.summary = ancestorResult.summary;
  }

  // Update modification timestamp
  mindmap.updated_at = new Date().toISOString();

  return targetNode;
}

/**
 * Apply a TEXT-ONLY patch to a node, exactly as replay will: same fields, same
 * values, no summary regeneration.
 *
 * `/mindmap patch` needs the node's text changed and marked as patched — nothing
 * else. `patch_mindmap` would instead run the explorer once per descendant, once
 * for the target and once per ancestor (a level-1 node with 5 children = ~7
 * provider calls) and then `applyPatchAction` immediately clears the target's
 * summary, so every one of those summaries is discarded. Replay of an `update`
 * line sets exactly these four things, so doing it here keeps the live tree
 * byte-identical to what a reload produces.
 *
 * @param mindmap - The mindmap to modify
 * @param node - The target node (already resolved by the caller)
 * @param text - The new text content
 * @returns true if applied, false for the root (an update line cannot address it)
 */
export function applyTextPatchLocally(mindmap: Mindmap, node: Node, text: string): boolean {
  if (!node || node.id === '/' || node.id === '') return false;
  node.text = text;
  // Cleared, not regenerated: the log records text only, so a patched node
  // carries no summary until its patch line leaves the log.
  node.summary = '';
  node.is_patch = true;
  // is_mycc is preserved — an is_mycc node that's patched is still is_mycc
  mindmap.updated_at = new Date().toISOString();
  return true;
}

/**
 * Update just a node's summary (no text change)
 * @param mindmap - The mindmap to modify
 * @param id - The node id to summarize
 * @returns The updated summary, or null if not found
 */
export async function summarize_node(mindmap: Mindmap, id: string): Promise<string | null> {
  const node = get_node(mindmap, id);
  if (!node) {
    return null;
  }

  const ancestors = get_ancestors(mindmap, id);
  const ancestorTexts = ancestors.map((a) => a.text).join('\n\n---\n\n');
  const workDir = mindmap.dir;

  const result = await summarizeWithExplorer(node.title, node.text, ancestorTexts, workDir);
  node.summary = result.summary;

  mindmap.updated_at = new Date().toISOString();

  return node.summary;
}

/**
 * Add a child node to a parent
 * @param mindmap - The mindmap to modify
 * @param parentId - The parent node id
 * @param title - The new node's title
 * @param text - The new node's text
 * @returns The new child node, or null if parent not found
 */
export async function add_child_node(
  mindmap: Mindmap,
  parentId: string,
  title: string,
  text: string = ''
): Promise<Node | null> {
  const parent = get_node(mindmap, parentId);
  if (!parent) {
    return null;
  }

  // The new child's segment comes from the SHARED patcher — the same rule
  // `findChild` replays — so a raw title (`Code Cleanup`, with its space) cannot
  // become a path nothing resolves, and a colliding sibling is decorated instead
  // of sharing the first one's id.
  const id = mindmapPatcher.idFor(parent, title);
  const workDir = mindmap.dir;

  const newNode: Node = {
    id,
    title,
    text,
    summary: '',
    level: parent.level + 1,
    children: [],
    links: [],
    // A chapter added here exists only in this tree: not compiled from MYCC.md,
    // and not replayable from the patch log. Both flags must say so, or the node
    // renders as `[M]` — source-document text — on every read surface.
    is_mycc: false,
    is_patch: true
  };

  // Generate initial summary
  const ancestors = get_ancestors(mindmap, id);
  const ancestorTexts = ancestors.map((a) => a.text).join('\n\n---\n\n');
  const newResult = await summarizeWithExplorer(title, text, ancestorTexts, workDir);
  newNode.summary = newResult.summary;

  parent.children.push(newNode);

  // Update parent summary
  const parentAncestors = get_ancestors(mindmap, parentId);
  const parentAncestorTexts = parentAncestors.map((a) => a.text).join('\n\n---\n\n');
  const parentResult = await summarizeWithExplorer(parent.title, parent.text, parentAncestorTexts, workDir);
  parent.summary = parentResult.summary;

  mindmap.updated_at = new Date().toISOString();

  return newNode;
}

/**
 * Remove a node from the mindmap
 * @param mindmap - The mindmap to modify
 * @param id - The node id to remove
 * @returns true if removed, false if not found or is root
 */
export async function remove_node(mindmap: Mindmap, id: string): Promise<boolean> {
  if (id === '/' || id === '') {
    return false; // Cannot remove root
  }

  // Get parent
  const segments = id.split('/').filter((s) => s.length > 0);
  const parentPath = `/${segments.slice(0, -1).join('/')}`;
  const nodeTitle = segments[segments.length - 1];

  const parent = get_node(mindmap, parentPath);
  if (!parent) {
    return false;
  }

  // Find and remove the child. The segment is resolved against the parent's
  // siblings with `siblingSegments` — the same rule `findChild` replays — so a
  // decorated sibling (`dup-2`) is removable instead of silently skipped, and a node
  // whose title normalizes to '' (which still gets a real segment) is too.
  const index = mindmapPatcher.indexOf(parent, nodeTitle);

  if (index === -1) {
    return false;
  }

  parent.children.splice(index, 1);
  // The siblings LEFT BEHIND shift their position, so their segments shift with
  // them: a sibling that was `dup-2` becomes `dup` the moment the first `Dup` goes
  // away. This incremental-compile path is the ONLY way a MYCC.md deletion reaches
  // the tree, so without this the injected index keeps printing a dead path.
  renumberChildren(parent);

  // Update parent summary
  const workDir = mindmap.dir;
  const parentAncestors = get_ancestors(mindmap, parentPath);
  const parentAncestorTexts = parentAncestors.map((a) => a.text).join('\n\n---\n\n');
  const parentResult = await summarizeWithExplorer(parent.title, parent.text, parentAncestorTexts, workDir);
  parent.summary = parentResult.summary;

  mindmap.updated_at = new Date().toISOString();

  return true;
}

/**
 * Move a node to a new parent
 * @param mindmap - The mindmap to modify
 * @param nodeId - The node to move
 * @param newParentId - The new parent's id, resolved ONCE at entry: the object it
 *   yields is what the move is performed against, because a later renumber can shift
 *   any id string out from under the node it was meant to name
 * @returns The moved node, or null if not found
 */
export async function move_node(mindmap: Mindmap, nodeId: string, newParentId: string): Promise<Node | null> {
  const node = get_node(mindmap, nodeId);
  const newParent = get_node(mindmap, newParentId);

  if (!node || !newParent) {
    return null;
  }

  if (nodeId === '/' || nodeId === '') {
    return null; // Cannot move root
  }

  // Get current parent
  const segments = nodeId.split('/').filter((s) => s.length > 0);
  const oldParentPath = `/${segments.slice(0, -1).join('/')}`;
  const oldParent = get_node(mindmap, oldParentPath);

  if (!oldParent) {
    return null;
  }

  // Remove from old parent. The segment is resolved against the old parent's
  // siblings with `siblingSegments` — the same rule `findChild` replays — so a
  // decorated sibling (`dup-2`) is movable and a title that normalizes to '' is too.
  const nodeTitle = segments[segments.length - 1];
  const index = mindmapPatcher.indexOf(oldParent, nodeTitle);

  if (index === -1) {
    return null;
  }

  // A node cannot become its own parent or descend into its own subtree. Checked
  // BEFORE the splice: a refusal must leave the tree untouched, or the caller sees
  // null (nothing happened) while the subtree has already been detached from
  // the old parent and is unreachable from the root — total silent memory loss.
  if (newParent === node || get_descendants(node).includes(newParent)) {
    return null;
  }

  oldParent.children.splice(index, 1);
  // The siblings LEFT BEHIND shift their position, so their segments shift with
  // them: a sibling that was `dup-2` becomes `dup` the moment the first `Dup` goes
  // away. Their ids are printed verbatim by the injected index and by `recall`, so
  // leaving them stamped with the old decoration hands the agent a dead path every
  // turn. Re-address the remainder with the same rule `findChild` replays.
  renumberChildren(oldParent);

  // Update node's id and level against the `newParent` OBJECT resolved above, never
  // by re-running `get_node(mindmap, newParentId)`: that id is the caller's STRING,
  // and the splice + renumber just shifted the segments of the siblings it names.
  // Re-resolving by string therefore re-enters the sibling list by TITLE order, which
  // picks the wrong node the moment two siblings share a base title (`Dup`/`DUP`/
  // `DuP`: `/a/dup-2` names `DuP` after renumbering, while the object is `DUP`).
  // `renumber` updates `newParent.id` in place, so the object always carries the
  // current path.
  const newId = mindmapPatcher.idFor(newParent, node.title);
  // The moved subtree is re-addressed as a whole: every descendant is rebuilt from
  // the same `siblingSegments` rule `findChild` replays, so a chain the reader can
  // open travels with it.
  mindmapPatcher.readdress(node, newId, newParent.level + 1);

  // Add to new parent
  newParent.children.push(node);

  // Update summaries. When the node moved within its own parent the two targets are
  // the same node, so the explorer is asked ONCE: `newParent` wins, since it is the
  // tree the node now lives in.
  if (oldParent !== newParent) {
    await update_summaries_after_move(mindmap, oldParent);
  }
  await update_summaries_after_move(mindmap, newParent);

  mindmap.updated_at = new Date().toISOString();

  return node;
}

/**
 * Re-address a parent's children after one of them was removed or moved away.
 *
 * A child's id carries the segment it occupies among its SIBLINGS, and that
 * segment is positional: `dup-2` exists only because another sibling already owns
 * `dup`. Removing that sibling slides everyone after it down one place, so the
 * stored ids of the survivors are now stale. The injected index and `recall` print
 * the stored id verbatim, so a stale one hands the agent a path nothing resolves.
 *
 * The whole subtree is re-addressed, not just the direct child:
 * `MindmapPatcher.renumber` rebuilds every descendant from the same
 * `siblingSegments` rule `findChild` replays, so a moved-to-front sibling's own
 * children follow it.
 */
function renumberChildren(parent: Node): void {
  mindmapPatcher.renumber(parent);
}

/**
 * Update summaries after a node move
 */
async function update_summaries_after_move(mindmap: Mindmap, node: Node): Promise<void> {
  const ancestors = get_ancestors(mindmap, node.id);
  const ancestorTexts = ancestors.map((a) => a.text).join('\n\n---\n\n');
  const workDir = mindmap.dir;

  const result = await summarizeWithExplorer(node.title, node.text, ancestorTexts, workDir);
  node.summary = result.summary;
}

/**
 * Apply a single patch action to the in-memory mindmap tree (pure, no LLM).
 *
 * Sets in-memory flags:
 * - add: new node gets is_mycc=false, is_patch=true
 * - update: target node gets is_patch=true (is_mycc preserved), summary cleared
 * - delete: node removed from parent's children
 *
 * @param mindmap - The in-memory mindmap to modify
 * @param action - The patch action to apply
 * @returns true if applied successfully, false if target not found or invalid
 */
export function applyPatchAction(mindmap: Mindmap, action: MindmapPatchAction): boolean {
  switch (action.action) {
    case 'add': {
      const parent = get_node(mindmap, action.path);
      if (!parent) return false;
      if (!action.title || !action.text) return false;

      // The new child's segment comes from the SHARED patcher: `siblingSegment`
      // over the parent's existing children. The reader (`findChild`) replays that
      // rule, so a segment produced any other way names a node nothing can open —
      // and a second same-titled sibling would collide with the first one's id.
      const id = mindmapPatcher.idFor(parent, action.title);

      // Idempotency: the log is replayed on every load with no dedup, so a
      // duplicate 'add' line must be a no-op. This guard asks "is this the very line
      // already applied", so it passes `text`; the archiver's pre-write gate asks a
      // different question ("does a sibling with this title already exist") and
      // passes the title alone. The asymmetry is deliberate and cannot make them
      // disagree about a line both see — see `isDuplicate` in mindmap-patcher.ts.
      // An id- or base-based answer is wrong in one direction each: `siblingSegment`
      // renames a collision away (under-kill), a base comparison drops a legitimate
      // second heading `Dup` / `DUP` (over-kill).
      if (mindmapPatcher.isDuplicate(parent, action.title, action.text)) return true;

      const newNode: Node = {
        id,
        title: action.title,
        text: action.text,
        summary: '',
        level: parent.level + 1,
        children: [],
        // Replay optional outbound links from the patch action so patch-added
        // nodes can carry term/file/url/node links. Most importantly, `term`
        // links are hoisted by recall's collectDescendantTerms to the root
        // "Key Terms" list — this is how patch-added terminology surfaces at
        // runtime without recompiling MYCC.md. Filter to well-formed Link
        // objects (defensive: a malformed links array must not poison the tree).
        links: sanitizeLinks(action.links),
        is_mycc: false, // patch-added, not from MYCC.md
        is_patch: true // marked as patch-touched
      };

      parent.children.push(newNode);
      mindmap.updated_at = new Date().toISOString();
      return true;
    }

    case 'update': {
      const node = get_node(mindmap, action.path);
      if (!node) return false;
      if (action.path === '/' || action.path === '') return false; // cannot update root
      if (!action.text) return false;

      node.text = action.text;
      node.summary = ''; // cleared — the log records text only; a patched node carries no summary until its patch line leaves the log
      node.is_patch = true; // mark as patch-modified
      // is_mycc is preserved — an is_mycc node that's patched is still is_mycc
      mindmap.updated_at = new Date().toISOString();
      return true;
    }

    case 'delete': {
      if (action.path === '/' || action.path === '') return false; // cannot delete root

      const segments = action.path.split('/').filter((s) => s.length > 0);
      if (segments.length === 0) return false;

      const parentPath = `/${segments.slice(0, -1).join('/')}`;
      const nodeTitle = segments[segments.length - 1];

      const parent = get_node(mindmap, parentPath);
      if (!parent) return false;

      // Match with the sibling-aware segment list — the same rule `findChild`
      // replays — so a decorated sibling (`dup-2`) is deletable instead of silently
      // skipped, and a title that normalizes to '' is too.
      const index = mindmapPatcher.indexOf(parent, nodeTitle);
      if (index === -1) return false;

      parent.children.splice(index, 1);
      // The siblings LEFT BEHIND shift their position, so their segments shift with
      // them: a sibling that was `dup-2` becomes `dup` the moment the first `Dup`
      // goes away. Their ids are printed verbatim by the injected index and by
      // `recall`, so a stale decoration hands the agent a dead path every turn.
      renumberChildren(parent);
      mindmap.updated_at = new Date().toISOString();
      return true;
    }

    default:
      return false;
  }
}

/**
 * Sanitize an optional `links` array from a patch action into well-formed
 * `Link` objects before attaching it to a new node.
 *
 * Defensive: a malformed `links` entry (wrong type, missing target fields,
 * or non-string scalars) is dropped rather than poisoning the tree. Only
 * entries with a valid `target_type` and the corresponding target field
 * survive. `comment` defaults to '' (Link.comment is a required string).
 *
 * This is the single gateway through which patch-sourced links enter the
 * in-memory tree — it is the reason recall's collectDescendantTerms can
 * hoist patch-added `term` links to the root "Key Terms" list at runtime.
 */
function sanitizeLinks(links: Link[] | undefined): Link[] {
  if (!Array.isArray(links)) return [];
  const validTypes = new Set<Link['target_type']>(['node', 'file', 'url', 'term']);
  const out: Link[] = [];
  for (const l of links) {
    if (!l || typeof l !== 'object') continue;
    if (!validTypes.has(l.target_type)) continue;
    const comment = typeof l.comment === 'string' ? l.comment : '';
    switch (l.target_type) {
      case 'node':
        if (typeof l.node_id === 'string' && l.node_id.length > 0)
          out.push({ target_type: 'node', node_id: l.node_id, comment });
        break;
      case 'file':
        if (typeof l.file_path === 'string' && l.file_path.length > 0)
          out.push({ target_type: 'file', file_path: l.file_path, comment });
        break;
      case 'url':
        if (typeof l.url === 'string' && l.url.length > 0) out.push({ target_type: 'url', url: l.url, comment });
        break;
      case 'term':
        if (typeof l.term_name === 'string' && l.term_name.length > 0)
          out.push({ target_type: 'term', term_name: l.term_name, comment });
        break;
    }
  }
  return out;
}
