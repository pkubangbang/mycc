/**
 * mindmap-maintainer-run.test.ts — the ASYNC half of the subconscious maintainer.
 *
 * mindmap-maintainer.test.ts binds the pure functions (outline, parse gates,
 * prompt). This file binds `generatePatchAction`, the only place where a
 * provider failure can silently disable memory maintenance, and pins the four
 * failure semantics the module's contract promises:
 *
 *   abort        → null, NO warn (a shutdown is not a defect);
 *   rejection    → null + one warn naming the fork;
 *   invalid      → retry with the parse error fed back;
 *   exhausted    → null + one warn naming the attempt count.
 *
 * A regression in any of them keeps the rest of the suite green — nothing else
 * in src/tests constructs this function — so each case asserts the warn CALL
 * COUNT, not merely that a warn happened.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const forkChatMock = vi.fn();
vi.mock('../../engine/chat-provider.js', () => ({
  forkChat: (...args: unknown[]) => forkChatMock(...args),
  retryChat: vi.fn(),
  MODEL: 'test-model'
}));

import { generatePatchAction } from '../../loop/mindmap-maintainer.js';
import { safeNodeId } from '../../utils/sanitize.js';
import type { Mindmap, Node } from '../../mindmap/types.js';

// ── Fixtures ───────────────────────────────────────────────────────────────

function node(title: string, parentPath: string, level: number, children: Node[] = []): Node {
  return {
    id: `${parentPath === '/' ? '' : parentPath}/${safeNodeId(title)}`,
    title,
    text: `${title} body`,
    summary: '',
    level,
    children,
    links: [],
    is_mycc: true
  };
}

function makeMindmap(hash = 'h1'): Mindmap {
  const skill = node('Skill', '/', 1, [node('Skill Loading', '/skill', 2)]);
  const root: Node = {
    id: '/',
    title: 'Root',
    text: 'root',
    summary: '',
    level: 0,
    children: [skill, node('Decision', '/', 1)],
    links: []
  };
  return { dir: '/tmp', source_file: 'MYCC.md', hash, compiled_at: '', updated_at: '', root };
}

const VALID_UPDATE = JSON.stringify({
  action: 'update',
  path: '/skill/skill-loading',
  text: 'Skills hot-reload on save.',
  reason: 'verified in the chapter'
});

function run(
  answers: Array<string | Error>,
  opts: { signal?: AbortSignal } = {}
): { promise: Promise<unknown>; warn: ReturnType<typeof vi.fn> } {
  forkChatMock.mockReset();
  for (const answer of answers) {
    if (answer instanceof Error) forkChatMock.mockRejectedValueOnce(answer);
    else forkChatMock.mockResolvedValueOnce(answer);
  }
  const warn = vi.fn();
  const promise = generatePatchAction([], [], 'label', 'evidence', makeMindmap(), opts.signal, warn);
  return { promise, warn };
}

describe('generatePatchAction (writer half)', () => {
  beforeEach(() => forkChatMock.mockReset());

  it('returns the validated patch when the model answers once', async () => {
    const { promise, warn } = run([VALID_UPDATE]);
    const patch = await promise;
    expect(patch).toMatchObject({ action: 'update', path: '/skill/skill-loading', mindmap_hash: 'h1' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('maps an aborted fork to a silent null (shutdown is not a defect)', async () => {
    const controller = new AbortController();
    // A bare abort() carries NO reason: that is a shutdown (Ctrl-C, process
    // teardown), and a shutdown is not a defect.
    controller.abort();
    const { promise, warn } = run([new Error('aborted')], { signal: controller.signal });
    await expect(promise).resolves.toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('REPORTS a watchdog abort, which stamps its reason', async () => {
    // The maintainer's own cap aborts the same signal. Treating that as a
    // shutdown would stop memory maintenance for the whole session on a merely
    // slow provider, with zero log lines — the exact silent failure this
    // feature must not have.
    const reason = Object.assign(new Error('maintainer watchdog: 90000ms'), { maintainerTimeout: true });
    const controller = new AbortController();
    controller.abort(reason);
    const { promise, warn } = run([new Error('aborted')], { signal: controller.signal });
    await expect(promise).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('maintainer watchdog: 90000ms');
    expect(warn.mock.calls[0][0]).toContain('memory unchanged');
  });

  it('maps a fork rejection to null plus ONE warn naming the fork', async () => {
    const { promise, warn } = run([new Error('socket hang up')]);
    await expect(promise).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('mindmap maintainer fork failed');
    expect(warn.mock.calls[0][0]).toContain('socket hang up');
    expect(forkChatMock).toHaveBeenCalledTimes(1); // no retry on a transport failure
  });

  it('retries an invalid answer with the parse error fed back', async () => {
    const { promise, warn } = run(['not json at all', VALID_UPDATE]);
    const patch = await promise;
    expect(patch).toMatchObject({ action: 'update' });
    expect(forkChatMock).toHaveBeenCalledTimes(2);
    const retryPrompt = forkChatMock.mock.calls[1][2] as string;
    expect(retryPrompt).toContain('Your previous response was rejected');
    expect(retryPrompt).toContain('not valid JSON');
    expect(warn).not.toHaveBeenCalled();
  });

  it('gives up after the retry budget with ONE warn naming the attempt count', async () => {
    const { promise, warn } = run(['garbage', 'still garbage', 'more garbage']);
    await expect(promise).resolves.toBeNull();
    expect(forkChatMock).toHaveBeenCalledTimes(3); // PATCH_MAX_RETRIES + 1
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('after 3 attempts');
  });

  it('retries an EMPTY answer instead of treating it as a deliberate "none"', async () => {
    const { promise, warn } = run(['', VALID_UPDATE]);
    const patch = await promise;
    expect(patch).toMatchObject({ action: 'update' });
    expect(forkChatMock).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers "none" (any prose after it) without a retry', async () => {
    const { promise, warn } = run(['none — nothing new this chapter']);
    await expect(promise).resolves.toBeNull();
    expect(forkChatMock).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('clips oversized evidence before it reaches the prompt', async () => {
    forkChatMock.mockReset();
    forkChatMock.mockResolvedValue('none');
    const warn = vi.fn();
    const tail = 'SENTINEL_END_OF_EVIDENCE';
    // Every character is distinct from the template's own text, so the clip is
    // measured on the evidence alone — buildPatchPrompt legitimately contains
    // an ellipsis ("we might later…"), which would make `toContain('…')` pass
    // no matter what the clipper did.
    const evidence = `${'Q'.repeat(7000)}${tail}`;
    await generatePatchAction([], [], 'label', evidence, makeMindmap(), undefined, warn);
    const prompt = forkChatMock.mock.calls[0][2] as string;
    expect(prompt).not.toContain(tail);
    const run = prompt.match(/Q+/)?.[0].length ?? 0;
    expect(run).toBeGreaterThan(0);
    expect(run).toBeLessThan(7000);
    // The clipper marks the cut so the model knows the text continues.
    expect(prompt).toContain(`${'Q'.repeat(run)}…`);
  });

  it('runs the fork with toolChoice "none" and passes label + evidence through', async () => {
    forkChatMock.mockReset();
    forkChatMock.mockResolvedValue('none');
    const warn = vi.fn();
    await generatePatchAction([], [], 'Chapter label here', 'EVIDENCE_SENTINEL', makeMindmap(), undefined, warn);
    const call = forkChatMock.mock.calls[0];
    // args: (messages, tools, prompt, signal?, toolChoice?) — a fork that omits
    // 'none' may answer with a tool call the maintainer cannot parse, and it
    // also leaves the cached prefix unconstrained.
    expect(call[4]).toBe('none');
    const prompt = call[2] as string;
    expect(prompt).toContain('Chapter label here');
    expect(prompt).toContain('EVIDENCE_SENTINEL');
  });

  it('hands the fork the REAL outline, so the model can see what the memory already holds', async () => {
    forkChatMock.mockReset();
    forkChatMock.mockResolvedValue('none');
    await generatePatchAction([], [], 'label', 'evidence', makeMindmap(), undefined, vi.fn());
    const prompt = forkChatMock.mock.calls[0][2] as string;
    // Without this the outline could be dropped from the prompt and every UPDATE
    // would target a path the model cannot see while every ADD duplicates a heading.
    expect(prompt).toContain('[M] /skill — Skill');
    expect(prompt).toContain('/skill/skill-loading');
  });

  it('states the one-node rule in the contract it sends', async () => {
    forkChatMock.mockReset();
    forkChatMock.mockResolvedValue('none');
    await generatePatchAction([], [], 'label', 'evidence', makeMindmap(), undefined, vi.fn());
    expect(forkChatMock.mock.calls[0][2] as string).toContain('Never change more than one node');
  });
});
