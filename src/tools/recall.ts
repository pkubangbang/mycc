/**
 * recall.ts - Tool for agent to query mindmap nodes
 *
 * The mindmap is the agent's PERMANENT MEMORY for a project, and `recall` is
 * its ONLY agent-facing surface: it reads a node by path. Nothing the agent
 * can call writes the memory (see src/loop/mindmap-maintainer.ts).
 *
 * Scope: ['main', 'child'] - Available to lead and teammates
 *
 * Parameters:
 * - path: Node path (e.g., "/skill/example")
 *
 * Returns node information including title, summary, text, and children.
 */

import type { Mindmap, Node } from '../mindmap/types.js';
import type { ToolDefinition, AgentContext } from '../types.js';
import { get_node, get_default_mindmap_path } from '../mindmap/index.js';
import { getPatchPath } from '../mindmap/patch-jsonl.js';
import { loadMindmapWithPatches } from '../loop/mindmap-loader.js';
import * as fs from 'fs';

export const recallTool: ToolDefinition = {
  name: 'recall',
  description: `Search the mindmap — this project's permanent memory of structure, conventions, decisions and known pitfalls. The project context already lists the top-level nodes when this project has them, so drill straight into the node(s) the task touches with recall(path="/<id>"); call recall(path="/") when the index there is capped or you need the key-terms glossary.`,
  input_schema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Node path (e.g., "/skill/example", or "/" for the root).'
      }
    },
    required: ['path']
  },
  scope: ['main', 'child'],
  handler: async (ctx: AgentContext, args: Record<string, unknown>): Promise<string> => {
    const nodePath = args.path as string;

    ctx.core.brief('info', 'recall', `Exploring: ${nodePath}`);

    // Get mindmap from core, load if not already loaded. The load goes through
    // loadMindmapWithPatches so a process that never loaded the memory itself
    // (a teammate) still sees the maintainer's [P] nodes, not just MYCC.md.
    // The cached tree is re-validated on every call against BOTH memory files:
    // the lead applies patches live, the maintainer appends to the patch log,
    // and a teammate's injected index is rebuilt from disk — so a cache that
    // tracked only mindmap.json would answer "Node not found" for a [P] node the
    // index names, for the rest of the session.
    let mindmap = ctx.core.getMindmap();
    const workDir = ctx.core.getWorkDir();
    const mindmapPath = get_default_mindmap_path(workDir);
    if (!mindmap && !fs.existsSync(mindmapPath)) {
      return 'This project has no mindmap right now — explore with read_file and the rg search command instead.';
    }
    // The fingerprint — mindmap.json AND the patch log — decides whether the served
    // tree is still current. BOTH halves are needed: the lead applies patches live,
    // the maintainer appends to the log, and an append leaves mindmap.json
    // byte-identical, so a tree checked only against the compiled file answers "Node
    // not found" for a `[P]` node the injected index names, for the rest of the session.
    const sourceHash = readSourceHash(mindmapPath, getPatchPath(workDir));
    // An ADOPTED tree (one this process did not load itself — a slash command installs
    // it) has no baseline yet, so it takes the fingerprint as it stands on this first
    // call. This write IS the exemption: it lands the baseline BEFORE the comparison
    // below, so that comparison is already false here and the call serves the adopted
    // tree exactly once. The NEXT call compares against that point, and only then can
    // the tree go stale.
    const adopted = mindmap !== null && sourceHashCache.get(mindmap) === undefined;
    if (adopted && mindmap) sourceHashCache.set(mindmap, sourceHash);
    // With no default file there is nothing to reload FROM — `/mindmap compile <src>
    // <output>` installs a tree and leaves the default path absent — so an installed
    // tree is kept rather than turning every later call into "Mindmap JSON not found".
    const orphaned = mindmap !== null && !fs.existsSync(mindmapPath);
    if (mindmap && !orphaned && sourceHashCache.get(mindmap) !== sourceHash) mindmap = null;
    if (!mindmap) mindmap = get_or_load(mindmapPath, workDir, ctx, sourceHash);
    // The baseline is always the state this call settled on, so the NEXT call compares
    // against it.
    sourceHashCache.set(mindmap, sourceHash);

    const node = get_node(mindmap, nodePath);
    if (!node) {
      return `Node not found: ${nodePath}\n\nAvailable paths start from root "/". Use recall with path "/" to see top-level nodes.`;
    }

    // Collect hoisted terms only when querying root
    const hoistedTerms = nodePath === '/' ? collectDescendantTerms(mindmap.root) : [];

    return formatNode(node, hoistedTerms, mindmap);
  }
};

/**
 * Fingerprint of the memory AS TWO FILES, paired with the tree object loaded
 * from them. The cache is per process: the lead applies patches live, while a
 * teammate re-reads from disk at every rebuild boundary, so a cache that
 * outlived a disk change would answer "Node not found" for a node the injected
 * index names.
 *
 * BOTH files are fingerprinted: `.mycc/mindmap.json` is the compiled tree and
 * `.mycc/mindmap-patch.jsonl` is where the maintainer appends, and a patch
 * append leaves mindmap.json byte-identical. Watching only the compiled file
 * loses every `[P]` node for the whole session.
 */
const sourceHashCache = new WeakMap<object, string>();

function statFingerprint(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    // Absent is a fingerprint too: a log that appears or disappears must
    // invalidate the cache rather than throw out of the recall handler.
    return '-';
  }
}

function readSourceHash(mindmapPath: string, patchPath: string): string {
  return `${statFingerprint(mindmapPath)}|${statFingerprint(patchPath)}`;
}

/**
 * The tree to serve, loading it from disk.
 *
 * The caller has already decided that the tree on the core is absent or stale, so
 * this is a plain load. `recall` keeps a tree that cannot be reloaded (its default
 * file is gone) BEFORE calling here; see the handler.
 */
function get_or_load(mindmapPath: string, workDir: string, ctx: AgentContext, sourceHash: string): Mindmap {
  const loaded = loadMindmapWithPatches(mindmapPath, workDir, (m) => ctx.core.verbose('mindmap', m));
  ctx.core.setMindmap(loaded);
  sourceHashCache.set(loaded, sourceHash);
  return loaded;
}

/**
 * Collect all marked terms from all descendant nodes, deduplicated
 * Returns deduplicated list sorted alphabetically by term name
 */
function collectDescendantTerms(node: Node): Array<{ term: string; path: string; context: string }> {
  const terms = new Map<string, { term: string; path: string; context: string }>();

  function walk(n: Node) {
    for (const link of n.links) {
      if (link.target_type === 'term' && link.term_name) {
        const key = link.term_name.toLowerCase();
        if (!terms.has(key)) {
          // Deduplicate: first occurrence wins (the node that defines the term)
          terms.set(key, {
            term: link.term_name,
            path: n.id,
            context: link.comment
          });
        }
      }
    }
    for (const child of n.children) {
      walk(child);
    }
  }

  walk(node);

  // Sort alphabetically for consistent output
  return Array.from(terms.values()).sort((a, b) => a.term.localeCompare(b.term));
}

/**
 * Format node for LLM consumption
 */
/**
 * What to print when a node carries no summary.
 *
 * An empty summary means the node's summary was cleared, and nothing regenerates
 * it while the patch line that cleared it is in the log. WHICH kind of node it is
 * decides what the model should do next, so the placeholder says that instead of
 * describing the mechanism: a `[M]` node has text the model can trust, a `[P]` node
 * was added by earlier work and its text is all there is.
 */
function summaryPlaceholder(node: Node): string {
  return node.is_mycc === false
    ? '(no summary — this node was added by earlier work; its text below is authoritative)'
    : '(no summary — this node was edited; its text below is authoritative)';
}

export function formatNode(
  node: Node,
  hoistedTerms?: Array<{ term: string; path: string; context: string }>,
  mindmap?: Mindmap | null
): string {
  const lines: string[] = [];

  lines.push(`# ${node.title}`);
  lines.push(`Path: ${node.id}`);
  lines.push(`Level: ${node.level}`);
  lines.push('');

  // Summary
  lines.push('## Summary');
  lines.push(node.summary || summaryPlaceholder(node));
  lines.push('');

  // Text content (truncated if too long)
  if (node.text) {
    lines.push('## Content');
    const maxText = 4000;
    if (node.text.length > maxText) {
      lines.push(node.text.slice(0, maxText));
      lines.push(`\n... (${node.text.length - maxText} more characters)`);
    } else {
      lines.push(node.text);
    }
    lines.push('');
  }

  // Children — mark [M] (from the project's source document, possibly corrected
  // by earlier work) or [P] (added by earlier work on this project). Same wording
  // as the injected index block and the maintainer outline: three surfaces, one
  // legend. No write-side vocabulary here: the agent is never told the memory has
  // a patch mechanism at all.
  if (node.children.length > 0) {
    lines.push('## Children');
    lines.push(
      '_Drill down with recall(path="<child path>"). [M] = from the project\'s source document (possibly corrected by earlier work), [P] = added by earlier work on this project._'
    );
    lines.push('');
    for (const child of node.children) {
      // `=== false`, not truthiness: an undefined `is_mycc` would otherwise render
      // `[P]` here while the index bullet above it says `[M]`.
      const marker = child.is_mycc === false ? '[P]' : '[M]';
      lines.push(`- ${marker} ${child.title} → recall(path="${child.id}")`);
    }
    lines.push('');
  }

  // Hoisted terms (only shown for root node)
  if (hoistedTerms && hoistedTerms.length > 0) {
    lines.push('## Key Terms');
    lines.push('_Project-specific terminology defined in this codebase. Use recall to drill down._');
    lines.push('');
    for (const term of hoistedTerms) {
      lines.push(`- ${term.term} → recall(path="${term.path}")`);
      if (term.context) {
        lines.push(`  ${term.context}`);
      }
    }
    lines.push('');
  }

  // Links (if any)
  if (node.links.length > 0) {
    lines.push('## Links');
    for (const link of node.links) {
      const target = link.node_id || link.file_path || link.url || link.term_name;
      // A `node` link stores a full path verbatim, and paths are POSITIONAL: a
      // sibling renumber (`/dup-2` → `/dup`) rewrites ids it never follows into
      // links. Printing an unresolvable path next to a children section that
      // shows the new one contradicts itself, so a link whose target no longer
      // resolves is labelled — with the section to read instead — rather than
      // presented as drillable.
      const stale = !!mindmap && link.target_type === 'node' && !!link.node_id && !get_node(mindmap, link.node_id);
      lines.push(
        `- ${link.target_type}: ${target}${
          stale ? ' (stale — this path no longer resolves; use the Children section for current paths)' : ''
        }`
      );
      if (link.comment) {
        lines.push(`  ${link.comment}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}
