/**
 * hint-round-forward.test.ts — Regression guard for the hint_round → operator
 * forwarder in `agent-repl.ts`.
 *
 * WHY A SEPARATE FILE
 * -------------------
 * `loop-events.ts` `emit()` returns immediately when nothing is subscribed, so
 * a `hint_round` event is INVISIBLE under `-v` unless somebody consumes it. The
 * consumer is the `loopEvents.on('hint_round', …)` subscriber that
 * `agent-repl.ts` registers before `machine.run()`. That subscriber is the sole
 * output path for the whole P01 observation: delete it and every
 * `hint_round`-based assertion in `hint-round.test.ts` still passes (they
 * listen on the emitter directly), while a real `-v` session goes silent.
 *
 * `hint-round.test.ts` therefore cannot guard the forwarder — it asserts the
 * EMIT side. This file asserts the BINDING to the production forwarder.
 *
 * WHY ONLY ONE STRUCTURAL ASSERTION REMAINS
 * -----------------------------------------
 * The LINE is built by `formatHintVerdict()` (loop/hint-round.ts), which is
 * importable, so every field-level expectation below drives the REAL
 * projection. A local copy of the format string would only test itself, which
 * is why the old version of this file had to read production source text.
 * What cannot be imported is the SUBSCRIPTION itself (a `main()`-scope
 * binding), so exactly one assertion still reads `agent-repl.ts` as text —
 * the one that pins the subscription's existence and its position.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { loopEvents, type HintRoundPayload } from '../../loop/loop-events.js';

vi.mock('../../loop/agent-io.js', () => ({
  agentIO: {
    verbose: vi.fn(),
    brief: vi.fn(),
    isNeglectedMode: vi.fn(() => false),
    setNeglectedMode: vi.fn()
  }
}));

import { agentIO } from '../../loop/agent-io.js';
import { formatHintVerdict } from '../../loop/hint-round.js';

/** The production source of the process entry point, read once per suite. */
const agentReplSource = fs.readFileSync(path.join(process.cwd(), 'src/loop/agent-repl.ts'), 'utf-8');

/** The verbose calls the forwarder is expected to make. */
function hintVerboseCalls(): string[] {
  return vi
    .mocked(agentIO.verbose)
    .mock.calls.filter(([channel]) => channel === 'hint')
    .map(([, message]) => message as string);
}

/** A full payload; overrides name the field under test. */
function payload(overrides: Partial<HintRoundPayload> = {}): HintRoundPayload {
  return {
    gateOpen: true,
    confusionIndex: 12,
    messageCount: 8,
    outcome: 'injected',
    attempts: 1,
    focusOn: '',
    promptChars: 0,
    durationMs: 12,
    model: 'test-model',
    ...overrides
  };
}

describe('hint_round → operator forwarder', () => {
  describe('production binding', () => {
    it('subscribes BEFORE machine.run(), so no verdict is emitted unheard', () => {
      const subscribeAt = agentReplSource.indexOf("loopEvents.on('hint_round'");
      const runAt = agentReplSource.indexOf('await machine.run()');
      expect(subscribeAt).toBeGreaterThan(-1);
      expect(runAt).toBeGreaterThan(-1);
      expect(subscribeAt).toBeLessThan(runAt);
    });
  });

  describe('the projected line (formatHintVerdict)', () => {
    it('renders every payload field the event carries', () => {
      const line = formatHintVerdict(
        payload({ gateOpen: false, confusionIndex: 3, messageCount: 2, outcome: 'failed', attempts: 3, focusOn: 'x' })
      );
      expect(line).toContain('gateOpen=false');
      expect(line).toContain('confusion=3');
      expect(line).toContain('messages=2');
      expect(line).toContain('outcome=failed');
      expect(line).toContain('attempts=3');
      expect(line).toContain('durationMs=12');
      expect(line).toContain('model=test-model');
      expect(line).toContain('focus="x"');
    });

    it('projects an absent model as "-" and still never prints undefined', () => {
      const line = formatHintVerdict(payload({ model: '', durationMs: 0 }));
      expect(line).toContain('model=-');
      expect(line).not.toContain('undefined');
    });

    it('omits an absent abortCause / focusOn instead of printing undefined', () => {
      const line = formatHintVerdict(payload({ gateOpen: false, outcome: 'skipped', attempts: 0 }));
      expect(line).not.toContain('undefined');
      expect(line).not.toContain('abortCause');
      expect(line).not.toContain('focus');
    });

    it('prints the abort cause when one is present', () => {
      expect(formatHintVerdict(payload({ outcome: 'aborted', attempts: 2, abortCause: 'fault-during-esc' }))).toContain(
        'abortCause=fault-during-esc'
      );
    });

    it('keeps the operator-readable prefix stable', () => {
      expect(formatHintVerdict(payload({ gateOpen: false, outcome: 'skipped', attempts: 0, durationMs: 0, model: '' }))).toBe(
        'hint_round gateOpen=false confusion=12 messages=8 outcome=skipped attempts=0 promptChars=0 durationMs=0 model=-'
      );
    });
  });

  describe('observable output', () => {
    let off: (() => void) | undefined;

    beforeEach(() => {
      vi.clearAllMocks();
      loopEvents.clear();
      // Mirrors the production subscriber: `agent-repl.ts` binds exactly this.
      off = loopEvents.on('hint_round', (payload) => {
        agentIO.verbose('hint', formatHintVerdict(payload as HintRoundPayload));
      });
    });

    afterEach(() => {
      off?.();
      off = undefined;
      loopEvents.clear();
    });

    it('reports the gate-closed verdict (the silent path the event exists for)', () => {
      loopEvents.emit(
        'hint_round',
        payload({ gateOpen: false, confusionIndex: 9, messageCount: 8, outcome: 'skipped', attempts: 0 })
      );

      expect(hintVerboseCalls()).toEqual([
        'hint_round gateOpen=false confusion=9 messages=8 outcome=skipped attempts=0 promptChars=0 durationMs=12 model=test-model'
      ]);
    });

    it('carries the focus on a successful injection', () => {
      loopEvents.emit('hint_round', payload({ focusOn: 'intent-language syntax' }));

      expect(hintVerboseCalls()).toEqual([
        'hint_round gateOpen=true confusion=12 messages=8 outcome=injected attempts=1 promptChars=0 durationMs=12 model=test-model focus="intent-language syntax"'
      ]);
    });

    it('carries the spent attempt count on a failed analysis', () => {
      loopEvents.emit('hint_round', payload({ outcome: 'failed', attempts: 3 }));

      expect(hintVerboseCalls()).toEqual([
        'hint_round gateOpen=true confusion=12 messages=8 outcome=failed attempts=3 promptChars=0 durationMs=12 model=test-model'
      ]);
    });

    it('carries the abort cause when ESC wins', () => {
      loopEvents.emit('hint_round', payload({ outcome: 'aborted', attempts: 2, abortCause: 'esc' }));

      expect(hintVerboseCalls()).toEqual([
        'hint_round gateOpen=true confusion=12 messages=8 outcome=aborted attempts=2 promptChars=0 durationMs=12 model=test-model abortCause=esc'
      ]);
    });

    it('is the only reader: with no subscriber, emit reaches nobody', () => {
      // The failure mode this file guards: an event nobody consumes. `emit()`
      // returns before allocating an entry, so `verbose` sees nothing at all.
      off?.();
      off = undefined;

      loopEvents.emit('hint_round', payload({ gateOpen: false, confusionIndex: 0, messageCount: 0, outcome: 'skipped' }));

      expect(hintVerboseCalls()).toEqual([]);
    });
  });
});
