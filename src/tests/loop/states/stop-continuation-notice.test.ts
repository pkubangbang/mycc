/**
 * stop-continuation-notice.test.ts — the notice a `#requestContinuation` ALLOW
 * must leave behind.
 *
 * The gate (`checkPreventStop`) reports `continued` when a declared
 * continuation is judged legitimate; STOP is where that becomes visible to the
 * model. Without it the only signal is silence, and the model reads silence as
 * consent: it declared "not finished", nobody pushed back, so the user must
 * have waved it through. Nobody did — an evaluator judged the ending.
 *
 * The assertions are about the CONTRACT, not the prose: one SYSTEM note on the
 * `preventstop` topic (the same topic the hold note uses, so the newer statement
 * retires the older), written BEFORE the turn is presented, and never on a turn
 * that was held or that declared nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const forkChatMock = vi.fn();
vi.mock('../../../engine/chat-provider.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../engine/chat-provider.js')>();
  return { ...orig, forkChat: (...args: unknown[]) => forkChatMock(...args) };
});

vi.mock('../../../context/shared/loader.js', () => ({
  loader: { getToolsForScope: vi.fn(() => []) }
}));

const startSpinnerMock = vi.fn();
const stopSpinnerMock = vi.fn();
vi.mock('../../../engine/chat-helpers.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../engine/chat-helpers.js')>();
  return {
    ...orig,
    startSpinner: (...args: unknown[]) => startSpinnerMock(...args),
    stopSpinner: (...args: unknown[]) => stopSpinnerMock(...args)
  };
});

vi.mock('../../../loop/triologue.js', async () => (await import('./stop-test-helpers.js')).triologueStubModule());

import { handleStop } from '../../../loop/states/stop.js';
import { autoState } from '../../../loop/auto-state.js';
import { Triologue } from '../../../loop/triologue.js';
import { createTurnVars, createChatData, createMockMachineEnv } from '../esc-test-helpers.js';

/** The declaration that opens the gate in INTERACTIVE mode. */
const DECLARED = 'Still working on it. #requestContinuation';

describe('handleStop — `[CONTINUATION ALLOWED]` notice', () => {
  let triologue: Triologue;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.MYCC_VERIFIED_ENDING = 'true'; // the zero-guard check is live
    autoState.setAuto(false); // INTERACTIVE: only the declaration arms it
    triologue = new Triologue();
    forkChatMock.mockReset();
  });

  afterEach(() => {
    autoState.setAuto(false);
    process.env.MYCC_VERIFIED_ENDING = 'false';
  });

  const envFor = () => createMockMachineEnv({ triologue });
  const chatWith = (content: string) => createChatData({ assistantContent: content });

  it('writes ONE SYSTEM note on the preventstop topic when the allow is verified complete', async () => {
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([{ id: 0, hash: '', held: false, ending: 'complete', completeness: { verdict: 'verified' } }])
    );

    const result = await handleStop(envFor(), createTurnVars(), chatWith(DECLARED));

    expect(result).toBe('prompt'); // the allow ENDS the turn
    const notes = vi.mocked(triologue.note).mock.calls.filter((c) => c[3] === 'preventstop');
    expect(notes).toHaveLength(1);
    expect(notes[0][0]).toBe('SYSTEM');
    // The model's vocabulary only: a SYSTEM statement plus the two facts that
    // matter (what was accepted, and that it is not consent).
    expect(notes[0][1]).toMatch(/^\[SYSTEM\] Your `#requestContinuation` ending was accepted/);
    expect(notes[0][1]).toMatch(/not user consent/);
    expect(notes[0][1]).not.toMatch(/guard|evaluator/i);
    // It supersedes any previous statement about this STOP.
    expect(triologue.blankNotesByTopic).toHaveBeenCalledWith('preventstop', 0);
  });

  it('names the CONVERSATIONAL allow in the note', async () => {
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([{ id: 0, hash: '', held: false, ending: 'complete', requestKind: 'conversational' }])
    );

    await handleStop(envFor(), createTurnVars(), chatWith(DECLARED));

    const note = vi.mocked(triologue.note).mock.calls.find((c) => c[3] === 'preventstop');
    expect(note?.[1]).toContain('answered it');
  });

  it('writes NO note when nothing was declared (the ordinary turn end stays silent)', async () => {
    await handleStop(envFor(), createTurnVars(), chatWith('All done, everything passes.'));

    expect(forkChatMock).not.toHaveBeenCalled();
    expect(vi.mocked(triologue.note).mock.calls.filter((c) => c[3] === 'preventstop')).toHaveLength(0);
  });

  it('writes NO allow note when the ending is HELD — the hold note is the only statement', async () => {
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([{ id: 0, hash: '', held: true, ending: 'partial', reason: 'still to do: X' }])
    );

    const result = await handleStop(envFor(), createTurnVars(), chatWith(DECLARED));

    expect(result).toBe('collect'); // held: the turn continues
    const notes = vi.mocked(triologue.note).mock.calls.filter((c) => c[3] === 'preventstop');
    expect(notes).toHaveLength(1);
    expect(notes[0][1]).toContain('[PARTIAL RESULT]');
    expect(notes[0][1]).not.toContain('[CONTINUATION ALLOWED]');
  });
});
