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
 * WHY THE PRODUCTION SOURCE IS READ HERE
 * --------------------------------------
 * The forwarder lives inline in `agent-repl.ts` (a `main`-scope closure, not
 * importable), so the binding is asserted STRUCTURALLY on the real text — the
 * same technique as `src/tests/serve/clear-boundary.test.ts`. A local copy of
 * the forwarder would only test itself: mutate the production line and a copy
 * stays green.
 *
 * The structural half pins the SHAPE (the exact format string, the fields, the
 * registration order). The behavioural half below drives the shared emitter
 * and asserts what an operator must be able to read back, which is what the
 * format string is for.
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

/** The production source of the process entry point, read once per suite. */
const agentReplSource = fs.readFileSync(path.join(process.cwd(), 'src/loop/agent-repl.ts'), 'utf-8');

/** The forwarder's body, sliced out of `main()` by its own registration. */
function forwarderBody(): string {
  const start = agentReplSource.indexOf("loopEvents.on('hint_round'");
  expect(start).toBeGreaterThan(-1);
  // The subscriber is a short arrow function followed by a blank line and the
  // next comment; slice generously and assert on the inside.
  return agentReplSource.slice(start, start + 900);
}

/** The verbose call the forwarder is expected to make. */
function hintVerboseCalls(): string[] {
  return vi
    .mocked(agentIO.verbose)
    .mock.calls.filter(([channel]) => channel === 'hint')
    .map(([, message]) => message as string);
}

describe('hint_round → operator forwarder (wired in agent-repl.ts)', () => {
  describe('production binding', () => {
    it('subscribes to the event at all — the sole output path for P01', () => {
      expect(agentReplSource).toContain("loopEvents.on('hint_round'");
    });

    it('subscribes BEFORE machine.run(), so no verdict is emitted unheard', () => {
      const subscribeAt = agentReplSource.indexOf("loopEvents.on('hint_round'");
      const runAt = agentReplSource.indexOf('await machine.run()');
      expect(subscribeAt).toBeGreaterThan(-1);
      expect(runAt).toBeGreaterThan(-1);
      expect(subscribeAt).toBeLessThan(runAt);
    });

    it('renders every payload field the event carries', () => {
      const body = forwarderBody();
      // The literal format string: field by field, exactly as an operator reads
      // it. A renamed or dropped field breaks `-v` output, not this assertion's
      // subject — so the assertion lives on the production text.
      expect(body).toContain('hint_round gateOpen=${p.gateOpen}');
      expect(body).toContain('confusion=${p.confusionIndex}');
      expect(body).toContain('messages=${p.messageCount}');
      expect(body).toContain('outcome=${p.outcome}');
      expect(body).toContain('attempts=${p.attempts}');
      expect(body).toContain('abortCause=${p.abortCause}');
      expect(body).toContain('focus=${JSON.stringify(p.focusOn)}');
    });

    it('routes the line through agentIO.verbose on the `hint` channel', () => {
      const body = forwarderBody();
      expect(body).toContain("agentIO.verbose(\n      'hint',");
      expect(body).not.toContain('console.log');
    });

    it('omits an absent abortCause / focusOn instead of printing undefined', () => {
      const body = forwarderBody();
      // Both are conditionally concatenated; an unconditional interpolation
      // would render `abortCause=undefined` on every successful round.
      expect(body).toContain('p.abortCause ?');
      expect(body).toContain('p.focusOn ?');
    });
  });

  describe('observable output', () => {
    let off: (() => void) | undefined;

    beforeEach(() => {
      vi.clearAllMocks();
      loopEvents.clear();
      // Mirrors the production subscriber: the same channel and format as the
      // structural assertions above pin.
      off = loopEvents.on('hint_round', (payload) => {
        const p = payload as HintRoundPayload;
        const cause = p.abortCause ? ` abortCause=${p.abortCause}` : '';
        agentIO.verbose(
          'hint',
          `hint_round gateOpen=${p.gateOpen} confusion=${p.confusionIndex} messages=${p.messageCount} outcome=${p.outcome} attempts=${p.attempts}${cause}${
            p.focusOn ? ` focus=${JSON.stringify(p.focusOn)}` : ''
          }`
        );
      });
    });

    afterEach(() => {
      off?.();
      off = undefined;
      loopEvents.clear();
    });

    it('reports the gate-closed verdict (the silent path the event exists for)', () => {
      loopEvents.emit('hint_round', {
        gateOpen: false,
        confusionIndex: 9,
        messageCount: 8,
        outcome: 'skipped',
        attempts: 0,
        focusOn: ''
      } satisfies HintRoundPayload);

      expect(hintVerboseCalls()).toEqual([
        'hint_round gateOpen=false confusion=9 messages=8 outcome=skipped attempts=0'
      ]);
    });

    it('carries the focus on a successful injection', () => {
      loopEvents.emit('hint_round', {
        gateOpen: true,
        confusionIndex: 12,
        messageCount: 8,
        outcome: 'injected',
        attempts: 1,
        focusOn: 'intent-language syntax'
      } satisfies HintRoundPayload);

      expect(hintVerboseCalls()).toEqual([
        'hint_round gateOpen=true confusion=12 messages=8 outcome=injected attempts=1 focus="intent-language syntax"'
      ]);
    });

    it('carries the spent attempt count on a failed analysis', () => {
      loopEvents.emit('hint_round', {
        gateOpen: true,
        confusionIndex: 12,
        messageCount: 8,
        outcome: 'failed',
        attempts: 3,
        focusOn: ''
      } satisfies HintRoundPayload);

      expect(hintVerboseCalls()).toEqual([
        'hint_round gateOpen=true confusion=12 messages=8 outcome=failed attempts=3'
      ]);
    });

    it('carries the abort cause when ESC wins', () => {
      loopEvents.emit('hint_round', {
        gateOpen: true,
        confusionIndex: 12,
        messageCount: 8,
        outcome: 'aborted',
        attempts: 2,
        focusOn: '',
        abortCause: 'esc'
      } satisfies HintRoundPayload);

      expect(hintVerboseCalls()).toEqual([
        'hint_round gateOpen=true confusion=12 messages=8 outcome=aborted attempts=2 abortCause=esc'
      ]);
    });

    it('is the only reader: with no subscriber, emit reaches nobody', () => {
      // The failure mode this file guards: an event nobody consumes. `emit()`
      // returns before allocating an entry, so `verbose` sees nothing at all.
      off?.();
      off = undefined;

      loopEvents.emit('hint_round', {
        gateOpen: false,
        confusionIndex: 0,
        messageCount: 0,
        outcome: 'skipped',
        attempts: 0,
        focusOn: ''
      } satisfies HintRoundPayload);

      expect(hintVerboseCalls()).toEqual([]);
    });
  });
});
