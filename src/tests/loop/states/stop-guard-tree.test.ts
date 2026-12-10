/**
 * Repulsion contract (see the header of this file).
 *
 * `tree.round` = the round the tree is ABOUT TO evaluate. A writer stamps a
 * node with the round it worked in, i.e. the `round` value it read from the
 * file. Because `applyRoundRepulsion` pushes the nodes whose stamp is older
 * than `tree.round` and only THEN opens the next round, a node touched in the
 * round now ending is left alone — and the seed root (`updatedRound: 0`,
 * `round: 0`) is the tree's first round's work, so it is not pushed either.
 *
 * The release signal is `evaluateGuard().crowdDistance`: repulsion only adds and
 * skips a node already at 0, so the value after the push equals the value
 * before it.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  applyRoundRepulsion,
  crowdDistance,
  effectiveDistance,
  evaluateGuard,
  readTreeFile,
  resolveTree,
  writeTreeFile,
  treeFilePath,
  MalformedTreeError,
  REPEL,
  REWORK,
  type DecisionTree
} from '../../../loop/states/stop-guard-tree.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-'));
}

/** Round 0 is the current round; every node is stamped 0 (touched this round). */
function tree(): DecisionTree {
  return {
    round: 0,
    root: { hash: 'g0', goal: 'goal', distance: 3, status: 'open', updatedRound: 0 },
    nodes: [
      {
        hash: 'a1',
        parentHash: 'g0',
        approach: 'blocked branch',
        status: 'blocked',
        distance: 5,
        updatedRound: 0
      },
      {
        hash: 'a2',
        parentHash: 'g0',
        approach: 'good branch',
        status: 'open',
        distance: 2,
        updatedRound: 0,
        artifacts: ['x']
      }
    ]
  };
}

describe('effectiveDistance', () => {
  it('ed = d*(1-u) + 100*u', () => {
    expect(effectiveDistance(2, 0)).toBe(2);
    expect(effectiveDistance(2, 1)).toBe(REWORK);
    expect(effectiveDistance(2, 0.5)).toBeCloseTo(51);
  });
});

describe('applyRoundRepulsion', () => {
  it('leaves nodes touched this round, pushes stale ones, then advances the round', () => {
    const t = tree();
    t.nodes[0].updatedRound = -1; // a closed round → stale
    applyRoundRepulsion(t);
    expect(t.round).toBe(1);
    expect(t.root.distance).toBe(3);
    expect(t.nodes[0].distance).toBe(5 + REPEL);
    expect(t.nodes[1].distance).toBe(2);
  });

  it('treats a node with no stamp as stale', () => {
    const t = tree();
    t.round = 1;
    t.root.updatedRound = undefined;
    t.nodes[0].updatedRound = 1;
    t.nodes[1].updatedRound = 1;
    applyRoundRepulsion(t);
    expect(t.round).toBe(2);
    expect(t.root.distance).toBe(3 + REPEL);
  });

  it('never re-pushes a node that already reached d = 0, however stale', () => {
    const t = tree();
    t.nodes[1].distance = 0;
    t.nodes[1].updatedRound = -7;
    expect(evaluateGuard(t).crowdDistance).toBe(0);
    applyRoundRepulsion(t);
    expect(t.nodes[1].distance).toBe(0);
  });

  it('is an unbounded additive push (no cap, no sentinel)', () => {
    const t = tree();
    t.nodes[0].distance = 1000;
    t.nodes[0].updatedRound = -1;
    applyRoundRepulsion(t);
    expect(t.nodes[0].distance).toBe(1000 + REPEL);
    applyRoundRepulsion(t);
    expect(t.nodes[0].distance).toBe(1000 + 2 * REPEL);
  });
});

describe('evaluateGuard', () => {
  it('crowdDistance is 0 only when some node has d === 0', () => {
    const t = tree();
    expect(evaluateGuard(t).crowdDistance).toBeGreaterThan(0);
    t.nodes[1].distance = 0;
    expect(evaluateGuard(t).crowdDistance).toBe(0);
  });

  it('crowdDistance is the lower envelope: the nearest branch decides', () => {
    const t = tree();
    // root 3, a1 5, a2 2 → the smallest branch, not the mean (≈3.3) or the max.
    expect(crowdDistance(t)).toBe(2);
    expect(evaluateGuard(t).crowdDistance).toBe(2);
  });

  it('picks argmin ed', () => {
    const t = tree();
    // a2: d=2,u=0 → ed=2; root: u=1/2 → 51.5; a1: leaf, no artifact → u=1 → 100
    expect(evaluateGuard(t).pick!.hash).toBe('a2');
  });

  it('breaks ed ties by deepest depth, then lowest u', () => {
    const t: DecisionTree = {
      round: 0,
      root: { hash: 'g0', goal: 'goal', distance: 2, status: 'open', updatedRound: 0, artifacts: ['done'] },
      nodes: [
        { hash: 'c1', parentHash: 'g0', distance: 2, status: 'open', updatedRound: 0, artifacts: ['done'] },
        { hash: 'c2', parentHash: 'g0', distance: 2, status: 'open', updatedRound: 0 }
      ]
    };
    expect(evaluateGuard(t).pick!.hash).toBe('c1');
  });

  it('throws MalformedTreeError on a missing distance (never a default)', () => {
    const t = tree();
    delete t.nodes[0].distance;
    expect(() => evaluateGuard(t)).toThrow(MalformedTreeError);
  });

  it('throws on a cycle', () => {
    const t = tree();
    t.nodes[0].parentHash = 'a2';
    t.nodes[1].parentHash = 'a1';
    expect(() => evaluateGuard(t)).toThrow(MalformedTreeError);
  });

  it('throws on an orphan non-root node (a typo is not a second root)', () => {
    const t = tree();
    delete t.nodes[0].parentHash;
    expect(() => evaluateGuard(t)).toThrow(MalformedTreeError);
  });

  it('throws on a round stamp the tree cannot have reached', () => {
    const t = tree();
    t.round = 2;
    t.nodes[0].updatedRound = 99;
    expect(() => evaluateGuard(t)).toThrow(MalformedTreeError);
  });
});

describe('file round-trip (the file is the source of truth)', () => {
  it('writeTreeFile + readTreeFile round-trips and rejects malformed on read', () => {
    const dir = tmpDir();
    const f = treeFilePath(dir, 123);
    expect(path.basename(f)).toBe('stop-guard-tree_123.json');
    writeTreeFile(f, tree());
    expect(readTreeFile(f).root.hash).toBe('g0');
    fs.writeFileSync(f, JSON.stringify({ root: { hash: 'x' }, nodes: [], round: 1 }));
    expect(() => readTreeFile(f)).toThrow(MalformedTreeError);
    fs.writeFileSync(f, 'not json');
    expect(() => readTreeFile(f)).toThrow(MalformedTreeError);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('resolveTree', () => {
  it('creates a tree rooted at the goal, then reuses it and refreshes the goal', () => {
    const dir = tmpDir();
    const first = resolveTree(dir, 'tests pass');
    expect(first.created).toBe(true);
    expect(first.tree.root.goal).toBe('tests pass');
    const second = resolveTree(dir, 'lint clean');
    expect(second.created).toBe(false);
    expect(second.file).toBe(first.file);
    expect(second.tree.root.goal).toBe('lint clean');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reusing the SAME goal keeps the estimates and reports no reset', () => {
    const dir = tmpDir();
    const { tree, file } = resolveTree(dir, 'tests pass');
    tree.root.distance = 4;
    tree.nodes.push({ hash: 'a1', parentHash: 'g0', distance: 0, updatedRound: 0 });
    writeTreeFile(file, tree);
    const again = resolveTree(dir, 'tests pass');
    expect(again.goalReset).toBe(false);
    expect(again.tree.root.distance).toBe(4);
    expect(again.tree.nodes[0].distance).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a NEW goal invalidates every estimate: distances reset, a reached 0 does not carry over', () => {
    const dir = tmpDir();
    const { tree, file } = resolveTree(dir, 'tests pass');
    tree.root.distance = 4;
    tree.nodes.push({ hash: 'a1', parentHash: 'g0', distance: 0, updatedRound: 0 });
    writeTreeFile(file, tree);
    // Before the reset this tree would have released the guard (crowdDistance
    // 0) for a goal it was never estimated against.
    expect(crowdDistance(readTreeFile(file))).toBe(0);
    const next = resolveTree(dir, 'lint clean');
    expect(next.goalReset).toBe(true);
    expect(next.tree.root.distance).not.toBe(0);
    expect(crowdDistance(next.tree)).toBeGreaterThan(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('orders files by creation ts numerically and reuses the newest well-formed one', () => {
    const dir = tmpDir();
    for (const ts of [9, 10]) {
      const t = tree();
      t.root.goal = `ts-${ts}`;
      writeTreeFile(treeFilePath(dir, ts), t);
    }
    expect(path.basename(resolveTree(dir, 'whatever').file)).toBe('stop-guard-tree_10.json');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('skips a malformed file loudly (reported) and creates a fresh tree', () => {
    const dir = tmpDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(treeFilePath(dir, 5), '{ "root": {"hash":"x"}, "nodes": [], "round": 1 }');
    const r = resolveTree(dir, 'goal');
    expect(r.created).toBe(true);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]).toContain('stop-guard-tree_5.json');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('lifecycle of a fresh tree', () => {
  it('the seed belongs to round 0; reached zero is never aged away; release is sampled before the push', () => {
    const dir = tmpDir();
    const { tree: t, file } = resolveTree(dir, 'goal');
    expect(t.root.distance).toBe(1);
    expect(t.root.updatedRound).toBe(t.round); // the seed is round 0's work
    expect(evaluateGuard(t).crowdDistance).toBe(1);
    applyRoundRepulsion(t);
    expect(t.round).toBe(1);
    expect(t.root.distance).toBe(1); // touched in round 0 → not pushed
    applyRoundRepulsion(t);
    expect(t.root.distance).toBe(2); // now stale
    t.root.distance = 0;
    t.root.updatedRound = t.round; // the LLM's touch in round 2 reached the goal
    writeTreeFile(file, t);
    const back = readTreeFile(file);
    expect(evaluateGuard(back).crowdDistance).toBe(0);
    applyRoundRepulsion(back);
    expect(back.root.distance).toBe(0);
    expect(back.round).toBe(3);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
