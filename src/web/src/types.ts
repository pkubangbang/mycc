/**
 * types.ts - Shared type definitions for the mycc web chat UI
 */

import type { CrossroadCardWire } from '../../loop/crossroad-card';
import type { AskWire } from '../../loop/ask-spec';
import type { AskKind } from '../../loop/question-center';
import type { PathScopeAsk } from '../../loop/path-scope-ask';

export type MessageType =
  | 'user'
  | 'log'
  | 'warn'
  | 'error'
  | 'result'
  | 'prompt'
  | 'system'
  | 'card'
  | 'chat-flow'
  | 'steer-state'
  | 'question-state'
  | 'clear-history'
  | 'file-upload'
  | 'file-flush'
  | 'auto'
  | 'mode'
  | 'running'
  /**
   * The one frame that is NOT transcript state: the `auto-commit` reply/
   * broadcast. It is listed here so the parse-site guard in main.ts narrows
   * against a real union member; its payload lives on {@link AutoCommitFrame}.
   */
  | 'auto-commit';

/**
 * The `auto-commit` frame — the ONLY frame that is not transcript state.
 *
 * It is both the reply to a single `auto-commit-get` and the broadcast after a
 * write, so it carries no `seq` and no `content`; it is consumed before
 * `applyServerMessage` and mirrored into the store.
 *
 * `requestId` is the fence between the two roles: a reply echoes the id of the
 * read it answers, a broadcast carries `null`. The client applies a reply only
 * when the id matches the read still outstanding, so an answer to an older
 * request can never repaint a panel the user has since edited.
 *
 * `branches: null` means the backend has no allow-list provider (unknown),
 * which is deliberately different from `[]` (deny-all) — the editor must not
 * render "nothing is allow-listed" when the truth is "nobody is home".
 */
export interface AutoCommitFrame {
  type: 'auto-commit';
  branches: string[] | null;
  /** Echo of the `auto-commit-get` this answers; `null` on a broadcast. */
  requestId: string | null;
}

export interface ChatMessage {
  type: MessageType;
  content: string;
  /** Unique id for stable v-for keys (incrementing counter). Optional for
   *  history-loaded messages that predate the id scheme. */
  id?: number;
  timestamp?: number;
  /**
   * Monotonic journal sequence, shared by the LIVE socket frame and the
   * /history row for the same record (see JsonlTranscriptWriter.seq).
   *
   * This is the cursor identity: the highest value rendered so far tells the
   * client what it has definitely seen, and a re-fetch after the socket opens
   * revalidates against it. Absent on records written before the field existed
   * and on non-journal frames (prompt/steering/mode state), which carry no
   * history position.
   */
  seq?: number;
  /**
   * A LOCAL echo of a submission the server has not journaled yet.
   *
   * It exists so the sender sees their line instantly — the journal write can sit
   * behind a whole LLM turn. It is NOT a data path: the journaled row that comes
   * back carries the real `seq`, and reconcileOptimisticUserRow() REPLACES this
   * bubble with it. Without that replacement the same prompt rendered twice on
   * the sender's screen (the seq gate cannot dedupe a row that has no identity).
   */
  optimistic?: boolean;
  /** tool/module tag (e.g. 'assistant', 'brief', 'question', 'bash').
   *  Shown as [HH:MM:SS] [label] header above the content, mirroring the
   *  terminal brief format. Absent for raw verbose logs. */
  label?: string;
  /** Tool intent/description (e.g. "RUN USER TO list project files" for bash).
   *  When present, rendered as an outlined box above the bubble content. */
  detail?: string;
  /** Machine-originated brief (hook engine, debug evaluator
   *  bookkeeping) — hidden from the chat log by the synthetic filter in
   *  message-dispatch.ts / fetchHistory(). Omitted for normal messages. */
  synthetic?: boolean;
  /** Card payload — present when type === 'card'. Drives CardItem.vue.
   *  Populated by applyServerMessage when a card wire message arrives (see
   *  the top-level cardId/query/kind fields below); persisted onto messages
   *  pushed into `state.messages` and replayed via /history. */
  card?: CardPayload;
  /** Stable steering-note id — present only on 'steer-state' broadcasts, so the
   *  frontend can key duplicate-text notes by id and target them for the
   *  boomerang 'steer-resolve' API. */
  steerId?: number;
  /**
   * Queue REVISION carried by a 'steer-state' broadcast (and by /history as
   * `steeringRevision`). Monotonic per serve process; the client adopts a
   * snapshot only when it is newer than the one it holds. See
   * src/loop/steering-manager.ts (revisioned snapshots).
   */
  steeringRevision?: number;
  /** The full steering queue carried by a 'steer-state' broadcast. */
  notes?: SteeringNote[];
  /** QuestionDock: queue REVISION carried by a 'question-state' broadcast
   *  (and by /history as `questionRevision`). Same adoption rule as
   *  steeringRevision. */
  questionRevision?: number;
  /** QuestionDock: the full pending-question queue carried by a
   *  'question-state' broadcast. Teammate questions only — a lead-side ask is
   *  a blocking card (see docs/question-dock-prototype.md §3.4). */
  questions?: PendingQuestion[];
  /** Chat-flow: append-only event log (ask events carry the question). */
  events?: ChatFlowEvent[];
  /** Chat-flow: append-only decision log (paired to events by questionId). */
  decisions?: ChatFlowDecision[];
  /** Chat-flow high-water marks for incremental sync. */
  lastEventSeq?: number;
  lastDecisionSeq?: number;
  /**
   * STRUCTURED crossroad card — attached to the ONE crossroad note (see
   * src/loop/crossroad-card.ts). Carries the drafted directions, which one was
   * chosen and the resolved outcome, so the log view can render rows instead
   * of re-parsing the markdown `content` (which stays the plain-text fallback
   * for history-only readers and the terminal).
   */
  crossroad?: CrossroadCardWire;
  // ── Card wire fields (top-level on an incoming 'card' message) ──
  // The backend broadcasts cards using the flat CardMessage shape
  // (serve-hub.ts: CardMessage has type/cardId/query/kind/options/...), so an
  // incoming WS card message carries these at the top level — NOT nested
  // under `card`. applyServerMessage reads them here and then assembles a
  // `card` payload onto the persisted message. Declared optional so every
  // other MessageType stays a valid ChatMessage without these fields.
  cardId?: string;
  /** Chat-flow questionId this card answers; the decision log is keyed by it. */
  questionId?: string;
  query?: string;
  kind?: CardKind;
  options?: CardOption[];
  initialContent?: string;
  placeholder?: string;
  pathscope?: PathScopePayload;
}

export type ConnectionStatus = 'connected' | 'disconnected' | 'reconnecting';

/** The 6 phases of the web UI interaction state machine. Re-exported here
 *  (canonical definition in `stores/chat-store.ts`) so components importing
 *  from `types.ts` can type-check against it without a circular import.
 *
 *  | Phase       | Meaning                                       | Server signal(s)         |
 *  |-------------|-----------------------------------------------|--------------------------|
 *  | `idle`      | Transient vacuum between `running:off` & next  | (gap)                    |
 *  | `submitted` | Send→running gap; backend doing post-input LLM | (client optimistic)      |
 *  | `working`   | Agent actively processing (running:on)        | `running:on`             |
 *  | `prompt`    | Waiting for user input                        | `prompt` + `running:off` |
 *  | `card`      | Interactive card pending response             | `card`                   |
 *  | `await`     | Auto mode, idle, waiting for events           | `auto:on` (no running)   |
 *
 *  See `docs/webui/webui-phase-fsm-design.md` §2.2. */
export type WebuiPhase = 'idle' | 'submitted' | 'working' | 'prompt' | 'card' | 'await';

/** A steering note with a stable id, so duplicate text can be targeted
 *  individually (per-note discard/send keyed by id, not text). */
export interface SteeringNote {
  id: number;
  text: string;
}

/** Chat-flow event (replica of src/loop/chat-flow.ts ChatEvent). */
export interface ChatFlowEvent {
  seq: number;
  at: number;
  kind: 'user' | 'assistant' | 'tool' | 'ask';
  questionId?: string;
  ask?: import('../../loop/question-center').AskSpec;
  text?: string;
}

/** Chat-flow decision (replica of src/loop/chat-flow.ts ChatDecision). */
export interface ChatFlowDecision {
  seq: number;
  at: number;
  questionId: string;
  answer: string;
}

/** A pending teammate question, replica of the server's question-center
 *  queue entry (src/loop/question-center.ts). Mirrors SteeringNote's
 *  revisioned-snapshot adoption rule via `adoptQuestions`. */
export interface PendingQuestion {
  id: number;
  sender: string;
  reqId: number;
  query: string;
  options?: { onEsc?: string; onEnter?: string };
}

/**
 * The reactive state surface exposed to components. This mirrors the Pinia
 * store's state + derived getters (`stores/chat-store.ts`). The `phase` enum
 * is the single source of truth; `isWaiting` / `isRunning` / `hasPendingCard`
 * / `hasReview` are **derived** from it (read-only projections that can never
 * reach an invalid combination). `isAutoMode` is an **orthogonal boolean**
 * (not derived from `phase === 'await'`).
 *
 * Components receive this as a `state` prop (typed `ChatState`). In practice
 * the prop is the Pinia store instance, whose reactive refs/computeds satisfy
 * this interface. The store's `setPhase` / `setAutoMode` actions are NOT part
 * of this interface — components read state and call `chatApi` to mutate; only
 * `applyServerMessage` and `chatApi` call the store actions directly.
 */
export interface ChatState {
  messages: ChatMessage[];
  inputText: string;
  /** The single source of truth for the interaction state machine. */
  phase: WebuiPhase;
  /** Derived: `phase === 'prompt' || phase === 'card'`. True when a prompt OR
   *  card is pending user input (input box enabled). Read-only projection. */
  isWaiting: boolean;
  /** Derived: `phase === 'working' || phase === 'submitted'`. True while the
   *  agent is actively working, INCLUDING the send→running gap. Read-only. */
  isRunning: boolean;
  /** Orthogonal boolean (NOT derived from phase): true while the lead is in
   *  autonomous (auto) mode. The PROMPT stage is replaced by an AWAIT stage
   *  that blocks for mail/teammate/steering events instead of prompting, so
   *  the chat input box stays ENABLED for steering even when neither
   *  isWaiting nor isRunning are true (the steady AWAIT state broadcasts
   *  neither). Input in auto mode is always a steering note (queued, consumed
   *  at the next COLLECT) — never a fresh prompt. Set by a backend 'auto'
   *  broadcast on every flag flip + on WS connect. */
  isAutoMode: boolean;
  /** Plan/normal mode of the lead, mirrored from the backend `mode` broadcast.
   *  Plan mode refuses edits except the allowed file, so the browser user needs
   *  to SEE it — otherwise a refused instruction looks like a broken agent.
   *  Set on every mode change + on WS connect (serve-hub replays it). */
  isPlanMode: boolean;
  connectionStatus: ConnectionStatus;
  /** true when a retry prompt is pending (network failure / error recovery) */
  showRetry: boolean;
  /** Derived: `phase === 'card'`. True when an interactive card (ask()) is
   *  pending a response. While true, the main chat input box is disabled so
   *  the user replies on the card itself — otherwise dialog input would be
   *  silently dropped (the agent is blocked in TOOL state awaiting the card
   *  resolver, not PROMPT state). Read-only projection. */
  hasPendingCard: boolean;
  /** Derived: `pendingSteeringReview.length > 0`. True when the steering
   *  review "继续…" card has notes pending. Read-only projection. */
  hasReview: boolean;
  /** 详细日志 toggle (default off). When off, only user-facing lines are shown
   *  (user, result/assistant, brief, question, prompt). When on, all logs
   *  (verbose tool output, warnings, errors) are shown too. */
  verboseLogs: boolean;
  /**
   * The LIVE auto-commit allow-list, encoded (`branch` | `branch:autoAdd`),
   * mirrored from the backend's `auto-commit` frame. `null` until the first
   * frame arrives, or when the backend has no provider — distinct from `[]`,
   * which means every branch is denied. Read-only here: the editor composes
   * slash commands, it never mutates this.
   */
  autoCommitBranches: string[] | null;
  /** Whether the serving process runs with `-v` (from /config `verbose`).
   *  CAPABILITY only: gates whether the 详细日志 toggle is rendered at all.
   *  It never turns `verboseLogs` on — the button is the sole entry point, and
   *  without `-v` the backend emits no unlabelled rows for it to reveal. */
  verboseAvailable: boolean;
  /** Whether this serve instance is persistent (headless daemon — no
   *  terminal fallback). When true, the StatusBar renders 重启 (restart-webui)
   *  instead of 退出 (exit); fetched from /config at app load. Defaults to
   *  false so a fetch failure degrades to the safe 退出 button. */
  persistent: boolean;
  /** The serving instance's identity, rendered by IdentityCard.vue so a user
   *  with several mycc instances open knows which one this page drives. All
   *  three come from /config; null / '' means "not reported yet" (a fetch
   *  failure or an older server), which the card renders as a placeholder —
   *  never a stale value from another instance. */
  identity: InstanceIdentity;
  /** Per-file upload size cap (MB), fetched from the server's /config
   *  endpoint at app load. Defaults to 50 when /config is unreachable. */
  maxUploadMb: number;
  /** Transient error string shown in the StatusBar when a send fails (e.g.
   *  input submitted while the socket isn't OPEN). Cleared on next success. */
  connectionError?: string;
  /** DERIVED: the steering queue MINUS the notes in review — the chips in the
   *  buffer bar. Recomputed by `adoptSteering` (the single adoption rule), never
   *  patched incrementally. A note leaves the bar when the server's queue stops
   *  holding it. */
  steeringBuffer: SteeringNote[];
  /** AUTHORITATIVE steering queue (server-owned) plus the revision it came
   *  from. `adoptSteering(revision, notes)` replaces it only when `revision` is
   *  newer; a stale /history snapshot (or a replayed frame) is ignored, which
   *  is what stops an already-resolved note from coming back. */
  steeringQueue: SteeringNote[];
  steeringRevision: number;
  /** QuestionDock: AUTHORITATIVE pending-question queue (server-owned via
   *  src/loop/question-center.ts) plus its revision. Adopted wholesale by
   *  `adoptQuestions(revision, questions)` only when newer — the same rule
   *  as steering. The dock line and answer dialog are read-only projections
   *  of this array. */
  questionQueue: PendingQuestion[];
  questionRevision: number;
  /** Steering notes the agent left queued when it reached PROMPT — the notes
   *  it never consumed. Surfaced as a temporary "继续…" card inside the chat log
   *  (SteeringReviewCard) so the user can send them as a fresh query or discard
   *  them. Maintained as a SUBSET of `steeringQueue`: `adoptSteering` prunes
   *  entries whose id the server no longer holds (consumed or resolved), so the
   *  card disappears exactly when the server confirms it — no client-side
   *  delivery guessing. Not captured in auto mode (the agent processes steering
   *  automatically, no PROMPT to review at). Purely transient, never persisted
   *  to the message list. */
  pendingSteeringReview: SteeringNote[];
  /** Dark mode toggle (default light). Persisted in localStorage so the
   *  preference survives page reloads. */
  darkMode: boolean;
  /** Debug mode flag. When true, the `window.__myccDebug` seam and the
   *  debug panel are active. This flag is ONLY ever set via the debug seam's
   *  enable()/disable() (there is no persistent UI toggle), so it defaults
   *  off in production and never auto-activates. */
  debugMode: boolean;
  /** Files selected for upload but not yet sent. Cleared on send. */
  pendingFiles: FileInfo[];
  /** Teammate messages routed by the @-prefix label convention — any
   *  message whose `label` starts with `@` is a teammate message and goes
   *  here instead of `messages`. Grouped by teammate name in the accordion
   *  UI (TeammateCard / TeammateDrawer). Survives page refresh / WS
   *  reconnect via the /history replay (approximate persistence — lost on
   *  serve stop/restart, same as the main messageLog). */
  teammateMessages: ChatMessage[];
  /** Monotonic counter bumped on every AUTHORITATIVE /history replacement
   *  (a 200 that splices the chat arrays) and on a session-change clear
   *  (fetchConfig detecting a new sessionId clears the arrays). The ChatLog
   *  collapse watcher observes this so it resets the x/t/trackingTail
   *  window on a replacement EVEN WHEN the filtered length is unchanged
   *  (e.g. the server's 1000-entry cap: old entries leave + new entries
   *  enter → count stays 1000). See #22. */
  historyRevision: number;
  /** The LAST server message seen by applyServerMessage, recorded at the very
   *  top of the function (before any type-specific branching) so EVERY wire
   *  message type — explicitly handled or falling through the default branch
   *  — is observable. Rendered in ChatInput's state-tag row (detailed-logs
   *  mode only) to diagnose isWaiting desync: e.g. which message type flipped
   *  isWaiting back to false after a 'prompt' (the 停止-button steering-buffer
   *  stall investigation). Ephemeral diagnostic scratch — never persisted. */
  lastServerMsg?: { type: string; at: number };
}

export interface FileInfo {
  filename: string;
  data: string;
  mimeType: string;
}

/**
 * The serving mycc instance's identity, as reported by `/config`.
 *
 * Every field is a plain string the browser renders verbatim — no parsing,
 * no inference. `null` means the server did not report it (fetch failed, or
 * an older server), which the identity card renders as a placeholder rather
 * than guessing from a default.
 */
export interface InstanceIdentity {
  /** Active LLM provider ('ollama' | 'deepseek'). */
  provider: string | null;
  /** Chat model the active provider is configured with. */
  model: string | null;
  /** The serving process's workdir (`process.cwd()` on the server). */
  workDir: string | null;
  /** The serve instance's session id (also the IndexedDB cache key). */
  sessionId: string | null;
  /** Per-process boot token: a fresh value on every serve process start, so
   * the client can detect a process restart that REUSES the sessionId — the
   * designed case for `--serve` restarts. Queue revisions are per-process
   * (steering-manager/question-center number from the new process's birth),
   * so a token change requires the same resets a sessionId change performs. */
  bootToken: string | null;
}

/**
 * One clickable chip of the requested path (pathscope cards).
 *
 * The wire shape is the one the ask itself carries — a chip is a segment of
 * `PathScopeAsk.segments` (src/loop/path-scope-ask.ts), never a parallel
 * description of it.
 */
export type PathScopeSegment = PathScopeAsk['segments'][number];

/** The external-path permission ask, carried as data on a `pathscope` card. */
export type PathScopePayload = PathScopeAsk;

/** A single option in a choice/confirm card. */
export interface CardOption {
  label: string;
  value: string;
  /** True if this option is the default (uppercase letter in the bracket
   *  suffix, e.g. `[y/N]` → the 'N' option is default). Rendered with an
   *  accent border + bold font in CardItem.vue so the user sees the
   *  safe/expected choice at a glance. */
  isDefault?: boolean;
}

/** How an interactive card renders — the ask's own mode, not a UI invention. */
export type CardKind = AskKind;

/**
 * Payload for an interactive card (type === 'card'). Rendered by CardItem.vue.
 *
 * DERIVED from the wire type the backend produces (`AskWire`, src/loop/ask-spec.ts):
 * dropping the discriminant and keeping the rest. A field added to the ask or
 * the card wire therefore appears here without a second edit, and a card field
 * the backend does not send cannot be read here at all.
 */
export type CardPayload = Omit<AskWire, 'type'>;
