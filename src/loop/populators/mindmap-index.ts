/**
 * mindmap-index.ts - Project-context populator delivering the mindmap's
 * TREE PREVIEW (three levels, ids only, never content).
 *
 * The mindmap is the agent's PERMANENT MEMORY for this project: the compiled
 * tree of what the project is, how it is built, and what has been learned
 * about it. Two jobs, both load-bearing:
 *
 *   1. DELIVER the preview — the top THREE LEVELS of the tree as an
 *      indentation tree of node IDS, never the content (`summary` and `text`
 *      always stay behind a recall), so the cost is bounded by MAX_INDEX_NODES
 *      lines no matter how large MYCC.md is.
 *   2. DELIVER the data; the AXIS owns the trigger — prompts/common.ts states
 *      the duty's scope, so this block stays a pointer and does not repeat it.
 *
 * The duty names only the READ side. How the memory is kept current is a
 * subconscious side effect of title-anchor archiving (see
 * src/loop/mindmap-maintainer.ts) and is deliberately NOT described here: the
 * agent must not know any detail of how the memory is written back.
 *
 * It lives in a populator rather than the byte-stable system prompt because the
 * block is rebuilt at every compact/clear boundary: presence-gating it here
 * means a project without a mindmap gets no preview and no dangling "open one
 * of these" line. The no-mindmap steering ("do not use recall") is a separate
 * populator branch in agent-repl.ts, not this builder's job.
 */

import type { Message } from '../../types.js';
import type { Mindmap, Node } from '../../mindmap/types.js';

/**
 * Hard caps keeping the always-injected preview from becoming a second body.
 *
 * MAX_INDEX_NODES counts TREE ENTRIES, not top-level nodes: with three levels
 * previewed, one deep branch can exhaust the budget on its own.
 */
export const MAX_INDEX_NODES = 32;
export const MAX_TITLE_CHARS = 72;
export const MAX_ID_CHARS = 80;
/** Deepest node level the preview renders (root is 0, its children level 1). */
export const MAX_INDEX_DEPTH = 3;

/**
 * Build the mindmap TREE PREVIEW as a projectContext deliverable.
 *
 * Each line IS the node's recall path (relative to the root's "/"), rendered as
 * the id's trailing segments: the ancestor segments are printed once, at the
 * shallower indentation, and a child line adds only its own segment. The lines
 * therefore cost exactly the bytes of the ids they print, and the model reads a
 * callable path straight off the tree by walking the indentation up to the
 * nearest line at column 0:
 *
 *   /mycc.md
 *     /project-overview        → recall(path="/mycc.md/project-overview")
 *     /architecture-core-concepts
 *       /hookish-skills        → recall(path="/mycc.md/architecture-core-concepts/hookish-skills")
 *
 * Titles are NOT printed: an id is the address `recall` accepts, while a title
 * has to be normalized (`Architecture & Core Concepts` → `architecture-core-
 * concepts`) before it becomes one — a transformation the reader would have to
 * guess on every line. The header states the join rule once.
 *
 * Indentation is two spaces per level and no bullet is used, never markdown: a
 * `- ` bullet collapses the tree back into one flat list (the very shape this
 * preview replaces), and `#` headings would compete with the surrounding
 * project-context sections.
 *
 * The `[M]` / `[P]` provenance marker is deliberately NOT part of a line: it is
 * recall's own drill-down affordance, not needed for navigation, and it cost
 * four bytes on every line of an always-injected block.
 *
 * Pure: takes the loaded mindmap as data, reads no file and no environment,
 * so it is byte-identical between rebuilds and is unit-testable.
 */
export function buildMindmapIndexMessages(mindmap: Mindmap | null): Message[] {
  if (!mindmap || mindmap.root.children.length === 0) return [];

  const preview = renderPreview(mindmap.root);
  const overflow = preview.hidden > 0 ? `${overflowLine(preview)}\n\n` : '';

  const content = `[System - Mindmap: your permanent memory for this project]

A knowledge tree compiled from MYCC.md and extended by earlier work here — structure, conventions, decisions, known pitfalls. It survives your context: treat it as what you already know.

${preview.shown} node(s) of the first ${MAX_INDEX_DEPTH} levels as an indentation tree — two spaces per level, each line the node's id inside this tree, no summaries or text. Read a line as one more segment of the path above it, starting from the root "/": "${preview.samplePath}" is recall(path="${preview.samplePath}"), and the line indented under it is recall(path="${preview.samplePath}<that line>"). The root "/" is not printed — it is the header, so the lines at column 0 are its direct children.

${preview.text}

${overflow}Before anything that touches this project, search this memory first — the node that answers the question saves re-discovering it. A node that contradicts the code is a finding, not an ignorable one.

Mindmap is readonly to you but refreshed by background tasks.`;

  return [
    { role: 'user', content },
    {
      role: 'assistant',
      content: 'Understood.'
    }
  ];
}

/**
 * The line that accounts for every node the preview does not print.
 *
 * Each reason is counted SEPARATELY during the walk because each one has its own
 * route out: a deeper node is read by recalling a node that IS printed (`recall`
 * reads past level 3), while a node the preview never reached — budget exhausted,
 * an id too long to address, or a duplicated subtree — can only be found through
 * `recall(path="/")`. Folding the two into one count would send the model down
 * the wrong route for whichever half it actually needed.
 */
function overflowLine(preview: PreviewResult): string {
  const parts: string[] = [];
  if (preview.deeper > 0) {
    parts.push(
      `plus ${preview.deeper} deeper node(s) below level ${MAX_INDEX_DEPTH} — recall any node above to read its subtree`
    );
  }
  if (preview.unlisted > 0) {
    parts.push(
      `${preview.unlisted} node(s) not listed at all${preview.truncated ? ` (the preview is capped at ${MAX_INDEX_NODES} line(s))` : ''} — ` +
        `call recall(path="/") to list every top-level node`
    );
  }
  return `… (${parts.join('; ')})`;
}

/** Every node at or under `node`, the node itself included. */
function countNodes(node: Node): number {
  let n = 1;
  for (const child of node.children) n += countNodes(child);
  return n;
}

interface PreviewResult {
  text: string;
  /** Entries actually printed. */
  shown: number;
  /** Entries below MAX_INDEX_DEPTH under a printed line. */
  deeper: number;
  /** Entries the walk never printed for any reason (== hidden - deeper). */
  unlisted: number;
  /** Total entries the preview does not print. */
  hidden: number;
  /** True when MAX_INDEX_NODES stopped the walk. */
  truncated: boolean;
  /** The first printed line's full path, spelled out as the header's example. */
  samplePath: string;
}

/**
 * Render the top MAX_INDEX_DEPTH levels, stopping at MAX_INDEX_NODES entries.
 *
 * The root is never printed: its path "/" is a header, not an entry, and a
 * `recall(path="/")` on the first line would invite a call that mostly repeats
 * the preview itself. Its DIRECT children are level 1 — the `#` headings of the
 * source document — and they print their full id, so every later line has an
 * unbroken chain of parents above it to be appended to.
 */
function renderPreview(root: Node): PreviewResult {
  const lines: string[] = [];
  let samplePath = '/';
  // Ids are unique across the tree, so one set is enough to skip a repeated
  // subtree wholesale. A repeated id would render the SAME path twice, of which
  // `get_node` resolves only the first — the second entry can never be opened.
  // Compile disambiguates colliding siblings, but a hand-edited `mindmap.json`
  // can still hold two children under one id.
  const seenIds = new Set<string>();
  let shown = 0;
  let deeper = 0;
  let unlisted = 0;
  let truncated = false;

  const visit = (node: Node, depth: number, indent: string, parentId: string): void => {
    // An over-long id is DROPPED, never clipped: the path it would join resolves
    // to nothing, so a clipped line would look navigable and fail at the call.
    if (node.id.length > MAX_ID_CHARS || seenIds.has(node.id)) {
      unlisted += countNodes(node);
      return;
    }
    if (shown >= MAX_INDEX_NODES) {
      truncated = true;
      unlisted += countNodes(node);
      return;
    }
    seenIds.add(node.id);

    // Level 1 prints its whole id; a deeper line prints only the segment its
    // parent's path does not already carry. Falls back to the full id when the
    // parent prefix does not literally match (a hand-edited tree), so the line
    // still spells a path that resolves.
    const prefix = parentId.endsWith('/') ? parentId : `${parentId}/`;
    const label = depth === 1 || !node.id.startsWith(prefix) ? node.id : `/${node.id.slice(prefix.length)}`;
    lines.push(`${indent}${clip(label, MAX_ID_CHARS)}`);
    if (shown === 0) samplePath = node.id;
    shown++;

    if (depth >= MAX_INDEX_DEPTH) {
      deeper += countNodes(node) - 1;
      return;
    }
    // Children keep their order, and a parent whose id was unusable never
    // swallows its renderable descendants.
    for (const child of node.children) visit(child, depth + 1, `${indent}  `, node.id);
  };

  for (const child of root.children) visit(child, 1, '', '/');
  return { text: lines.join('\n'), shown, deeper, unlisted, hidden: deeper + unlisted, truncated, samplePath };
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
