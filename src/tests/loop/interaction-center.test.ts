/**
 * interaction-center.test.ts - question queue unit tests
 *
 * Covers the teammate-question queue (question-center.ts): id minting,
 * revisioned snapshots, the pre-answered register (the COLLECT drain's
 * "answer without re-blocking" path), the answer responder delegation, and
 * sender-scoped drops. Lead-side asks are NOT covered here — they never enter
 * this queue (docs/question-dock-prototype.md §3.4): they are blocking cards.
 */
import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';
import { getQuestionCenter, resetQuestionCenter } from '../../loop/question-center.js';

describe('interaction center — question queue', () => {
  beforeEach(() => {
    resetQuestionCenter();
  });

  it('enqueue mints monotonic ids and reports through the snapshot', () => {
    const center = getQuestionCenter();
    const before = center.snapshot().revision;
    const q1 = center.enqueue({ sender: 'tm1', reqId: 1, query: 'question one' });
    const q2 = center.enqueue({ sender: 'tm2', reqId: 2, query: 'question two' });

    expect(q2.id).toBeGreaterThan(q1.id);
    const snap = center.snapshot();
    expect(snap.revision).toBeGreaterThan(before);
    expect(snap.questions.map((q) => q.query)).toEqual(['question one', 'question two']);
    expect(center.peekHead()?.id).toBe(q1.id);
    expect(center.count()).toBe(2);
  });

  it('resolve removes the question and delegates to the responder', () => {
    const center = getQuestionCenter();
    const responder = vi.fn();
    center.setResponder(responder);
    const q = center.enqueue({ sender: 'tm1', reqId: 7, query: 'proceed?' });

    center.resolve(q.id, 'y');

    expect(responder).toHaveBeenCalledWith(q.id, 'tm1', 7, 'y');
    expect(center.count()).toBe(0);
  });

  it('resolve on an unknown id is an idempotent no-op (no responder call)', () => {
    const center = getQuestionCenter();
    const responder = vi.fn();
    center.setResponder(responder);
    center.enqueue({ sender: 'tm1', reqId: 1, query: 'q' });

    expect(() => center.resolve(999, 'y')).not.toThrow();
    expect(responder).not.toHaveBeenCalled();
    expect(center.count()).toBe(1);
  });

  it('preAnswer keeps the question queued and takePreAnswer consumes the answer once', () => {
    const center = getQuestionCenter();
    const q = center.enqueue({ sender: 'tm1', reqId: 1, query: 'q' });

    center.preAnswer(q.id, 'pre-answered');
    expect(center.count()).toBe(1);
    expect(center.peekHead()?.id).toBe(q.id);
    expect(center.takePreAnswer(q.id)).toBe('pre-answered');
    // Consumed: a second take sees nothing.
    expect(center.takePreAnswer(q.id)).toBeUndefined();
  });

  it('preAnswer on an unknown id is ignored', () => {
    const center = getQuestionCenter();
    center.preAnswer(123, 'x');
    expect(center.takePreAnswer(123)).toBeUndefined();
  });

  it('dropForSender removes only that asker’s questions and drops their pre-answers', () => {
    const center = getQuestionCenter();
    const a = center.enqueue({ sender: 'tm1', reqId: 1, query: 'a' });
    const b = center.enqueue({ sender: 'tm2', reqId: 2, query: 'b' });
    center.preAnswer(a.id, 'stale');

    const dropped = center.dropForSender('tm1');

    expect(dropped.map((q) => q.id)).toEqual([a.id]);
    expect(center.peekQuestions().map((q) => q.id)).toEqual([b.id]);
    expect(center.takePreAnswer(a.id)).toBeUndefined();
  });

  it('clear drains everything and bumps the revision', () => {
    const center = getQuestionCenter();
    center.enqueue({ sender: 'tm1', reqId: 1, query: 'a' });
    const before = center.snapshot().revision;

    const drained = center.clear();

    expect(drained).toHaveLength(1);
    expect(center.count()).toBe(0);
    expect(center.snapshot().revision).toBeGreaterThan(before);
  });

  it('onChange notifies observers on mutation and stops after unsubscribe', () => {
    const center = getQuestionCenter();
    const listener = vi.fn();
    const off = center.onChange(listener);
    center.enqueue({ sender: 'tm1', reqId: 1, query: 'a' });
    expect(listener).toHaveBeenCalledTimes(1);

    off();
    center.enqueue({ sender: 'tm1', reqId: 2, query: 'b' });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('a throwing observer does not break the mutation or the other observers', () => {
    const center = getQuestionCenter();
    const good = vi.fn();
    center.onChange(() => {
      throw new Error('boom');
    });
    center.onChange(good);

    expect(() => center.enqueue({ sender: 'tm1', reqId: 1, query: 'a' })).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);
    expect(center.count()).toBe(1);
  });
});
