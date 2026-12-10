/**
 * stop-prevent-stop.ts - Pinned-todo STOP GUARD: the LLM half of the tree
 * gate (a distance ESTIMATOR, never a judge)
 *
 * WHAT A GUARD IS
 * ---------------
 * A pinned todo may carry a natural-language `preventStop` condition. It is a
 * STATEMENT about the state the work must reach ("tests for the todo module
 * pass and lint is clean"). While it holds, the agent is not allowed to finish
 * its turn.
 *
 * WHERE IT RUNS
 * -------------
 * `stop.ts` calls `estimateTree()` only when a topmost pinned guard exists and
 * the message did NOT close with `#requestContinuation` (that keyword is a
 * mechanical short-circuit to COLLECT — see docs/loop/end-keyword.md; it never
 * reaches this module). The returned per-node distances are persisted by the
 * caller, which then decides with `crowdDistance === 0`.
 *
 * WHAT THIS MODULE DOES — AND DOES NOT — DECIDE
 * ---------------------------------------------
 * This fork does NOT answer "is the guard held?". It answers "how far is each
 * node of the persisted decision tree from the goal?", writing `distance`,
 * `updatedRound`, `artifacts` and (optionally) a new child direction. The
 * script alone turns those numbers into the stop decision
 * (`crowdDistance(tree) === 0` releases, anything else holds), so there is no
 * second gate to disagree with the tree and no hold bookkeeping left in a
 * verdict.
 *
 * ONE BATCHED CALL
 * ----------------
 * One `forkChat` with `toolChoice: 'none'`: the full conversation prefix and
 * tools schema are preserved (prompt-cache hit), no tools are actually
 * invoked. The call is wrapped in `escAware` so ESC aborts it immediately
 * instead of pinning the state machine at STOP.
 *
 * FAIL-OPEN, AND SALVAGE FIRST
 * ----------------------------
 * A reply that is not usable JSON is retried ONCE inside the same abort scope;
 * a thrown error is retried by the tight retry budget. Only after those
 * attempts does the round count as "no touches". Every terminal failure path
 * (no guards, forkChat throws, exhausted retries, malformed update, ESC)
 * reports "no touches". A broken estimator must never trap the agent:
 * untouched nodes are repelled by the script, and a tree nobody touches is
 * released by the saturation valve in `stop.ts` (N consecutive rounds with no
 * node touched at all). See docs/loop/stop-guard-mental-model.md.
 *
 * The gate never MUTATES the todo — only `todo_pinning` releases a guard.
 */

import type { MachineEnv } from '../state-machine.js';
import { loader } from '../../context/shared/loader.js';
import { forkChat } from '../../engine/chat-provider.js';
import { startSpinner, stopSpinner } from '../../engine/chat-helpers.js';
import type { RetryConfig } from '../../engine/chat-helpers.js';
import type { DecisionTree } from './stop-guard-tree.js';

/**
 * One node's re-estimate as the LLM reports it. `distance` is the only field
 * the decision reads; `approach`/`artifacts` give the next round context.
 */
interface NodeUpdate {
  hash: string;
  distance: number;
  approach?: string;
  artifacts?: string[];
  /** Optional new direction: a child attached under `hash`. */
  child?: { approach: string };
}

/** What the estimator reports: node touches, possibly none. */
export interface TreeEstimate {
  /** Node touches. An empty list means "the estimator produced nothing". */
  updates: NodeUpdate[];
  /**
   * Nodes whose `updatedRound` was BUMPED by this estimate (touched now, not
   * merely reported). A hash present here means the estimator really worked
   * this round; the caller uses the empty case to arm the saturation valve.
   */
  touched: string[];
  /** A hash the parent map did not know (dropped, never attached nowhere). */
  unknownHashes: string[];
}

/** The value returned when the estimator produced nothing usable. */
const NO_ESTIMATE: TreeEstimate = { updates: [], touched: [], unknownHashes: [] };

/**
 * Apply the estimator's touches to a tree IN PLACE.
 *
 * Every reported node must exist and carry a finite, non-negative distance
 * (`parseTreeEstimate` already rejected anything else); a hash the tree does
 * not know is dropped and reported, never attached nowhere. `updatedRound` is
 * stamped with the round the LLM was told it was working in (`tree.round`),
 * which is what `applyRoundRepulsion` reads to leave fresh nodes alone.
 *
 * Returns the list of hashes actually touched, so the caller can detect "the
 * estimator did nothing this round" without comparing distances.
 */
export function applyTreeEstimate(tree: DecisionTree, estimate: TreeEstimate): string[] {
  const byHash = new Map([tree.root, ...tree.nodes].map((n) => [n.hash, n]));
  const touched: string[] = [];
  for (const u of estimate.updates) {
    const node = byHash.get(u.hash);
    if (!node) continue; // reported, never attached
    node.distance = u.distance;
    node.updatedRound = tree.round;
    // The root's text IS the guard condition and is refreshed by the caller
    // from the live todo; an approach on the root would overwrite the goal, so
    // only real child nodes take one.
    if (u.approach !== undefined && node.parentHash) node.approach = u.approach;
    if (u.artifacts !== undefined) node.artifacts = u.artifacts;
    touched.push(u.hash);
    if (u.child?.approach) {
      const child: DecisionTree['root'] = {
        hash: `a${tree.nodes.length + 1}`,
        parentHash: node.hash,
        approach: u.child.approach,
        status: 'open',
        distance: 1, // unknown, one round away at best — the estimator's next target
        updatedRound: tree.round
      };
      tree.nodes.push(child);
      byHash.set(child.hash, child);
      touched.push(child.hash);
    }
  }
  return touched;
}

/**
 * Tight retry budget for the estimator fork.
 *
 * The loop defaults (20s first token escalating to a 120s response cap over 3
 * retries) would let a hung endpoint hold the machine at STOP for minutes with
 * nothing on screen — the worst place to hang, since a held guard deliberately
 * does NOT return to the prompt. The defaults serve the MAIN loop, where
 * waiting makes progress; the saturation valve in `stop.ts` is the escape if
 * the estimator keeps failing. Mirrors CROSSROAD_RETRY_CONFIG (crossroad.ts).
 */
const PREVENT_STOP_RETRY_CONFIG: Partial<RetryConfig> = {
  firstTokenTimeoutMs: 10_000,
  responseTimeoutMs: 30_000,
  maxRetries: 1,
  baseDelayMs: 500,
  maxDelayMs: 3_000
};

/**
 * Parse the fork result into node updates.
 *
 * Tolerant parsing: direct `JSON.parse` first; on failure, regex-extract the
 * first `{…}` object; on any failure return null (the caller treats that as
 * "no touches", which repels every node). Exported for unit testing.
 */
export function parseTreeEstimate(raw: string): TreeEstimate | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const tryParse = (text: string): TreeEstimate | null => {
    try {
      const parsed = JSON.parse(text) as { updates?: unknown };
      if (!parsed || !Array.isArray(parsed.updates)) return null;
      const updates: NodeUpdate[] = [];
      for (const u of parsed.updates) {
        if (!u || typeof u !== 'object') continue;
        const rec = u as Record<string, unknown>;
        if (typeof rec['hash'] !== 'string') continue;
        if (typeof rec['distance'] !== 'number' || !Number.isFinite(rec['distance']) || rec['distance'] < 0) continue;
        updates.push({
          hash: rec['hash'],
          distance: rec['distance'],
          ...(typeof rec['approach'] === 'string' ? { approach: rec['approach'] } : {}),
          ...(Array.isArray(rec['artifacts'])
            ? { artifacts: rec['artifacts'].filter((a): a is string => typeof a === 'string') }
            : {}),
          ...(rec['child'] &&
          typeof rec['child'] === 'object' &&
          typeof (rec['child'] as Record<string, unknown>)['approach'] === 'string'
            ? { child: { approach: (rec['child'] as Record<string, unknown>)['approach'] as string } }
            : {})
        });
      }
      return { updates, touched: updates.map((u) => u.hash), unknownHashes: [] };
    } catch {
      return null;
    }
  };
  const direct = tryParse(trimmed);
  if (direct) return direct;
  const match = trimmed.match(/\{[\s\S]*\}/);
  if (!match) return null;
  return tryParse(match[0]);
}

/**
 * The tree, rendered for the prompt with each node's distance, status and
 * script-computed uncertainty — the structured context the estimator reasons
 * over instead of raw conversation text alone.
 */
function renderTreeForPrompt(tree: DecisionTree): string {
  const byParent = new Map<string, string[]>();
  for (const n of tree.nodes) {
    const arr = byParent.get(n.parentHash ?? '') ?? [];
    arr.push(n.hash);
    byParent.set(n.parentHash ?? '', arr);
  }
  const nodeLine = (n: DecisionTree['root'], u: number): string => {
    const parts = [
      `{"hash": "${n.hash}"`,
      n.parentHash ? `, "parentHash": "${n.parentHash}"` : '',
      n.goal !== undefined ? `, "goal": ${JSON.stringify(n.goal)}` : '',
      n.approach !== undefined ? `, "approach": ${JSON.stringify(n.approach)}` : '',
      n.status ? `, "status": "${n.status}"` : '',
      `, "distance": ${n.distance}`,
      `, "updatedRound": ${n.updatedRound ?? 0}`,
      `, "uncertainty": ${u}`,
      `, "artifacts": ${JSON.stringify(n.artifacts ?? [])}}`
    ];
    return parts.join('');
  };
  const leavesOf = (hash: string): string[] => {
    const kids = byParent.get(hash) ?? [];
    if (kids.length === 0) return [hash];
    return kids.flatMap((k) => leavesOf(k));
  };
  const byHash = new Map([tree.root, ...tree.nodes].map((n) => [n.hash, n]));
  const lines = [nodeLine(tree.root, uncertainty(tree.root.hash, leavesOf, byHash))];
  for (const n of tree.nodes) lines.push(nodeLine(n, uncertainty(n.hash, leavesOf, byHash)));
  return lines.join('\n');
}

function uncertainty(
  hash: string,
  leavesOf: (h: string) => string[],
  byHash: Map<string, DecisionTree['root']>
): number {
  const leaves = leavesOf(hash);
  if (leaves.length === 0) return 1;
  const open = leaves.filter((l) => (byHash.get(l)?.artifacts?.length ?? 0) === 0).length;
  return open / leaves.length;
}

/**
 * Ask the guard LLM to re-estimate every node of the persisted tree.
 *
 * @param tree the tree as read from disk (the file is the source of truth);
 *   `tree.round` is the round the LLM is working in and must stamp.
 * @param goal the topmost guard's `preventStop` text (the tree root's goal).
 * @returns node touches; an empty list means "the estimator produced nothing"
 *   and the caller repels every node.
 */
export async function estimateTree(env: MachineEnv, tree: DecisionTree, goal: string): Promise<TreeEstimate> {
  const { triologue, ctx } = env;

  const prompt = [
    'You are the STOP-GUARD distance ESTIMATOR.',
    '',
    `The turn may not end until the decision tree shows crowdDistance === 0, i.e. until SOME node`,
    `reaches distance 0. Your job is to estimate, for EVERY node below, its distance (a finite number`,
    `>= 0) from the goal, and to record what this round's work achieved. You do NOT decide whether`,
    `the turn may end — the script compares the distances.`,
    '',
    `Goal (the pinned guard): "${goal}"`,
    `Working round: ${tree.round} — stamp every node you touch with "updatedRound": ${tree.round}.`,
    '',
    'DECISION TREE (root = goal; distance estimated per node; uncertainty is script-computed):',
    renderTreeForPrompt(tree),
    '',
    'Rules:',
    '- distance 0 ONLY when the conversation contains concrete artifact evidence (tool output, test',
    "  tally, diff, exit status) that this node's sub-goal is verifiably achieved. A claim is not evidence.",
    '- Otherwise lower the distance by the amount of REAL progress this round produced, and never below 1.',
    '- Nodes you cannot judge: keep their current distance but still stamp updatedRound, and say why in',
    '  "approach" (the previous description plus a short note).',
    '- "artifacts": quote the decisive tool-output lines that back the distance you assigned (may be empty).',
    '- "child": OPTIONAL — one new direction (sub-goal or workaround) attached under the node hash.',
    '- Never ask the user a question. Never leave out a node.',
    '',
    'Reply with ONLY this JSON object, no other text:',
    '{"updates": [{"hash": "<node hash>", "distance": <number>, "approach": "<optional>", "artifacts": ["<quotes>"], "child": {"approach": "<optional new direction>"}}]}'
  ].join('\n');

  const fullMessages = triologue.getMessages();
  const allTools = loader.getToolsForScope(env.scope);

  let result: string;
  try {
    // ── SPINNER: this gate OWNS the wait indicator for its fork ──
    // forkChat is permanently noSpinner (see its header) and retryChat stopped
    // its own spinner in the provider's finally long before STOP, so without
    // this pair the terminal sits completely blank while the tree is
    // estimated — exactly the state where the operator is most likely to
    // think mycc hung, because the turn was NOT allowed to end and no prompt
    // has returned. startSpinner no-ops in plain output with no TTY;
    // stopSpinner is idempotent.
    startSpinner('Estimating stop-guard distances...');
    try {
      // escAware: a slow endpoint must not pin the machine at STOP, and ESC
      // (user interrupt) always wins over a guard. On ESC, return '' so parsing
      // yields null → no touches → the caller's valve decides.
      result = await ctx.core.escAware(
        async (abortController) => {
          // A7: salvage a flaky fork instead of losing the round. A reply that
          // is not JSON is retried once inside the SAME abort scope (so ESC
          // still wins); a thrown error is already retried by retryChat via
          // PREVENT_STOP_RETRY_CONFIG. Exhausting the attempt returns '' — the
          // caller then treats the round as "no touches".
          for (let attempt = 0; attempt < 2; attempt++) {
            const reply = await forkChat(
              fullMessages,
              allTools,
              prompt,
              abortController.signal,
              'none',
              PREVENT_STOP_RETRY_CONFIG
            );
            if (parseTreeEstimate(reply)) return reply;
            if (abortController.signal.aborted) break;
            ctx.core.verbose('prevent-stop', `estimator reply was not usable JSON (attempt ${attempt + 1})`);
          }
          return '' as const;
        },
        () => '' as const
      );
    } finally {
      stopSpinner();
    }
  } catch (err) {
    ctx.core.verbose('prevent-stop', `estimator forkChat failed: ${(err as Error).message}, no touches`);
    return NO_ESTIMATE;
  }

  const estimate = parseTreeEstimate(result);
  if (!estimate) {
    ctx.core.verbose('prevent-stop', 'estimator returned non-JSON, no touches');
    return NO_ESTIMATE;
  }
  return estimate;
}
