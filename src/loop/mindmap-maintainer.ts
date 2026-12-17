/**
 * mindmap-maintainer.ts - The subconscious mindmap maintainer fork
 *
 * THE MEMORY CONTRACT. The mindmap (see src/mindmap/) is the agent's permanent
 * memory of a project: `recall` is its ONLY agent-facing surface, and it only
 * reads. Nothing the main loop can call writes the memory, and the main loop
 * is never told that it is written at all.
 *
 * Instead, the memory is maintained by a HIDDEN second chat that runs
 * alongside title-anchor segment archiving (triologue/segment-archive.ts): a
 * chapter of work is being collapsed into a summary, so that chapter is also
 * the natural unit to fold into the permanent memory. The maintainer judges
 * whether ONE node of the tree should be added, updated or deleted, and the
 * caller appends the validated action to .mycc/mindmap-patch.jsonl (append-only,
 * hash-gated against mindmap.json, replayed at startup by
 * src/loop/mindmap-loader.ts).
 *
 * THREE INVARIANTS, and each has cost a rewrite before:
 *
 *   1. BEST-EFFORT. A missing patch is a non-event; a broken archive is not.
 *      Every failure here resolves to `null` (or is swallowed by the caller),
 *      never to a rejection that would take the archive — and the summary the
 *      user already paid for — down with it.
 *   2. NEVER THROWS A SURPRISE AT THE STORE. The action returned is validated
 *      structurally (`validatePatchAction`) AND against the live tree (the
 *      path must resolve, root is untouchable), so an action that cannot
 *      replay cleanly never reaches the jsonl.
 *   3. ONE NODE PER CHAPTER, and "none" is a first-class answer. The memory is
 *      shared knowledge: inventing a fresh node for every chapter turns it
 *      into a change log.
 *
 * Ported from the recap-era fork (src/loop/recap-rewind.ts, deleted with the
 * recap tool in b24d0957) with the prompt upgraded from a three-line rule list
 * to an explicit decision contract (see buildPatchPrompt).
 */

import type { Message, Tool } from '../types.js';
import type { Mindmap, MindmapPatchAction, Node } from '../mindmap/types.js';
import { get_node } from '../mindmap/get-node.js';
import { siblingSegments } from '../utils/sanitize.js';
import { validatePatchAction } from '../mindmap/patch-jsonl.js';
import { forkChat } from '../engine/chat-provider.js';
import { MAX_TITLE_CHARS } from './populators/mindmap-index.js';

/** Retry attempts for an INVALID (unparseable / unresolvable) response. */
const PATCH_MAX_RETRIES = 2;

/** A tree larger than this is outlined three levels deep to bound the prompt. */
const OUTLINE_FULL_MAX_NODES = 200;

/** The prompt never sees more nodes than this, whatever the tree looks like. */
const OUTLINE_MAX_LINES = 240;

/** Text sent to the maintainer as "what this chapter established". */
const EVIDENCE_MAX_CHARS = 6000;

/**
 * A path-only outline of the tree, marking each node `[M]` (MYCC.md-sourced,
 * `is_mycc === true`) or `[P]` (patch-added) — the same provenance convention
 * recall and the injected index use, so the maintainer reasons about the tree
 * exactly as a reader of it would.
 *
 * Titles are included because paths alone make ADD/UPDATE choice blind (an
 * existing node's path never says what it already covers). Bodies never are.
 *
 * The path is DERIVED from the ancestry — parent ids plus each child's
 * `siblingSegments(...)[i]` segment, so two titles that normalize alike are
 * printed as `dup` and `dup-2` — and never read from `n.id`: ids built by a
 * fixture or by patch replay can drift from the canonical form `get_node`
 * resolves, and an outline that hands the model a path the validator cannot
 * resolve guarantees a rejected answer. `siblingSegments` is the resolver's own
 * vocabulary, so every path printed here is a path `get_node` can open —
 * including a title `safeNodeId` alone would strip to nothing, and including the
 * second of two same-base siblings.
 */
export function generateTreeOutline(root: Node): string {
  function count(n: Node): number {
    return 1 + n.children.reduce((acc, c) => acc + count(c), 0);
  }
  const total = count(root);
  const maxLevel = total > OUTLINE_FULL_MAX_NODES ? 3 : Infinity;

  const lines: string[] = [];
  let shown = 0;
  function walk(n: Node, indent: string, path: string): void {
    if (lines.length >= OUTLINE_MAX_LINES) return;
    const marker = n.is_mycc === false ? '[P]' : '[M]';
    const title = n.title.length > MAX_TITLE_CHARS ? `${n.title.slice(0, MAX_TITLE_CHARS - 1)}…` : n.title;
    lines.push(`${indent}${marker} ${path} — ${title}`);
    shown++;
    if (n.level + 1 > maxLevel) return;
    // Segments are taken from `siblingSegments` — the same rule the compile and
    // `get_node` use — so two same-titled siblings print DIFFERENT paths (`/setup`
    // and `/setup-2`) and both stay addressable. Composing the path from the title
    // alone would print one path twice, and the model would rewrite the first
    // sibling forever while the second could never be named.
    const segments = siblingSegments(n.children.map((c) => c.title));
    for (const [i, child] of n.children.entries()) {
      walk(child, `${indent}  `, path === '/' ? `/${segments[i]}` : `${path}/${segments[i]}`);
    }
  }
  walk(root, '', '/');

  const omitted = total - shown;
  if (omitted > 0) {
    lines.push(`… (${omitted} deeper node(s) omitted — recall them before you touch them)`);
  }
  return lines.join('\n');
}

/**
 * The maintainer's decision contract.
 *
 * The prompt is a CONTRACT, not a hint list: it names what counts as evidence,
 * what is not worth a change, which action wins when two are available, and
 * what "none" means. Each rule exists because a vaguer version produced the
 * failure it forbids:
 *   - "only if genuinely warranted" produced a patch for every chapter →
 *     EVIDENCE and NO-CHANGE sections;
 *   - the outline lacking titles produced ADD duplicates of existing nodes →
 *     UPDATE-before-ADD rule plus titled outlines;
 *   - free-form output produced prose around the JSON → one-object-only rule
 *     and a retry loop that feeds the parse error back.
 */
export function buildPatchPrompt(label: string, treeOutline: string, evidence: string, feedback: string): string {
  return `[MINDMAP MEMORY] A chapter of work in this project has just been archived — it was titled "${label}".

You maintain this project's PERMANENT MEMORY: the mindmap below. Decide whether that chapter taught ONE thing the memory does not already hold, and if so express it as ONE change.

(Your project context tells you never to write or maintain the memory during ordinary work. THIS TURN IS THE ONE EXCEPTION: you are the archiver, and maintaining the memory is exactly your job here.)

## Current memory (paths + titles; [M] = from the project's source document, possibly corrected by earlier work; [P] = added by earlier work on this project)
${treeOutline}

## What the archived chapter established
${evidence}

## What counts as evidence (at least ONE must hold)
- a module / component / data flow that the memory does not describe at all;
- a contract, invariant or convention that CHANGED, and the new shape of it;
- a pitfall: a trigger, what went wrong, and what holds now;
- a decision together with its reason, where the reason is not derivable from the code.

## What is NOT worth a change (answer "none")
- routine edits, renames, formatting, dependency bumps, test fixes;
- a restatement of something a node already says (check the outline first);
- speculation, plans, or "we might later…" — the memory holds what HOLDS NOW;
- the story of how the chapter proceeded, or who did what.

## Choosing the action
- UPDATE the node that already covers this topic, even when its path or title is only a rough match. Rewrite its text so it states the current truth as facts.
- ADD a child only when no existing node covers the topic. Choose the parent whose subtree owns the subject; \`path\` is the PARENT.
- DELETE only when the chapter proved a node false and no corrected form belongs there.
- Never change more than one node. Never target "/" for update or delete.

## Response format — exactly one of these, nothing else (no prose, no code fence)
none
{"action":"update|delete","path":"/<existing node path>","text":"<only for update>","reason":"<one sentence: which piece of evidence>"}
{"action":"add","path":"/<existing parent path>","title":"<short node title>","text":"<the fact, 1-3 sentences>","reason":"<one sentence: which piece of evidence>"}

If you answer "none", that is a correct and common answer.${feedback}`;
}

/** Raw shape the maintainer is asked to emit (before validation). */
interface ParsedPatchAction {
  action?: unknown;
  path?: unknown;
  title?: unknown;
  text?: unknown;
  reason?: unknown;
}

export interface ParsedPatchResponse {
  /** The validated action, or null for "none". */
  patch: MindmapPatchAction | null;
  /** Why the response was refused; fed back into the retry. */
  error?: string;
}

/**
 * Parse and validate a maintainer response against the live tree.
 *
 * Two gates in one place: the STRUCTURAL gate (validatePatchAction — what the
 * jsonl would reject at append time anyway) and the RESOLUTION gate (the path
 * must actually exist, and the root is untouchable). A response failing either
 * is reported as an error with a human-readable reason, never silently mapped
 * to "none": a model that keeps answering with a broken path must be told.
 */
export function parsePatchResponse(response: string, mindmap: Mindmap): ParsedPatchResponse {
  const trimmed = response
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/, '')
    .trim();
  if (trimmed === '') return { patch: null, error: 'the response was empty' };
  // "none" as a whole answer, optionally followed by prose — but NOT a preamble
  // that continues into an object: `none of these; here is the change: {...}`
  // is an answer we must read, not a decision we accept.
  if (/^none\b[^\n{]*$/i.test(trimmed)) return { patch: null };

  let parsed: ParsedPatchAction;
  try {
    parsed = JSON.parse(trimmed) as ParsedPatchAction;
  } catch {
    return { patch: null, error: `response is not valid JSON: "${trimmed.slice(0, 120)}"` };
  }

  const action = parsed.action;
  if (action !== 'add' && action !== 'update' && action !== 'delete') {
    return { patch: null, error: `"action" must be add, update or delete (got "${String(action)}")` };
  }
  const target = typeof parsed.path === 'string' ? parsed.path : '';
  if (target === '') return { patch: null, error: '"path" is required' };

  // A title with NO non-blank text at all ("   ") can be neither addressed nor
  // summarized, so an `add` for it is refused. Every other title has a non-empty
  // segment through `nodeSegment` ("✔" → `section-<hash>`), which is exactly the
  // segment the replay and `get_node` compute — so those are accepted.
  if (action === 'add' && typeof parsed.title === 'string' && parsed.title.trim() === '') {
    return { patch: null, error: '"title" is blank; give the node a non-empty title' };
  }

  const node = get_node(mindmap, target);
  if (!node) return { patch: null, error: `no node exists at "${target}"` };
  if (action !== 'add' && node === mindmap.root) {
    return { patch: null, error: 'the root cannot be updated or deleted' };
  }

  const candidate: MindmapPatchAction = {
    action,
    path: target,
    ...(typeof parsed.title === 'string' ? { title: parsed.title } : {}),
    ...(typeof parsed.text === 'string' ? { text: parsed.text } : {}),
    timestamp: new Date().toISOString(),
    reason: typeof parsed.reason === 'string' ? parsed.reason : '',
    mindmap_hash: mindmap.hash
  };

  if (!validatePatchAction(candidate)) {
    return {
      patch: null,
      error: `the action is structurally incomplete for "${action}" (add needs title + text, update needs text)`
    };
  }
  return { patch: candidate };
}

/**
 * Run the maintainer: fork a chat from the archived conversation and ask it for
 * at most ONE validated patch action.
 *
 * PREFIX. `messages` is the SELF-CONTAINED head built by the caller — the system
 * prompt, the injected project context, and the just-installed summary triple.
 * It is a legal provider sequence on its own, which is what matters: at trigger
 * time the live conversation ends on a `tool` row, so handing over the full
 * transcript would put a user turn after it. `toolChoice: 'none'` is a sampling
 * parameter (it governs whether the model MAY emit a call), not part of the
 * cached token sequence, so it constrains the answer to text without
 * invalidating whatever prefix does match.
 *
 * @returns the validated action, or null when the maintainer decided "none",
 *   failed, or ran out of retries. It never throws.
 */
export async function generatePatchAction(
  messages: Message[],
  tools: Tool[],
  label: string,
  evidence: string,
  mindmap: Mindmap,
  signal?: AbortSignal,
  warn: (msg: string) => void = () => {}
): Promise<MindmapPatchAction | null> {
  const outline = generateTreeOutline(mindmap.root);
  const evidenceText = evidence.length > EVIDENCE_MAX_CHARS ? `${evidence.slice(0, EVIDENCE_MAX_CHARS)}…` : evidence;

  let feedback = '';
  for (let attempt = 0; attempt <= PATCH_MAX_RETRIES; attempt++) {
    let response: string;
    try {
      response = await forkChat(
        messages,
        tools,
        buildPatchPrompt(label, outline, evidenceText, feedback),
        signal,
        'none'
      );
    } catch (err) {
      // An aborted fork is a normal shutdown, not a defect worth a warning —
      // unless the abort carries a reason, which is how the watchdog (and any
      // future timeout) reports itself. A silent `return null` on a watchdog
      // abort is the one failure this feature cannot afford: a provider that is
      // merely slow would stop memory maintenance for the whole session with
      // zero log lines.
      if (signal?.aborted) {
        // `abort()` with no argument still sets a reason — the platform's own
        // DOMException — so the reason's identity, not its presence, is what
        // separates "a shutdown" from "a cap fired". Only a reason this module
        // stamped is worth a line.
        const reason = signal.reason as { maintainerTimeout?: boolean; message?: string } | undefined;
        if (reason?.maintainerTimeout) {
          warn(`mindmap maintainer aborted: ${reason.message ?? 'maintainer timeout'}; memory unchanged`);
        }
        return null;
      }
      warn(`mindmap maintainer fork failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }

    const parsed = parsePatchResponse(response, mindmap);
    if (!parsed.error) return parsed.patch;
    // An EMPTY answer is not the model choosing "none" — forkChat returns
    // `content || ''`, so a provider that answered in reasoning_content only, or
    // ignored tool_choice:'none', lands here. Treating it as "none" would shut
    // memory maintenance off forever with no log line: retry, then warn.
    feedback = `\n\nYour previous response was rejected: ${parsed.error}\nAnswer again with none or ONE valid JSON object.`;
  }

  warn(`mindmap maintainer gave no valid answer after ${PATCH_MAX_RETRIES + 1} attempts; memory unchanged`);
  return null;
}
