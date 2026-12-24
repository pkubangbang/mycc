/**
 * stop-test-helpers.ts - the ONE Triologue stub for handleStop tests.
 *
 * Four suites (stop-esc, stop-esc-and-steering, stop-steering-surface,
 * stop-team-event-poll) each hand-rolled their own class here. Every method
 * handleStop started calling had to be added four times, and a missed one turns
 * the whole loop suite red with a TypeError instead of a failed assertion.
 * One shared class means a new Triologue method costs ONE edit.
 *
 * DELIBERATELY FREE OF IMPORTS. `vi.mock()` factories are hoisted above every
 * import and may only touch other hoisted bindings, so a factory that names an
 * imported helper fails at collection time ("Cannot access '…' before
 * initialization"). Each suite therefore calls `triologueStubModule()` INSIDE
 * the factory body and declares `vi.mock` with `factory: true` (see any of the
 * four suites for the exact shape).
 */

import { vi } from 'vite-plus/test';

/** The Triologue surface `handleStop` reaches for. All members are vi.fn(). */
export class TriologueStub {
  tool: ReturnType<typeof vi.fn> = vi.fn();
  skipPendingTools: ReturnType<typeof vi.fn> = vi.fn();
  note: ReturnType<typeof vi.fn> = vi.fn();
  agent: ReturnType<typeof vi.fn> = vi.fn();
  getLastRole: ReturnType<typeof vi.fn> = vi.fn(() => null);
  getMessagesRaw: ReturnType<typeof vi.fn> = vi.fn(() => []);
  getMessages: ReturnType<typeof vi.fn> = vi.fn(() => []);
  setSystemPrompt: ReturnType<typeof vi.fn> = vi.fn();
  /** STOP's producer-owned retirement (`once` retention) for hold/allow notes. */
  blankNotesByTopic: ReturnType<typeof vi.fn> = vi.fn(() => 0);
  /** STOP's `finally`: releases the journal piece held for chapter naming. */
  flushPendingFinal: ReturnType<typeof vi.fn> = vi.fn();
}

/**
 * The `vi.mock` factory shape the suites expect. Call it INSIDE the factory
 * body (or as an async factory that awaits an import) — never capture it from
 * the module scope of the test file.
 */
export function triologueStubModule(): { Triologue: typeof TriologueStub } {
  return { Triologue: TriologueStub };
}
