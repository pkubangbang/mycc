/**
 * recall-cache.test.ts — the `recall` tool's on-disk revalidation.
 *
 * `recall` caches the loaded tree against a fingerprint of the TWO files the
 * memory is made of: `mindmap.json` AND `mindmap-patch.jsonl`. A patch appended
 * by the maintainer (or by `/mindmap patch`) changes only the jsonl, and the
 * tree this process holds is then stale. Without the jsonl half of the
 * fingerprint the session keeps answering "Node not found" for a node its own
 * injected index names — for the rest of the session.
 *
 * No LLM is involved: the handler is filesystem + `get_node`, so a temp project
 * dir drives it end to end.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../loop/agent-io.js', () => ({
  agentIO: { brief: vi.fn(), verbose: vi.fn(), log: vi.fn(), isNeglectedMode: () => false }
}));

import { recallTool } from '../../tools/recall.js';
import { save_mindmap, get_default_mindmap_path } from '../../mindmap/load.js';
import { appendPatch, getPatchPath } from '../../mindmap/patch-jsonl.js';
import type { AgentContext } from '../../types.js';
import type { Mindmap, MindmapPatchAction, Node } from '../../mindmap/types.js';

function buildMindmap(): Mindmap {
  const root: Node = {
    id: '/',
    title: 'Root',
    text: 'root',
    summary: '',
    level: 0,
    children: [],
    links: []
  };
  return { dir: '/tmp', source_file: 'MYCC.md', hash: 'H', compiled_at: '', updated_at: '', root };
}

const ADD: MindmapPatchAction = {
  action: 'add',
  path: '/',
  title: 'Audit',
  text: 'Audits run in five independent lenses.',
  reason: 'chapter established the audit loop',
  timestamp: new Date().toISOString(),
  mindmap_hash: 'H'
};

/**
 * The minimum surface `recall` touches: `core.getMindmap/setMindmap/getWorkDir`
 * and `core.brief`. `setMindmap` is modelled faithfully — it is what lets a
 * reload replace the cached tree.
 */
function fakeCtx(workDir: string): AgentContext {
  let mindmap: Mindmap | null = null;
  return {
    core: {
      getMindmap: () => mindmap,
      setMindmap: (m: Mindmap | null) => {
        mindmap = m;
      },
      getWorkDir: () => workDir,
      brief: vi.fn(),
      verbose: vi.fn()
    }
  } as unknown as AgentContext;
}

async function recall(ctx: AgentContext, nodePath: string): Promise<string> {
  return (await recallTool.handler(ctx, { path: nodePath }, new AbortController().signal)) as string;
}

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-cache-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('recall — on-disk revalidation', () => {
  it('serves a node that only the PATCH LOG adds, after the log changes', async () => {
    // The first call loads mindmap.json alone. The patch lands afterwards, with
    // an mtime the fingerprint can see. A cache keyed only on mindmap.json never
    // notices, and the second call answers "Node not found" while the injected
    // index (rebuilt by the writer) names /audit.
    const ctx = fakeCtx(tmp);
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));

    expect(await recall(ctx, '/audit')).toContain('not found');

    expect(appendPatch(ADD, getPatchPath(tmp))).toBe(true);

    const after = await recall(ctx, '/audit');
    expect(after).not.toContain('not found');
    expect(after).toContain('Audits run in five independent lenses.');
  });

  it('does NOT reload when neither file changed', async () => {
    // The negative half: a revalidation that reloads unconditionally would pass
    // the test above while throwing away the cache on every call.
    const ctx = fakeCtx(tmp);
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));

    await recall(ctx, '/');
    const loaded = ctx.core.getMindmap();

    await recall(ctx, '/');
    // Same OBJECT: no reload happened between the two calls.
    expect(ctx.core.getMindmap()).toBe(loaded);
  });

  it('drops [P] nodes again when the patch log is DELETED', async () => {
    // The fingerprint's `'-'` sentinel has to work in BOTH directions: a log that
    // appears invalidates, and a log that disappears must too — otherwise the
    // session keeps serving a tree holding nodes no reader on disk can reach.
    const ctx = fakeCtx(tmp);
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    const patchPath = getPatchPath(tmp);
    expect(appendPatch(ADD, patchPath)).toBe(true);
    expect(await recall(ctx, '/audit')).toContain('Audits run in five independent lenses.');

    fs.rmSync(patchPath);

    expect(await recall(ctx, '/audit')).toContain('not found');
  });

  it('keeps serving the installed tree when the default file was never written', async () => {
    // The core can hold a tree that has NO default file behind it: a custom-output
    // compile installs one, and the fingerprint then includes the patch log, which
    // the maintainer appends to on its own. Reloading the absent default path would
    // turn every later recall into "Mindmap JSON not found" while a perfectly good
    // tree sits on the core.
    const ctx = fakeCtx(tmp);
    const installed = buildMindmap();
    installed.root.children.push({
      id: '/audit',
      title: 'Audit',
      text: 'Audits run in five independent lenses.',
      summary: '',
      level: 1,
      children: [],
      links: []
    });
    ctx.core.setMindmap(installed);
    expect(fs.existsSync(get_default_mindmap_path(tmp))).toBe(false);

    expect(await recall(ctx, '/audit')).toContain('Audits run in five independent lenses.');

    // The log append flips the fingerprint, which invalidates the cached tree.
    expect(appendPatch(ADD, getPatchPath(tmp))).toBe(true);

    const after = await recall(ctx, '/audit');
    expect(after).not.toContain('Mindmap JSON not found');
    expect(after).toContain('Audits run in five independent lenses.');
  });

  it('steers instead of throwing when there is neither a tree nor a default file', async () => {
    // Neither memory file exists and the core is empty. Without the steering the
    // handler would fall through to the loader, which throws on the absent file and
    // surfaces as a failing tool on every call.
    const ctx = fakeCtx(tmp);

    const out = await recall(ctx, '/audit');

    expect(out).toContain('no mindmap right now');
    expect(out).toContain('read_file');
  });

  it('keeps the compiled tree when a stale default file also exists', async () => {
    // A custom-output compile installs plan.json's tree while an OLD mindmap.json is
    // still on disk. Without baseline adoption the installed tree looks stale on the
    // very next call and is swapped back to the default one, so `recall` answers
    // "Node not found" for a path the index the same compile built names.
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    const ctx = fakeCtx(tmp);
    const installed = buildMindmap();
    installed.root.children.push({
      id: '/plan',
      title: 'Plan',
      text: 'PLAN_SENTINEL',
      summary: '',
      level: 1,
      children: [],
      links: []
    });
    ctx.core.setMindmap(installed);

    expect(await recall(ctx, '/plan')).toContain('PLAN_SENTINEL');
  });
});
