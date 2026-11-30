/**
 * Empty-answer resolution on the `question-answer` frame.
 *
 * A `notice` ask (DOSQ edit-then-OK) and any ask whose onEnter is '' have the
 * EMPTY string as their correct answer. The frame used to reject '' outright
 * (`msg.answer !== ''`), which made those asks permanently unanswerable while a
 * browser was attached — the agent hung with a visible-but-dead card.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { WebSocket } from 'ws';
import { handleWsMessage, type HubHandler } from '../../serve/serve-ws-handler.js';
import { getQuestionCenter, resetQuestionCenter } from '../../loop/question-center.js';

function makeHub(): HubHandler {
  return {
    submitInput: vi.fn(),
    submitCardResponse: vi.fn(),
    pushSteer: vi.fn(),
    pushFileUpload: vi.fn(),
    resolveSteering: vi.fn(),
    gracefulShutdown: vi.fn(async () => undefined),
    restartServe: vi.fn(async () => undefined),
    broadcast: vi.fn(),
    broadcastExcept: vi.fn(),
    getAutoCommitBranches: () => null,
    journalUserSubmission: vi.fn()
  } as unknown as HubHandler;
}

describe('question-answer frame', () => {
  beforeEach(() => {
    resetQuestionCenter();
  });

  it('resolves a notice ask with the empty answer', async () => {
    const center = getQuestionCenter();
    const { promise } = center.registerAsk({
      asker: 'lead',
      query: 'Edit the DOSQ file if needed, save and close, then click OK to continue',
      options: { onEsc: '', onEnter: '' },
      kind: 'notice',
      choices: [{ label: 'OK', value: '', isDefault: true }],
      allowEmpty: true
    });

    handleWsMessage(makeHub(), {} as WebSocket, JSON.stringify({ type: 'question-answer', id: 1, answer: '' }));

    await expect(promise).resolves.toBe('');
    expect(center.peekAsks()).toHaveLength(0);
  });

  it('resolves a plain choice ask with a non-empty answer', async () => {
    const center = getQuestionCenter();
    const { promise } = center.registerAsk({
      asker: 'lead',
      query: 'Proceed? [y/N]',
      options: { onEsc: 'n' },
      kind: 'choice',
      choices: [
        { label: 'Yes', value: 'y' },
        { label: 'No', value: 'n', isDefault: true }
      ]
    });

    handleWsMessage(makeHub(), {} as WebSocket, JSON.stringify({ type: 'question-answer', id: 1, answer: 'y' }));

    await expect(promise).resolves.toBe('y');
  });

  it('a stale id is an idempotent no-op (no throw, queue untouched)', () => {
    const center = getQuestionCenter();
    center.registerAsk({ asker: 'lead', query: 'Q?', options: { onEsc: 'n' } });

    expect(() =>
      handleWsMessage(makeHub(), {} as WebSocket, JSON.stringify({ type: 'question-answer', id: 999, answer: 'x' }))
    ).not.toThrow();
    expect(center.peekAsks()).toHaveLength(1);
  });
});
