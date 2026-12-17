/**
 * diff-mindmap.ts - Incremental mindmap compilation via diff
 *
 * Compares old and new node trees to find changed nodes and re-summarizes only
 * those (bottom-up traversal).
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Node, MindmapJSON } from './types.js';
import { compute_hash } from './validate.js';
import {
  parse_markdown,
  build_children,
  extract_links,
  collect_nodes_bottom_up,
  ProgressTracker,
  beginProgressDisplay,
  endProgressDisplay
} from './compile-utils.js';
import { get_node, get_ancestors } from './get-node.js';
import { remove_node } from './patch.js';
import { mindmapPatcher } from './mindmap-patcher.js';
import { summarizeWithExplorer } from './explorer-agent.js';
import { atomicWrite } from '../utils/atomic-write.js';

/**
 * Result of diffing old and new node trees
 */
export interface DiffResult {
  /** Nodes that exist in new but not in old */
  added: Map<string, Node>;
  /** IDs of nodes that exist in old but not in new */
  removed: Set<string>;
  /** Nodes where text differs between old and new */
  textChanged: Map<string, Node>;
}

/**
 * Build a map of nodes by ID for quick lookup
 */
function build_node_map(node: Node, map: Map<string, Node>): void {
  map.set(node.id, node);
  for (const child of node.children) {
    build_node_map(child, map);
  }
}

/**
 * Compare old and new node trees to find differences
 * @param oldRoot - Root of existing mindmap
 * @param newRoot - Root of newly parsed markdown
 * @returns DiffResult with added, removed, and changed nodes
 */
export function diff_nodes(oldRoot: Node, newRoot: Node): DiffResult {
  const result: DiffResult = {
    added: new Map(),
    removed: new Set(),
    textChanged: new Map()
  };

  const oldMap = new Map<string, Node>();
  build_node_map(oldRoot, oldMap);

  const newMap = new Map<string, Node>();
  build_node_map(newRoot, newMap);

  // Find removed nodes
  for (const [id] of oldMap) {
    if (!newMap.has(id)) {
      result.removed.add(id);
    }
  }

  // Find added and changed nodes
  for (const [id, newNode] of newMap) {
    const oldNode = oldMap.get(id);
    if (!oldNode) {
      result.added.set(id, newNode);
    } else if (oldNode.text !== newNode.text) {
      result.textChanged.set(id, newNode);
    }
  }

  return result;
}

/**
 * Insert a node into the tree at its parent.
 *
 * DEPRECATED path (`incremental_compile` has no production caller). Its parent is
 * resolved from `node.id`, which was compiled for the NEW tree while the removal pass
 * has already renumbered the OLD one's survivors — reviving it means resolving the
 * parent the same way the removal loop does, per iteration, not from a stored string.
 * @param mindmap - The mindmap to modify
 * @param node - The node to insert
 * @returns true if inserted successfully
 */
function insert_node(mindmap: MindmapJSON, node: Node): boolean {
  // Find parent from node.id (e.g., "/parent/child" -> parent is "/parent")
  const lastSlash = node.id.lastIndexOf('/');
  const parentId = lastSlash === 0 ? '/' : node.id.substring(0, lastSlash);

  const parent = get_node(mindmap, parentId);
  if (!parent) {
    return false;
  }

  // Prevent duplicate insertion — decided by the SAME rule every other add site asks
  // (`MindmapPatcher.isDuplicate`: title, narrowed to title + text here because the
  // incoming node is a specific line). A raw id comparison is wrong once ids are
  // positional: `incremental_compile` may delete `/p/dup` first, the renumber slides
  // `DUP` from `/p/dup-2` onto `/p/dup`, and a new node whose precomputed id is also
  // `/p/dup` then looks like a duplicate although it is a DIFFERENT node — the
  // section silently never enters the tree.
  const exists = mindmapPatcher.isDuplicate(parent, node.title, node.text);
  if (exists) {
    return true;
  }

  parent.children.push(node);
  return true;
}

/**
 * Build root node from parsed sections
 */
function build_root_node(sections: ReturnType<typeof parse_markdown>, preamble: string, fileName: string): Node {
  return {
    id: '/',
    text: preamble,
    title: fileName,
    summary: '',
    level: 0,
    children: build_children(sections, '/', 1),
    links: extract_links(preamble)
  };
}

/**
 * The parent that currently holds a child titled `title` under the ancestry
 * `parentPath`, or null.
 *
 * Removal order is computed before any delete runs, and every delete renumbers the
 * survivors — so a parent PATH captured up front can name a different node by the
 * time its turn comes. The PATH still decides WHICH parent (two chapters may
 * legitimately both hold a child titled `Notes`); only its stored segments are
 * rebuilt here, so the lookup never crosses into an unrelated branch.
 */
function findParentOfTitle(parentPath: string, title: string, root: Node): Node | null {
  // Only the PATH decides which branch to search: two chapters may legitimately
  // both hold a child titled `Notes`, so a title-only walk would delete the wrong
  // one. The stored segments may be stale after a renumber, so they are matched by
  // title at each level rather than by literal id.
  const segments = parentPath.split('/').filter((s) => s.length > 0);
  return findParentUnder(segments, title, root);
}

/**
 * Walk `segments` from the root, matching each level by TITLE, and return the node
 * that holds a child titled `title` at the end of that ancestry.
 *
 * Level matching is by title, not by stored id: a renumber may have changed a
 * segment between the moment the removal list was built and this lookup. The
 * ancestry itself is never abandoned — that is what keeps a `Notes` under `/alpha`
 * from being found when the deletion names the `Notes` under `/beta`.
 */
function findParentUnder(segments: string[], title: string, root: Node): Node | null {
  let current = root;
  for (const segment of segments) {
    // Resolved through the SAME sibling rule `findChild` replays: a stored path may
    // carry the positional decoration (`dup-2`), which `nodeSegment` alone can never
    // reproduce. Matching by bare `nodeSegment` would fail exactly in the case this
    // fallback exists for — after a renumber — silently skipping the removal.
    const index = mindmapPatcher.indexOf(current, segment);
    if (index === -1) return null;
    current = current.children[index];
  }
  return current.children.some((c) => c.title === title) ? current : null;
}

/**
 * Incrementally compile mindmap by re-summarizing only changed nodes
 *
 * @deprecated Use compile_mindmap() from compile.ts instead, which uses the
 * rotation-based approach: always creates a new tree, pre-populates matching
 * nodes from the old tree, and rotates files on completion (main → .bak, .new → main).
 * This function is kept for backward compatibility but is no longer called by compile.ts.
 *
 * Algorithm:
 * 1. Parse new markdown
 * 2. Diff old and new trees to find changes
 * 3. Apply removals and additions
 * 4. Update text for changed nodes (clear links for re-validation)
 * 5. Bottom-up traversal: mark nodes needing update
 * 6. Re-summarize marked nodes (links populated by LLM's mark_* tools)
 * 7. Update metadata
 *
 * @param mdPath - Path to markdown file
 * @param existingMindmap - Existing compiled mindmap
 * @param workDir - Working directory
 * @param outPath - Output file path for atomic save
 * @returns Updated mindmap
 */
export async function incremental_compile(
  mdPath: string,
  existingMindmap: MindmapJSON,
  workDir: string,
  outPath?: string
): Promise<MindmapJSON> {
  const absolutePath = path.resolve(workDir, mdPath);
  const content = fs.readFileSync(absolutePath, 'utf-8');

  // 1. Parse new markdown
  const sections = parse_markdown(content);
  const firstHeadingMatch = content.match(/^#{1,6}\s+/m);
  const preamble = firstHeadingMatch ? content.slice(0, content.indexOf(firstHeadingMatch[0])).trim() : content.trim();
  const fileName = path.basename(absolutePath, path.extname(absolutePath));
  const newRoot = build_root_node(sections, preamble, fileName);

  // 2. Diff old and new
  const diff = diff_nodes(existingMindmap.root, newRoot);

  // 3. Handle removals
  //
  // Removals are applied by (parent, title), re-resolved before EACH delete, not by
  // the ids computed before any of them ran: `remove_node` renumbers the survivors,
  // so deleting the first `Dup` slides a sibling `DUP` from `dup-2` to `dup` and the
  // second stored id no longer resolves — the node would silently survive a deletion
  // the source document already made. Deepest-first keeps a parent alive until its
  // last child is gone.
  const removals = Array.from(diff.removed)
    .map((id) => {
      const segments = id.split('/').filter((s) => s.length > 0);
      if (segments.length === 0) return null;
      const node = get_node(existingMindmap, id);
      const parentPath = segments.length <= 1 ? '/' : `/${segments.slice(0, -1).join('/')}`;
      return { parentPath, title: node?.title ?? null, depth: segments.length };
    })
    .filter((r): r is { parentPath: string; title: string; depth: number } => !!r && r.title !== null)
    .sort((a, b) => b.depth - a.depth);

  for (const removal of removals) {
    // The parent is re-resolved every iteration, by PATH — the path is what
    // identifies WHICH parent, and two chapters may legitimately both hold a child
    // titled `Notes`. A title walk alone would pick the first match and delete the
    // wrong chapter. When the path no longer resolves (a previous deletion
    // renumbered the survivors), the parent is found by walking for the node the
    // title belongs to under the SAME ancestry, never by title alone.
    const parent =
      get_node(existingMindmap, removal.parentPath) ??
      findParentOfTitle(removal.parentPath, removal.title, existingMindmap.root);
    if (!parent) continue;
    const index = parent.children.findIndex((c) => c.title === removal.title);
    if (index === -1) continue;
    await remove_node(existingMindmap, parent.children[index].id);
  }

  // 4. Handle additions
  for (const [_id, newNode] of diff.added) {
    insert_node(existingMindmap, newNode);
  }

  // 5. Update text for changed nodes and clear links (LLM will re-validate)
  for (const [_id, newNode] of diff.textChanged) {
    const oldNode = get_node(existingMindmap, _id);
    if (oldNode) {
      oldNode.text = newNode.text;
      oldNode.links = []; // Clear links - LLM will re-validate via mark_* during exploration
    }
  }

  // 5b. Clear links for added nodes (will be populated during summarization)
  for (const [_id, newNode] of diff.added) {
    newNode.links = []; // Links populated during summarization
  }

  // 6. Single bottom-up traversal with propagation
  //    Track which nodes need re-summarizing
  const needsUpdate = new Set<string>();

  // First pass: mark nodes that need update (bottom-up ensures children processed first)
  const allNodes = collect_nodes_bottom_up(existingMindmap.root);

  for (const node of allNodes) {
    // Check if text changed or added, or if any child was removed
    const textChanged = diff.textChanged.has(node.id) || diff.added.has(node.id);
    const childRemoved = Array.from(diff.removed).some((removedId) => {
      return removedId.startsWith(`${node.id}/`) && removedId.split('/').length === node.id.split('/').length + 1;
    });

    // Check if any child needs update
    const childNeedsUpdate = node.children.some((child) => needsUpdate.has(child.id));

    if (textChanged || childRemoved || childNeedsUpdate) {
      needsUpdate.add(node.id);
    }
  }

  // Count nodes needing update for progress
  const nodesToUpdate = allNodes.filter((n) => needsUpdate.has(n.id));
  const totalNodes = nodesToUpdate.length;

  console.log(
    `[mindmap] Incremental: ${totalNodes} nodes need update (${diff.textChanged.size} changed, ${diff.added.size} added, ${diff.removed.size} removed)`
  );

  // Progress tracking
  const tracker = new ProgressTracker(totalNodes, 3);

  // Reuse the SAME reserve/erase protocol as the compilation entry points
  // (beginProgressDisplay/endProgressDisplay) so this deprecated path cannot
  // drift back to ungated raw writes.
  beginProgressDisplay();

  // Second pass: re-summarize nodes that need it
  let processedCount = 0;
  for (const node of allNodes) {
    if (needsUpdate.has(node.id)) {
      tracker.onNodeStart(node.title);

      const ancestors = get_ancestors(existingMindmap, node.id);
      const ancestorTexts = ancestors.map((a) => a.text).join('\n\n---\n\n');

      // Create progress callback that wraps tracker with node info
      const onProgress = (round: number, tool: string, args: Record<string, unknown>, roundTools?: number) => {
        tracker.onProgress(node.title, node.level, round, tool, args, roundTools);
      };

      const result = await summarizeWithExplorer(node.title, node.text, ancestorTexts, workDir, onProgress);

      node.summary = result.summary;

      // Add marked files/URLs as links (LLM validated via mark_* tools)
      for (const item of result.markedFiles) {
        node.links.push({
          target_type: 'file',
          file_path: item.path,
          comment: item.reason || 'Discovered during exploration'
        });
      }
      for (const item of result.markedUrls) {
        node.links.push({
          target_type: 'url',
          url: item.path,
          comment: item.reason || 'Discovered during exploration'
        });
      }
      for (const item of result.markedTerms) {
        node.links.push({
          target_type: 'term',
          term_name: item.term,
          comment: item.context || 'Project-specific term'
        });
      }

      tracker.onNodeComplete(node.title);
      processedCount++;

      // Save progress
      if (outPath) {
        existingMindmap.updated_at = new Date().toISOString();
        save_mindmap_atomic(existingMindmap, outPath);
      }
    }
  }

  // Clean up progress display
  tracker.finish();
  endProgressDisplay();

  // 7. Update metadata and persist to disk
  existingMindmap.hash = compute_hash(content);
  existingMindmap.updated_at = new Date().toISOString();

  if (outPath) {
    save_mindmap_atomic(existingMindmap, outPath);
  }

  console.log(`[mindmap] Completed ${processedCount} nodes`);
  return existingMindmap;
}

/**
 * Save mindmap atomically (copy-on-write)
 * Writes to a temp file first, then renames to ensure concurrent readers see
 * valid data. Delegates to the shared atomicWrite (Windows-EPERM retry +
 * orphan cleanup + PID-suffixed temp).
 * @param mindmap - The mindmap to save
 * @param outPath - Output file path
 */
export function save_mindmap_atomic(mindmap: MindmapJSON, outPath: string): void {
  atomicWrite(outPath, JSON.stringify(mindmap, null, 2));
}
