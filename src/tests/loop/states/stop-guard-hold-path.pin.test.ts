import { describe, it, expect } from 'vite-plus/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * PINNING TEST: the decision tree owns the STOP hold.
 *
 * Replaces the former `stop-guard-hold-path.pin.test.ts`, which pinned
 * `checkPreventStop` — a judge the tree-owned gate no longer calls. What is
 * pinned here is the hold path that replaced it, at the level that survived:
 *
 *  - the estimator NEVER decides (it writes distances; the script compares
 *    them against `crowdDistance === 0`);
 *  - `evaluateGuard` releases exactly when the aggregation is 0;
 *  - `applyRoundRepulsion` never moves a released node and never lowers
 *    another, so the release signal cannot be manufactured by aging;
 *  - `readTreeFile` refuses a torn or hand-broken tree instead of repairing it
 *    into fabricated distances (the precondition for a safe pre-write check);
 *  - `resolveTree` keeps a guard's estimates while the goal is unchanged and
 *    invalidates every one of them the moment the goal changes.
 *
 * The wiring through `handleStop` (keyword short-circuit, COLLECT, the
 * saturation valve) is pinned by stop-guard-wiring.test.ts.
 */
import {
  applyRoundRepulsion,
  crowdDistance,
  evaluateGuard,
  readTreeFile,
  resolveTree,
  writeTreeFile,
  treeFilePath,
  MalformedTreeError,
  type DecisionTree
} from '../../../loop/states/stop-guard-tree.js';
import { applyTreeEstimate, parseTreeEstimate } from '../../../loop/states/stop-prevent-stop.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pin-'));
}

function tree(): DecisionTree {
  return {
    round: 4,
    root: { hash: 'g0', goal: 'tests pass', distance: 2, status: 'open', updatedRound: 4 },
    nodes: [
      { hash: 'a1', parentHash: 'g0', approach: 'flaky branch', distance: 5, updatedRound: 3 },
      { hash: 'a2', parentHash: 'g0', approach: 'close branch', distance: 1, updatedRound: 4 }
    ]
  };
}

describe('PIN: the tree owns the hold', () => {
  it('the estimator reports distances; it does not decide — a 0 alone releases', () => {
    const t = tree();
    expect(evaluateGuard(t).crowdDistance).toBe(1);
    const estimate = parseTreeEstimate(
      JSON.stringify({ updates: [{ hash: 'a1', distance: 0, artifacts: ['exit 0'] }] })
    )!;
    applyTreeEstimate(t, estimate);
    expect(evaluateGuard(t).crowdDistance).toBe(0);
  });

  it('repulsion cannot manufacture a release and cannot push a released node', () => {
    const t = tree();
    applyRoundRepulsion(t);
    // Every node got pushed or stayed; the nearest branch is still > 0.
    expect(evaluateGuard(t).crowdDistance).toBeGreaterThan(0);
    t.nodes[1].distance = 0;
    t.nodes[1].updatedRound = -9; // stale
    applyRoundRepulsion(t);
    expect(t.nodes[1].distance).toBe(0);
    expect(evaluateGuard(t).crowdDistance).toBe(0);
  });

  it('a torn file is refused, never repaired into fabricated distances', () => {
    const dir = tmpDir();
    const f = treeFilePath(dir, 1);
    for (const broken of ['not json', '{"root":{"hash":"x"},"nodes":[],"round":1}', '']) {
      fs.writeFileSync(f, broken);
      expect(() => readTreeFile(f)).toThrow(MalformedTreeError);
    }
    // A well-formed file written by the atomic writer round-trips exactly.
    writeTreeFile(f, tree());
    expect(readTreeFile(f).round).toBe(4);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a guard keeps its estimates while the goal is unchanged', () => {
    const dir = tmpDir();
    const { tree: t, file } = resolveTree(dir, 'tests pass');
    t.root.distance = 3;
    writeTreeFile(file, t);
    const again = resolveTree(dir, 'tests pass');
    expect(again.goalReset).toBe(false);
    expect(again.tree.root.distance).toBe(3);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a CHANGED goal invalidates every estimate — an old 0 never releases a new goal', () => {
    const dir = tmpDir();
    const { tree: t, file } = resolveTree(dir, 'tests pass');
    t.nodes.push({ hash: 'a1', parentHash: 'g0', distance: 0, updatedRound: 0 });
    writeTreeFile(file, t);
    expect(crowdDistance(readTreeFile(file))).toBe(0);
    const next = resolveTree(dir, 'lint clean');
    expect(next.goalReset).toBe(true);
    expect(crowdDistance(next.tree)).toBeGreaterThan(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
