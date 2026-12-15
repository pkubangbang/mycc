/**
 * loop-events-emit.test.ts — `emit()` isolates a throwing subscriber.
 *
 * WHY THIS EXISTS: `hint_round` is emitted from INSIDE the hint round, so a
 * subscriber that throws used to propagate out of `HintRound.run()`, land in
 * COLLECT's generic catch and change which state runs next. Observability is a
 * channel, never control flow — one broken listener must not decide the loop's
 * next state, and must not stop the other listeners from receiving the event.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { loopEvents } from '../../loop/loop-events.js';

describe('loopEvents.emit — subscriber isolation', () => {
  let offs: Array<() => void> = [];

  beforeEach(() => {
    loopEvents.clear();
    // The isolation path reports on stderr; keep the test output clean while
    // still asserting the report happened.
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    for (const off of offs) off();
    offs = [];
    loopEvents.clear();
    vi.restoreAllMocks();
  });

  it('does not throw when a subscriber throws', () => {
    loopEvents.on('hint_round', () => {
      throw new Error('listener blew up');
    });

    expect(() =>
      loopEvents.emit('hint_round', { gateOpen: true, confusionIndex: 12, messageCount: 8 })
    ).not.toThrow();
  });

  it('still delivers the event to the listeners AFTER the throwing one', () => {
    const seen: string[] = [];
    loopEvents.on('hint_round', () => {
      throw new Error('first listener is broken');
    });
    loopEvents.on('hint_round', () => seen.push('second'));
    loopEvents.on('hint_round', () => seen.push('third'));

    loopEvents.emit('hint_round', { gateOpen: true, confusionIndex: 12, messageCount: 8 });

    // Insertion order is Set order, so the healthy listeners run after the
    // throwing one in the SAME emit.
    expect(seen).toEqual(['second', 'third']);
  });

  it('names the failing event on stderr so the silence is diagnosable', () => {
    loopEvents.on('hint_round', () => {
      throw new Error('listener blew up');
    });

    loopEvents.emit('hint_round', { gateOpen: true, confusionIndex: 12, messageCount: 8 });

    const wrote = vi.mocked(process.stderr.write).mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(wrote).toContain('hint_round');
    expect(wrote).toContain('listener blew up');
  });

  it('keeps emitting on later calls after one failure (the listener stays subscribed)', () => {
    let calls = 0;
    loopEvents.on('hint_round', () => {
      calls++;
      throw new Error('always broken');
    });

    loopEvents.emit('hint_round', {});
    loopEvents.emit('hint_round', {});

    expect(calls).toBe(2);
  });
});
