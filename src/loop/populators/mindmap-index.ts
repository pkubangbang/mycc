/**
 * mindmap-index.ts - Project-context populator delivering the mindmap's
 * TOP-LEVEL INDEX (titles + recall paths, never content).
 *
 * The mindmap is the agent's PERMANENT MEMORY for this project: the compiled
 * tree of what the project is, how it is built, and what has been learned
 * about it. Two jobs, both load-bearing:
 *
 *   1. DELIVER the index — top-level titles plus their recall paths, never the
 *      content (`summary`, `text` and deeper `children` stay behind a recall),
 *      so the cost is bounded by MAX_INDEX_NODES lines no matter how large
 *      MYCC.md is.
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
 * means a project without a mindmap gets no index and no dangling "open one of
 * these" line. The no-mindmap steering ("do not use recall") is a separate
 * populator branch in agent-repl.ts, not this builder's job.
 */

import type { Message } from '../../types.js';
import type { Mindmap } from '../../mindmap/types.js';

/** Hard caps keeping the always-injected index from becoming a second body. */
export const MAX_INDEX_NODES = 32;
export const MAX_TITLE_CHARS = 72;
export const MAX_ID_CHARS = 80;

/**
 * Build the mindmap TOP-LEVEL INDEX as a projectContext deliverable.
 *
 * The `[M]` / `[P]` prefix keeps recall's own provenance convention (MYCC.md
 * source vs patch-added node) so the index and a drill-down agree.
 *
 * Pure: takes the loaded mindmap as data, reads no file and no environment,
 * so it is byte-identical between rebuilds and is unit-testable.
 */
export function buildMindmapIndexMessages(mindmap: Mindmap | null): Message[] {
  if (!mindmap || mindmap.root.children.length === 0) return [];

  const total = mindmap.root.children.length;
  const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

  // A PATH may never be clipped: `recall(path="/a/…")` resolves to nothing, so a
  // truncated entry would look navigable and fail at the call. An over-long id
  // rolls into the remainder count instead. Titles are display-only and may clip.
  // DUPLICATE ids are dropped too: compile now disambiguates colliding siblings
  // through `build_children`, but a hand-edited or pre-`build_children`
  // `mindmap.json` can still hold two children under one id — two bullets naming
  // the SAME path, of which `get_node` resolves only the first, so the second is
  // an entry the agent can never open.
  const seenIds = new Set<string>();
  const renderable = mindmap.root.children.filter((c) => {
    if (c.id.length > MAX_ID_CHARS || seenIds.has(c.id)) return false;
    seenIds.add(c.id);
    return true;
  });
  const shown = renderable.slice(0, MAX_INDEX_NODES);

  const lines = shown.map((child) => {
    const marker = child.is_mycc === false ? '[P]' : '[M]';
    return `- ${marker} ${clip(child.title, MAX_TITLE_CHARS)} → recall(path="${child.id}")`;
  });

  // `hidden` counts EVERY child the index does not render: the ones past the cap
  // AND the ones whose id is too long to offer. The headline above stays the true
  // total, so bullets + "(+N more)" always add back up to it — the two numbers can
  // never disagree, and a dropped entry is never silently invisible.
  const hidden = total - shown.length;
  if (hidden > 0) {
    // The route to the remainder is stated, not implied: `recall(path="/")` prints
    // every top-level child with its path and is not capped, so a model that reads
    // a bare "(+N more)" as "these are all the sections" has a way out here.
    lines.push(`… (+${hidden} more — the index is capped; call recall(path="/") to list every top-level node)`);
  }

  const content =
    `[System - Mindmap: your permanent memory for this project]\n\n` +
    `A knowledge tree compiled from MYCC.md and extended by earlier work here — structure, ` +
    `conventions, decisions, known pitfalls. It survives your context: treat it as what you already know.\n\n` +
    `${total} top-level node(s), titles only — no summaries or text, so fetch the content. ` +
    `Child ids are slash-separated. [M] = from MYCC.md (possibly corrected by earlier work), ` +
    `[P] = added by earlier work.\n\n` +
    `${lines.join('\n')}\n\n` +
    `Before anything that touches this project, search this memory first — the node that ` +
    `answers the question saves re-discovering it. A node that contradicts the code is a ` +
    `finding, not an ignorable one.\n\n` +
    `Mindmap is readonly to you but refreshed by background tasks.`;

  return [
    { role: 'user', content },
    {
      role: 'assistant',
      content: 'Understood.'
    }
  ];
}
