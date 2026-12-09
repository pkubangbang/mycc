import { describe, it, expect } from 'vite-plus/test';
import {
  applyRoundRepulsion,
  effectiveDistance,
  evaluateGuard,
  readTreeFile,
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

function tree(): DecisionTree {
  return {
    round: 0, // repulsion increments to 1 first; nodes with updatedRound === 1 are fresh
    root: { hash: 'g0', goal: 'goal', distance: 3, status: 'open', updatedRound: 1 },
    nodes: [
      { hash: 'a1', parentHash: 'g0', approach: 'blocked branch', status: 'blocked', distance: 5, updatedRound: 0 },
      { hash: 'a2', parentHash: 'g0', approach: 'good branch', status: 'open', distance: 2, updatedRound: 1, artifacts: ['x'] }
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
  it('pushes stale unverified nodes by REPEL, leaves u-relevant fields and verified nodes alone', () => {
    const t = tree();
    applyRoundRepulsion(t);
    expect(t.round).toBe(1); // 0 + one repulsion round
    expect(t.nodes[0].distance).toBe(5 + REPEL); // stale (updatedRound 0 != 1... repulsion uses new round)
    expect(t.root.distance).toBe(3); // updated this round
  });
  it('repulsion is an unbounded additive push (no cap/sentinel)', () => {
    const t = tree();
    t.nodes[0].distance = 1000;
    applyRoundRepulsion(t);
    expect(t.nodes[0].distance).toBe(1000 + REPEL);
  });
});

describe('evaluateGuard', () => {
  it('anyZero true only when some node has d === 0', () => {
    const t = tree();
    expect(evaluateGuard(t).anyZero).toBe(false);
    t.nodes[1].distance = 0;
    t.nodes[1].status = 'verified';
    t.nodes[1].artifacts = ['done'];
    expect(evaluateGuard(t).anyZero).toBe(true);
  });
  it('picks argmin ed', () => {
    const t = tree();
    const r = evaluateGuard(t);
    // a2: d=2,u=0 → ed=2 ; root: d=3,u=2/3? root has children → leaves a1,a2; a2 has artifact → u_root=0.5 → ed=3*0.5+50=51.5; a1 leaf no artifacts u=1 → ed=100
    expect(r.pick!.hash).toBe('a2');
  });
  it('throws MalformedTreeError on missing/invalid distance (no default)', () => {
    const t = tree();
    delete t.nodes[0].distance;
    expect(() => evaluateGuard(t)).toThrow(MalformedTreeError);
  });
  it('throws on cycle', () => {
    const t = tree();
    t.nodes[0].parentHash = 'a2';
    t.nodes[1].parentHash = 'a1';
    expect(() => evaluateGuard(t)).toThrow(MalformedTreeError);
  });
});

describe('file round-trip (file is the source of truth)', () => {
  it('writeTreeFile + readTreeFile round-trips and rejects malformed on read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-'));
    const f = treeFilePath(dir, 123);
    expect(path.basename(f)).toBe('stop-guard-tree_123.json');
    const t = tree();
    writeTreeFile(f, t);
    const back = readTreeFile(f);
    expect(back.root.hash).toBe('g0');
    fs.writeFileSync(f, JSON.stringify({ root: { hash: 'x' }, nodes: [], round: 1 }));
    expect(() => readTreeFile(f)).toThrow(MalformedTreeError);
  });
});
