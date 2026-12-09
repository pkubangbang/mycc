/**
 * chat-debug-runner.ts — replay a DebugCase through the PRODUCTION pipeline.
 *
 * The point of /chat-debug is that it never re-implements anything. A case is
 * replayed by feeding its steps to the SAME functions the live WebUI uses:
 *
 *   frame    → applyServerMessage(store, msg, ctx)      (message-dispatch.ts)
 *   snapshot → adoptSnapshot(body, live, boundary)      (display-cursor.ts)
 *              + re-adopt the merged list into the store, dropping the local
 *              optimistic echoes the server has now superseded
 *   echo     → the optimistic push of sendInput (main.ts): a `user` row with
 *              `optimistic: true`
 *   clear    → the `clear-history` frame's store effect (message-dispatch.ts)
 *
 * `id` allocation uses the same monotonic counter rule as main.ts nextId(), so
 * v-for keys are stable and unique exactly as in production; the runner then
 * additionally checks messageKey() uniqueness for every rendered row, which is
 * what Vue reports as `Duplicate keys found`.
 *
 * This module is DOM-free so the SAME replay runs in the browser page and in
 * the node test suite.
 */

import type { ChatMessage } from '../types';
import { applyServerMessage, type DispatchContext, type DispatchState } from '../message-dispatch';
import { adoptSnapshot, advanceCursor, isAlreadyRendered, withoutClearedRows } from '../display-cursor';
import { messageKey } from '../message-key';
import type { DebugCase, Step } from './chat-debug-cases';

/** The store surface the runner needs — satisfied by the Pinia chat store. */
export type RunnerState = DispatchState;

export interface CaseResult {
  id: string;
  title: string;
  group: string;
  passed: boolean;
  /** Rendered `content` values of state.messages, in order. */
  rows: string[];
  /** Rendered `content` values of state.teammateMessages, in order. */
  teammateRows: string[];
  /** Human-readable failures; empty when the case passed. */
  failures: string[];
  /** True when any two rendered rows produced the same v-for key. */
  duplicateKeys: string[];
}

/** One replay context: a fresh id counter, like a freshly loaded page. */
export function createRunnerContext(): DispatchContext & { nextId: () => number } {
  let counter = 0;
  return {
    nextId: () => ++counter,
    chatApi: {
      // sendInput is only referenced by the "send as query" prompt branch,
      // which no debug case exercises (it would need a live socket). Keeping it
      // a no-op keeps the runner honest: nothing here pretends to send.
      sendInput: () => {}
    }
  };
}

/** Reset a state object to "fresh page" without touching its type. */
export function resetState(state: RunnerState): void {
  state.messages.splice(0);
  state.teammateMessages.splice(0);
  state.setPhase('idle');
  state.setAutoMode(false);
  state.setPlanMode(false);
  state.showRetry = false;
  state.steeringBuffer.splice(0);
}

/** Apply one step to a live store-shaped state. */
function applyStep(state: RunnerState, step: Step, ctx: DispatchContext, cursor: { value: number }): void {
  switch (step.kind) {
    case 'frame': {
      // THE WS CURSOR GATE, modelled. main.ts ws.onmessage drops any frame at
      // or below `lastRenderedSeq` BEFORE the store sees it, so a case that
      // skips this would pin behaviour the browser cannot produce (a replayed
      // old record rendered again). The cursor advances monotonically from each
      // applied frame's seq, exactly like advanceCursor().
      if (isAlreadyRendered(cursor.value, step.msg.seq)) return;
      applyServerMessage(state, step.msg, ctx);
      cursor.value = advanceCursor(cursor.value, step.msg.seq);
      return;
    }
    case 'echo': {
      // PRODUCTION: main.ts sendInput/sendSteer push one `optimistic` user row,
      // then mark the page dirty and send. The runner reproduces exactly that.
      state.messages.push({ ...step.msg, optimistic: true, id: ctx.nextId() });
      return;
    }
    case 'snapshot': {
      const boundary = step.clearBoundarySeq ?? 0;
      // A snapshot BODY is authoritative for seq identity: if the server sent
      // the same record twice in one body, only the first copy may render.
      // `mergeSnapshot` dedupes the overlap between body and live tail, but a
      // duplicate INSIDE the body reaches the store twice.
      const deduped: typeof step.rows = [];
      const seen = new Set<number>();
      for (const r of step.rows) {
        if (typeof r.seq === 'number') {
          if (seen.has(r.seq)) continue;
          seen.add(r.seq);
        }
        deduped.push(r);
      }
      // The ONE decision fetchHistory makes, taken from display-cursor so the
      // page and the test drive the production function, not a lookalike.
      const merged = adoptSnapshot(deduped, state.messages, boundary);
      state.messages.splice(0, state.messages.length, ...merged);
      // A snapshot adoption moves the watermark to its maximum (main.ts
      // `lastRenderedSeq = advanceCursor(lastRenderedSeq, snapshotMax)`).
      for (const r of merged) {
        if (typeof r.seq === 'number') cursor.value = advanceCursor(cursor.value, r.seq);
      }
      // The teammate log is cleared by a /clear boundary the same way
      // (message-dispatch's clear-history branch does both logs).
      if (boundary > 0) {
        const kept = withoutClearedRows(state.teammateMessages, boundary);
        state.teammateMessages.splice(0, state.teammateMessages.length, ...kept);
      }
      return;
    }
    case 'clear': {
      // The wire effect of the `clear-history` frame.
      applyServerMessage(state, { type: 'clear-history', content: '' }, ctx);
      return;
    }
  }
}

/**
 * Replay one case and decide whether it renders correctly.
 *
 * A case passes when the rendered contents equal `expect.rows` (in order),
 * the teammate log equals `expect.teammateRows`, and no two rendered rows share
 * a v-for key.
 */
export function runCase(debugCase: DebugCase): CaseResult {
  const ctx = createRunnerContext();
  // A minimal store-shaped object: the real Pinia store is a superset, so the
  // page can hand in its own instance and get identical behaviour.
  const state = createBareState();
  const cursor = { value: 0 };

  for (const step of debugCase.steps) applyStep(state, step, ctx, cursor);

  const rows = state.messages.map((m) => m.content);
  const teammateRows = state.teammateMessages.map((m) => m.content);
  const failures: string[] = [];

  if (rows.length !== debugCase.expect.rows.length || rows.some((c, i) => c !== debugCase.expect.rows[i])) {
    failures.push(`rows ${JSON.stringify(rows)} ≠ expected ${JSON.stringify(debugCase.expect.rows)}`);
  }
  const expectedTeam = debugCase.expect.teammateRows ?? [];
  if (teammateRows.length !== expectedTeam.length || teammateRows.some((c, i) => c !== expectedTeam[i])) {
    failures.push(`teammateRows ${JSON.stringify(teammateRows)} ≠ expected ${JSON.stringify(expectedTeam)}`);
  }

  // Duplicate v-for keys are what Vue reports as "Duplicate keys found" and what
  // makes the DOM re-use the wrong component — check them explicitly.
  const keys = state.messages.map((m, i) => messageKey(m, i));
  const duplicateKeys = keys.filter((k, i) => keys.indexOf(k) !== i);

  return {
    id: debugCase.id,
    title: debugCase.title,
    group: debugCase.group,
    passed: failures.length === 0 && duplicateKeys.length === 0,
    rows,
    teammateRows,
    failures,
    duplicateKeys: [...new Set(duplicateKeys)]
  };
}

/** Replay a case and return the ROWS (not just their contents). */
export function runCaseRows(debugCase: DebugCase): ChatMessage[] {
  const ctx = createRunnerContext();
  const state = createBareState();
  const cursor = { value: 0 };
  for (const step of debugCase.steps) applyStep(state, step, ctx, cursor);
  return state.messages;
}

/**
 * A bare, store-shaped state for the headless replay.
 *
 * It implements the DispatchState surface the real store provides: the phase
 * setter writes through; the steering surfaces are plain arrays (no case
 * depends on their adoption rule, and a fake here keeps the runner independent
 * of Pinia so node can import it).
 */
function createBareState(): RunnerState & { phase: string } {
  const state = {
    phase: 'idle' as string,
    isAutoMode: false,
    isPlanMode: false,
    steeringBuffer: [] as DispatchState['steeringBuffer'],
    steeringQueue: [] as DispatchState['steeringQueue'],
    pendingSteeringReview: [] as DispatchState['pendingSteeringReview'],
    messages: [] as ChatMessage[],
    teammateMessages: [] as ChatMessage[],
    showRetry: false,
    lastServerMsg: undefined as { type: string; at: number } | undefined,
    setPhase: (p: DispatchState['phase']) => {
      state.phase = p;
    },
    setAutoMode: (v: boolean) => {
      state.isAutoMode = v;
    },
    setPlanMode: (v: boolean) => {
      state.isPlanMode = v;
    },
    adoptSteering: () => true,
    populateSteeringReview: () => {},
    adoptQuestions: () => true
  };
  return state as unknown as RunnerState & { phase: string };
}

/** Replay every case. Used by the page's "run all" and by the test suite. */
export function runAllCases(cases: readonly DebugCase[]): CaseResult[] {
  return cases.map(runCase);
}
