/**
 * interaction-center.test.ts - ask-kind pipeline unit tests
 *
 * Covers the 「只在terminal阻塞的事件」 ask entries (docs/question-dock-prototype.md
 * §3.2): registerAsk's deferred promise, ask-kind routing through resolve()
 * (ids share the question namespace), flushAsks' onEsc defaults (the
 * waitForCardResponse-null semantics), and snapshot adoption carrying asks
 * alongside questions.
 */
import { describe, it, expect, beforeEach } from 'vite-plus/test';
import { getQuestionCenter, resetQuestionCenter } from '../../loop/question-center.js';

describe('interaction center — ask entries', () => {
  beforeEach(() => {
    resetQuestionCenter();
  });

  it('registerAsk returns a deferred promise settled by resolveAsk', async () => {
    const center = getQuestionCenter();
    const { ask, promise } = center.registerAsk({
      asker: 'bash-judge',
      query: 'Run rm -rf build/? [y/N]',
      options: { onEsc: 'n' }
    });
    expect(center.peekAsks()).toHaveLength(1);
    expect(center.peekAsks()[0]).toMatchObject({ asker: 'bash-judge' });

    const settled = promise.then((a) => ({ done: true, a }));
    center.resolveAsk(ask.id, 'y');
    const result = await settled;
    expect(result).toEqual({ done: true, a: 'y' });
    expect(center.peekAsks()).toHaveLength(0);
  });

  it('resolve() routes ask-kind ids to the deferred resolver (shared namespace)', async () => {
    const center = getQuestionCenter();
    // A question and an ask coexist; the id namespace is shared but each id
    // is exactly one kind.
    center.enqueue({ sender: 'tm1', reqId: 1, query: 'question one' });
    const { ask, promise } = center.registerAsk({ asker: 'lead', query: 'Commit? [y/N]' });

    const settled = promise.then((a) => a);
    // Resolving the ASK id settles the ask promise, NOT the question.
    center.resolve(ask.id, 'n');
    expect(await settled).toBe('n');
    expect(center.peekQuestions()).toHaveLength(1);
    expect(center.peekAsks()).toHaveLength(0);
  });

  it('flushAsks settles every pending ask with its onEsc default', async () => {
    const center = getQuestionCenter();
    const a1 = center.registerAsk({ asker: 'bash-judge', query: 'Q1', options: { onEsc: 'n' } });
    const a2 = center.registerAsk({ asker: 'lead', query: 'Q2' }); // no onEsc → ''
    // Capture WITHOUT awaiting first: the promises only settle once
    // flushAsks() runs below (deferred resolvers).
    const settled = Promise.all([a1.promise, a2.promise]);

    const flushed = center.flushAsks();
    expect(flushed.map((f) => f.answer)).toEqual(['n', '']);
    expect(await settled).toEqual(['n', '']);
    expect(center.peekAsks()).toHaveLength(0);
  });

  it('snapshot carries asks alongside questions with one shared revision', () => {
    const center = getQuestionCenter();
    const before = center.snapshot().revision;
    center.enqueue({ sender: 'tm1', reqId: 1, query: 'q' });
    center.registerAsk({ asker: 'bash-judge', query: 'ask' });

    const snap = center.snapshot();
    expect(snap.revision).toBeGreaterThan(before);
    expect(snap.questions).toHaveLength(1);
    expect(snap.asks).toHaveLength(1);
    expect(snap.asks[0]).toMatchObject({ asker: 'bash-judge', query: 'ask' });
  });

  it('resolveAsk on an unknown id is an idempotent no-op', () => {
    const center = getQuestionCenter();
    expect(center.resolveAsk(999, 'y')).toBeUndefined();
    expect(center.peekAsks()).toHaveLength(0);
  });
});
