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
      // THE FRAME IS CLONED PER REPLAY. A socket frame is a fresh object every
      // time it arrives, and applyServerMessage WITES `msg.id` onto it. The
      // cases share their step objects, so passing the case's own object would
      // leak ids (and, through insertRow's id branch, row positions) between
      // cases — a case passing alone and failing after its neighbour.
      const frame: ChatMessage = { ...step.msg };
      applyServerMessage(state, frame, ctx);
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
      // PRODUCTION-ORDERED ADOPTION. A /history body is read into a fresh list
      // and every row gets an id before adoption (main.ts assigns one to each
      // projected row), the main log is adopted with `mergeSnapshot`, and the
      // accordion is REPLACED wholesale — main.ts never merges the teammate
      // log against a live tail.
      //
      // THE COPY IS LOAD-BEARING. Cases are generated from shared ChatMessage
      // objects, and applyServerMessage/insertRow MUTATE `msg.id`. Adopting the
      // case's own objects would leak ids and positions between cases (a case
      // passing alone and failing after its neighbour), so each body row is
      // cloned and its id re-assigned per replay, exactly as a fetch would.
      const body: ChatMessage[] = step.rows.map((r) => {
        const copy: ChatMessage = { ...r, id: ctx.nextId() };
        return copy;
      });
      // fetchHistory's body filters (main.ts): a state frame is never a row.
      const chatRows = body.filter((r) => r.type !== 'steer-state' && r.type !== 'question-state' && !r.synthetic);

      const bodyMain = chatRows.filter((r) => !r.label?.startsWith('@'));
      const bodyTeam = chatRows.filter((r) => r.label?.startsWith('@'));

      // A body must not render one record twice: `mergeSnapshot` dedupes the
      // overlap between body and live tail, but a duplicate INSIDE the body
      // reaches the store twice. The contract (c25, r158–r162) is one row per
      // journal seq, so the body is deduped by seq before adoption.
      const dedupeBySeq = (rows: readonly ChatMessage[]): ChatMessage[] => {
        const seen = new Set<number>();
        const out: ChatMessage[] = [];
        for (const r of rows) {
          if (typeof r.seq === 'number') {
            if (seen.has(r.seq)) continue;
            seen.add(r.seq);
          }
          out.push(r);
        }
        return out;
      };

      // THE ONE decision fetchHistory makes, taken from display-cursor so the
      // page and the test drive the production function, not a lookalike.
      const merged = adoptSnapshot(dedupeBySeq(bodyMain), state.messages, boundary);
      state.messages.splice(0, state.messages.length, ...merged);
      // THE WATERMARK COMES FROM THE BODY THE SERVER SENT, NOT FROM THE ROWS
      // THAT SURVIVED FILTERING. main.ts advances with
      // `maxSeqOf(snapshotRows)` over the body it read; deriving it from the
      // adopted rows instead loses the whole cut range when a body lies
      // entirely below its own `clearBoundarySeq` (nothing survives, the mark
      // stays 0) — and every replayed pre-clear frame then resurrects the rows
      // the user cleared.
      for (const r of body) {
        if (typeof r.seq === 'number') cursor.value = advanceCursor(cursor.value, r.seq);
      }
      // The accordion adopts the body the same way, by identity: a teammate row
      // the body restates is the row already on screen, not a second line.
      const teamMerged = adoptSnapshot(dedupeBySeq(bodyTeam), state.teammateMessages, boundary);
      state.teammateMessages.splice(0, state.teammateMessages.length, ...teamMerged);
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
 * Replay a case and return BOTH surfaces the page renders.
 *
 * The chat log and the teammate accordion are two separate arrays in the store,
 * and `@`-labelled rows only ever land on the second one. A page that rendered
 * `runCaseRows` alone would therefore show an empty log for every teammate case
 * and could not show a defect in accordion rendering at all.
 */
export function runCaseSurface(debugCase: DebugCase): {
  messages: ChatMessage[];
  teammateMessages: ChatMessage[];
} {
  const ctx = createRunnerContext();
  const state = createBareState();
  const cursor = { value: 0 };
  for (const step of debugCase.steps) applyStep(state, step, ctx, cursor);
  return { messages: state.messages, teammateMessages: state.teammateMessages };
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
