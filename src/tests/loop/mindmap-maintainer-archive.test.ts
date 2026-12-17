/**
 * mindmap-maintainer-archive.test.ts — the maintainer as the ARCHIVER runs it.
 *
 * `SegmentArchiver` is where the writer is actually reached from, and until
 * this file existed no test made `getMindmap()` return a tree, so every
 * invariant below was unproven while the suite stayed green:
 *
 *   - maintenance runs strictly AFTER an INSTALLED archive (a refused install
 *     must not touch the memory);
 *   - no mindmap → no fork at all;
 *   - a fork rejection never rejects the archive (the paid-for summary wins);
 *   - a persisted action lands in the jsonl AND on the live tree;
 *   - a broken jsonl path costs the patch, never the archive.
 *
 * Deps are hand-built closures: this is a unit harness for the writer seam, not
 * a Triologue integration test (that one lives in title-anchor-archiving).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../loop/agent-io.js', () => ({
  agentIO: { brief: vi.fn(), verbose: vi.fn(), log: vi.fn(), isNeglectedMode: () => false }
}));
// The summarizer is the paid LLM call: every test that drives run() stubs it
// with a triple of its own. Without the stub run() would call a provider.
vi.mock('../../loop/triologue/compact.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../loop/triologue/compact.js')>();
  return { ...orig, runAutoCompact: vi.fn() };
});

import { agentIO } from '../../loop/agent-io.js';
import { runAutoCompact } from '../../loop/triologue/compact.js';
import { SegmentArchiver, type SegmentArchiveDeps } from '../../loop/triologue/segment-archive.js';
import { save_mindmap, get_default_mindmap_path } from '../../mindmap/load.js';
import { get_node } from '../../mindmap/get-node.js';
import { getPatchPath, readAllPatches } from '../../mindmap/patch-jsonl.js';
import { safeNodeId } from '../../utils/sanitize.js';
import type { Mindmap, MindmapPatchAction, Node } from '../../mindmap/types.js';
import type { Message } from '../../types.js';

// ── Fixtures ───────────────────────────────────────────────────────────────

function buildMindmap(): Mindmap {
  const skill: Node = {
    id: '/skill',
    title: 'Skill',
    text: 'Skills body',
    summary: '',
    level: 1,
    children: [],
    links: [],
    is_mycc: true
  };
  const root: Node = {
    id: '/',
    title: 'Root',
    text: 'root',
    summary: '',
    level: 0,
    children: [skill],
    links: []
  };
  return { dir: '/tmp', source_file: 'MYCC.md', hash: 'H', compiled_at: '', updated_at: '', root };
}

/** A chapter big enough to pass the size gate, plus its installed triple. */
function segment(): Message[] {
  return [
    { role: 'user', content: `[summary] archived chapter\n${'x'.repeat(4000)}` },
    { role: 'assistant', content: 'noted' },
    { role: 'tool', tool_name: 'brief', content: 'OK', tool_call_id: 'b1' }
  ];
}

/** The triple a stubbed summarizer returns; big enough to pass the shrink gate. */
function compactedTriple(): Message[] {
  return [
    { role: 'user', content: '[Conversation compressed. Transcript: t]' },
    { role: 'assistant', content: 'noted' },
    { role: 'tool', tool_name: 'brief', content: 'OK', tool_call_id: 'b1' }
  ];
}

const ADD_ACTION = (): MindmapPatchAction => ({
  action: 'add',
  path: '/',
  title: 'Audit',
  text: 'Audits run in five independent lenses.',
  reason: 'chapter established the audit loop',
  timestamp: new Date().toISOString(),
  mindmap_hash: 'H'
});

interface Harness {
  archiver: SegmentArchiver;
  maintain: ReturnType<typeof vi.fn>;
  workDir: string;
  mindmap: () => Mindmap | null;
  /** Swap the live tree as `/reload` or `/mindmap compile` does mid-fork. */
  setMindmap: (m: Mindmap | null) => void;
  /** How many times the injected project context was rebuilt. */
  rebuilds: () => number;
  /** Make the next (and every) rebuild throw, as a broken populator does. */
  failRebuild: (e: Error) => void;
}

function harness(opts: {
  workDir: string;
  mindmap: Mindmap | null;
  projectContext?: Message[];
  installCompacted?: () => boolean;
  /** '' models a project with no system prompt (the fork head must omit the row). */
  systemPrompt?: string;
}): Harness {
  let live = opts.mindmap;
  let rebuilds = 0;
  let rebuildError: Error | null = null;
  const maintain = vi.fn(async () => ADD_ACTION());
  // A store with a complete title batch AND a tail past it. The tail is what
  // makes the slicing assertions FALSIFIABLE: if the summarizer's full view were
  // built from the unsliced store, the tail rows would appear in it (and be
  // spliced back verbatim, landing twice).
  const store: Message[] = [
    { role: 'user', content: `chapter body ${'y'.repeat(9000)}` },
    { role: 'assistant', content: 'working' },
    { role: 'tool', tool_name: 'mycc_title', content: 'OK', tool_call_id: 't1' },
    { role: 'user', content: 'TAIL_USER' },
    { role: 'assistant', content: 'TAIL_ASSISTANT' }
  ];
  const deps: SegmentArchiveDeps = {
    getRawMessages: () => store,
    getProjectContextMessages: () => opts.projectContext ?? [],
    getSystemMessages: () => (opts.systemPrompt === '' ? [] : [{ role: 'system', content: opts.systemPrompt ?? 'system' }]),
    sliceMessages: (from, to) => store.slice(from, to),
    lastUserQuery: () => 'refactor',
    messageAt: (i) => store[i],
    // The boundary the archive slices to: the last row of the complete batch,
    // NOT the end of the store.
    previousTitleAnchorEnd: () => 2,
    onCompact: () => {},
    enqueueCompaction: (task) => task(),
    compactionEpoch: () => 0,
    installCompacted: opts.installCompacted ?? (() => true),
    getMindmap: () => live,
    getTools: () => [],
    getWorkDir: () => opts.workDir,
    rebuildProjectContext: () => {
      rebuilds += 1;
      if (rebuildError) throw rebuildError;
    },
    maintainMindmap: maintain as never
  };
  return {
    archiver: new SegmentArchiver(deps),
    maintain,
    workDir: opts.workDir,
    mindmap: () => live,
    setMindmap: (m) => {
      live = m;
    },
    rebuilds: () => rebuilds,
    failRebuild: (e) => {
      rebuildError = e;
    }
  };
}

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mindmap-arch-'));
  vi.mocked(agentIO.brief).mockClear();
  vi.mocked(runAutoCompact).mockReset();
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── Tests ──────────────────────────────────────────────────────────────────

describe('SegmentArchiver.run (order invariant)', () => {
  it('never touches the memory when the install is refused', async () => {
    // The archive is the gate: maintenance may only run on a summary that was
    // actually INSTALLED. A refused install leaves the store untouched, so a
    // fork here would fold a chapter the conversation no longer holds.
    vi.mocked(runAutoCompact).mockResolvedValueOnce(compactedTriple());
    const h = harness({ workDir: tmp, mindmap: buildMindmap(), installCompacted: () => false });
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));

    await h.archiver.run(3);

    expect(h.maintain).not.toHaveBeenCalled();
    expect(fs.existsSync(getPatchPath(tmp))).toBe(false);
    expect(vi.mocked(agentIO.brief)).toHaveBeenCalledWith(
      'warn',
      'triologue',
      expect.stringContaining('install refused')
    );
  });

  it('keeps the summarizer on the SEGMENT: the tail and project context never enter it', async () => {
    // The sliced adapter is what stops the tail being re-injected (it is spliced
    // back verbatim, so it would land twice) and stops every project-context
    // block from being folded into the chapter record.
    vi.mocked(runAutoCompact).mockResolvedValueOnce(compactedTriple());
    const h = harness({
      workDir: tmp,
      mindmap: buildMindmap(),
      projectContext: [{ role: 'user', content: 'CTX_BLOCK' }]
    });
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));

    await h.archiver.run(3);

    const deps = vi.mocked(runAutoCompact).mock.calls[0][0];
    const full = deps.getFullMessages();
    const contents = full.map((m) => m.content ?? '');
    expect(contents[0]).toBe('system');
    expect(contents).toContain('CTX_BLOCK');
    // The store is [chapter body, working, mycc_title result, TAIL_USER,
    // TAIL_ASSISTANT] and the boundary is row 2 — the last row of the complete
    // title batch. The assertions below name the two tail rows explicitly: an
    // unsliced full view would carry them into the summarizer (and they are
    // spliced back verbatim, so they would land twice).
    expect(deps.getRawMessages()).toHaveLength(3);
    expect(contents.filter((c) => c === 'working')).toHaveLength(1);
    expect(contents).not.toContain('TAIL_USER');
    expect(contents).not.toContain('TAIL_ASSISTANT');
  });

  it('maintains the memory once the install succeeds', async () => {
    // The positive half of the same invariant: the fork DOES fire on the path
    // above blocks, so that assertion cannot pass by the maintainer never
    // running at all.
    vi.mocked(runAutoCompact).mockResolvedValueOnce(compactedTriple());
    const h = harness({ workDir: tmp, mindmap: buildMindmap() });
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));

    await h.archiver.run(3);
    await vi.waitFor(() => expect(readAllPatches(getPatchPath(tmp))).toHaveLength(1));
    expect(h.maintain).toHaveBeenCalledTimes(1);
  });
});

describe('SegmentArchiver.maintainMemory', () => {
  it('folds ONE chapter at a time: a second call while a fork runs is skipped', async () => {
    // `active` is released as soon as the archive installs, so two chapters can
    // archive close enough together for two forks to overlap — the second would
    // validate against a tree the first had already mutated. Without the gate a
    // leaked release means memory is maintained exactly ONCE per process.
    const h = harness({ workDir: tmp, mindmap: buildMindmap() });
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    let release: (v: MindmapPatchAction | null) => void = () => {};
    h.maintain.mockImplementationOnce(
      () =>
        new Promise<MindmapPatchAction | null>((resolve) => {
          release = resolve;
        })
    );

    const first = h.archiver.maintainMemory(segment(), segment());
    await Promise.resolve();
    await h.archiver.maintainMemory(segment(), segment());
    expect(h.maintain).toHaveBeenCalledTimes(1);
    expect(vi.mocked(agentIO.brief)).toHaveBeenCalledWith(
      'warn',
      'mindmap',
      expect.stringContaining('still being folded in')
    );

    // The gate must RELEASE: the next chapter folds normally.
    release(null);
    await first;
    await h.archiver.maintainMemory(segment(), segment());
    expect(h.maintain).toHaveBeenCalledTimes(2);
  });

  it('emits NO system row when the project has no system prompt', async () => {
    // An empty system row would shift every later row against the main loop's
    // prefix — the fork would then be a different message sequence than the one
    // the provider validated.
    const h = harness({ workDir: tmp, mindmap: buildMindmap(), systemPrompt: '' });
    await h.archiver.maintainMemory(segment(), compactedTriple());

    const head = h.maintain.mock.calls[0][0] as Message[];
    expect(head.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
  });

  it('keeps the injected index in step with a patch that adds a top-level node', async () => {
    // `buildMindmapIndexMessages` lists the top-level children, so an `add`
    // under root is invisible until the index is rebuilt: written, applied and
    // resolvable, yet never named in the project context.
    const mindmap = buildMindmap();
    const h = harness({ workDir: tmp, mindmap });
    save_mindmap(mindmap, get_default_mindmap_path(tmp));
    await h.archiver.maintainMemory(segment(), segment());

    expect(get_node(h.mindmap()!, '/audit')).toBeTruthy();
    expect(h.rebuilds()).toBe(1);
  });

  it('does nothing when the project has no mindmap — and says so exactly once', async () => {
    const h = harness({ workDir: tmp, mindmap: null });
    await h.archiver.maintainMemory(segment(), segment());
    await h.archiver.maintainMemory(segment(), segment());

    expect(h.maintain).not.toHaveBeenCalled();
    expect(fs.existsSync(getPatchPath(tmp))).toBe(false);
    // ONCE per archiver: the line exists so "memory never updates" is diagnosable
    // from the log, and a per-chapter repeat would flood it instead.
    const inert = vi
      .mocked(agentIO.brief)
      .mock.calls.filter((c) => String(c[2]).includes('memory maintenance is inert'));
    expect(inert).toHaveLength(1);
  });

  it('hands the fork a SELF-CONTAINED prefix: system + project context + the triple', async () => {
    const h = harness({
      workDir: tmp,
      mindmap: buildMindmap(),
      projectContext: [
        { role: 'user', content: 'CTX_USER' },
        { role: 'assistant', content: 'CTX_ACK' }
      ]
    });
    const triple = segment();
    await h.archiver.maintainMemory(segment(), triple);

    const head = h.maintain.mock.calls[0][0] as Message[];
    expect(head[0]).toMatchObject({ role: 'system', content: 'system' });
    // The project context sits BETWEEN the system row and the triple — dropping
    // it, or appending it after the triple, changes this exact sequence.
    expect(head.slice(1).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'tool']);
    expect(head[1]).toMatchObject({ content: 'CTX_USER' });
    expect(head[2]).toMatchObject({ content: 'CTX_ACK' });
    expect(head[head.length - 1]).toMatchObject({ role: 'tool' });
  });

  it('passes the chapter label and its summary as the fork arguments', async () => {
    const h = harness({ workDir: tmp, mindmap: buildMindmap() });
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    const raw = segment();
    const triple = compactedTriple();
    await h.archiver.maintainMemory(raw, triple);

    const [, tools, label, evidence, mindmap, , warn] = h.maintain.mock.calls[0];
    expect(tools).toEqual([]);
    // firstUserLine skips the summary head and reports the REAL opening line.
    expect(label).toBe('[summary] archived chapter');
    // The chapter's OWN DELTA is the primary block and the cumulative summary is
    // BACKGROUND: the ORDER is the invariant, so assert the index order, not just
    // presence — reverting to "cumulative summary first" is the documented bug.
    const deltaAt = evidence.indexOf('### What this chapter did');
    const backgroundAt = evidence.indexOf('### Session summary so far');
    expect(deltaAt).toBeGreaterThanOrEqual(0);
    expect(deltaAt).toBeLessThan(backgroundAt);
    expect(evidence).toContain('noted');
    // The assembled evidence must fit the consumer's cap. `clipMiddle` charges an
    // ellipsis per clipped block, and an uncharged ellipsis made this 6002 — but
    // the fixture above is far below the bound, so the cap is proven separately
    // by the worst-case test below.
    expect(evidence.length).toBeLessThanOrEqual(6000);
    expect(mindmap).toBe(h.mindmap());
    expect(typeof warn).toBe('function');
  });

  it('fits the evidence cap with BOTH blocks oversized, and sends the delta without the inherited summary head', async () => {
    // The only assertion that can catch an off-by-one in the budget: with BOTH
    // blocks clipped the assembled length lands one character BELOW the cap, so
    // uncharging either ellipsis pushes it over and fails. The fixture is built to
    // clip the delta as well as the background — a delta that merely fits would
    // leave thousands of characters of headroom and the bound could never fail.
    const h = harness({ workDir: tmp, mindmap: buildMindmap() });
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    const bigSegment: Message[] = [
      { role: 'user', content: `[Conversation compressed. Transcript: t] ${'s'.repeat(4000)}` },
      { role: 'assistant', content: 'noted' },
      { role: 'tool', tool_name: 'brief', content: 'OK', tool_call_id: 'b1' },
      { role: 'user', content: 'CHAPTER_OPENING real work begins' },
      // Eight prose rows of 2000 characters: the delta block reaches ~12k chars
      // after the per-row 700-char slice, well past its ~2930-char share.
      ...Array.from({ length: 8 }, (_, i) => ({
        role: 'assistant' as const,
        content: `row${i}:${'d'.repeat(2000)}`
      }))
    ];
    const bigCompacted: Message[] = [
      { role: 'user', content: `[Conversation compressed. Transcript: t] ${'c'.repeat(20000)}` },
      { role: 'assistant', content: 'noted' },
      { role: 'tool', tool_name: 'brief', content: 'OK', tool_call_id: 'b1' }
    ];
    await h.archiver.maintainMemory(bigSegment, bigCompacted);

    const evidence = h.maintain.mock.calls[0][3] as string;
    // The cap, and the evidence that this fixture actually sits ON it: a delta or
    // background left unclipped would leave thousands of chars of headroom here.
    expect(evidence.length).toBeLessThanOrEqual(6000);
    expect(evidence.length).toBeGreaterThan(5990);
    const deltaBlock = evidence.slice(
      evidence.indexOf('### What this chapter did'),
      evidence.indexOf('### Session summary so far')
    );
    const backgroundBlock = evidence.slice(evidence.indexOf('### Session summary so far'));
    // One "…" per block, i.e. BOTH blocks were clipped — the premise of the bound.
    expect(deltaBlock).toContain('…');
    expect(backgroundBlock).toContain('…');
    expect(deltaBlock).toContain('CHAPTER_OPENING');
    // The inherited summary head never reaches the delta: the segment's own first
    // row starts with the summary prefix and is skipped by prefix.
    expect(deltaBlock).not.toContain('[Conversation compressed.');
    // Tool rows are dropped from the delta: raw file/command output must not
    // reach the maintainer prompt above its own rules.
    expect(deltaBlock).not.toContain('tool:');
  });

  it('persists the action to the jsonl AND applies it to the live tree', async () => {
    const mindmap = buildMindmap();
    const h = harness({ workDir: tmp, mindmap });
    save_mindmap(mindmap, get_default_mindmap_path(tmp));
    await h.archiver.maintainMemory(segment(), segment());

    const patches = readAllPatches(getPatchPath(tmp));
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ action: 'add', title: 'Audit' });
    // Live tree: the session reads the patch without waiting for a restart.
    expect(get_node(h.mindmap()!, '/audit')).toBeTruthy();
    expect(vi.mocked(agentIO.brief)).toHaveBeenCalledWith('info', 'mindmap', expect.stringContaining('add /'));
  });

  it('stays inert when the model answers nothing (patch === null)', async () => {
    const mindmap = buildMindmap();
    const h = harness({ workDir: tmp, mindmap });
    save_mindmap(mindmap, get_default_mindmap_path(tmp));
    h.maintain.mockResolvedValueOnce(null);
    await h.archiver.maintainMemory(segment(), segment());

    expect(readAllPatches(getPatchPath(tmp))).toHaveLength(0);
    expect(get_node(mindmap, '/audit')).toBeFalsy();
  });

  it('swallows a fork rejection — the installed archive is the one that counts', async () => {
    const h = harness({ workDir: tmp, mindmap: buildMindmap() });
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    h.maintain.mockRejectedValueOnce(new Error('provider exploded'));

    await expect(h.archiver.maintainMemory(segment(), segment())).resolves.toBeUndefined();
    expect(vi.mocked(agentIO.brief)).toHaveBeenCalledWith('warn', 'mindmap', expect.stringContaining('maintainer failed'));
    expect(readAllPatches(getPatchPath(tmp))).toHaveLength(0);
  });

  it('loses the patch, not the archive, when the jsonl cannot be written', async () => {
    // The log path must be writable-adjacent but impossible: `.mycc/mindmap-patch.jsonl`
    // is a DIRECTORY, so appendFileSync raises EISDIR INSIDE appendPatch — the
    // branch this test names. A missing mindmap.json would throw earlier, in
    // load_mindmap, and prove nothing about the append.
    const mindmap = buildMindmap();
    save_mindmap(mindmap, get_default_mindmap_path(tmp));
    fs.mkdirSync(getPatchPath(tmp));
    const h = harness({ workDir: tmp, mindmap });

    await expect(h.archiver.maintainMemory(segment(), segment())).resolves.toBeUndefined();
    expect(vi.mocked(agentIO.brief)).toHaveBeenCalledWith('warn', 'mindmap', expect.stringContaining('not persisted'));
  });

  it('drops a patch when the live tree was swapped during the fork', async () => {
    const mindmap = buildMindmap();
    const reloaded = buildMindmap();
    save_mindmap(mindmap, get_default_mindmap_path(tmp));
    const h = harness({ workDir: tmp, mindmap });
    // A `/reload` lands while the fork is still running: the patch was
    // validated against, and stamped with, the tree that is now orphaned.
    h.maintain.mockImplementationOnce(async () => {
      h.setMindmap(reloaded);
      return ADD_ACTION();
    });

    await h.archiver.maintainMemory(segment(), segment());

    expect(readAllPatches(getPatchPath(tmp))).toHaveLength(0);
    expect(get_node(reloaded, '/audit')).toBeFalsy();
    expect(vi.mocked(agentIO.brief)).toHaveBeenCalledWith(
      'warn',
      'mindmap',
      expect.stringContaining('reloaded during the fork')
    );
  });

  it('drops a patch whose stamped hash no longer matches the compiled memory on disk', async () => {
    // Another process recompiled: `mindmap.json` on disk carries a different hash
    // than the tree the fork validated against, so this line would be skipped at
    // the next startup's hash gate — the loss must be reported at append time.
    const captured = buildMindmap();
    const h = harness({ workDir: tmp, mindmap: captured });
    save_mindmap({ ...buildMindmap(), hash: 'NEW' }, get_default_mindmap_path(tmp));

    await h.archiver.maintainMemory(segment(), segment());

    expect(readAllPatches(getPatchPath(tmp))).toHaveLength(0);
    expect(vi.mocked(agentIO.brief)).toHaveBeenCalledWith(
      'warn',
      'mindmap',
      expect.stringContaining('changed on disk')
    );
  });

  it('drops an add whose sibling already exists — compared by TITLE, not by id', async () => {
    // get_node resolves a child by safeNodeId(title), so a node whose id drifted
    // from its title would slip past an id comparison and be pushed a SECOND
    // time: two children rendering the same recall path.
    const mindmap = buildMindmap();
    mindmap.root.children.push({
      id: '/drifted-id',
      title: 'Audit',
      text: 'already here',
      summary: '',
      level: 1,
      children: [],
      links: [],
      is_mycc: true
    });
    const h = harness({ workDir: tmp, mindmap });
    save_mindmap(mindmap, get_default_mindmap_path(tmp));

    await h.archiver.maintainMemory(segment(), segment());

    expect(readAllPatches(getPatchPath(tmp))).toHaveLength(0);
    // Assert on the PARENT, never on get_node('/audit'): that path resolves the
    // DRIFTED child (findChild matches by safeNodeId(title)), whose own children
    // are empty whether or not a second node was pushed. Counting Audit-titled
    // children of the root is the only assertion a wrong push can fail.
    const auditChildren = h.mindmap()!.root.children.filter((c) => safeNodeId(c.title) === safeNodeId('Audit'));
    expect(auditChildren).toHaveLength(1);
    expect(vi.mocked(agentIO.brief)).toHaveBeenCalledWith(
      'warn',
      'mindmap',
      expect.stringContaining('already exists under')
    );
  });

  it('keeps the patch when rebuilding the injected index fails, and says so', async () => {
    const mindmap = buildMindmap();
    const h = harness({ workDir: tmp, mindmap });
    save_mindmap(mindmap, get_default_mindmap_path(tmp));
    h.failRebuild(new Error('populator exploded'));

    await h.archiver.maintainMemory(segment(), segment());

    // The line is on disk and the tree is updated — the index rebuild is a
    // visibility problem, never a persistence one.
    expect(readAllPatches(getPatchPath(tmp))).toHaveLength(1);
    expect(get_node(h.mindmap()!, '/audit')).toBeTruthy();
    expect(vi.mocked(agentIO.brief)).toHaveBeenCalledWith(
      'warn',
      'mindmap',
      expect.stringContaining('not rebuilt')
    );
  });

  it('aborts a hung fork at the maintainer watchdog and never keeps the process alive', async () => {
    // The fork runs outside the compaction chain, so the archive watchdog cannot
    // reach it: without its own cap a hung provider call would pin a background
    // task for the life of the process. The timer must also be UNREF'd, or a
    // shutdown waits out the full cap.
    vi.useFakeTimers();
    try {
      const h = harness({ workDir: tmp, mindmap: buildMindmap() });
      save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
      let seen: AbortSignal | undefined;
      let release: (v: MindmapPatchAction | null) => void = () => {};
      h.maintain.mockImplementationOnce((...args: unknown[]) => {
        seen = args[5] as AbortSignal;
        return new Promise((resolve) => {
          release = resolve;
        });
      });

      const done = h.archiver.maintainMemory(segment(), segment());
      // Let the fork start and the timer be armed.
      await Promise.resolve();
      expect(seen?.aborted).toBe(false);
      vi.advanceTimersByTime(90_000);
      expect(seen?.aborted).toBe(true);
      release(null);
      await done;
      expect(readAllPatches(getPatchPath(tmp))).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
