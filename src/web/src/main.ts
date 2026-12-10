/**
 * main.ts - Web UI entry point (HMR-persistent layer)
 *
 * This module is NEVER hot-replaced by Vite. It owns:
 * - The Pinia chat store (module-level, survives component HMR)
 * - The WebSocket connection (module-level)
 * - The chatApi object exposed to components
 *
 * Vue components (App.vue + children) auto-HMR via @vitejs/plugin-vue:
 * their render functions are replaced while the Pinia store is preserved.
 * Because the store lives here (not in any component), editing a component
 * while the Web UI is running is safe — the WebSocket stays connected and
 * the chat history is not lost.
 *
 * "NEVER hot-replaced" is a property of Vite's HMR, not something this file
 * enforces: nothing under src/web calls `import.meta.hot.accept()`, so Vite
 * has no way to hot-swap a module and always performs a FULL RELOAD when any
 * file changes. That reload gives this module a fresh `window`, a fresh Pinia
 * and a fresh socket, which is why editing during a session is safe — the chat
 * history is re-fetched rather than duplicated. If an `accept()` handler is
 * ever added below this entry, that guarantee is lost and the module-scope
 * state (socket, store, render cursor) would need explicit hand-lining.
 */

import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import type { App as VueApp } from 'vue';
import App from './App.vue';
import type { ChatMessage, CardOption, FileInfo, SteeringNote, PendingQuestion, AutoCommitFrame } from './types';
import { applyServerMessage } from './message-dispatch';
import type { DispatchState } from './message-dispatch';
import { registerDebugSeam } from './debug';
import { ensureHighlighterReady } from './highlight';
import { useChatStore } from './stores/chat-store';
import { maxSeqOf, advanceCursor, adoptHistorySnapshot, isAlreadyRendered, withoutClearedRows } from './display-cursor';
import {
  FrameRing,
  recordFrame,
  toDumpMessage,
  buildClientSlice,
  mergeDump,
  serializeDump,
  dumpFilename,
  dumpSummaryLine,
  DUMP_FORMAT
} from './dump';
import type { ClientFrame, ClientDumpSlice, WebuiDump } from './dump';
import { readCachedChatlog, writeCachedChatlog, clearCachedChatlog, buildCacheKey } from './chatlog-cache';
import type { ChatlogCacheRecord } from './chatlog-cache';
import './style.css';

// Pinia + chat store — survives HMR (module-level, not in any component).
// useChatStore() runs here OUTSIDE any component setup, so Pinia requires an
// explicitly-activated instance: createPinia() only *creates* the pinia —
// the "active pinia" is installed by app.use(pinia) (bottom of this file,
// too late for this module-level call) or by setActivePinia(). Without the
// activation, getActivePinia() throws "no active Pinia" at page load and the
// whole Web UI fails to boot.
//
// HMR: this block is MODULE SCOPE, so it re-runs on a hot re-execution BEFORE
// any guard inside the bootstrap below can run. Left unguarded that creates a
// SECOND Pinia with a fresh EMPTY store, and the newly exported `chatApi`
// binds to it while the mounted app keeps rendering the old store — input
// written through the new instance would vanish. The store is therefore
// cached on `window` and reused, so every re-execution sees the SAME pinia.
type HmrSingleton = { pinia?: ReturnType<typeof createPinia> };
const singleton = window as unknown as HmrSingleton;

const pinia = singleton.pinia ?? (singleton.pinia = createPinia());
setActivePinia(pinia);
const store = useChatStore();

// Monotonic id counter for stable v-for keys (avoids array-index keys that
// break when messages are filtered/inserted). See ChatLog.vue.
let msgIdCounter = 0;
function nextId(): number {
  return ++msgIdCounter;
}

// pendingSteeringReview lifecycle: notes surfaced as the "继续…" card persist
// across PROMPT cycles until the server stops holding them (consumed, or the
// user resolved them). They are populated at the moment a 'prompt' message
// transitions to the `prompt` phase, FROM the authoritative snapshot
// (`steeringQueue`), and pruned by every later snapshot adoption — so a card
// can never show a note the backend no longer queues. Not captured in auto
// mode (the agent processes steering automatically there). Kept across a WS
// drop so the reconnect's snapshot can rebuild it.

/**
 * Whether a given message should be shown given the current 详细日志 setting.
 *
 * The architecture guarantees a clean split:
 *   - brief() ALWAYS passes a label (its `tool` tag, e.g. 'bash', 'brief',
 *     'question', 'tool', 'hook', 'session'…). These are user-facing status
 *     lines and the letterbox reply (label 'assistant') — always visible.
 *   - verbose() and raw log/warn/error calls NEVER pass a label. These are
 *     operational/tool detail — hidden when 详细日志 is off.
 *
 * So: any message WITH a label is shown unconditionally; messages WITHOUT a
 * label are shown only when verboseLogs is on. User/prompt bubbles are
 * always visible regardless.
 */
export function isMessageVisible(msg: ChatMessage, verboseLogs: boolean): boolean {
  if (verboseLogs) return true;
  // User and prompt bubbles always show (drive input state)
  if (msg.type === 'user' || msg.type === 'prompt') return true;
  // Cards always show (they demand interaction)
  if (msg.type === 'card') return true;
  // Any labeled line is a brief/assistant/question status line — always show
  if (msg.label) return true;
  // History-loaded assistant replies have type 'result' but may lack a label
  // (old transcripts). Treat them as always-visible user-facing content.
  if (msg.type === 'result') return true;
  // Unlabeled raw logs/warns/errors/system → hidden when verbose off
  return false;
}

// WebSocket — survives HMR (module-level)
let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let mountedApp: ReturnType<typeof createApp> | null = null;

// ── Chatlog cache (lock-screen instant wake) ──
// The current wire session id (the IndexedDB cache key). Set from /config at
// load; null when no wire session (caching is skipped — no stable key to bind
// a log to, and a foreign log must never be shown).
let sessionId: string | null = null;
// The serving process's per-process boot token from /config (serve-web-stack
// generates one per process). A token CHANGE with the SAME sessionId means a
// `--serve` restart that reuses the session: queue revisions renumbered, so
// fetchConfig performs the wholesale reset (see the fetchConfig guard).
let bootToken: string | null = null;
// sendRetry's own 15s submitted-expiry timer (ChatInput's justSubmitted latch
// only arms for sendInput; see sendRetry for why retry needs its own).
let retrySubmitTimer: ReturnType<typeof setTimeout> | null = null;
// The ETag the server last sent for /history. Sent back as If-None-Match on
// the next fetch so an unchanged history returns 304 (0 bytes) and the
// hydrated-from-cache copy stays on screen. Null until the first successful
// /history response sets it.
let lastHistoryEtag: string | null = null;
// Whether the client has made LOCAL optimistic changes since the last
// authoritative /history snapshot (sendInput / sendSteer / sendRetry append
// a user bubble BEFORE wsSend). A 304 means "the server's history is
// unchanged since the ETag" — but if we appended a message the server never
// received (e.g. the WS send raced with a disconnect and was lost), a 304
// would wrongly validate our optimistic copy as authoritative. So when
// historyDirty is true, fetchHistory() drops the ETag (sends no
// If-None-Match) to force a 200, then clears the flag once the authoritative
// snapshot replaces the store. Contract: 304 is valid only when the client
// has made no local changes since the last authoritative snapshot.
let historyDirty = false;
/**
 * The highest journal `seq` this page has RENDERED — the display cursor.
 *
 * Every chat row arrives with the `seq` the writer stamped, on BOTH paths: the
 * /history snapshot and the live socket (see JsonlTranscriptWriter and
 * ServeHub.broadcastDisplayRecord, which use the same projection). That gives
 * the page one number that means "everything up to here is on screen".
 *
 * Why it exists: /history is fetched BEFORE the socket opens, so records
 * journaled in that window are in neither. The server does not replay history
 * over the socket, so the gap would be silent. The watermark closes it: after
 * `onopen` the page re-validates /history, and because every row carries its
 * `seq` a duplicate cannot be introduced by re-rendering the overlap.
 *
 * 0 means "nothing journaled has been seen yet" (a fresh page before the first
 * snapshot). Records predating the field carry no seq and do not move it.
 */
let lastRenderedSeq = 0;

/**
 * The `/clear` BOUNDARY this page last learned from the SERVER, as the highest
 * journal `seq` the last `/clear` removed (0 = no clear stated).
 *
 * SERVER-STATED, NOT PAGE-LOCAL: it comes from the `/history` payload
 * (`clearBoundarySeq`, see computeClearBoundarySeq in serve-history.ts) and is
 * refreshed on every 200 — including the first one after an IndexedDB
 * hydration. That is the whole point: the epoch used to be this page's own
 * watermark at the instant the live `clear-history` frame arrived, which a
 * second tab, a sleeping tab or a reload never saw at all. Those pages had no
 * epoch, so their merge re-adopted the cleared conversation out of the stale
 * cache and persisted it back — a STICKY resurrection.
 *
 * `clear-history` frames no longer record anything here: the server states the
 * boundary authoritatively on the next snapshot, and two mechanisms that can
 * disagree are how the original bug arose. The frame still empties the visible
 * log (message-dispatch.ts) — that stays, since it is what makes the clear feel
 * immediate.
 *
 * A row with `seq <=` this was cut and must never be re-admitted, on EITHER
 * side of a merge (see withoutClearedRows in display-cursor.ts).
 */
let clearBoundarySeq = 0;

// ── Diagnostic frame rings (`window.$webui.dump()`, see dump.ts) ──
//
// Two bounded rings of what crossed this socket, kept for a MANUAL post-
// incident capture. They are recorded here, in main.ts, rather than inside the
// dispatch module, for one reason: the INBOUND ring must be written BEFORE the
// `isAlreadyRendered` gate below. A frame that gate drops is a frame this page
// deliberately ignored — and "the server sent it and the page threw it away" is
// exactly the evidence a duplicate-row investigation needs, so recording after
// the gate would erase the witness.
//
// Cost when nobody dumps: one array push plus a cap check per frame.
const framesIn = new FrameRing();
const framesOut = new FrameRing();
/** Socket opens since page load — churn hides frame races, so the dump reports it. */
let socketOpens = 0;

/** Record an outbound frame. `sent=false` means it never left the page. */
function recordOutbound(data: object, sent: boolean): void {
  framesOut.push(recordFrame(data, 'out', { sent }));
}

// Serialize cache writes so they complete in CALL ORDER, not whichever
// IndexedDB transaction happens to finish first. Without this, two
// fire-and-forget writes from different lifecycle paths (e.g. ws.onclose
// then a /history 200, or beforeunload + visibilitychange firing close
// together) can settle out of order: a NEWER snapshot (B) lands first,
// then an OLDER snapshot (A) overwrites it → a stale-regression cache.
// Each write is chained onto the previous one's promise, so the write that
// was started last always completes last and wins. The chain is failure-
// tolerant: a rejected/void write never breaks the chain for the next one.
let lastCacheWrite: Promise<void> = Promise.resolve();

/**
 * Persist the current store chatlog (messages + teammateMessages) to the
 * IndexedDB cache under `sessionId`. No-op when there is no session key
 * (buildCacheKey returns null). Serialized via `lastCacheWrite` so the
 * latest call always wins the cache (see the comment above). Fire-and-
 * forget from the caller's perspective: returns void and never throws, so
 * it is safe to call from the hide/unload/disconnect paths.
 */
function persistChatlog(): void {
  const key = buildCacheKey(sessionId);
  if (!key) return;
  // Slice to snapshot the current arrays — the I/O is async and the store
  // may keep mutating; we want to persist the state AT this call site.
  // Optimistic echoes are page-owned, not history: they carry no journal seq
  // and exist only until the journal replaces them (reconcileOptimisticUserRow).
  // Persisting one would hydrate a lost send back on every reload and keep it
  // in the cache forever. `adoptHistorySnapshot` already dropped every
  // not-yet-journaled echo from the store; this filter is the second line of
  // defence for a send that happens between the adoption and this write.
  const messages = store.messages.filter((m) => m.optimistic !== true);
  const teammateMessages = store.teammateMessages.slice();
  // Chain this write after the previous one. `.catch(() => {})` on the
  // predecessor guarantees a prior failure can never reject this chain.
  // The chained write still resolves void on any internal failure
  // (writeCachedChatlog never rejects), so the chain stays healthy.
  // Persist the DISPLAY CURSOR in the same write as the rows. The two are one
  // fact — "these rows are on screen" and "everything up to seq N has been
  // rendered" — and hydrating them apart re-admits rows the page already drew:
  // a refresh or HMR remount restored the rows but restarted the watermark at 0,
  // so the live stream re-delivered them and the same record appeared twice
  // (the transient duplicate bubbles, gone after the next /history 200).
  const cursor = { lastRenderedSeq, lastHistoryEtag };
  lastCacheWrite = lastCacheWrite
    .catch(() => {})
    .then(() => writeCachedChatlog(key, messages, teammateMessages, cursor));
}

/**
 * Hydrate the store from the IndexedDB cache BEFORE the first render, so a
 * lock-screen wake shows the prior chatlog instantly instead of a blank
 * screen + full re-fetch. No-op when there is no session key or no cached
 * record (the first render then waits for /history as before).
 *
 * Only the durable chat arrays are restored here — NOT the transient phase
 * / steering buffer / running state. Those come from /history (which runs
 * next) and the live WS; restoring them from a stale cache would show a
 * dead "停止" button or stale buffer bar until the server responds.
 */
async function hydrateFromCache(): Promise<void> {
  const key = buildCacheKey(sessionId);
  if (!key) return;
  const record: ChatlogCacheRecord | null = await readCachedChatlog(key);
  if (!record) return;
  // Replace the store arrays with the cached snapshot. Splice (not
  // reassignment) so Pinia reactivity propagates to mounted components.
  store.messages.splice(0, store.messages.length, ...record.messages);
  store.teammateMessages.splice(0, store.teammateMessages.length, ...record.teammateMessages);
  // Normalize IDs on cached messages that lack one (#25), mirroring the
  // fetchHistory() 200 path. A cached snapshot may contain legacy messages
  // predating the id scheme; without an id, messageKey falls back to a
  // window-relative "<ts> <label> #<index>" key, which shifts when loadMore
  // prepends older messages → the loadMore scroll anchor
  // (querySelector('[data-msg-key=...]')) can no longer relocate the anchor
  // and the scroll-restore silently no-ops. Assigning a stable nextId() here
  // makes the key "id:<id>" and window-independent, so the anchor key is
  // stable across loadMore — same invariant fetchHistory already enforces.
  for (const m of store.messages) {
    if (typeof m.id !== 'number') m.id = nextId();
  }
  for (const m of store.teammateMessages) {
    if (typeof m.id !== 'number') m.id = nextId();
  }
  // RESTORE THE DISPLAY CURSOR WITH THE ROWS.
  //
  // The rows above are the rows the page had RENDERED, and the cached watermark
  // is the highest seq among them. Seeding it here is what stops the live
  // stream from re-delivering them: the rows arrive from /history as
  // `seq > snapshotMax` (a merge) and from the socket as `seq > lastRenderedSeq`
  // (the cursor gate) — with the watermark at its default 0 the second test
  // admits every frame it was meant to suppress, and the page draws the same
  // record again.
  //
  // A LEGACY record (written before the field existed) has no watermark: fall
  // back to the maximum seq among the hydrated rows, which is exactly "what
  // this page has on screen". Never 0 — 0 would claim nothing was rendered.
  const cachedCursor = typeof record.lastRenderedSeq === 'number' ? record.lastRenderedSeq : maxSeqOf(store.messages);
  lastRenderedSeq = advanceCursor(lastRenderedSeq, cachedCursor);
  // Adopt the cached ETag too: the hydrated rows were validated against it, so
  // the onopen revalidation can 304 (history unchanged) instead of re-downloading
  // a body the page already holds. Only when nothing local is pending — a dirty
  // client must force a 200 (see fetchHistory).
  if (!historyDirty && typeof record.lastHistoryEtag === 'string') {
    lastHistoryEtag = record.lastHistoryEtag;
  }
}

/**
 * Send a JSON object over the WebSocket, guarding against a non-OPEN
 * readyState. Returns true on success, false if the socket isn't usable
 * (connecting/closing/closed). On failure, surfaces a transient error in
 * the StatusBar so the user knows their message wasn't delivered instead
 * of a silent drop.
 */
function wsSend(data: object): boolean {
  const sent = wsSendRaw(data);
  // Record EVERY outbound frame, including one that never left the page: "the
  // server dropped my message" and "my message never reached the server" are
  // different incidents, and only this flag tells them apart after the fact.
  recordOutbound(data, sent);
  return sent;
}

/** The send itself, split out so wsSend can record the outcome either way. */
function wsSendRaw(data: object): boolean {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(data));
      // Clear any prior send-error on a successful send
      if (store.connectionError) store.connectionError = undefined;
      return true;
    } catch {
      // fall through to failure path
    }
  }
  store.connectionError = '连接已断开，消息未发送';
  // Auto-clear the error after 3s so it doesn't linger forever
  setTimeout(() => {
    store.connectionError = undefined;
  }, 3000);
  return false;
}

/**
 * Fetch the message history from /history BEFORE establishing the WebSocket.
 * This populates the chat record first, so live WS updates layer cleanly on
 * top with no race and no duplication. On reconnect after a WS drop, this is
 * called again to restore the full record (the server log is the source of
 * truth, not the socket).
 *
 * Caching: sends the last-seen ETag as `If-None-Match`. A 304 response means
 * the server's history is unchanged since that ETag — the already-hydrated
 * (from IndexedDB cache) record stays on screen and we do NOT touch the
 * store (avoids a blank flash + full re-fetch on lock-screen wake). A 200
 * replaces the record authoritatively and updates `lastHistoryEtag` ONLY
 * after the body is parsed and the store replaced (so a parse failure cannot
 * advance the ETag and freeze the UI on a stale store via a later 304).
 *
 * Returns true on a successful authoritative update (200 applied) or an
 * unchanged-history short-circuit (304); false on any failure (non-ok,
 * network error, JSON parse error). The caller (reconnect) uses the false
 * signal to NOT connect the WS against a possibly-stale store — see the
 * session-isolation invariant in reconnect().
 */
async function fetchHistory(): Promise<boolean> {
  try {
    const headers: Record<string, string> = {};
    // historyDirty: a local optimistic message was appended since the last
    // authoritative snapshot. A 304 would wrongly validate that optimistic
    // copy, so drop the ETag to force a full 200 re-fetch. The flag clears
    // below once the authoritative snapshot replaces the store.
    if (lastHistoryEtag && !historyDirty) headers['If-None-Match'] = lastHistoryEtag;
    const res = await fetch('/history', { headers });
    // 304 Not Modified — the hydrated-from-cache record is still current.
    // (Reachable only when !historyDirty: a dirty client forces a 200 by
    // omitting If-None-Match, so a 304 here genuinely means "unchanged AND
    // you have no unconfirmed local changes".) Keep the store; nothing to do.
    if (res.status === 304) return true;
    if (!res.ok) return false;
    // Capture the ETag but do NOT commit it yet — only advance lastHistoryEtag
    // AFTER the body is parsed and the store is replaced, so a parse/processing
    // failure cannot leave the ETag pointing at a version whose body was never
    // applied (which would make the next If-None-Match 304 and freeze a stale
    // store until another history change).
    const etag = res.headers.get('ETag');
    const data = (await res.json()) as {
      messages: ChatMessage[];
      clearBoundarySeq?: number;
      steeringBuffer?: SteeringNote[];
      steeringRevision?: number;
      questionBuffer?: PendingQuestion[];
      questionRevision?: number;
      isRunning?: boolean;
    };
    // Empty-content prompts are "waiting for input" signals, not chat content.
    // Drop them from the visible record; non-empty prompts (e.g. 'Retry? [Y/n]')
    // remain visible. Also drop steering state frames — those belong in the
    // buffer bar (restored separately below), not the chat log.
    // Synthetic messages (machine-originated briefs: hook engine, debug
    // evaluator) are dropped too — the live WS path
    // filters them in applyServerMessage; this mirrors that for /history.
    const visible = data.messages.filter(
      (m) =>
        !(m.type === 'prompt' && !m.content) &&
        m.type !== 'steer-state' &&
        m.type !== 'file-upload' &&
        m.type !== 'file-flush' &&
        !m.synthetic
    );
    // Assign a stable id to any history-loaded message that lacks one (older
    // transcripts predate the id scheme). This MUST happen before the
    // messages enter the store so their v-for key (messageKey → `id:<id>`)
    // is stable across collapse-window shifts (loadMore prepends), not
    // viewport-relative — preserving MessageItem local state (copied, timers).
    // nextId() is monotonic over the page lifetime, so a re-fetched history
    // gets fresh ids (the store is replaced, so there is no key collision
    // with the previous snapshot's ids).
    for (const m of visible) {
      if (typeof m.id !== 'number') m.id = nextId();
    }
    // Adopt the snapshot's display cursor and MERGE BY SEQ.
    //
    // A /history 200 is a snapshot fetched while the socket was already open, so
    // frames appended during the round-trip are in the store but cannot be in
    // the body that was read. Replacing the store wholesale would splice those
    // frames away — the user's newest line would blink out and come back.
    //
    // THE CLEAR BOUNDARY comes FIRST, and it is now stated by the SERVER.
    //
    // The merge below is sound because the projection is a PURE function of each
    // record over an append-only stream, so the snapshot's row set is a SUBSET of
    // the truth. `/clear` is the ONE exception — it cuts the projection at its
    // boundary (serve-history.ts: projectDisplayRecords → lastClearIndex) — so a
    // pre-boundary row is not a "live tail the snapshot lacks"; re-appending it
    // resurrects the cleared conversation.
    //
    // WHY THE SERVER STATES IT: a page that HYDRATED from IndexedDB (a second
    // tab, a sleeping tab, a reload) never saw the live `clear-history` frame, so
    // any page-local epoch was null and the pre-clear rows came back — and were
    // persisted again, making the resurrection sticky. `clearBoundarySeq` arrives
    // with every snapshot, so it survives hydration by construction.
    //
    // The comparison is inclusive (`seq <= boundary`), taken from ONE source, on
    // BOTH sides of the merge: the incoming body (possibly stale, from a cache or
    // a snapshot read before the clear) and the live rows already in the store.
    // That removes the whole class of "the two epochs disagree" bugs, and it also
    // retires the old discard-and-refetch retry — filtering is idempotent, so a
    // snapshot that merely predates the boundary is now CORRECTED rather than
    // thrown away (and the `return;` that reported success as `undefined`, which
    // made boot/reconnect withhold the socket and schedule a duplicate fetch, is
    // gone with it).
    const boundary =
      typeof data.clearBoundarySeq === 'number' && Number.isFinite(data.clearBoundarySeq) ? data.clearBoundarySeq : 0;
    clearBoundarySeq = boundary;
    // Filter the last /clear out of the body for the cursor + teammate split.
    const snapshotRows = withoutClearedRows(visible, boundary);
    const snapshotMax = maxSeqOf(snapshotRows);
    // MONOTONIC advance, never a bare assignment: a frame we already rendered
    // before this snapshot must still count as rendered afterwards.
    lastRenderedSeq = advanceCursor(lastRenderedSeq, snapshotMax);
    // TEAMMATE SPLIT + ADOPTION ARE ONE DECISION for both surfaces.
    //
    // The body is split by the @-prefix label convention: teammate rows
    // (@name/tool) belong to the accordion, everything else to the chat log. ONE
    // SURFACE PER ROW: the main log must adopt the body WITHOUT them, or every
    // '@' line renders twice after a reload (ChatLog shows any labelled row and
    // TeammateCard shows the same row from teammateMessages) while the live path
    // routes it to the accordion only.
    //
    // Both surfaces then go through adoptHistorySnapshot — the same function the
    // debug harness replays. Before this, the main log adopted through
    // adoptSnapshot while the accordion was replaced wholesale: a teammate frame
    // arriving during the ws.onopen re-fetch was spliced away, and the clear
    // boundary was never applied to its live side. Filtering the LIVE side of the
    // main log is what kills the hydration BLOCKER (a page that never saw the
    // `clear-history` frame holds the pre-clear conversation, which would be
    // re-appended as "the live tail" and persisted back to the cache).
    const adopted = adoptHistorySnapshot({
      bodyMain: visible.filter((m) => !m.label?.startsWith('@')),
      bodyTeam: snapshotRows.filter((m) => m.label?.startsWith('@')),
      liveMain: store.messages,
      liveTeam: store.teammateMessages,
      boundarySeq: boundary
    });
    // In-place splice, not re-assignment: `store.messages` is a reactive array
    // other modules (chatlog-cache, dump) hold references to.
    store.messages.splice(0, store.messages.length, ...adopted.messages);
    store.teammateMessages.splice(0, store.teammateMessages.length, ...adopted.teammateMessages);
    // Bump the history revision so the ChatLog collapse watcher resets its
    // x/t/trackingTail window — a 200 is an AUTHORITATIVE replacement, and
    // the new history may have the same filtered length as the old (e.g. the
    // server's 1000-entry cap: old entries leave + new entries enter → count
    // stays 1000). Without this revision signal the watcher would classify
    // the same-length replacement as 'none' and keep a now-invalid window
    // position. See #22.
    store.historyRevision++;
    // Adopt the server's steering snapshot (peek, not consume) through the SAME
    // rule the live `steer-state` frames use. Survives a page refresh within
    // the same serve session; a snapshot older than one we already adopted is
    // rejected, so a /history reply that raced a resolve cannot re-insert the
    // resolved note.
    store.adoptSteering(data.steeringRevision ?? -1, data.steeringBuffer ?? []);
    // QuestionDock: adopt the pending-question snapshot through the SAME rule
    // the live `question-state` frames use (survives refresh, rejects stale).
    store.adoptQuestions(data.questionRevision ?? -1, data.questionBuffer ?? []);
    // Restore the agent running state from the server. The backend owns the
    // single source of truth — we set the phase, never a loose flag.
    if (typeof data.isRunning === 'boolean') {
      store.setPhase(data.isRunning ? 'working' : 'idle');
    }
    // The authoritative update fully succeeded — NOW commit the ETag so a
    // later 304 correctly means "the store matches this version". Also clear
    // historyDirty: the store now reflects the server's authoritative
    // snapshot, so any prior optimistic message has been reconciled (the
    // server's version of the same user input is in the snapshot; a lost
    // optimistic message is correctly absent).
    if (etag) lastHistoryEtag = etag;
    historyDirty = false;
    // Persist the authoritative snapshot to the cache so the next lock-screen
    // wake hydrates from it. Only on a 200 (we returned early on 304 above,
    // which means the cache is already current). Fire-and-forget.
    persistChatlog();
    return true;
  } catch {
    // Network/parse failure — leave existing messages; the caller decides
    // whether to retry (reconnect) vs connect the WS.
    return false;
  }
}

/**
 * Fetch the server config (/config) at app load. Populates two store fields:
 *   - `maxUploadMb` — the per-file upload size cap (MB), driven server-side
 *     by --max-upload-mb / MYCC_MAX_UPLOAD_MB (default 50). ChatInput.vue
 *     reads this from the store instead of its own inline fetch, so the cap
 *     is fetched once app-level and shared by all components.
 *   - `persistent` — whether this serve instance is a headless daemon with
 *     no terminal fallback (shouldDaemon(), i.e. launched with --daemon).
 *     When true, the StatusBar renders 重启 (restart-webui) instead of 退出
 *     (exit); a fetch failure degrades to the safe 退出 button (default false).
 *
 * Called in the load sequence alongside fetchHistory() — before the WS
 * connects — so the store is populated before the first render.
 *
 * CONFIG-GATING INVARIANT: returns `true` only on a successful 200 + parse,
 * `false` on any failure (non-ok, network error, JSON parse error). BOTH
 * the bootstrap and reconnect() gate on this boolean: if /config fails, the
 * client CANNOT trust its cached `sessionId` / `lastHistoryEtag` (a serve
 * restart may have started a new session, and the failure left the old
 * identity in place), so it must NOT proceed to fetchHistory() (which could
 * send a stale If-None-Match and 304 against the wrong session) and must
 * NOT connect the WS. Instead it schedules a reconnect retry so the next
 * attempt re-runs config → history → WS. Invariant: no WS connection and
 * no conditional history validation may proceed unless the current session
 * identity has been successfully established via /config. This does NOT
 * affect the instant-cache UX — hydrateFromCache + mount still run during
 * bootstrap before the gated synchronization stages.
 */
async function fetchConfig(): Promise<boolean> {
  try {
    const res = await fetch('/config');
    if (!res.ok) return false;
    const data = (await res.json()) as {
      maxUploadMb?: number;
      persistent?: boolean;
      verbose?: boolean;
      sessionId?: string | null;
      provider?: string | null;
      model?: string | null;
      workDir?: string | null;
      bootToken?: string | null;
    };
    if (Number.isFinite(data.maxUploadMb) && (data.maxUploadMb as number) > 0) {
      store.maxUploadMb = data.maxUploadMb as number;
    }
    if (typeof data.persistent === 'boolean') {
      store.persistent = data.persistent;
    }
    // Verbose mode of the serving process: CAPABILITY only. It decides whether
    // the 详细日志 toggle is rendered; it never turns the toggle on — the user
    // clicks it, and only then do unlabelled verbose rows become visible.
    if (typeof data.verbose === 'boolean') {
      store.verboseAvailable = data.verbose;
    }
    // Capture the wire session id — the IndexedDB cache key. null when no
    // wire session (caching is skipped). When it changes across a reconnect
    // (a serve restart started a new session), reset the last ETag so the
    // next /history fetch does NOT send a stale If-None-Match from a
    // previous session (which would 304 against the wrong session's history
    // and freeze the UI on a foreign/empty log).
    //
    // SESSION-ISOLATION INVARIANT: once sessionId changes, NO message from
    // the previous session may remain in the active store. The server does
    // NOT replay history over the WebSocket (it only sends prompt/auto/
    // running state on connect), so if the old chatlog were left in place
    // and the WS connected to the new session, live new-session messages
    // would layer on top of old-session history → a mixed log. Clearing the
    // chat arrays HERE (the moment the new sessionId is observed) makes the
    // transition atomic from the UI's perspective: the store is empty of
    // foreign history before fetchHistory() runs, and reconnect() connects
    // the WS only after fetchHistory() succeeds (see reconnect()).
    const newSid = typeof data.sessionId === 'string' ? data.sessionId : null;
    // Per-process boot token: a RESTARTED serve process reuses the sessionId
    // by design (`--serve` restart-webui), but its queue revisions (steering
    // / questions) are per-process and renumber from the new process's birth.
    // A client holding a higher revision would reject every snapshot as
    // stale, freezing the dock/steering bar until a page reload. The token
    // change (not just the sessionId change) therefore requires the same
    // wholesale reset below. `?? null` treats an older server's omittted
    // field as "unknown"; unknown !== known always triggers on the FIRST
    // config after upgrade, which is a safe superset (same reset as reload).
    const newBootToken = typeof data.bootToken === 'string' ? data.bootToken : null;
    // The identity card's fields ride the same response, and are adopted on
    // EVERY successful /config (not only on a session change): a `--serve`
    // restart that reuses the session id still reports the live process's
    // model/workdir. `?? null` keeps a field the server omitted as "unknown"
    // instead of leaving the previous value standing.
    store.identity = {
      provider: data.provider ?? null,
      model: data.model ?? null,
      workDir: data.workDir ?? null,
      sessionId: newSid,
      bootToken: newBootToken
    };
    if (newSid !== sessionId || (newBootToken !== null && bootToken !== null && newBootToken !== bootToken)) {
      // A DIFFERENT session is a different chatlog: drop the previous session's
      // IndexedDB snapshot so a later hydrate (a page refresh, a second tab, a
      // lock-screen wake) can never seed the store with a foreign conversation
      // — the failure mode that made a `/reload` (which always starts a fresh
      // session) show unrelated old logs instead of a clean start. A bootToken
      // change that keeps the SAME sessionId (a `--serve` restart) keeps the
      // cache: those rows are still this session's own history.
      //
      // The clear rides the SAME serialized chain as the writes (`lastCacheWrite`).
      // Fire-and-forget was not enough: a persistChatlog() already queued for the
      // OLD key runs after this delete and re-creates the record, so the foreign
      // conversation came back on the next hydrate. Chaining orders the delete
      // AFTER every write issued before it, and a later write for the new key
      // (issued from the adoption paths) appends behind it.
      const staleSid = newSid !== sessionId ? sessionId : null;
      if (staleSid) {
        lastCacheWrite = lastCacheWrite.catch(() => {}).then(() => clearCachedChatlog(staleSid));
      }
      bootToken = newBootToken;
      sessionId = newSid;
      lastHistoryEtag = null;
      // RESET THE DISPLAY CURSOR TOO. `seq` restarts at 1 for every new session
      // (a fresh transcript ⇒ lastSeqInFile() = 0 ⇒ the writer starts at 1), but
      // advanceCursor is monotonic BY DESIGN and so never lowers the watermark.
      // Keeping session A's value (say 500) makes every session-B frame fail
      // isAlreadyRendered(500, seq) and be dropped before the store: the live
      // stream stays dead until the new session journals 500 records, and no
      // later 200 can repair it because the cursor cannot rewind. Only a page
      // reload recovered — exactly the case the cursor exists to avoid.
      lastRenderedSeq = 0;
      // RESET THE CLEAR BOUNDARY WITH IT. `seq` restarts at 1 for every new
      // session, so the previous session's boundary describes a journal that no
      // longer exists: keeping it (say 40) would filter every row of the new
      // session as "cleared" until it journaled 40 records. The next /history
      // states the new session's own boundary authoritatively; until then a
      // fresh session has no clear, which is exactly 0.
      clearBoundarySeq = 0;
      // AND THE LIVE EPOCH. It is the same class of per-session number: a
      // previous session's clear would otherwise drop every live frame of the
      // new session (seq restarts at 1) until it journaled past the old
      // boundary — a permanently dead live stream no snapshot can repair.
      (store as DispatchState & { clearEpochSeq?: number }).clearEpochSeq = undefined;
      // Drop the previous session's chatlog immediately. Steering state is
      // reset too, and for a DIFFERENT reason: the queue revision is
      // per-process, so a new serve process numbers it from 1 again. A client
      // holding a higher revision would reject every new snapshot as stale and
      // the buffer bar would freeze empty forever.
      store.messages.splice(0, store.messages.length);
      store.teammateMessages.splice(0, store.teammateMessages.length);
      store.resetSteering();
      // The question queue's revision is per-process too (question-center.ts
      // never resets it), so a new serve process numbers it from 1 again. A
      // client holding a higher revision would reject every snapshot as stale
      // and the dock would stay empty forever.
      store.resetQuestions();
      // The allow-list mirror is SESSION state: `/reload` reseeds from the
      // original `--allow-auto-commit` flag and discards session edits, and a
      // serve restart starts fresh. Keeping the previous process's list would
      // render stale grants (and let the fence adopt that process's frames)
      // until a read reply happened to land. Reset to "unknown", not "empty".
      store.autoCommitBranches = null;
      store.autoCommitRequestId = null;
      // Bump the history revision — clearing the arrays is an authoritative
      // replacement (to empty), so the collapse watcher must reset its
      // window just as it does on a /history 200. See #22.
      store.historyRevision++;
    }
    return true;
  } catch {
    // /config unreachable — keep defaults (maxUploadMb=50, persistent=false).
    // Return false so the caller does NOT proceed to fetchHistory/WS against
    // a possibly-stale sessionId/ETag (see the CONFIG-GATING INVARIANT above).
    return false;
  }
}

/**
 * Establish the WebSocket connection. Called only AFTER history has been
 * fetched (or the fetch attempt completed), so live updates never overtake
 * the historical record.
 */
function connectWebSocket(): void {
  // Clear any pending reconnect before opening a new socket
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${protocol}//${location.host}/ws`);

  ws.onopen = () => {
    socketOpens++;
    store.connectionStatus = 'connected';
    // CLOSE THE SNAPSHOT→SOCKET GAP.
    //
    // /history was fetched BEFORE this socket opened, and the server does not
    // replay the journal over the wire, so anything journaled in between (a
    // reply, a brief line, a user echo) exists in neither the store nor the
    // live stream — it would stay invisible until the next reload.
    //
    // Re-validating now closes it without inventing a replay protocol: a 304
    // means nothing was journaled in the gap (the ETag folds the transcript's
    // last seq, so any journaled record invalidates it); a 200 is the
    // authoritative replacement of the whole visible log. Either answer leaves
    // the store correct, and because every row carries its `seq` the overlap
    // cannot be duplicated.
    //
    // Skipped while historyDirty: a pending optimistic bubble must not be
    // validated away by a snapshot the server produced before it arrived —
    // the next reconnect's unconditional fetch reconciles it instead.
    if (!historyDirty) void fetchHistory();
  };

  ws.onmessage = (event) => {
    let msg: ChatMessage;
    try {
      msg = JSON.parse(event.data) as ChatMessage;
    } catch {
      return; // ignore malformed messages
    }
    // GATE ON THE CURSOR — this is what makes `lastRenderedSeq` load-bearing
    // rather than bookkeeping. A frame whose seq is already at or below the
    // watermark is a record the page has rendered (it came from the snapshot, or
    // from a frame we already applied); applying it again is exactly the
    // duplicate-card defect this work exists to remove. Drop it here, before the
    // store is touched.
    const dropped = isAlreadyRendered(lastRenderedSeq, msg.seq);
    // Record BEFORE the gate: see the frame-ring note above. `droppedByGate`
    // turns the gate's silent decision into a readable fact in the dump.
    framesIn.push(recordFrame(msg, 'in', { droppedByGate: dropped }));
    if (dropped) {
      return;
    }
    // Delegate the pure state-transition logic to the DOM-free dispatch module.
    // The store is the single mutation surface; applyServerMessage calls
    // store.setPhase() / store.setAutoMode() per the transition table, and
    // store.adoptSteering() / populateSteeringReview() for steering.
    //
    // No resolve guard any more: the old protocol confirmed a resolve on a
    // payload-less `steer-flush`, which only proved that SOME drain happened.
    // Steering is now a revisioned snapshot, so confirmation is structural —
    // the card's notes simply stop appearing in an adopted snapshot.
    //
    // The auto-commit frame is the ONE frame that is not transcript state: it
    // carries no `seq` and no `content`, and is meaningful only to the live
    // allow-list mirror. Mirror it into the store and stop, so it never
    // reaches applyServerMessage's transition path.
    if (msg.type === 'auto-commit') {
      const frame = msg as unknown as AutoCommitFrame;
      // FENCE (store-owned): a broadcast applies; a reply applies only if it
      // answers the read still outstanding, so a stale answer cannot repaint
      // the editor with a pre-click copy.
      if (store.shouldAdoptAutoCommitFrame(frame.requestId ?? null)) {
        store.autoCommitBranches = frame.branches ?? null;
      }
      return;
    }
    applyServerMessage(store, msg, { nextId, chatApi });
    // The `clear-history` frame empties the visible log (applyServerMessage
    // above, message-dispatch.ts) — that is what makes a clear feel immediate.
    // It deliberately records NO epoch any more: the boundary a snapshot is
    // filtered against is SERVER-STATED (`clearBoundarySeq` in the /history
    // payload), so a page-local watermark can neither disagree with the server
    // nor be missing on a page that hydrated from cache. See clearBoundarySeq.
    if (msg.type === 'clear-history') {
      // The cached snapshot is about to be overwritten by the emptied store, but
      // a cache write already in flight may still be holding the pre-clear rows —
      // persisting NOW keeps the last write (which wins the cache) free of them.
      persistChatlog();
    }
    // Advance the display cursor from the LIVE stream too. A frame carrying a
    // journal seq is a row the user now sees; a state frame (prompt / steering
    // / mode / running) carries none and leaves the watermark alone.
    if (typeof msg.seq === 'number') lastRenderedSeq = advanceCursor(lastRenderedSeq, msg.seq);
  };

  ws.onclose = () => {
    store.connectionStatus = 'reconnecting';
    // Persist the chatlog on disconnect — a WS drop is often a precursor to
    // the user locking the screen / the tab being backgrounded, so capture
    // the visible log now (the IndexedDB write is fire-and-forget). On
    // reconnect, fetchHistory revalidates with If-None-Match; a 304 keeps
    // this snapshot, a 200 replaces it.
    persistChatlog();
    // Reset stale interaction state so the UI doesn't leave a dead Retry
    // button or spinner while disconnected. The server re-sends a 'prompt'
    // (or 'card') on reconnect if the agent is still waiting, so these
    // get restored correctly after reconnection — no permanent dead-end.
    store.setPhase('idle');
    store.showRetry = false;
    // Disconnect abandons any pending steering review: the review card is
    // PROMPT-gated (isWaiting), which is now false. On reconnect /history
    // re-delivers the queue and the server re-sends 'prompt' if it is still
    // waiting, at which point populateSteeringReview rebuilds the card from
    // the authoritative snapshot — notes consumed meanwhile are simply absent
    // from it. Keep the queue itself: its revision is what lets the
    // reconnect's snapshot be accepted rather than rejected as stale.
    store.pendingSteeringReview.splice(0);
    // Do NOT reset isAutoMode here: it is a durable session-level flag the
    // server resends on reconnect (see the on-connect broadcast in
    // serve-hub.ts). Clearing it would flicker the chat input box disabled
    // and the 停止 button off for the gap between close and reconnect,
    // then back on — worse than a brief stale-but-correct display.
    // Don't reconnect if the page is being unloaded (navigated away/closed).
    // Also guard against stacking multiple reconnect timers.
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      // Re-establish: config → history → WS. Same config-first order as
      // load (see reconnect() for why config must precede history).
      void reconnect();
    }, 1500);
  };

  ws.onerror = () => {
    // Let onclose handle the reconnect scheduling; just update status.
    store.connectionStatus = 'reconnecting';
  };
}

/** Reconnect sequence: re-fetch config FIRST, then history, then re-open
 *  the WS. Ordering is load-bearing for session fencing: fetchConfig()
 *  detects a sessionId change (a serve restart started a new session),
 *  clears `lastHistoryEtag`, and CLEARS the store's chat arrays so no
 *  previous-session message remains. Only AFTER that is it safe to call
 *  fetchHistory() — otherwise a stale If-None-Match from the previous
 *  session could 304 against the NEW session's history (the /history ETag
 *  is a metadata/state fingerprint that does NOT include the sessionId, so
 *  a fingerprint collision across sessions is possible) and freeze the UI
 *  on a foreign/empty log. With config-first, a session change forces an
 *  unconditional /history fetch (no If-None-Match sent → never a 304
 *  against the wrong session); an unchanged session still benefits from the
 *  304 short-circuit.
 *
 *  WS-GATING INVARIANT: the WebSocket is connected to the new session ONLY
 *  if fetchHistory() succeeds. If /history fails (transient network error)
 *  right after a session change, connecting the WS would let new-session
 *  live events layer on top of an empty (or stale) store with no
 *  authoritative history — and the server does NOT replay history over WS.
 *  On failure we leave the WS CLOSED and schedule another reconnect so the
 *  next attempt re-runs config → history. This keeps the session transition
 *  atomic from the UI's perspective: no live new-session events arrive
 *  until the new session's history is confirmed.
 *
 *  CONFIG-GATING INVARIANT: fetchConfig() must ALSO succeed before
 *  fetchHistory() runs. If /config fails, sessionId/lastHistoryEtag stay
 *  stale (a serve restart may have started a new session unnoticed), so
 *  sending If-None-Match could 304 against the wrong session's history.
 *  On config failure we leave the WS CLOSED and schedule a reconnect retry
 *  (same 1.5s cadence) so the next attempt re-runs config → history → WS. */
async function reconnect(): Promise<void> {
  const configOk = await fetchConfig();
  if (!configOk) {
    // Config unavailable — sessionId/ETag may be stale (a serve restart
    // could have started a new session). Do NOT fetch history (a stale
    // If-None-Match could 304 against the wrong session) or connect the WS.
    // Schedule a retry so the next attempt re-runs config → history → WS.
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void reconnect();
      }, 1500);
    }
    return;
  }
  const ok = await fetchHistory();
  if (!ok) {
    // History unavailable — do NOT connect the WS against a possibly-stale
    // store. Schedule a retry (mirrors ws.onclose's 1.5s cadence) so the
    // next attempt re-runs config → history → WS once /history is reachable.
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void reconnect();
      }, 1500);
    }
    return;
  }
  connectWebSocket();
}

// Stop reconnecting when the page is unloaded (avoids a final stale socket).
// Also persist the chatlog to the IndexedDB cache so the next load (incl. a
// lock-screen wake) hydrates instantly. The write is fire-and-forget and
// failure-tolerant; on mobile the pagehide/visibilitychange(hidden) paths
// below are more reliable than beforeunload, so we persist on all three.
//
// HMR RE-EXECUTION: this module runs again on every hot reload, so a bare
// addEventListener here would stack a fresh set of handlers — each hot reload
// doubling the number of persistChatlog() calls per event. The handlers are
// therefore installed exactly once, keyed on the window.
type BootFlags = {
  __myccPageListenersInstalled?: boolean;
};
const bootFlags = window as unknown as BootFlags;

if (!bootFlags.__myccPageListenersInstalled) {
  bootFlags.__myccPageListenersInstalled = true;
  window.addEventListener('beforeunload', () => {
    persistChatlog();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  });

  // Mobile lock-screen / tab-switch: when the page becomes hidden, persist the
  // chatlog immediately. visibilitychange(hidden) is the signal iOS/Android
  // fire on lock-screen — beforeunload is unreliable there. pagehide covers
  // older browsers / the bfcache path. Both are cheap (the write is async and
  // failure-tolerant) and idempotent, so registering both is safe.
  window.addEventListener('pagehide', () => {
    persistChatlog();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistChatlog();
  });
}

// Page load sequence: initialize the Shiki highlighter, fetch config, hydrate
// the chatlog from the IndexedDB cache, mount the Vue app, fetch history, and
// finally establish the WS connection. Mounting is deliberately placed
// INSIDE this async bootstrap — AFTER hydrateFromCache() but BEFORE
// fetchHistory() — so the FIRST render already shows the hydrated/prior
// chatlog instead of a blank screen (the instant-cache UX goal). The
// highlighter is awaited FIRST so the first render's code blocks are already
// syntax-highlighted. The WS connects last so live updates never overtake
// the historical record. BOTH fetchConfig() and fetchHistory() act as GATES:
// if either fails, the WS is NOT connected and a reconnect retry is
// scheduled, while the cache-mounted UI stays visible (see the CONFIG-GATING
// and WS-GATING invariants in the bootstrap body and in reconnect()).
void (async () => {
  store.connectionStatus = 'reconnecting';
  await ensureHighlighterReady();
  // Fetch config first: maxUploadMb + persistent feed the first render (the
  // StatusBar button label and the upload size guard), and sessionId (the
  // IndexedDB cache key) must be known BEFORE hydrateFromCache() so the
  // cache is read from the right key. fetchConfig() also resets
  // lastHistoryEtag on a session change — which must happen before
  // fetchHistory() so a stale If-None-Match is never sent against a new
  // session (see reconnect() for the same ordering rule).
  //
  // CONFIG-GATING INVARIANT (mirrors reconnect): fetchConfig() returns a
  // boolean — true only on a successful 200 + parse. Its SIDE EFFECTS
  // (sessionId / maxUploadMb / persistent / store clear on session change)
  // run unconditionally here so hydration + mount use the freshest values
  // available (and on a first load with no prior session there is nothing
  // stale to misuse). But the boolean gates the SYNCHRONIZATION stages
  // (fetchHistory → connectWebSocket): if /config failed, sessionId/
  // lastHistoryEtag may be stale (a serve restart could have started a new
  // session unnoticed), so we must NOT fetchHistory (a stale If-None-Match
  // could 304 against the wrong session) and must NOT connect the WS. We
  // schedule a reconnect retry instead; the cache-mounted UI stays visible
  // in the meantime (the instant-cache UX goal is preserved — hydrate +
  // mount happen regardless of config's outcome, exactly as they do
  // regardless of history's outcome below).
  const configOk = await fetchConfig();
  // Hydrate the chatlog from the IndexedDB cache BEFORE mounting so the
  // FIRST render is non-blank on a lock-screen wake — the cached chatlog is
  // visible instantly, without waiting for the /history network round trip.
  // fetchHistory() runs AFTER mount to revalidate authoritatively (a 304
  // keeps this hydrated state; a 200 replaces it). The cache intentionally
  // does NOT restore transient state (running/steering/phase), so the first
  // render may briefly show the default interaction state; the /history
  // response (or the live WS) corrects it immediately. That brief transient
  // is preferable to a blank screen while /history is in flight.
  await hydrateFromCache();
  // Mount the Vue app AFTER hydration (cached chatlog already in the store)
  // but BEFORE fetchHistory(), so the user sees the cache instantly and the
  // server revalidation layers on top without a blank-flash gap.
  // The store was already activated via setActivePinia(pinia) at module
  // load, so useChatStore() above is valid; app.use(pinia) installs the
  // same instance for the component tree.
  // ONE app instance per document. A Vite HMR reload re-executes this module
  // without reloading the page, so the previous instance is still mounted on
  // `#app`; mounting over it makes Vue warn
  //   "[Vue warn] There is already an app instance mounted on the host container".
  // Unmount it first (a hot reload replaces the whole tree anyway, so no state
  // is lost that the HMR cycle was not already recreating).
  mountedApp?.unmount();
  // ── /chat-debug route ──
  // `?chat-debug` (or `#chat-debug`) mounts the delivery-debug page instead of
  // the chat shell: the 50 anomalous-delivery cases from debug/chat-debug-cases
  // replayed through the production pipeline. DEV-only, because it is a test
  // surface over internal modules and would otherwise ship dead weight.
  // Everything below this branch still runs the normal boot, so switching back
  // to the chat is a URL edit, not a reload protocol.
  if (
    import.meta.env.DEV &&
    (new URLSearchParams(location.search).has('chat-debug') || location.hash === '#chat-debug')
  ) {
    const { default: ChatDebug } = await import('./debug/ChatDebug.vue');
    mountedApp = createApp(ChatDebug);
    mountedApp.use(pinia);
    mountedApp.mount('#app');
    return;
  }
  mountedApp = createApp(App, { state: store });
  mountedApp.use(pinia);
  mountedApp.mount('#app');
  // CONFIG-GATING: if /config failed, do NOT proceed to the synchronization
  // stages. Schedule a reconnect retry (same 1.5s cadence as the history
  // gate below) so the next attempt re-runs config → history → WS. The
  // cache-mounted UI is already on screen, so the user sees content while
  // the retry is in flight.
  if (!configOk) {
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void reconnect();
      }, 1500);
    }
    return;
  }
  // Revalidate with the server AFTER mount — 304 keeps the hydrated state,
  // 200 replaces it authoritatively (Pinia reactivity updates the mounted
  // components via splice, no re-mount needed).
  const historyOk = await fetchHistory();
  // WS-GATING INVARIANT (mirrors reconnect): the WebSocket connects ONLY
  // after /history succeeds. The server does NOT replay history over WS
  // (only prompt/auto/running state + subsequent live events), so opening
  // the WS against a failed /history would show [cached history] + [live
  // events] minus whatever historical events happened while /history was
  // unavailable — a gap in the record. On failure, leave the WS closed and
  // schedule a reconnect retry; the cache-mounted UI stays visible in the
  // meantime (the instant-cache UX goal is preserved — mount happens before
  // fetchHistory regardless of its outcome).
  if (historyOk) {
    connectWebSocket();
  } else if (!reconnectTimer) {
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void reconnect();
    }, 1500);
  }
})();

// Apply the persisted (or default) theme class on startup so the page
// renders in the correct theme immediately — no flash of wrong colors.
document.documentElement.classList.toggle('dark', store.darkMode);

// Expose for components (send messages, exit, retry)

/** Monotonic source for `auto-commit-get` correlation ids. */
let autoCommitRequestSeq = 0;

export const chatApi = {
  sendInput(text: string, files?: FileInfo[]): void {
    if (!text.trim() && (!files || files.length === 0)) return;
    // Echo the user's input as a local message for immediate feedback.
    //
    // MARKED `optimistic`: the server journals this same submission and
    // broadcasts the row back with a `seq` (serve-hub.journalUserSubmission →
    // transcript → display observer). That row is the DURABLE copy, and the
    // cursor gate cannot dedupe against this one because this one has no
    // identity to compare — so without the mark the sender saw the same prompt
    // TWICE (one bubble from here, one from the journal). See
    // reconcileOptimisticUserRow(): the first journaled user row REPLACES the
    // earliest optimistic one instead of joining it.
    store.messages.push({
      type: 'user',
      content: text || '(uploaded files)',
      timestamp: Date.now(),
      id: nextId(),
      optimistic: true
    });
    // Local optimistic mutation — a subsequent /history 304 must NOT be
    // treated as authoritative (the server may never receive this message
    // if the WS send races with a disconnect). See historyDirty in fetchHistory.
    historyDirty = true;
    store.inputText = '';
    store.pendingFiles = [];
    // Optimistic: phase → submitted (send→running gap). The backend is now
    // inside the PROMPT handler doing post-input LLM work before it
    // broadcasts 'running on'. The 15s expiry safety net lives in
    // ChatInput.vue's justSubmitted latch (kept as a UI diagnostic).
    store.setPhase('submitted');
    store.showRetry = false;
    wsSend({ type: 'input', text: text || undefined, files: files && files.length > 0 ? files : undefined });
  },
  /**
   * Ask the backend for the LIVE auto-commit allow-list. The reply
   * (`{ type: 'auto-commit', branches }`) lands in `store.autoCommitBranches`,
   * which the 魔法查询 editor renders — the dialog is a pure props view and
   * never touches the socket.
   */
  requestAutoCommitList(): void {
    // One read outstanding at a time: the new id supersedes any earlier one,
    // so an answer to the superseded read is dropped by the store's fence.
    autoCommitRequestSeq += 1;
    const id = String(autoCommitRequestSeq);
    // Only arm the fence if the read actually went out — otherwise the id
    // would dangle and the eventual reply (or a later read's reply) would be
    // dropped for no reason.
    if (wsSend({ type: 'auto-commit-get', requestId: id })) {
      store.autoCommitRequestId = id;
    }
  },
  /**
   * Send a mid-task steering note while the LLM is running. The note is
   * buffered in the backend steering queue and consumed at the next COLLECT
   * (injected as a REMINDER) or PROMPT (synthesized with the next query via
   * forkChat after an interrupt). Locally we echo the note as a user bubble
   * for immediate feedback — but DO NOT push to steeringBuffer here: the
   * server's 'steer-state' snapshot is the single source of truth for the
   * buffer bar (it reaches every client, including this one). Pushing locally
   * would double-count on the originating client. Also DO NOT change phase:
   * the LLM is still working.
   */
  sendSteer(text: string, files?: FileInfo[]): void {
    if (!text.trim() && (!files || files.length === 0)) return;
    store.messages.push({
      type: 'user',
      content: text || '(uploaded files)',
      timestamp: Date.now(),
      id: nextId(),
      optimistic: true // see sendInput() — replaced by the journaled row
    });
    // Local optimistic mutation — see historyDirty in fetchHistory.
    historyDirty = true;
    store.inputText = '';
    store.pendingFiles = [];
    wsSend({ type: 'steer', text: text || undefined, files: files && files.length > 0 ? files : undefined });
  },
  /**
   * Resolve the pending steering-review card: `sendIds` declares which note ids
   * the user wants to SEND; every note NOT in `sendIds` is implicitly
   * discarded. The backend atomically drains the whole queue on
   * 'steer-resolve', so no note is re-synthesized at the next PROMPT.
   *
   * - sendIds = all remaining ids → "发送为查询" (send-as-query)
   * - sendIds = subset → partial discard (send the rest)
   * - sendIds = [] → discard-all (drain without submitting)
   *
   * No optimistic clear and no guard: the card disappears when the server's
   * next 'steer-state' snapshot stops containing these ids (adoptSteering
   * prunes review to live ids), which is the delivery confirmation. Clearing
   * locally would mean the card lies about state we do not own — that lie was
   * the old boomerang.
   */
  resolveSteering(sendIds: number[]): void {
    // The backend owns the authoritative queue; this is a single positive
    // message (no separate discard-then-input ordering problem).
    const sent = wsSend({ type: 'steer-resolve', sendIds });
    if (!sent) {
      // The frame was never handed to a socket: nothing reached the server, so
      // neither surface changed and the card is still on screen. Reconnect to
      // revalidate; the next /history adopts the real queue.
      historyDirty = true;
      void reconnect();
    }
  },
  sendExit(): void {
    wsSend({ type: 'exit' });
  },
  /** Send a "restart Web UI" request — only meaningful in persistent (headless
   *  daemon) mode, where the StatusBar renders 重启 instead of 退出. The
   *  backend's restart-webui handler calls ServeHub.restartServe(), which
   *  stops and re-starts the Vite dev server on the same port without killing
   *  the daemon process. The WS closes during the swap and the client's
   *  normal reconnect logic re-establishes it once the new server is up. */
  sendRestartWebui(): void {
    wsSend({ type: 'restart-webui' });
  },
  /**
   * Submit one 魔法查询 row — the slash TEXT through the normal prompt
   * pipeline (WS `input` → PROMPT → SLASH). This is the only route a magic
   * query takes; there is no dedicated WS frame per command.
   *
   * WHY THE PROMPT PATH: a magic query IS a prompt. PROMPT routes text
   * starting with `/` into the SLASH state, whose handler runs inside the
   * loop and returns to PROMPT. A side channel that ran the same work from
   * OUTSIDE the loop (the removed `clear-conversation` frame) aborted the
   * parked browser wait, which PROMPT reads as an autonomous iteration — the
   * handler's work then cost a whole LLM turn rendered as an "ack" row.
   *
   * WHY NOT `sendInput`: that path echoes an `optimistic` user bubble and
   * flips the phase to `submitted`. A slash command is an instruction to the
   * session, not a turn — so no bubble, and the phase stays `prompt` (the
   * SLASH handler never broadcasts `running:on`, so `submitted` would only
   * flicker and the 15 s latch would have nothing to expire into).
   *
   * AVAILABILITY IS THE BACKEND'S CALL: the slash handlers own their own
   * refusal (e.g. reload.ts prints "Not available in daemon mode" and returns),
   * so the client sends unconditionally instead of pre-judging the server's
   * mode. The caller still guarantees this happens at PROMPT (the wand is
   * gated by `canSlash`).
   */
  sendMagicQuery(query: string): void {
    store.inputText = '';
    store.pendingFiles = [];
    wsSend({ type: 'input', text: query });
  },
  /** Safety-net expiry for the `submitted` phase. Called by ChatInput.vue's
   *  15s latch when no server message (running:on / prompt / card) transitioned
   *  the phase away from `submitted` in time — a sign the backend is genuinely
   *  desynced (e.g. the input was silently dropped by a stale-client race).
   *  Falls back to `idle` so the vacuum diagnostic surfaces instead of being
   *  masked forever. No WS message — purely a frontend recovery. */
  expireSubmitted(): void {
    store.setPhase('idle');
  },
  sendInterrupt(): void {
    wsSend({ type: 'interrupt' });
  },
  /**
   * One-way "enter auto mode" request from the webui lightning-bolt button.
   * The backend 'auto' handler runs the combined entry (core.setAuto +
   * agentIO.setAuto) when not already in auto mode, or broadcasts a
   * "已经是自动模式了" warning when it is. The client also guards locally
   * (see ChatInput.vue) so the toast shows without a round-trip in the
   * common case, but the server re-checks for multi-client races.
   */
  sendAuto(): void {
    wsSend({ type: 'auto' });
  },
  sendRetry(answer: string): void {
    // Echo the chosen retry answer as a user bubble so the user sees their
    // choice reflected in the chat record (matches sendInput feedback).
    // optimistic: true — required like sendInput/sendSteer echoes: the server
    // journals this submission and broadcasts it back, and
    // reconcileOptimisticUserRow only replaces rows marked optimistic, so an
    // unmarked local copy renders alongside the journaled row (duplicate bubble).
    store.messages.push({
      type: 'user',
      content: answer,
      timestamp: Date.now(),
      id: nextId(),
      optimistic: true
    });
    // Local optimistic mutation — see historyDirty in fetchHistory.
    historyDirty = true;
    store.showRetry = false;
    store.inputText = '';
    // Optimistic: the retry answer is a fresh input → submitted phase.
    // ARM THE 15s EXPIRY HERE. Retry does NOT go through ChatInput.send()
    // (the arming point for sendInput), so without this timer a lost
    // `running:on` left `submitted` — stage chips stuck at PARSING forever.
    // Same safety net as ChatInput's justSubmitted latch, one expiry, the
    // identical idle fallback. A phase move by any server frame wins first:
    // the timer only fires while phase is STILL 'submitted'.
    store.setPhase('submitted');
    if (retrySubmitTimer) clearTimeout(retrySubmitTimer);
    retrySubmitTimer = setTimeout(() => {
      retrySubmitTimer = null;
      if (store.phase === 'submitted') store.setPhase('idle');
    }, 15000);
    wsSend({ type: 'input', text: answer });
  },
  /** Respond to an interactive card. Called by CardItem.vue.
   * Returns false when the frame never left the page (socket not OPEN /
   * send threw) so the caller does NOT latch `responded` — a greyed-out card
   * with an undelivered answer is a stranded blocking ask until the server
   * re-broadcasts. */
  sendCardResponse(cardId: string, value: string): boolean {
    // Optimistic: card-response → working always (agent resumes TOOL→LLM).
    // Matches the transition table; the server confirms via subsequent
    // broadcasts (running:on / prompt).
    store.setPhase('working');
    return wsSend({ type: 'card-response', cardId, value });
  },
  /**
   * QuestionDock answer dialog submit: resolve a pending teammate question
   * by id. NO optimistic queue mutation and NO phase change — the server's
   * `question-state` snapshot confirms (the question leaves the queue
   * structurally, same contract as steer-resolve). The asker's teammate
   * timeline carries the answer; no user bubble is fabricated here.
   */
  sendQuestionAnswer(id: number, answer: string): void {
    wsSend({ type: 'question-answer', id, answer });
  },
  toggleVerboseLogs(): void {
    store.verboseLogs = !store.verboseLogs;
  },
  toggleTheme(): void {
    store.darkMode = !store.darkMode;
    document.documentElement.classList.toggle('dark', store.darkMode);
    localStorage.setItem('mycc-theme', store.darkMode ? 'dark' : 'light');
  }
};

// Install the debug seam so reproducible tests (and the debug panel) can
// inject synthetic server messages through the same dispatch path as the real
// WS handler. Registered only under import.meta.env.DEV; a no-op otherwise.
registerDebugSeam(store, { nextId, chatApi });

// ── window.$webui — the MANUAL incident dump (see dump.ts) ──
//
// F12 → console → `$webui.dump()` → a JSON file downloads. One command, two
// observers: this page's slice (phase flags, cursor, rendered rows, what crossed
// the socket) plus the SERVER's slice, fetched from GET /dump and joined here —
// because the defect that matters (a submission the server never accepted) is
// invisible from the browser alone: submitInput drops it in server memory.
//
// DELIBERATELY NOT `import.meta.env.DEV`-gated, unlike the seam above: serve
// always runs the Vite dev server (ServeHub.start uses `middlewareMode` +
// `appType:'custom'`), so the DEV guard is vacuous in practice, and a dump that
// does not exist when the incident happens is worth nothing. It is still a
// READ-ONLY inspector plus one user-initiated download — it never uploads, never
// runs on a timer, and never mutates the chat log.
//
// The global is installed exactly once, keyed on `window` (same HMR reasoning as
// the page listeners above): a hot reload must not stack a second `$webui`.
interface WebuiSeam {
  dump(): Promise<WebuiDump>;
  state(): ClientDumpSlice['state'];
  frames(): ClientFrame[];
  help(): void;
}
type WebuiGlobals = { $webui?: WebuiSeam };
const webuiGlobals = window as unknown as WebuiGlobals;

/** Collect the browser half. Reads only; no store mutation. */
function collectClientSlice(capturedAt: number): ReturnType<typeof buildClientSlice> {
  return buildClientSlice({
    capturedAt,
    href: location.href,
    userAgent: navigator.userAgent,
    wsUrl: ws ? ws.url : null,
    reconnects: Math.max(0, socketOpens - 1),
    state: {
      phase: store.phase,
      isAutoMode: store.isAutoMode,
      isPlanMode: store.isPlanMode,
      isWaiting: store.isWaiting,
      isRunning: store.isRunning,
      hasPendingCard: store.hasPendingCard,
      connectionStatus: store.connectionStatus,
      inputText: store.inputText,
      pendingFiles: (store.pendingFiles ?? []).map((f) => f.filename),
      steeringBuffer: store.steeringBuffer.map((n) => ({ id: n.id, text: n.text })),
      pendingSteeringReview: store.pendingSteeringReview.map((n) => ({ id: n.id, text: n.text })),
      questionQueue: store.questionQueue.map((q) => ({ id: q.id, sender: q.sender, query: q.query })),
      questionRevision: store.questionRevision,
      steeringRevision: store.steeringRevision
    },
    cursor: {
      lastRenderedSeq,
      historyDirty,
      lastHistoryEtag,
      sessionId,
      clearBoundarySeq
    },
    messages: store.messages.map(toDumpMessage),
    teammateMessages: store.teammateMessages.map(toDumpMessage),
    frames: [...framesOut.snapshot(), ...framesIn.snapshot()].sort((a, b) => a.t - b.t)
  });
}

/**
 * Fetch the server half. Failure is a FACT, not an error: a dump taken because
 * the server stopped responding must still download, with `server: null` and
 * the reason recorded.
 */
async function fetchServerSlice(): Promise<{ server: unknown | null; error?: string }> {
  try {
    const res = await fetch('/dump', { cache: 'no-store' });
    if (!res.ok) return { server: null, error: `GET /dump → HTTP ${res.status}` };
    return { server: (await res.json()) as unknown };
  } catch (err) {
    return { server: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Download a string as a file via a transient <a download> (same pattern as
 *  MessageItem's markdown download — no new download mechanism). */
function downloadJson(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

if (!webuiGlobals.$webui) {
  webuiGlobals.$webui = {
    async dump(): Promise<WebuiDump> {
      // One clock reading for BOTH halves: the server slice is stamped with
      // `capturedAt` on arrival (server-side, see ServeHub.dumpSnapshot), so the
      // file can be read as one incident rather than two.
      const capturedAt = Date.now();
      const client = collectClientSlice(capturedAt);
      const { server, error } = await fetchServerSlice();
      const merged = mergeDump(client, server, error);
      const text = serializeDump(merged);
      downloadJson(dumpFilename(sessionId, capturedAt), text);
      // The console line is the eyeball check before the file is attached, and
      // it names the two numbers that answer "twice?" and "lost?".
      console.log(dumpSummaryLine(merged));
      return merged;
    },
    state(): ClientDumpSlice['state'] {
      return collectClientSlice(Date.now()).state;
    },
    frames(): ClientFrame[] {
      return [...framesOut.snapshot(), ...framesIn.snapshot()].sort((a, b) => a.t - b.t);
    },
    help(): void {
      console.log(
        [
          '[mycc] window.$webui — manual WebUI incident dump',
          '',
          '  $webui.dump()    download mycc-webui-dump-<session>-<time>.json',
          '                   (browser slice + server slice, timestamp-joined)',
          '  $webui.state()   the live UI state flags, as JSON-able object',
          '  $webui.frames()  recent socket frames (200-char previews)',
          '  $webui.help()    this text',
          '',
          `File format: ${DUMP_FORMAT}. Attach it by dragging it into the chat box;`,
          'it lands in .mycc/uploaded/ and the agent can read it.',
          '',
          'What the summary line means:',
          '  optimisticUserRows  rendered user rows with NO journal seq. Each one is a',
          '                      bubble the server never confirmed — the "shown twice"',
          '                      or "never delivered" symptom, visible at a glance.',
          '  droppedByGate       frames this page discarded because its cursor had',
          '                      already rendered them (a duplicate the gate PREVENTED).',
          '  server=UNREACHABLE  GET /dump failed (see serverError); the browser half',
          '                      is still complete and still worth attaching.',
          '',
          'Nothing here runs automatically.'
        ].join('\n')
      );
    }
  };
}

// The Vue app is created and mounted INSIDE the async bootstrap above (after
// hydrateFromCache() but before fetchHistory()), so the first render already
// shows the hydrated chatlog. There is no eager mount here — see the
// bootstrap IIFE.
