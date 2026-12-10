/**
 * stop-guard-tree.ts - decision-tree evaluation for the STOP guard.
 *
 * The persisted JSON file is the ONLY source of truth: every evaluation
 * reads it from disk at start and the caller writes it back atomically at
 * end. In-memory state is a read-through cache, never the data source.
 *
 * Model (docs/loop/stop-guard-mental-model.md):
 *  - per-node distance d is LLM-estimated, stored on the node; the script
 *    only validates (finite >= 0) and applies the deterministic round
 *    repulsion to stale nodes — never derives from status, never defaults;
 *  - u = artifact-less sub-leaf fraction, script-computed, orthogonal to d;
 *  - stop (release) iff ANY branch node has d === 0 (repulsion only adds, and
 *    it skips a node already at 0, so the value after it equals the value
 *    before it); otherwise pick argmin ed, ed = d*(1-u) + 100*u (ties: deepest, then
 *    lowest u);
 *  - repulsion pushes d += REPEL for every node the LLM did NOT touch in the
 *    round now ending (`updatedRound === tree.round` before the increment; the
 *    round is bumped after the loop), then advances the round. A node already
 *    at d === 0 keeps 0: the goal is reached, and re-pushing it would starve
 *    the release. Repulsion is unbounded otherwise (no cap, no sentinel).
 *
 * What this module deliberately does NOT do: estimate distances or grow the
 * tree. Those are the guard LLM's jobs (the tree_update round described in
 * the model doc). Until such a writer exists, distances only ever increase,
 * so nothing lowers a distance except a human edit or a future planner. A tree nobody
 * grows therefore never releases on its own, which is why the caller keeps
 * the legacy hold bookkeeping (count, escalation, release call) and treats
 * this guard as a HINT, never as the only gate.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const REPEL = 1;
/** Rework cost of a failed fully-uncertain branch in ed = d*(1-u) + REWORK*u —
 *  a user-locked constant of the formula, NOT a distance sentinel/cap. */
export const REWORK = 100;

export interface TreeNode {
  hash: string;
  parentHash?: string;
  goal?: string;
  approach?: string;
  status?: 'open' | 'blocked' | 'verified';
  distance?: number;
  updatedRound?: number;
  artifacts?: string[];
}
export interface DecisionTree {
  root: TreeNode;
  nodes: TreeNode[];
  round: number;
}

export interface GuardResult {
  /** Some node still sits at d === 0 after repulsion (repulsion never moves a
   *  zero), so this equals the pre-repulsion state — release. */
  anyZero: boolean;
  pick: TreeNode | null;
  pickTies: TreeNode[];
  selfCheckFlags: string[];
}

export class MalformedTreeError extends Error {}

function allNodes(tree: DecisionTree): TreeNode[] {
  return [tree.root, ...tree.nodes];
}

function subtreeLeaves(n: TreeNode, childrenOf: (h: string) => TreeNode[]): TreeNode[] {
  const kids = childrenOf(n.hash);
  if (kids.length === 0) return [n];
  return kids.flatMap((c) => subtreeLeaves(c, childrenOf));
}

function uncertaintyOf(n: TreeNode, childrenOf: (h: string) => TreeNode[]): number {
  const leaves = subtreeLeaves(n, childrenOf);
  return leaves.filter((l) => (l.artifacts?.length ?? 0) === 0).length / leaves.length;
}

export function effectiveDistance(d: number, u: number): number {
  return d * (1 - u) + REWORK * u;
}

function validateStructure(tree: DecisionTree): void {
  if (!tree || !tree.root || !Array.isArray(tree.nodes)) throw new MalformedTreeError('missing root/nodes');
  const all = allNodes(tree);
  const seen = new Set<string>();
  for (const n of all) {
    if (!n || typeof n.hash !== 'string') throw new MalformedTreeError('node without hash');
    if (seen.has(n.hash)) throw new MalformedTreeError(`duplicate hash ${n.hash}`);
    seen.add(n.hash);
  }
  const byHash = new Map(all.map((n) => [n.hash, n]));
  const visit = (n: TreeNode, stack: Set<string>): void => {
    if (stack.has(n.hash)) throw new MalformedTreeError(`cycle at ${n.hash}`);
    if (!n.parentHash) return;
    const p = byHash.get(n.parentHash);
    if (!p) throw new MalformedTreeError(`unknown parentHash ${n.parentHash}`);
    visit(p, new Set(stack).add(n.hash));
  };
  for (const n of all) visit(n, new Set());
  // Every non-root node must hang off the tree through a resolvable chain:
  // an orphan (parentHash missing on a non-root node) is a typo, not a second
  // root — accepting it would let a stray node release the guard.
  for (const n of tree.nodes) {
    if (n !== tree.root && !n.parentHash) throw new MalformedTreeError(`non-root node ${n.hash} has no parentHash`);
  }
  // A round stamp can only name a round this tree has reached or the one it is
  // about to open; a stray future stamp would freeze that branch forever (it
  // would never be repelled, so it would sit at the top of every argmin).
  const maxStamp = tree.round ?? 0;
  for (const n of all) {
    if ((n.updatedRound ?? 0) > maxStamp)
      throw new MalformedTreeError(`node ${n.hash} has a future round stamp ${n.updatedRound} > ${maxStamp}`);
  }
}

function validateDistances(tree: DecisionTree): void {
  for (const n of allNodes(tree)) {
    if (typeof n.distance !== 'number' || !Number.isFinite(n.distance) || n.distance < 0)
      throw new MalformedTreeError(`node ${n.hash} has no valid distance estimate`);
  }
}

/** Flags a node whose stored estimate contradicts its status. Only the
 *  verified-but-nonzero case matters: a hold notes d > 0, and only a node
 *  that reached d === 0 releases (where no note is emitted). */
function statusSelfCheck(n: TreeNode): string | null {
  if (n.status === 'verified' && (n.artifacts?.length ?? 0) > 0 && n.distance !== 0)
    return `status=verified but d=${n.distance}`;
  return null;
}

/**
 * Push every node the LLM did not touch in the round now ending by +REPEL,
 * then advance the round. Writer contract: `updatedRound` is the round the
 * LLM worked in (stamp = the `round` value in the file it read), so the
 * comparison runs against the PRE-increment round — the natural stamp is the
 * one that survives. u is unchanged. A node that had already reached
 * d === 0 keeps it: the goal is reached, and re-pushing it would starve the
 * release.
 */
export function applyRoundRepulsion(tree: DecisionTree): void {
  for (const n of allNodes(tree)) {
    // d === 0 means the goal was reached; re-pushing it would starve the
    // release (aging must not undo a reached goal).
    if (n.distance === 0) continue;
    // `updatedRound` is the round the LLM last touched the node: compare it
    // with the round the tree is IN BEFORE the increment, so a node touched
    // during the round now ending is left alone. The round is bumped AFTER
    // the loop, so "stamp = the round you worked in" is the writer contract.
    if ((n.updatedRound ?? 0) === (tree.round ?? 0)) continue;
    // validateDistances is the gate for a missing distance; reaching here
    // with none means an unvalidated caller (tests, the sim) — treat it as
    // stale rather than silently fabricating a 0 base.
    n.distance = (n.distance ?? 0) + REPEL;
  }
  tree.round = (tree.round ?? 0) + 1;
}

/** Pure evaluation over the tree: stop iff anyZero, else argmin-ed pick. */
export function evaluateGuard(tree: DecisionTree): GuardResult {
  validateStructure(tree);
  validateDistances(tree);
  const all = allNodes(tree);
  const byParent = new Map<string, TreeNode[]>();
  for (const n of all) {
    if (!n.parentHash) continue;
    const arr = byParent.get(n.parentHash) ?? [];
    arr.push(n);
    byParent.set(n.parentHash, arr);
  }
  const childrenOf = (h: string) => byParent.get(h) ?? [];
  const selfCheckFlags: string[] = [];
  for (const n of all) {
    const flag = statusSelfCheck(n);
    if (flag) selfCheckFlags.push(`${n.hash}: ${flag}`);
  }
  const anyZero = all.some((n) => n.distance === 0);
  let best = Infinity;
  const pickTies: TreeNode[] = [];
  for (const n of all) {
    const u = uncertaintyOf(n, childrenOf);
    const ed = effectiveDistance(n.distance!, u);
    if (ed < best - 1e-9) {
      best = ed;
      pickTies.length = 0;
      pickTies.push(n);
    } else if (Math.abs(ed - best) <= 1e-9) pickTies.push(n);
  }
  const byHash = new Map(all.map((n) => [n.hash, n]));
  const depth = (n: TreeNode): number => (n.parentHash ? 1 + depth(byHash.get(n.parentHash)!) : 0);
  const uOf = (n: TreeNode) => uncertaintyOf(n, childrenOf);
  pickTies.sort((a, b) => depth(b) - depth(a) || uOf(a) - uOf(b));
  return { anyZero, pick: pickTies[0] ?? null, pickTies, selfCheckFlags };
}

/** Read the tree JSON from disk — the file IS the source of truth. A file
 *  that is not valid JSON, or that fails structural/distance validation, is
 *  malformed (never repaired into fabricated values). */
export function readTreeFile(file: string): DecisionTree {
  const raw = fs.readFileSync(file, 'utf8');
  let tree: DecisionTree;
  try {
    tree = JSON.parse(raw) as DecisionTree;
  } catch (err) {
    throw new MalformedTreeError(`invalid JSON (${(err as Error).message})`);
  }
  validateStructure(tree);
  validateDistances(tree);
  return tree;
}

/** Atomic write-back: temp file + rename, so a crash never leaves a torn file.
 *  The temp name is unique per write (pid + random), so two writers of the
 *  same target never interleave on one temp path. */
export function writeTreeFile(file: string, tree: DecisionTree): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(tree, null, 2));
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort — the original error is what matters
    }
    throw err;
  }
}

/** Path of a new tree file: sessions/<id>/stop-guard-tree_[ts].json */
export function treeFilePath(sessionDir: string, ts: number = Date.now()): string {
  return path.join(sessionDir, `stop-guard-tree_${ts}.json`);
}

/** List existing tree files in a session dir, oldest (creation ts) first. */
function listTreeFiles(sessionDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(sessionDir);
  } catch {
    return [];
  }
  return names
    .filter((f) => /^stop-guard-tree_\d+\.json$/.test(f))
    .sort((a, b) => Number(a.match(/_(\d+)\.json$/)![1]) - Number(b.match(/_(\d+)\.json$/)![1]))
    .map((f) => path.join(sessionDir, f));
}

/**
 * Resolve the tree to use for a guard evaluation.
 *
 * Rule (user-locked, no goal-text matching): if any tree file already exists
 * in the session, REUSE the latest well-formed one; otherwise CREATE a new
 * tree rooted at `goal` (the pinned guard's preventStop text, with a
 * placeholder distance — the LLM fills real estimates on first touch;
 * a missing distance is malformed, so root starts with d = 1 as "unknown,
 * one round away at best"). The reused tree's root goal is refreshed to the
 * current guard text, so a re-pinned or amended guard is never described by
 * the previous goal. Malformed files are skipped loudly, never silently
 * reused. Returns { tree, file, created, skipped }.
 */
export function resolveTree(
  sessionDir: string,
  goal: string
): { tree: DecisionTree; file: string; created: boolean; skipped: string[] } {
  const existing = listTreeFiles(sessionDir);
  const skipped: string[] = [];
  for (let i = existing.length - 1; i >= 0; i--) {
    try {
      const tree = readTreeFile(existing[i]);
      if (tree.root.goal !== goal) tree.root.goal = goal;
      return { tree, file: existing[i], created: false, skipped };
    } catch (err) {
      if (err instanceof MalformedTreeError) {
        skipped.push(`${existing[i]}: ${err.message}`);
        continue; // skip malformed, try older
      }
      throw err;
    }
  }
  const file = treeFilePath(sessionDir);
  const tree: DecisionTree = {
    round: 0,
    root: { hash: 'g0', goal, status: 'open', distance: 1, updatedRound: 0 },
    nodes: []
  };
  validateStructure(tree);
  writeTreeFile(file, tree);
  return { tree, file, created: true, skipped };
}
