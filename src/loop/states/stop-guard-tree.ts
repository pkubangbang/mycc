/**
 * stop-guard-tree.ts - decision-tree evaluation for the STOP guard.
 *
 * The persisted JSON file is the ONLY source of truth: every evaluation
 * reads it from disk at start and the caller writes it back atomically at
 * end. In-memory state is a read-through cache, never the data source.
 *
 * Locked model (docs/loop/stop-guard-mental-model.md):
 *  - per-node distance d is LLM-estimated, stored on the node; the script
 *    only validates (finite >= 0) and applies the deterministic round
 *    repulsion to stale nodes — never derives from status, never defaults;
 *  - u = artifact-less sub-leaf fraction, script-computed, orthogonal to d;
 *  - stop (release) iff ANY branch node has d === 0 after repulsion;
 *  - otherwise pick argmin ed, ed = d*(1-u) + 100*u (ties: deepest, then
 *    lowest u); repulsion: d += REPEL (capped at CAP) for nodes the LLM did
 *    not update this round, u unchanged.
 */

import fs from 'node:fs';
import path from 'node:path';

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
  anyZero: boolean;
  pick: TreeNode | null;
  pickTies: TreeNode[];
  selfCheckFlags: string[];
}

export class MalformedTreeError extends Error {}

function subtreeLeaves(n: TreeNode, childrenOf: (h: string) => TreeNode[]): TreeNode[] {
  const kids = childrenOf(n.hash);
  if (kids.length === 0) return [n];
  return kids.flatMap((c) => subtreeLeaves(c, childrenOf));
}

function uncertaintyOf(n: TreeNode, childrenOf: (h: string) => TreeNode[]): number {
  const leaves = subtreeLeaves(n, childrenOf);
  if (leaves.length === 0) return 1;
  return leaves.filter((l) => (l.artifacts?.length ?? 0) === 0).length / leaves.length;
}

export function effectiveDistance(d: number, u: number): number {
  return d * (1 - u) + REWORK * u;
}

function validateStructure(tree: DecisionTree): void {
  if (!tree || !tree.root || !Array.isArray(tree.nodes)) throw new MalformedTreeError('missing root/nodes');
  const all = [tree.root, ...tree.nodes];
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
}

function validateDistances(tree: DecisionTree): void {
  for (const n of [tree.root, ...tree.nodes]) {
    if (typeof n.distance !== 'number' || !Number.isFinite(n.distance) || n.distance < 0)
      throw new MalformedTreeError(`node ${n.hash} has no valid distance estimate`);
  }
}

function statusSelfCheck(n: TreeNode, childrenOf: (h: string) => TreeNode[]): string | null {
  const isLeaf = childrenOf(n.hash).length === 0;
  if (n.status === 'verified' && (n.artifacts?.length ?? 0) > 0 && (n.distance ?? -1) !== 0)
    return `status=verified but d=${n.distance}`;
  if (isLeaf && (n.status === 'open' || n.status === 'blocked') && n.distance === 0)
    return `status=${n.status} leaf but d=0`;
  return null;
}

/** Advance one round: stale, unverified nodes get +REPEL (unbounded additive
 *  push — no cap, no sentinel; a missing distance is malformed, never
 *  defaulted). u is left unchanged. */
export function applyRoundRepulsion(tree: DecisionTree): void {
  tree.round = (tree.round ?? 0) + 1;
  for (const n of [tree.root, ...tree.nodes]) {
    if (n.status !== 'verified' && (n.updatedRound ?? 0) !== tree.round) {
      n.distance = (n.distance ?? 0) + REPEL;
    }
  }
}

/** Pure evaluation over the tree: stop iff anyZero, else argmin-ed pick. */
export function evaluateGuard(tree: DecisionTree): GuardResult {
  validateStructure(tree);
  validateDistances(tree);
  const all = [tree.root, ...tree.nodes];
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
    const flag = statusSelfCheck(n, childrenOf);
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

/** Read the tree JSON from disk — the file IS the source of truth. */
export function readTreeFile(file: string): DecisionTree {
  const raw = fs.readFileSync(file, 'utf8');
  const tree = JSON.parse(raw) as DecisionTree;
  validateStructure(tree);
  validateDistances(tree);
  return tree;
}

/** Atomic write-back: temp file + rename, so a crash never leaves a torn file. */
export function writeTreeFile(file: string, tree: DecisionTree): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(tree, null, 2));
  fs.renameSync(tmp, file);
}

/** Path of this session's tree file: sessions/<id>/stop-guard-tree_[ts].json */
export function treeFilePath(sessionDir: string, ts: number = Date.now()): string {
  return path.join(sessionDir, `stop-guard-tree_${ts}.json`);
}

/** List existing tree files in a session dir, oldest first. */
export function listTreeFiles(sessionDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(sessionDir);
  } catch {
    return [];
  }
  return names
    .filter((f) => /^stop-guard-tree_\d+\.json$/.test(f))
    .sort()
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
 * one round away at best"). Malformed files are skipped loudly, never
 * silently reused. Returns { tree, file, created }.
 */
export function resolveTree(sessionDir: string, goal: string): { tree: DecisionTree; file: string; created: boolean } {
  const existing = listTreeFiles(sessionDir);
  for (let i = existing.length - 1; i >= 0; i--) {
    try {
      const tree = readTreeFile(existing[i]);
      return { tree, file: existing[i], created: false };
    } catch (err) {
      if (err instanceof MalformedTreeError) continue; // skip malformed, try older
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
  return { tree, file, created: true };
}
