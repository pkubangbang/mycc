/**
 * external-path-access.test.ts - the permission DECISION TABLE
 *
 * `Core.requestExternalPathAccess` is the gate every tool passes through before
 * it may touch a path outside the workspace. Its failure direction is
 * "ALLOW", which is why its branches are asserted here end to end rather than
 * only through the pure codec helpers: a codec test stays green while the
 * decision that reads the decoded value is inverted.
 *
 * The ask itself is stubbed (`agentIO.ask` resolves with a canned answer), so
 * each case states plainly: for THIS answer, is the caller allowed in?
 *
 * Answers arrive in two shapes, and both are covered:
 *   - the card's encoded document (path-scope-ask.ts), which names the exact
 *     scope the user clicked / typed;
 *   - the terminal shorthand `y` / `yy` / `n`, or a bare typed path.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Core } from '../../context/parent/core.js';
import { setWebUiUp } from '../../loop/loop-events.js';
import { ASK_CARD_ABANDONED_ANSWER } from '../../loop/agent-io.js';
import { encodePathScopeAnswer } from '../../loop/path-scope-ask.js';

// One mock surface for the whole file: `ask` is the user, and it is the only
// interaction these tests need.
const askMock = vi.fn();

vi.mock('../../loop/agent-io.js', async () => {
  const actual = await vi.importActual<typeof import('../../loop/agent-io.js')>('../../loop/agent-io.js');
  return {
    ...actual,
    agentIO: {
      log: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      verbose: vi.fn(),
      brief: vi.fn(),
      ask: (...args: unknown[]) => askMock(...args)
    }
  };
});

vi.mock('../../engine/ollama.js', () => ({
  ollama: { webSearch: vi.fn(), webFetch: vi.fn(), chat: vi.fn() },
  MODEL: 'test-model',
  retryChat: vi.fn(),
  retryMultipleChoice: vi.fn(),
  webSearch: vi.fn().mockResolvedValue([]),
  webFetch: vi.fn(),
  imgDescribe: vi.fn(),
  structuredChat: vi.fn(),
  healthCheck: vi.fn()
}));

/**
 * The tool's target: a file outside the workspace. The fixture is built with
 * the RUNNING platform's separator — `path.join('D:', 'dev')` is `D:/dev` on
 * POSIX, so the request and the "covering" answer would no longer share a
 * prefix and the containment check would (correctly) refuse.
 */
const EXTERNAL_ROOT = path.resolve(path.parse(os.tmpdir()).root, 'dev-external');
const REQUESTED = path.join(EXTERNAL_ROOT, 'mycc-test', '.mycc', '.env');
const REQUESTED_DIR = path.join(EXTERNAL_ROOT, 'mycc-test', '.mycc');

describe('requestExternalPathAccess — decision table', () => {
  let tmpDir: string;
  let core: Core;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'external-path-'));
    core = new Core(tmpDir);
    setWebUiUp(true);
    askMock.mockReset();
  });

  afterEach(() => {
    setWebUiUp(false);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function answerWith(value: string, requested = REQUESTED) {
    askMock.mockResolvedValueOnce(value);
    return core.requestExternalPathAccess('read_file', requested);
  }

  it('y allows the file only', async () => {
    const result = await answerWith('y');
    expect(result.approved).toBe(true);
    expect(result.resolvedPath).toBe(REQUESTED);
  });

  it('yy allows the file’s folder and everything under it', async () => {
    const result = await answerWith('yy');
    expect(result.approved).toBe(true);
  });

  it('n denies', async () => {
    const result = await answerWith('n');
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('Access denied by user');
  });

  it('an empty answer denies (no answer is not consent)', async () => {
    const result = await answerWith('');
    expect(result.approved).toBe(false);
  });

  it('an abandoned card denies — the sentence must never read as consent', async () => {
    const result = await answerWith(ASK_CARD_ABANDONED_ANSWER);
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('Access denied by user');
  });

  it('a typed path that COVERS the request allows', async () => {
    const result = await answerWith(REQUESTED_DIR);
    expect(result.approved).toBe(true);
    expect(result.resolvedPath).toBe(REQUESTED);
  });

  it('a typed path that does NOT cover the request denies and names it', async () => {
    const other = path.join(EXTERNAL_ROOT, 'other');
    const result = await answerWith(other);
    expect(result.approved).toBe(false);
    expect(result.reason).toContain('only');
    expect(result.reason).toContain(other);
  });

  it('a SIBLING prefix denies — "mycc-testX" does not contain "mycc-test/"', async () => {
    const sibling = path.join(EXTERNAL_ROOT, 'mycc-testX');
    const result = await answerWith(sibling);
    expect(result.approved).toBe(false);
  });

  it('the encoded file answer equals the y shorthand', async () => {
    const result = await answerWith(encodePathScopeAnswer({ scope: 'file' }));
    expect(result.approved).toBe(true);
  });

  it('the encoded custom answer equals the bare typed path', async () => {
    const result = await answerWith(encodePathScopeAnswer({ scope: 'custom', path: REQUESTED_DIR }));
    expect(result.approved).toBe(true);
  });

  it('the encoded custom answer that misses the request denies', async () => {
    const result = await answerWith(encodePathScopeAnswer({ scope: 'custom', path: path.join(EXTERNAL_ROOT, 'other') }));
    expect(result.approved).toBe(false);
  });

  it('a chip answer grants the PREFIX it names, not the file’s own folder', async () => {
    // Clicking the `mycc-test\` chip promises that subtree; the ask must honour
    // it rather than falling back to `REQUESTED_DIR`'s parent.
    const chipPath = path.join(EXTERNAL_ROOT, 'mycc-test');
    const result = await answerWith(encodePathScopeAnswer({ scope: 'folder_recursive', path: chipPath }));
    expect(result.approved).toBe(true);

    // A sibling under the chip's prefix is now covered too — the same call must
    // not ask again for a second file inside that subtree.
    askMock.mockResolvedValueOnce('n');
    const second = await core.requestExternalPathAccess('read_file', path.join(chipPath, 'nested', 'x.txt'));
    expect(second.approved).toBe(true);
    expect(askMock).toHaveBeenCalledTimes(1);
  });

  it('a granted file is not asked about twice', async () => {
    const first = await answerWith('y');
    expect(first.approved).toBe(true);
    const second = await core.requestExternalPathAccess('read_file', REQUESTED);
    expect(second.approved).toBe(true);
    expect(askMock).toHaveBeenCalledTimes(1);
  });
});
