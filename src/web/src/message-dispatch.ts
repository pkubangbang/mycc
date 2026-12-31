/**
 * message-dispatch.ts - DOM-free message dispatch logic for the web UI
 *
 * This module owns the state-transition logic for a single incoming
 * server message. It is intentionally free of any DOM / browser side effects
 * (no `document`, `localStorage`, `window`, `WebSocket`, `fetch`) so it can be
 * imported and unit-tested directly in the existing node-environment Vitest
 * suite, without adding jsdom/@vue/test-utils/Playwright dependencies.
 *
 * `main.ts` is responsible for the I/O shell (WebSocket, fetch, localStorage,
 * `createApp`) and delegates the pure "given a message, mutate state" logic to
 * {@link applyServerMessage}. The debug seam (`window.__myccDebug.inject`) and
 * the real WS handler both call this same function, so there is a single
 * source of truth for message handling — no drift between live events, debug
 * injection, and tests.
 *
 * ## Phase Transition Table (design doc §2.5)
 *
 * The `phase` enum is the single source of truth. Server messages drive phase
 * transitions via `store.setPhase()`; `isAutoMode` is an orthogonal boolean
 * driven via `store.setAutoMode()`. Derived flags (`isWaiting` / `isRunning` /
 * `hasPendingCard` / `hasReview`) are computed in the store and are NEVER
 * mutated here.
 *
 * ```
 *                + running:on    + running:off        + prompt        + card     + auto:on          + auto:off    + card-response
 * idle            → working        (no-op)             → prompt        → card      → await            (no-op)       (n/a)
 * submitted       → working        → auto?await:idle   → prompt        → card      → await            (no-op)       (n/a)
 * working         (no-op)          → auto?await:idle   → prompt        → card      (stay, flip auto) (no-op)       (n/a)
 * prompt          → working        (no-op)             (stay prompt)   → card      → await            (no-op)       (n/a)
 * card            (hold card)      (no-op)             → prompt        (n/a)      (n/a)              (no-op)       → working
 * await           → working        (no-op)             → prompt        → card      (stay await)       → idle        (n/a)
 * ```
 *
 * running:off from working/submitted routes to `await` when isAutoMode (the
 * backend returns to AWAIT after a turn in auto mode — no 'prompt' broadcast
 * follows), else to `idle` (manual mode: the imminent 'prompt' corrects it).
 *
 * Key rules (from peer review):
 *  - `running:off` is a NO-OP unless `phase === 'working'` (→ auto?await:idle)
 *    or `phase === 'submitted'` (→ auto?await:idle). Prevents reconnect
 *    reordering from clobbering a stable `prompt`/`card`/`await` (serve-hub.ts
 *    sends `prompt` BEFORE `running:off` on reconnect).
 *  - `auto:off` is a NO-OP unless `phase === 'await'` (→ `idle`, then corrected
 *    by imminent `prompt`). Does NOT clear `pendingSteeringReview` (only
 *    `auto:on` abandons review).
 *  - `card-response → working` is a CLIENT-SIDE optimistic transition only
 *    (handled in chatApi.sendCardResponse); the server never broadcasts it
 *    back, so there is no `card-response` branch in the dispatch below.
 *  - NO `esc` column — there is no `esc` wire message. ESC is derived from the
 *    server's subsequent `running:off` / `auto:off` / `prompt` broadcasts.
 */

import type { ChatMessage, SteeringNote, WebuiPhase, PendingQuestion } from './types';
import { isClearedByBoundary, reconcileOptimisticUserRow } from './display-cursor';

/**
 * The minimal store surface `applyServerMessage` consumes. This is satisfied
 * by the Pinia `ChatStore` instance (see `stores/chat-store.ts`), but typed as
 * a structural interface so the function stays DOM-free and testable in node
 * without an active Pinia — tests can pass a plain reactive stub OR a real
 * store via `setActivePinia(createPinia())`.
 *
 * `phase` is read to guard transitions (NO-OP rules). `setPhase` /
 * `setAutoMode` are the single mutation surface for the FSM. The steering
 * replica has its own single surface: `adoptSteering` (a versioned snapshot —
 * never patched directly) and `populateSteeringReview` (the PROMPT projection).
 * `messages` / `teammateMessages` are the plain chat arrays.
 */
export interface DispatchState {
  phase: WebuiPhase;
  isAutoMode: boolean;
  /** Plan/normal mode of the lead (mirrored `mode` broadcast). */
  isPlanMode: boolean;
  steeringBuffer: SteeringNote[];
  steeringQueue: SteeringNote[];
  pendingSteeringReview: SteeringNote[];
  messages: ChatMessage[];
  teammateMessages: ChatMessage[];
  showRetry: boolean;
  lastServerMsg?: { type: string; at: number };
  setPhase: (newPhase: WebuiPhase) => void;
  setAutoMode: (value: boolean) => void;
  /** Set the orthogonal plan-mode flag (mirrored `mode` broadcast). */
  setPlanMode: (value: boolean) => void;
  adoptSteering: (revision: number, notes: SteeringNote[]) => boolean;
  populateSteeringReview: () => void;
  /** QuestionDock: wholesale adoption of the server's question queue. */
  adoptQuestions: (revision: number, questions: PendingQuestion[]) => boolean;
  /** Chat-flow: adopt decision records (keyed by questionId). */
  adoptDecisions: (decisions: { questionId: string; answer: string }[]) => void;
  /** Record the newest brief line — the composer's placeholder while busy. */
  setBrief: (message: string) => void;
  /** Forget that brief (a conversation boundary: `/clear`, session change). */
  clearBrief: () => void;
}

/**
 * Minimal dependency surface injected by the caller so this module stays DOM-free.
 * `nextId` produces stable ids for live messages; `chatApi` is the send surface
 * (only `.sendInput` is strictly needed for send-as-query side effects today,
 * but the full object is passed to avoid duplicating its shape).
 */
export interface DispatchContext {
  nextId: () => number;
  chatApi: {
    sendInput: (text: string) => void;
    // The other chatApi methods are intentionally not referenced here; the
    // dispatch logic only needs sendInput. Kept minimal so tests can stub it.
  };
}

/**
 * THE ONLY WAY a row enters the chat log.
 *
 * A row inserted twice carries two v-for keys, and Vue reports
 * `Duplicate keys found: "id:N"`. Four producers push rows — the socket frame
 * handler, the /history merge, the optimistic echo on send, and the card branch
 * below — each with its own idea of identity. One chokepoint instead:
 *
 *   1. an id is assigned only when the row has none (a re-broadcast that already
 *      carries one keeps it, so it collides with the earlier copy);
 *   2. a row whose identity is already present is dropped — journal `seq`, then
 *      card `cardId`, then `id`;
 *   3. an id that already exists is REPLACED in place, never added beside.
 *
 * @returns true when the row was inserted, false when it was a duplicate.
 */
function insertRow(state: DispatchState, row: ChatMessage, ctx: DispatchContext): boolean {
  const messages = state.messages;
  if (row.id === undefined) row.id = ctx.nextId();

  const cardId = row.type === 'card' ? row.card?.cardId : undefined;
  const duplicate = messages.some((m) => {
    if (typeof row.seq === 'number' && typeof m.seq === 'number' && m.seq === row.seq) return true;
    if (cardId !== undefined && m.type === 'card' && m.card?.cardId === cardId) return true;
    return m.id !== undefined && m.id === row.id;
  });
  if (duplicate) {
    const at = messages.findIndex((m) => m.id !== undefined && m.id === row.id);
    if (at >= 0) messages.splice(at, 1, row);
    return false;
  }
  messages.push(row);
  return true;
}

/**
 * Apply a single parsed server message to the store, mirroring the previous
 * `ws.onmessage` logic exactly but routing phase changes through
 * `store.setPhase()` / `store.setAutoMode()` per the transition table. Returns
 * nothing — all effects are direct mutations of the store (and, for
 * send-as-query, a `chatApi.sendInput` side effect carried through the
 * caller's context).
 *
 * This is the single chokepoint for message handling. Keep the branching here
 * exhaustive and deterministic: id assignment uses `ctx.nextId()`, and the
 * steering surfaces are only ever produced by the store's adoption rule
 * (`adoptSteering`) and its PROMPT projection (`populateSteeringReview`).
 */
export function applyServerMessage(state: DispatchState, msg: ChatMessage, ctx: DispatchContext): void {
  // Ensure every live message has a stable id for v-for keys.
  if (msg.id === undefined) msg.id = ctx.nextId();
  // `ctx` is the row factory for insertRow below — see its doc for the rule.
  const insert = (row: ChatMessage): boolean => insertRow(state, row, ctx);

  // Record the last server message BEFORE any branching so EVERY wire type —
  // the explicitly-handled ones below AND anything falling through the default
  // branch — is observable in the ChatInput state-tag row (detailed-logs mode
  // only). This is the diagnostic hook for phase desync: the tag row shows
  // which message type last touched the phase after a 'prompt'.
  state.lastServerMsg = { type: msg.type, at: Date.now() };

  // ── THE /clear LIVE EPOCH GATE — ABOVE EVERY ROW-PRODUCING BRANCH ──
  //
  // A live frame whose seq was cut by the last `/clear` must not render, and
  // that has to be decided BEFORE the prompt/card branches (which `return`
  // early): a projected CARD row carries a journal `seq`, so a replayed
  // pre-clear card would otherwise re-draw a dead widget on an emptied log —
  // the exact resurrection this gate exists to stop. Only `msg.seq` is read, so
  // nothing below depends on running first.
  if (
    (state as DispatchState & { clearEpochSeq?: number }).clearEpochSeq !== undefined &&
    isClearedByBoundary(msg.seq, (state as DispatchState & { clearEpochSeq?: number }).clearEpochSeq ?? 0)
  ) {
    return;
  }

  // A prompt message signals "work done, waiting for user input".
  if (msg.type === 'prompt') {
    state.setPhase('prompt');
    // Retry button appears when the prompt is a Retry? [Y/n] question.
    // ANCHORED to the question form (^retry\?): /retry/i on ANY prompt whose
    // prose happens to contain the word "retry" (e.g. agent output "…so we
    // retry next turn" echoed back) showed a phantom Retry button whose
    // click sent a stray 'y' answering whatever prompt was on screen.
    state.showRetry = /^retry\?/i.test(msg.content);
    // RENDER ONCE. The same PROMPT broadcast can be re-sent on a reconnect, and
    // A prompt row is a status line about the CURRENT wait, never a
    // conversation record: the SAME prompt re-sent (a reconnect re-broadcast)
    // must not stack, and it must never REPLACE the content row above it.
    // So the guard looks for this exact prompt line anywhere in the log (a
    // re-send of a line still on screen), never at the last position: keying on
    // `last` alone dropped a journal row that happened to sit above the prompt.
    // ONLY the insert is guarded — `populateSteeringReview()` below must still
    // run, or a re-sent prompt would leave the 继续… review card unbuilt.
    const alreadyShown = state.messages.some(
      (m) => m.type === 'prompt' && m.content === msg.content && m.label === msg.label
    );
    if (msg.content && !alreadyShown) insert(msg);
    // Surface the "继续…" review card from the steering notes STILL QUEUED in
    // the server's snapshot at PROMPT — i.e. notes the agent never consumed.
    // Reads `steeringQueue` (authoritative), NOT `steeringBuffer` (which is
    // derived FROM review): reading the bar here would be circular. The auto
    // mode abandon and the per-id dedupe live in the store action. The server
    // re-sends `prompt` on reconnect, so `populateSteeringReview` must be
    // idempotent — it is (dedupe by id).
    state.populateSteeringReview();
    return;
  }

  if (msg.type === 'card') {
    // An interactive card is pending a response — transition to the `card`
    // phase (derived `isWaiting` + `hasPendingCard` both become true).
    //
    // TWO SHAPES arrive on this type, and BOTH must work:
    //   - the flat `CardMessage` from broadcastCard()'s own send — identity at
    //     the TOP level (cardId/query/kind), and
    //   - the projected /history row (and any journal-projected frame) — the same
    //     payload NESTED under `card`, because a projected row's top level is the
    //     generic row shape.
    // Reading only the flat form made a nested row render a widget with cardId ''
    // whose answer was silently dropped (no resolver). One reader, both shapes.
    state.setPhase('card');
    state.showRetry = false;
    const nested = msg.card;
    const cardId = msg.cardId ?? nested?.cardId;
    const questionId = msg.questionId ?? nested?.questionId;
    const query = msg.query ?? nested?.query ?? msg.content;
    const kind = msg.kind ?? nested?.kind ?? 'input';
    const cardPayload = {
      cardId: cardId ?? '',
      ...(questionId !== undefined ? { questionId } : {}),
      query,
      kind,
      options: msg.options ?? nested?.options,
      initialContent: msg.initialContent ?? nested?.initialContent,
      placeholder: msg.placeholder ?? nested?.placeholder,
      pathscope: msg.pathscope ?? nested?.pathscope
    };
    // A card with no identity can never be answered (the server has no resolver
    // for ''), so it must not be rendered as if it could be.
    if (!cardPayload.cardId) return;
    // ONE CARD, ONE ROW. The same card arrives by three routes — broadcastCard's
    // own send, a journal-projected /history row, and a re-broadcast on
    // reconnect — and the last two carry an `id`/`seq` the first does not.
    // insertRow() keys on cardId, so two deliveries cannot become two rows.
    insert({ type: 'card', content: query, card: cardPayload });
    return;
  }

  if (msg.type === 'clear-history') {
    // THE /clear BOUNDARY, client side: the server journaled a `{kind:'clear'}`
    // marker and asks every open browser to drop what the user just cleared.
    //
    // MUST return here — this is a state signal, not chat content: falling
    // through to the chat-log branch would render a stray bubble. It carries no
    // `seq` on purpose, so the display-cursor gate in main.ts cannot swallow it
    // (see isAlreadyRendered), and the cursor itself is left alone: post-clear
    // records carry strictly higher seqs, so keeping the watermark still drops
    // nothing and prevents a replayed pre-clear frame from reappearing.
    //
    // BOTH logs, not just the main one. `/clear` cuts EVERY record at the
    // boundary in the server projection (projectDisplayRecords → lastClearIndex),
    // so the accordion's @-labelled teammate rows are cleared on reload too. A
    // clear that emptied `messages` only left the live page and the reloaded
    // page disagreeing, and persistChatlog() then wrote the survivors into the
    // IndexedDB cache — so a lock-screen wake re-showed them as well.
    //
    // `showRetry` is a property of a prompt that no longer exists: a "Retry?
    // [Y/n]" button over an emptied log could only retry nothing. `phase` is
    // NOT touched — the clear runs from PROMPT and the prompt broadcast that
    // follows corrects any stale 'card' phase on its own.
    // THE LIVE EPOCH, recorded BEFORE the log is emptied: the highest journal
    // seq this page had rendered is exactly the set of records the clear cut,
    // so a pre-clear frame that was in flight (or replayed) can be recognised
    // and dropped later in this function. A live frame carries no server-stated
    // boundary the way a /history body does, so this is its only identity.
    //
    // BOTH LOGS. A page whose conversation lives entirely in the teammate
    // accordion (every row is `@`-labelled) has an empty `messages`, so taking
    // the high-water mark from that array alone recorded 0 — the epoch gate then
    // dropped nothing and the cleared teammate rows came back on the next
    // replay. `/clear` cuts every record in the projection, so the mark has to
    // span every surface the page renders.
    let highest = 0;
    for (const m of [...state.messages, ...state.teammateMessages]) {
      if (typeof m.seq === 'number' && Number.isFinite(m.seq) && m.seq > highest) highest = m.seq;
    }
    (state as DispatchState & { clearEpochSeq?: number }).clearEpochSeq = highest;
    state.messages.splice(0);
    state.teammateMessages.splice(0);
    state.showRetry = false;
    // The placeholder's brief belongs to the conversation that just ended.
    state.clearBrief();
    return;
  }

  if (msg.type === 'steer-state') {
    // THE steering wire event (replaces 'steer-echo' + 'steer-flush'): the
    // server's full queue plus its revision. The store's adoption rule decides
    // whether it is newer than what we hold — a stale snapshot (an in-flight
    // /history reply, a replayed frame) is dropped, which is what stops an
    // already-resolved note from reappearing in the bar.
    //
    // MUST return here: `steer-state` is a state report, never chat content. A
    // client that fell through to the chat-log branch would render the whole
    // queue as a bubble.
    state.adoptSteering(msg.steeringRevision ?? -1, msg.notes ?? []);
    return;
  }

  if (msg.type === 'question-state') {
    // QuestionDock wire event — same revisioned-snapshot contract as steer-state.
    // A state report, never chat content: return before the chat-log branch.
    // TEAMMATE QUESTIONS ONLY: a lead-side ask is a blocking card in the chat
    // log, so no ask list rides this snapshot (docs/question-dock-prototype.md §3.4).
    state.adoptQuestions(msg.questionRevision ?? -1, msg.questions ?? []);
    return;
  }

  if (msg.type === 'chat-flow') {
    // Chat-flow append-only log: feed the decision side to the store so each
    // card renders its answer inline. An old backend never sends this frame,
    // so nothing degrades. State report, never chat content.
    state.adoptDecisions(msg.decisions ?? []);
    return;
  }

  if (msg.type === 'file-upload' || msg.type === 'file-flush') {
    // File upload echo/drain — no client-side effects (handled server-side).
    return;
  }

  if (msg.type === 'auto') {
    // `auto:on` abandons any pending steering review (setAutoMode does this).
    // Phase transition per the table:
    //   - from `working`  → stay `working` (just flip the boolean)
    //   - from `await`    → stay `await`
    //   - otherwise       → `await` (idle-auto phase)
    const turningOn = msg.content === 'on';
    state.setAutoMode(turningOn);
    if (turningOn) {
      if (state.phase !== 'working' && state.phase !== 'await') {
        state.setPhase('await');
      }
    } else {
      // auto:off is a NO-OP unless phase === 'await' (→ idle, then corrected
      // by the imminent 'prompt'). Do NOT clear pendingSteeringReview here.
      if (state.phase === 'await') {
        state.setPhase('idle');
      }
    }
    return;
  }

  if (msg.type === 'mode') {
    // Plan/normal mode (row obs-002). A state report, never chat content: the
    // browser must be able to see that edits are prohibited (or that plan mode
    // ended) without it costing a chat bubble. Phase is intentionally untouched
    // — mode is orthogonal to prompt/working/await.
    state.setPlanMode(msg.content === 'plan');
    return;
  }

  if (msg.type === 'running') {
    if (msg.content === 'on') {
      // running:on → working (from any phase that isn't already working;
      // staying working is a harmless no-op). EXCEPT from `card`: a pending
      // blocking ask card means the loop is parked mid-tool, not running, and
      // a reconnect replays running:on AFTER /history already set phase=card,
      // so letting card→working fire would light the 停止 button over a
      // blocked card (the CLI shows no such running state). Hold `card`.
      if (state.phase !== 'card') {
        state.setPhase('working');
      }
    } else {
      // running:off is a NO-OP unless phase === 'working' or 'submitted'.
      // Prevents reconnect reordering from clobbering a stable
      // prompt/card/await (serve-hub sends prompt BEFORE running:off).
      //
      // Destination is auto-aware (peer-reviewed fix for the 空窗 vacuum):
      // in auto mode the loop returns to AWAIT after a turn — prompt.ts
      // redirects to AWAIT BEFORE getInput(), so no 'prompt' broadcast
      // follows, and the idempotent setAuto(true) fires no corrective
      // 'auto:on'. Routing to 'idle' here stranded long-lived clients at
      // idle+auto → the stage row flagged 空窗(疑似失同步) forever. 'await'
      // is the backend's true resting phase when isAutoMode. Manual mode
      // keeps 'idle': PROMPT DOES call getInput() → the imminent 'prompt'
      // broadcast corrects idle→prompt (self-healing within milliseconds).
      if (state.phase === 'working' || state.phase === 'submitted') {
        state.setPhase(state.isAutoMode ? 'await' : 'idle');
      }
    }
    return;
  }

  // NOTE: there is no `card-response` branch here — `card-response` is a
  // CLIENT-ONLY outgoing WS message (sent by chatApi.sendCardResponse), NOT
  // an incoming server message. The optimistic `card-response → working`
  // transition is handled in chatApi.sendCardResponse (store.setPhase('working')
  // before the WS send). The server never broadcasts `card-response` back.

  // C5 fix (plan §7 / gate A3): the wrap-up letterbox path broadcasts 'result'
  // while the frontend phase is 'prompt' (the wrap-up completes AFTER the
  // prompt broadcast). The old default branch flipped prompt → working,
  // killing the send button and stranding the parked-prompt turn ("vacuum
  // working" stage row). In manual mode with phase !== 'working' a 'result'
  // is either the wrap-up letterbox or a straggler from the just-finished
  // turn — display-only: NO phase flip. Under auto mode (the agent is
  // autonomous; a result means the next stage is running) and from
  // working/submitted (genuine work output) the flip behavior is preserved.
  const isWrapUpLetterboxResult = state.phase !== 'working' && state.phase !== 'submitted' && !state.isAutoMode;
  if (!isWrapUpLetterboxResult) {
    if (state.phase === 'prompt' || state.phase === 'card') {
      state.setPhase('working');
    }
  }
  // Synthetic messages (machine-originated briefs: hook engine, debug
  // evaluator) update the phase (a hook brief still
  // proves the agent is working) but are NOT pushed into the chat log —
  // they are routine machinery output, not LLM/user content. The /history
  // path filters them identically in main.ts fetchHistory().
  if (msg.synthetic) return;
  // A ROW THE LOG ALREADY HOLDS, BY JOURNAL IDENTITY. Every projected row
  // carries the `seq` of the transcript record it came from, on both paths
  // (/history and the live socket). A frame whose seq is already on screen is
  // the SAME row arriving a second time — the duplicate bubble the user sees
  // (and Vue reports as `Duplicate keys found: "id:221"`). The seq gate in
  // ws.onmessage cannot catch it: a /history 200 that lands while frames are in
  // flight re-adopts the snapshot, and a live frame for a record the snapshot
  // already contained then arrives afterwards. Guard at the single insert
  // chokepoint, so no caller can create the duplicate.
  if (typeof msg.seq === 'number' && state.messages.some((m) => m.seq === msg.seq)) return;
  // THE PLACEHOLDER'S BRIEF. A `brief()` line is what the composer echoes
  // while the agent works, so the latest one is recorded HERE — past every
  // early return above (state frames, the seq gate, the /clear epoch) — and
  // before the row lands in either surface. Placement is the rule: a brief
  // that the user's own /clear cut must not come back as a hint, and it must
  // work for the live frame and the /history fold alike (both call this
  // function). `brief()` always passes its tool tag as the label, so the
  // label is the discriminator; teammate lines (`@name/brief`) describe a
  // child's work, not the lead's, and are deliberately excluded.
  if (msg.label === 'brief') state.setBrief(msg.content ?? '');
  /**
   * Did the LAST `/clear` remove this row? — the LIVE-frame form.
   *
   * The /history path compares against a SERVER-STATED boundary, but a live
   * frame that was in flight when the clear happened has no such statement: it
   * arrives after `clear-history` emptied the log, carrying the seq of a record
   * the clear cut. Without this gate the replayed pre-clear frame re-appends the
   * bubble the user just cleared — the resurrection, on the live path.
   *
   * The client therefore records the HIGHEST seq it had rendered at the moment
   * the `clear-history` frame arrived: everything at or below it was cleared.
   * Kept pure and DOM-free so the rule is testable (see display-cursor tests).
   */
  if (msg.label?.startsWith('@')) {
    // THE ACCORDION HAS THE SAME IDENTITY PROBLEM AS THE LOG. Teammate rows are
    // appended without going through insertRow's id/chokepoint, so a re-broadcast
    // (reconnect replay, a duplicated fan-out) doubled the teammate line in the
    // accordion while the main log stayed correct. Same rule, same identity: a
    // seq the accordion already holds is the same record arriving again.
    if (typeof msg.seq === 'number' && state.teammateMessages.some((m) => m.seq === msg.seq)) return;
    state.teammateMessages.push(msg);
  } else {
    // THE SENDER'S OWN ECHO. A user row arriving with a `seq` is the journaled
    // copy of a submission this page already showed optimistically (main.ts
    // sendInput/sendSteer). The seq gate cannot dedupe them — the echo has no
    // journal identity — so replace it in place instead of appending beside it.
    // Found by a real-machine run: one prompt, two bubbles, on the sender only.
    const reconciled = reconcileOptimisticUserRow(state.messages, msg);
    if (reconciled) {
      state.messages.splice(0, state.messages.length, ...reconciled);
    } else {
      insert(msg);
    }
  }
}
