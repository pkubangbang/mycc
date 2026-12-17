/**
 * mindmap-loader-hash-gate.test.ts — the startup replay gate.
 *
 * `loadMindmapWithPatches` is the ONLY place a patch line from a previous
 * compile is filtered: a line whose `mindmap_hash` no longer matches
 * `mindmap.json` on disk is skipped, because it was validated against a tree
 * that no longer exists. Drop that comparison and a recompiled tree silently
 * absorbs changes made to its predecessor.
 *
 * The gate was previously only *simulated* (patch-validation.test.ts applies
 * actions by hand); this drives the real loader over a real `.mycc/` dir.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../loop/agent-io.js', () => ({
  agentIO: { brief: vi.fn(), verbose: vi.fn(), log: vi.fn(), isNeglectedMode: () => false }
}));

import { loadMindmapWithPatches } from '../../loop/mindmap-loader.js';
import { save_mindmap, get_default_mindmap_path } from '../../mindmap/load.js';
import { appendPatch, getPatchPath } from '../../mindmap/patch-jsonl.js';
import { get_node } from '../../mindmap/get-node.js';
import type { Mindmap, MindmapPatchAction, Node } from '../../mindmap/types.js';

function buildMindmap(hash: string): Mindmap {
  const root: Node = {
    id: '/',
    title: 'Root',
    text: 'root',
    summary: '',
    level: 0,
    children: [],
    links: []
  };
  return { dir: '/tmp', source_file: 'MYCC.md', hash, compiled_at: '', updated_at: '', root };
}

function add(title: string, hash: string): MindmapPatchAction {
  return {
    action: 'add',
    path: '/',
    title,
    text: `${title} body`,
    reason: 'chapter established it',
    timestamp: new Date().toISOString(),
    mindmap_hash: hash
  };
}

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mindmap-gate-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('loadMindmapWithPatches — hash gate', () => {
  it('replays the line stamped for THIS tree and skips the one stamped for another', () => {
    // One compile replaced another: the first line's hash no longer matches the
    // file on disk. Applying it would attach a change to a tree it was never
    // validated against.
    save_mindmap(buildMindmap('NEW'), get_default_mindmap_path(tmp));
    const patchPath = getPatchPath(tmp);
    expect(appendPatch(add('Stale', 'OLD'), patchPath)).toBe(true);
    expect(appendPatch(add('Fresh', 'NEW'), patchPath)).toBe(true);

    const log = vi.fn();
    const tree = loadMindmapWithPatches(get_default_mindmap_path(tmp), tmp, log);

    expect(get_node(tree, '/fresh')).toBeTruthy();
    expect(get_node(tree, '/stale')).toBeFalsy();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Replayed 1 patches (1 skipped)'));
  });

  it('counts a line the tree REJECTS as skipped, not as applied', () => {
    // The second gate: a hash-matching line can still be unapplicable (here the
    // parent path does not exist). Counting it as applied would hide the loss.
    save_mindmap(buildMindmap('H'), get_default_mindmap_path(tmp));
    const patchPath = getPatchPath(tmp);
    const orphan: MindmapPatchAction = { ...add('Orphan', 'H'), path: '/does-not-exist' };
    expect(appendPatch(orphan, patchPath)).toBe(true);
    // A VALID sibling line so the STATE half of the assertion can fail: a tree
    // without /fresh proves the loader stopped before the second line, not merely
    // that an inapplicable path stayed inapplicable.
    expect(appendPatch(add('Fresh', 'H'), patchPath)).toBe(true);

    const log = vi.fn();
    const tree = loadMindmapWithPatches(get_default_mindmap_path(tmp), tmp, log);

    expect(get_node(tree, '/orphan')).toBeFalsy();
    expect(get_node(tree, '/fresh')).toBeTruthy();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Replayed 1 patches (1 skipped)'));
  });

  it('logs nothing when there is no patch log at all', () => {
    save_mindmap(buildMindmap('H'), get_default_mindmap_path(tmp));
    const log = vi.fn();
    loadMindmapWithPatches(get_default_mindmap_path(tmp), tmp, log);
    expect(log).not.toHaveBeenCalled();
  });
});
