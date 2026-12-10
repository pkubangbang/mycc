/**
 * load-scenario.ts — turn a scenario's raw event stream into a REAL chat store.
 *
 * The harness must not have its own idea of how a history becomes a log. So this
 * module builds the same Pinia store the WebUI builds (`useChatStore`) and
 * replays the scenario through the same modules the socket handler uses:
 *
 *   live frame  → applyServerMessage(store, msg, ctx)   + the ws cursor gate
 *                 (isAlreadyRendered / advanceCursor), exactly main.ts
 *   snapshot    → adoptSnapshot(body, live, boundary)   (display-cursor)
 *   echo        → the optimistic push of sendInput
 *   clear       → the `clear-history` frame
 *
 * SHAPE scenarios (`records`) get one EXTRA stage in front, the one the browser
 * never sees: the SERVER projector. A raw journal record is never sent to a
 * page — `/history` and the live socket both emit `projectDisplayRecord`'s rows.
 * Feeding raw records straight to the client would assert behaviour the client
 * cannot produce, so the projector runs first and its rows become the frames.
 *
 * Everything that decides what the user sees therefore runs unmodified here.
 */

import { createPinia, setActivePinia } from 'pinia';
import { useChatStore } from '../../../src/web/src/stores/chat-store';
import { applyServerMessage } from '../../../src/web/src/message-dispatch';
import type { DispatchContext } from '../../../src/web/src/message-dispatch';
import {
  adoptSnapshot,
  advanceCursor,
  isAlreadyRendered,
  withoutClearedRows
} from '../../../src/web/src/display-cursor';
import { messageKey } from '../../../src/web/src/message-key';
import { projectDisplayRecords } from '../../../src/serve/serve-history';
import type { TranscriptRecord } from '../../../src/loop/triologue/transcript';
import type { HarnessScenario } from './history-scenarios';

export interface LoadedScenario {
  /** The REAL store, populated by the replay. */
  store: ReturnType<typeof useChatStore>;
  rows: string[];
  teammateRows: string[];
  pass: boolean;
  failures: string[];
  keys: { total: number; unique: number; duplicates: string[] };
}

/** A fresh Pinia per scenario: two replays must not share state. */
function freshStore(): ReturnType<typeof useChatStore> {
  const pinia = createPinia();
  setActivePinia(pinia);
  return useChatStore(pinia);
}

function makeContext(): DispatchContext & { nextId: () => number } {
  let counter = 0;
  return { nextId: () => ++counter, chatApi: { sendInput: () => {} } };
}

export function loadScenario(scenario: HarnessScenario): LoadedScenario {
  const store = freshStore();
  const ctx = makeContext();
  let cursor = 0;

  // SHAPE family: the raw journal records are projected server-side first, and
  // the projected rows are the frames a page could ever receive.
  const steps = [...scenario.steps];
  if (scenario.records?.length) {
    const projected = projectDisplayRecords(scenario.records as TranscriptRecord[]);
    steps.unshift(...projected.map((row) => ({ kind: 'frame' as const, seq: row.seq, msg: row as never })));
  }

  for (const step of steps) {
    switch (step.kind) {
      case 'frame': {
        // The ws gate, as main.ts applies it before the store is touched.
        if (isAlreadyRendered(cursor, step.msg.seq)) break;
        applyServerMessage(store, step.msg, ctx);
        cursor = advanceCursor(cursor, step.msg.seq);
        break;
      }
      case 'echo': {
        store.messages.push({ ...step.msg, optimistic: true, id: ctx.nextId() });
        break;
      }
      case 'snapshot': {
        const boundary = step.clearBoundarySeq ?? 0;
        // A body is authoritative for its OWN seq identity: the same record
        // twice in one body may only render once.
        const seen = new Set<number>();
        const body = step.rows.filter((r) => {
          if (typeof r.seq !== 'number') return true;
          if (seen.has(r.seq)) return false;
          seen.add(r.seq);
          return true;
        });
        const merged = adoptSnapshot(body, store.messages, boundary);
        store.messages.splice(0, store.messages.length, ...merged);
        for (const r of merged) cursor = advanceCursor(cursor, r.seq);
        if (boundary > 0) {
          const kept = withoutClearedRows(store.teammateMessages, boundary);
          store.teammateMessages.splice(0, store.teammateMessages.length, ...kept);
        }
        break;
      }
      case 'clear': {
        applyServerMessage(store, { type: 'clear-history', content: '' }, ctx);
        break;
      }
    }
  }

  const rows = store.messages.map((m) => m.content);
  const teammateRows = store.teammateMessages.map((m) => m.content);
  const failures: string[] = [];

  if (rows.length !== scenario.expect.rows.length || rows.some((c, i) => c !== scenario.expect.rows[i])) {
    failures.push(`rows ${JSON.stringify(rows)} ≠ ${JSON.stringify(scenario.expect.rows)}`);
  }
  const expectedTeam = scenario.expect.teammateRows ?? [];
  if (teammateRows.length !== expectedTeam.length || teammateRows.some((c, i) => c !== expectedTeam[i])) {
    failures.push(`teammateRows ${JSON.stringify(teammateRows)} ≠ ${JSON.stringify(expectedTeam)}`);
  }

  const allKeys = [
    ...store.messages.map((m, i) => messageKey(m, i)),
    ...store.teammateMessages.map((m, i) => messageKey(m, i))
  ];
  const duplicates = [...new Set(allKeys.filter((k, i) => allKeys.indexOf(k) !== i))];
  if (duplicates.length > 0) failures.push(`duplicate v-for keys: ${duplicates.join(',')}`);

  return {
    store,
    rows,
    teammateRows,
    pass: failures.length === 0,
    failures,
    keys: { total: allKeys.length, unique: new Set(allKeys).size, duplicates }
  };
}
