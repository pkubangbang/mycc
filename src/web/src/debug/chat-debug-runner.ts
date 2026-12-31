/**
 * chat-debug-runner.ts — replay a DebugCase through the PRODUCTION pipeline.
 *
 * The point of /chat-debug is that it never re-implements anything. A case is
 * replayed by feeding its steps to the SAME functions the live WebUI uses:
 *
 *   frame    → applyServerMessage(store, msg, ctx)      (message-dispatch.ts)
 *              gated first by isAlreadyRendered, exactly as ws.onmessage does
 *   snapshot → applyHistoryRows({ rows, lastSeq, watermark, messages,
 *              teammateMessages })  (display-cursor.ts) — the ONE fold
 *              fetchHistory makes, plus mergeSnapshot for a live row that
 *              outran the body it does not carry
 *   echo     → the optimistic push of sendInput (main.ts): a `user` row with
 *              `optimistic: true`
 *   clear    → a `clear-history` row reaching the same fold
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
import { applyHistoryRows, advanceCursor, isAlreadyRendered, maxSeqOf, mergeSnapshot } from '../display-cursor';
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
      // time it arrives, and applyServerMessage WRITES `msg.id` onto it. The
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
      // THE COPY IS LOAD-BEARING. Cases are generated from shared ChatMessage
      // objects, and applyServerMessage/insertRow MUTATE `msg.id`. Adopting the
      // case's own objects would leak ids and positions between cases (a case
      // passing alone and failing after its neighbour), so each body row is
      // cloned and its id re-assigned per replay, exactly as a fetch would.
      const body: ChatMessage[] = step.rows.map((r) => {
        const copy: ChatMessage = { ...r, id: ctx.nextId() };
        return copy;
      });
      // PRODUCTION'S BODY FILTERS, clause for clause (main.ts fetchHistory): an
      // empty prompt is a "waiting for input" signal, a steer-state belongs in
      // the buffer bar, a file row is transport chatter, and a synthetic row is
      // machine-originated. A harness with its own set renders rows the browser
      // hides — and hides nothing the browser shows only if the sets are equal.
      const chatRows = body.filter(
        (r) =>
          !(r.type === 'prompt' && !r.content) &&
          r.type !== 'steer-state' &&
          r.type !== 'file-upload' &&
          r.type !== 'file-flush' &&
          !r.synthetic
      );
      // THE CLEAR MARKER. A page whose log was cleared learns it from the stream:
      // the projector emits the /clear as a `clear-history` row, so a body
      // produced after the clear carries that row. A case states the same fact
      // as `clearBoundarySeq` (the record that carried the clear), which is
      // folded here as the row it stands for.
      const clearMark: ChatMessage[] =
        (step.clearBoundarySeq ?? 0) > 0 ? [{ type: 'clear-history', content: '', seq: step.clearBoundarySeq }] : [];
      const bodyRows: ChatMessage[] = [...chatRows, ...clearMark];

      // TWO FACTS DECIDE THE SHAPE, both from the same reducer:
      //
      //   • `applyHistoryRows` folds the body against the page's watermark. A
      //     live row at or below the watermark is already rendered and is
      //     dropped there; a `clear-history` row empties both surfaces.
      //   • `mergeSnapshot` answers the one question the watermark cannot: a
      //     live row ABOVE the body's own maximum outran the response and is
      //     the page's tail. The body's row order wins, so that row is appended
      //     after the body rows instead of being folded into them.
      //
      // NO `clearBoundarySeq` IS PASSED to the reducer: the projector emits the
      // /clear as a `clear-history` row, so folding a body that contains one
      // reaches the same state as applying the live frame did.
      const liveMain = state.messages.filter((m) => m.optimistic !== true);
      const liveTeam = state.teammateMessages;
      const bodyMain = bodyRows.filter((r) => !r.label?.startsWith('@'));
      const bodyTeam = bodyRows.filter((r) => r.label?.startsWith('@'));
      const mergedMain = mergeSnapshot(bodyMain, liveMain);
      const mergedTeam = mergeSnapshot(bodyTeam, liveTeam);

      // `lastSeq` IS THE MERGED SURFACE'S MAXIMUM. A live row that outran the
      // body is on screen once merged, so the body must not tell the fold it is
      // unrendered — the fold would otherwise append it a second time.
      const allRows = [...mergedMain, ...mergedTeam, ...clearMark];
      const folded = applyHistoryRows<ChatMessage>({
        rows: allRows,
        lastSeq: maxSeqOf(allRows),
        watermark: cursor.value,
        messages: state.messages,
        teammateMessages: state.teammateMessages
      });
      state.messages.splice(0, state.messages.length, ...folded.messages);
      state.teammateMessages.splice(0, state.teammateMessages.length, ...folded.teammateMessages);
      // NEVER REWINDS, exactly as main.ts advances the page cursor: a body
      // below the page's watermark (a stale re-read) must not make a replayed
      // frame look unrendered again.
      cursor.value = advanceCursor(cursor.value, folded.watermark);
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
    /** The composer placeholder's brief (see lastBrief in chat-store.ts). */
    lastBrief: null as string | null,
    setPhase: (p: DispatchState['phase']) => {
      state.phase = p;
    },
    setAutoMode: (v: boolean) => {
      state.isAutoMode = v;
    },
    setPlanMode: (v: boolean) => {
      state.isPlanMode = v;
    },
    setBrief: (message: string) => {
      const text = message.trim();
      if (text) state.lastBrief = text;
    },
    clearBrief: () => {
      state.lastBrief = null;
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
