/**
 * `question-answer` frame — teammate questions only.
 *
 * The dock answers QUEUED TEAMMATE QUESTIONS; a lead-side ask is never in the
 * queue (docs/question-dock-prototype.md §3.4), so an `answer` carrying an
 * empty string is a legitimate question answer (a free-text question whose
 * correct answer is blank) and must reach the center — the frame must never
 * gate on non-empty text.
 *
 * Lead-side asks answer through `card-response` instead (see
 * serve-ws-handler.ts), so this frame must NOT try to settle them.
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

  it('answers a queued question with the empty string', () => {
    const center = getQuestionCenter();
    const responder = vi.fn();
    center.setResponder(responder);
    const q = center.enqueue({ sender: 'tm1', reqId: 5, query: 'Which branch?' });

    handleWsMessage(makeHub(), {} as WebSocket, JSON.stringify({ type: 'question-answer', id: q.id, answer: '' }));

    expect(responder).toHaveBeenCalledWith(q.id, 'tm1', 5, '');
    expect(center.count()).toBe(0);
  });

  it('answers a queued question with a non-empty answer', () => {
    const center = getQuestionCenter();
    const responder = vi.fn();
    center.setResponder(responder);
    const q = center.enqueue({ sender: 'tm1', reqId: 5, query: 'Proceed? [y/N]' });

    handleWsMessage(makeHub(), {} as WebSocket, JSON.stringify({ type: 'question-answer', id: q.id, answer: 'y' }));

    expect(responder).toHaveBeenCalledWith(q.id, 'tm1', 5, 'y');
    expect(center.count()).toBe(0);
  });

  it('a stale id is an idempotent no-op (no throw, queue untouched)', () => {
    const center = getQuestionCenter();
    const responder = vi.fn();
    center.setResponder(responder);
    center.enqueue({ sender: 'tm1', reqId: 5, query: 'Q?' });

    expect(() =>
      handleWsMessage(makeHub(), {} as WebSocket, JSON.stringify({ type: 'question-answer', id: 999, answer: 'x' }))
    ).not.toThrow();
    expect(responder).not.toHaveBeenCalled();
    expect(center.count()).toBe(1);
  });
});
