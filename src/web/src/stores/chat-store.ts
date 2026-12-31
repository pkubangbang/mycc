/**
 * chat-store.ts - Pinia store: the single source of truth for web UI phase
 *
 * Replaces the 4 loose boolean flags (`isWaiting` / `isRunning` /
 * `isAutoMode` / `hasPendingCard`) with a single `phase` enum. Most flags
 * become **derived computed getters** — they can never reach an invalid
 * combination because they are projections of one enum value.
 *
 *   phase (source of truth) → isRunning, hasPendingCard, hasReview (derived)
 *   phase + isAutoMode (orthogonal boolean) → isWaiting (derived)
 *
 * `isAutoMode` stays an **orthogonal boolean**, NOT derived from
 * `phase === 'await'`: `working`-in-auto and `working`-in-manual are the
 * same UI phase, but the diagnostic chip row needs to show the auto flag
 * while running. `await` is the idle-auto phase; `auto:on` while `working`
 * flips the boolean without changing phase.
 *
 * Design doc: `docs/webui/webui-phase-fsm-design.md` (peer-reviewed by DeepSeek
 * `26eec3c3` and glm-5.3-flash `51b87cc7`).
 */

import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type {
  ChatMessage,
  SteeringNote,
  PendingQuestion,
  FileInfo,
  ConnectionStatus,
  InstanceIdentity
} from '../types';

/** The 6 phases of the web UI interaction state machine.
 *
 *  | Phase       | Meaning                                      | Server signal(s)              |
 *  |-------------|----------------------------------------------|-------------------------------|
 *  | `idle`      | Transient vacuum between `running:off` & next | (gap)                        |
 *  | `submitted` | Send→running gap; backend doing post-input LLM | (client-side optimistic)     |
 *  | `working`   | Agent actively processing (confirmed by running:on) | `running:on`            |
 *  | `prompt`    | Waiting for user input                       | `prompt` + `running:off`      |
 *  | `card`      | Interactive card pending response            | `card`                        |
 *  | `await`     | Auto mode, idle, waiting for events          | `auto:on` (no running)        |
 *
 *  `idle` is **transient** — the no-deadlock invariant (chaos-monkey harness)
 *  enforces it must be resolved by the next event. `submitted` is the only
 *  phase with a time-based exit (15s expiry safety net → `idle`). */
export type WebuiPhase = 'idle' | 'submitted' | 'working' | 'prompt' | 'card' | 'await';

export const useChatStore = defineStore('chat', () => {
  // ── Source of truth ──
  const phase = ref<WebuiPhase>('idle');

  // ── Orthogonal boolean (NOT derived from phase — see §2.3) ──
  const isAutoMode = ref(false);
  /** Plan/normal mode mirrored from the backend `mode` broadcast (row obs-002). */
  const isPlanMode = ref(false);

  // ── Orthogonal data (co-occurs with any phase) ──
  //
  // Steering is a REPLICA of a server-owned queue, so it follows one rule:
  // adoptSteering() replaces it wholesale from a versioned snapshot. The two
  // UI surfaces are derived from that one array rather than patched by delta
  // events:
  //   steeringQueue     (authoritative)
  //     ├─ pendingSteeringReview (subset surfaced at PROMPT, pruned to live ids)
  //     └─ steeringBuffer        (the rest — chips in the bar)
  // See src/loop/steering-manager.ts for why the protocol is revisioned.
  const steeringRevision = ref(-1);
  const steeringQueue = ref<SteeringNote[]>([]);
  const steeringBuffer = ref<SteeringNote[]>([]);
  const pendingSteeringReview = ref<SteeringNote[]>([]);
  // QuestionDock replica (src/loop/question-center.ts owns the queue): same
  // revisioned-snapshot rule as steering — adoptQuestions is the ONLY writer,
  // so a stale /history or replayed frame cannot resurrect an answered
  // question, and the dock/dialog never patch incrementally.
  const questionRevision = ref(-1);
  const questionQueue = ref<PendingQuestion[]>([]);
  // Chat-flow DECISION replica (src/loop/chat-flow.ts owns the log): the
  // user's answer to each ask, keyed by questionId. Adopted wholesale from
  // 'chat-flow' frames. An OLD backend never sends the frame, so this stays
  // empty and cards render exactly as before — the new UI degrades safely.
  const decisionByQuestion = ref<Record<string, string>>({});

  /** Adopt a chat-flow decision frame; the newest decision per question wins. */
  function adoptDecisions(decisions: { questionId: string; answer: string }[]): void {
    const next = { ...decisionByQuestion.value };
    for (const d of decisions) next[d.questionId] = d.answer;
    decisionByQuestion.value = next;
  }
  const messages = ref<ChatMessage[]>([]);
  const teammateMessages = ref<ChatMessage[]>([]);
  // Monotonic counter incremented on every AUTHORITATIVE /history
  // replacement (a 200 that splices the chat arrays) and on a session-change
  // clear (fetchConfig detecting a new sessionId clears the arrays — also an
  // authoritative replacement, to empty). The ChatLog collapse watcher
  // observes this so it can reset the x/t/trackingTail window on a
  // replacement EVEN WHEN the filtered length is unchanged (e.g. the
  // server's 1000-entry cap: old entries leave + new entries enter → count
  // stays 1000, but the list was authoritatively replaced and the old
  // window position is invalid). This separates the "replacement boundary"
  // signal from collection cardinality — the watcher no longer has to infer
  // a replacement from a length delta it may not observe. See #22.
  const historyRevision = ref(0);
  const inputText = ref('');
  /**
   * The most recent `brief()` line of this conversation, shown as the
   * composer's placeholder while the agent works — so the user reads the
   * latest progress without scrolling back up.
   *
   * Server-owned (a brief is a journal row), so the single writer is
   * `applyServerMessage` in message-dispatch.ts, which covers BOTH delivery
   * paths (live socket frame and /history fold). `null` = no brief this page has
   * SEEN yet.
   *
   * `null` is not "this conversation has no brief": a reload starts the display
   * cursor at 0 and `/history` then answers with every row of the session, all of
   * which are folded as ALREADY RENDERED — no frame passes through
   * `applyServerMessage`, so no brief is ever recorded. The reader therefore
   * treats this ref as a FAST PATH and falls back to
   * {@link lastBriefInLog}, which derives the answer from the log the page holds.
   *
   * Lifecycle: it is CONVERSATION state, not process state, so every boundary
   * that starts a fresh conversation clears it — `/clear` (the `clear-history`
   * frame / in-stream row), a session or serve-process change (fetchConfig's
   * wholesale reset). A WS drop does NOT clear it: the brief is still the last
   * thing the agent reported.
   */
  const lastBrief = ref<string | null>(null);

  /**
   * The last LEAD brief line of `messages`, or null when the log holds none.
   *
   * This is the reload-proof source of the composer's hint. It exists because
   * `/history` is a WATERMARK request: after a reload every row of the session is
   * already at or below the cursor, so it is folded without reaching the
   * dispatcher and `lastBrief` stays `null` — the placeholder then fell back to
   * "等待回复中…" on every refresh. The truth was on screen the whole time, in the
   * log itself.
   *
   * Bounded and cheap: it walks from the TAIL and stops at the first match, so the
   * usual cost is a handful of rows. `label === 'brief'` is the exact tag
   * `brief()` writes; teammate rows (`@name/brief`) describe a child's work and
   * machine-originated rows (`synthetic`) are hook bookkeeping — neither is the
   * lead's progress. A `/clear` empties the log, so this returns null with no
   * extra reset.
   */
  const lastBriefInLog = computed<string | null>(() => {
    const rows = messages.value;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.label !== 'brief' || row.synthetic) continue;
      const text = (row.content ?? '').trim();
      if (text) return text;
    }
    return null;
  });
  /**
   * The LIVE auto-commit allow-list, encoded (`branch` | `branch:autoAdd`),
   * as pushed by the backend's `auto-commit` frame. Read-only mirror: the
   * 魔法查询 editor renders it and every removal goes back out as a slash
   * command, never as a direct store mutation. `null` = not known yet (or no
   * backend provider), which the editor renders differently from an empty
   * list, because empty means "no branch is authorized".
   */
  const autoCommitBranches = ref<string[] | null>(null);
  /**
   * The `auto-commit-get` id whose reply may still be applied, or null when no
   * read is outstanding. Set on request, cleared by the matching reply.
   *
   * This is the fence that keeps `auto-commit`'s two roles apart: a broadcast
   * (id null) reflects a write that already happened and always applies, while
   * a reply applies only if it answers the read still pending. Without it an
   * answer to a superseded read could repaint the editor with a pre-click copy
   * and resurrect a branch the user just removed.
   */
  const autoCommitRequestId = ref<string | null>(null);
  /**
   * Whether an incoming `auto-commit` frame may update {@link autoCommitBranches}.
   * Exposed so the socket handler owns the correlation decision in one place.
   */
  function shouldAdoptAutoCommitFrame(requestId: string | null): boolean {
    if (requestId === null) return true; // broadcast: a write already landed
    if (requestId !== autoCommitRequestId.value) return false; // stale reply
    autoCommitRequestId.value = null; // this read is satisfied
    return true;
  }
  const pendingFiles = ref<FileInfo[]>([]);
  const connectionStatus = ref<ConnectionStatus>('disconnected');
  const showRetry = ref(false);
  const verboseLogs = ref(false);
  /**
   * Whether this serve process runs with `-v` (from /config `verbose`).
   *
   * Capability flag, NOT a mode switch: it only decides whether the 详细日志
   * toggle is RENDERED. The toggle itself — and therefore everything it
   * reveals — stays off (`verboseLogs` above) until the user clicks it; a
   * verbose process therefore looks identical to a quiet one on first load.
   * Defaults to false so a /config failure hides the button rather than
   * offering one that cannot reveal anything.
   */
  const verboseAvailable = ref(false);
  /** Whether this serve instance is persistent (headless daemon). Defaults
   *  to false so a /config fetch failure degrades to the safe 退出 button. */
  const persistent = ref(false);
  /** The serving instance's identity (provider / model / workdir / session id),
   *  fetched from /config with the same defaults rule as `persistent`: an
   *  all-null record until the server answers, so the identity card shows
   *  placeholders rather than a value inherited from another instance. */
  const identity = ref<InstanceIdentity>({
    provider: null,
    model: null,
    workDir: null,
    sessionId: null,
    // No process identified yet: a null token can never equal a real one, so a
    // first /config answer always counts as a fresh process.
    bootToken: null
  });
  /** Per-file upload size cap (MB), fetched from the server's /config
   *  endpoint. Defaults to 50 so the UI is still usable when /config is
   *  unreachable. Moved here from ChatInput.vue so the fetch is app-level
   *  (alongside persistent) and shared by all components. */
  const maxUploadMb = ref(50);
  /** Transient error string shown in the StatusBar when a send fails (e.g.
   *  input submitted while the socket isn't OPEN). Cleared on next success.
   *  Set by `wsSend` in main.ts; not part of the phase FSM. */
  const connectionError = ref<string | undefined>(undefined);
  // localStorage is only available in the browser; guard for SSR/node tests.
  const darkMode = ref(typeof localStorage !== 'undefined' ? localStorage.getItem('mycc-theme') === 'dark' : false);
  const debugMode = ref(false);
  const lastServerMsg = ref<{ type: string; at: number } | undefined>(undefined);

  // ── Derived flags (projections of `phase` — can never be invalid) ──
  /** True when a prompt OR card is pending user input (input box enabled). */
  const isWaiting = computed(() => phase.value === 'prompt' || phase.value === 'card');
  /** True while the agent is actively working (between submit and next prompt),
   *  INCLUDING the send→running gap (`submitted`). */
  const isRunning = computed(() => phase.value === 'working' || phase.value === 'submitted');
  /** True when an interactive card (ask()) is pending a response. */
  const hasPendingCard = computed(() => phase.value === 'card');
  /** True when the steering review "继续…" card has notes pending. */
  const hasReview = computed(() => pendingSteeringReview.value.length > 0);

  // ── Store actions (single mutation surface — see §2.7) ──
  // Both `applyServerMessage` (server-driven) and `chatApi` (client-initiated
  // optimistic) call these. The store is the single mutation surface; there
  // are two callers but one mutation API.
  function setPhase(newPhase: WebuiPhase): void {
    phase.value = newPhase;
  }
  /** Set the orthogonal auto-mode flag. Entering auto mode (`value === true`)
   *  abandons any pending steering review — the agent processes steering
   *  automatically there, so stranded notes are dropped rather than surfaced. */
  function setAutoMode(value: boolean): void {
    isAutoMode.value = value;
    if (value) pendingSteeringReview.value.splice(0);
  }

  /** Set the plan/normal mode flag (see `isPlanMode`). */
  function setPlanMode(value: boolean): void {
    isPlanMode.value = value;
  }

  /**
   * Record the newest brief line (see {@link lastBrief}). An empty message is
   * not a brief worth echoing as a placeholder, so it leaves the previous one
   * standing rather than blanking the composer hint.
   */
  function setBrief(message: string): void {
    const text = message.trim();
    if (text) lastBrief.value = text;
  }

  /** Forget the brief shown in the placeholder (conversation started over). */
  function clearBrief(): void {
    lastBrief.value = null;
  }

  /**
   * THE adoption rule for the server-owned steering queue.
   *
   * Replaces the old delta protocol (`steer-echo` add / `steer-flush` clear)
   * and, with it, src/web/src/resolve-guard.ts. The invariants it enforces:
   *
   * 1. ORDER — a snapshot is adopted only when its revision is STRICTLY newer.
   *    This is what kills the boomerang: a `/history` response snapshotted
   *    before the user's resolve (or a replayed frame) carries an older
   *    revision and is ignored, instead of splicing the resolved note back
   *    into the bar.
   * 2. REVIEW ⊆ QUEUE — a note still in review whose id the server no longer
   *    holds has been consumed/discarded, so it leaves the card. This is the
   *    whole delivery confirmation: no flush, no guard, no sendIds math. It
   *    also PRESERVES the ESC contract (stop.ts keeps notes queued so they
   *    survive into review) — those ids are still in the snapshot.
   * 3. BUFFER = QUEUE − REVIEW — the bar is a projection, never an independent
   *    copy, so the two surfaces cannot disagree or duplicate an id.
   *
   * @returns true when the snapshot was adopted, false when it was stale.
   */
  function adoptSteering(revision: number, notes: SteeringNote[]): boolean {
    if (revision <= steeringRevision.value) return false;
    steeringRevision.value = revision;
    steeringQueue.value = notes.slice();
    const liveIds = new Set(notes.map((n) => n.id));
    const inReview = new Set(pendingSteeringReview.value.filter((n) => liveIds.has(n.id)).map((n) => n.id));
    pendingSteeringReview.value = pendingSteeringReview.value.filter((n) => inReview.has(n.id));
    steeringBuffer.value = steeringQueue.value.filter((n) => !inReview.has(n.id));
    return true;
  }

  /**
   * Forget the adopted revision (session change / new serve process).
   *
   * The revision is per-PROCESS, so a client that outlives the process must
   * reset it or every subsequent snapshot (starting again at 1) would look
   * stale and the bar would freeze empty forever.
   */
  function resetSteering(): void {
    steeringRevision.value = -1;
    steeringQueue.value = [];
    steeringBuffer.value = [];
    pendingSteeringReview.value = [];
  }

  /**
   * QuestionDock adoption — the ONE writer of questionQueue, mirroring
   * adoptSteering's revision gate. A stale /history snapshot or replayed
   * frame cannot re-insert a question the user already answered.
   *
   * Teammate questions only: a lead-side ask is a blocking card rendered in
   * the chat log (CardItem), never a dock row, so there is no ask queue to
   * adopt (docs/question-dock-prototype.md §3.4).
   * @returns true when the snapshot was adopted, false when it was stale.
   */
  function adoptQuestions(revision: number, questions: PendingQuestion[]): boolean {
    if (revision <= questionRevision.value) return false;
    questionRevision.value = revision;
    questionQueue.value = questions.slice();
    return true;
  }

  /** Forget the adopted question revision (session change / new process). */
  function resetQuestions(): void {
    questionRevision.value = -1;
    questionQueue.value = [];
  }

  /**
   * Move every still-queued note into the review card (called at PROMPT).
   * Ids are deduped, so a re-delivered `prompt` (reconnect re-send) cannot
   * stack a second card for the same note. In auto mode the notes are
   * ABANDONED instead — the agent processes steering there, there is no
   * review to do.
   */
  function populateSteeringReview(): void {
    if (isAutoMode.value) {
      // Auto mode ABANDONS the review: the agent consumes steering itself, so
      // the notes stay chips in the bar (they are still queued) and no card is
      // surfaced.
      pendingSteeringReview.value.splice(0);
      steeringBuffer.value = steeringQueue.value.slice();
      return;
    }
    const seen = new Set(pendingSteeringReview.value.map((n) => n.id));
    for (const note of steeringQueue.value) {
      if (seen.has(note.id)) continue;
      seen.add(note.id);
      pendingSteeringReview.value.push(note);
    }
    steeringBuffer.value = steeringQueue.value.filter((n) => !seen.has(n.id));
  }

  return {
    // source of truth
    phase,
    // orthogonal
    isAutoMode,
    isPlanMode,
    steeringBuffer,
    steeringQueue,
    steeringRevision,
    questionQueue,
    questionRevision,
    decisionByQuestion,
    adoptDecisions,
    pendingSteeringReview,
    messages,
    teammateMessages,
    historyRevision,
    inputText,
    lastBrief,
    lastBriefInLog,
    autoCommitBranches,
    autoCommitRequestId,
    shouldAdoptAutoCommitFrame,
    pendingFiles,
    connectionStatus,
    showRetry,
    verboseLogs,
    /** Whether the 详细日志 toggle should be offered (serve process runs -v).
     *  Capability only — never implies verboseLogs is on. */
    verboseAvailable,
    connectionError,
    darkMode,
    debugMode,
    lastServerMsg,
    persistent,
    identity,
    maxUploadMb,
    // derived
    isWaiting,
    isRunning,
    hasPendingCard,
    hasReview,
    // actions
    setPhase,
    setAutoMode,
    setPlanMode,
    setBrief,
    clearBrief,
    adoptSteering,
    resetSteering,
    populateSteeringReview,
    adoptQuestions,
    resetQuestions
  };
});

/** Type alias for the store instance — used by `applyServerMessage` and
 *  `chatApi` so they can call `store.setPhase()` / `store.setAutoMode()`
 *  without importing the store (keeps message-dispatch.ts DOM-free and
 *  testable in node via a stub). */
export type ChatStore = ReturnType<typeof useChatStore>;
