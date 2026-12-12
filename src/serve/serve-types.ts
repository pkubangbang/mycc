/**
 * serve-types.ts - Shared TypeScript interfaces for the /serve Web UI stack
 *
 * Extracted from serve-hub.ts so the extracted modules (serve-clients,
 * serve-history, serve-ws-handler, ...) can reference these types without
 * importing the heavy serve-hub.ts module graph (Express + Vite + agent-io).
 */
import type { AskWire } from '../loop/ask-spec.js';

/**
 * A single entry in the in-memory message log and /history response.
 *
 * The `type` field is the WS message discriminator consumed by the frontend's
 * `applyServerMessage` (e.g. 'log' | 'warn' | 'error' | 'result' | 'prompt' |
 * 'system' | 'user' | 'card').
 */
/**
 * What a parked input wait (ServeHub.waitForInput) resolves to.
 *
 * `fromSteering` marks the text as steering notes being DELIVERED rather than a
 * freshly typed query, so PROMPT can journal the query without minting a second
 * user bubble: the note's own `'steer'` row already IS that utterance's bubble.
 *
 * A structured value (rather than a bare string) keeps that provenance on the
 * one channel which already crosses the serve→loop boundary, so no loop-side
 * import of the hub is needed.
 */
export interface SteeringDeliveredInput {
  text: string | null;
  fromSteering: boolean;
}

export interface LogEntry {
  type: string;
  content: string;
  /** Optional — omitted for transcript-loaded entries that carry no time. */
  timestamp?: number;
  /**
   * Monotonic transcript sequence this row was projected from (see
   * `JsonlTranscriptWriter`). The WebUI keeps the highest value it has rendered
   * as its cursor, so a live frame and its /history row are the same identity
   * and a reconnect can ask for "everything after seq N". Absent for transient
   * rows (cards, prompts, state flags) that have no transcript record.
   */
  seq?: number;
  label?: string;
  /** Tool intent/description (e.g. "RUN USER TO list files"). Outlined in the bubble. */
  detail?: string;
  /** Machine-originated brief (hook engine, debug evaluator
   *  bookkeeping). The WebUI hides these from the chat log; the terminal
   *  keeps printing them. Omitted for normal messages. */
  synthetic?: boolean;
  /**
   * STRUCTURED crossroad card — the drafted directions, the winner and the
   * resolved outcome, attached to the single crossroad note.
   *
   * Why attached rather than a separate wire type: `brief()` already owns the
   * one mirroring path to the WebUI, and a separate event would have to be
   * replayed and ordered against the note it describes. Carrying the payload
   * alongside keeps the note self-contained — a client that ignores it still
   * renders `content`, and a client that understands it renders rows.
   *
   * Shape is the flat CrossroadCardWire contract from
   * src/loop/crossroad-card.ts (kept structural here to avoid a web→loop
   * import from the serve layer).
   */
  /**
   * A journaled interactive CARD row. Present only on rows projected from a
   * note record that carried a card payload (see `JsonlTranscriptWriter.note()`
   * and `projectDisplayRecord`), so a pending card survives a page reload
   * instead of leaving the agent blocked on a question nobody can see.
   */
  card?: CardMessage;
  crossroad?: {
    kind: 'crossroad';
    drafted: number;
    chosenIndex: number;
    candidates: Array<{ index: number; direction: string; preview: string; selected: boolean }>;
    outcome: string;
    /** The turning segment that was replaced; '' when absent. */
    cutpoint: string;
  };
}

/** Metadata for a file uploaded via the chat box (raw, over the wire). */
export interface FileUploadMeta {
  filename: string;
  data: string;
  mimeType: string;
}

/** Incoming WebSocket message from a client (the parsed WsMessage shape). */
export interface WsMessage {
  type:
    | 'input'
    | 'exit'
    | 'restart-webui'
    | 'interrupt'
    | 'card-response'
    | 'steer'
    | 'steer-resolve'
    | 'auto'
    | 'auto-commit-get'
    | 'question-answer';
  text?: string;
  cardId?: string;
  value?: string;
  files?: FileUploadMeta[];
  /** Steering note ids the client wants to SEND (boomerang resolve). */
  sendIds?: number[];
  /** QuestionDock answer dialog: the pending question's center id. */
  id?: number;
  /** QuestionDock answer dialog: the answer text to resolve it with. */
  answer?: string;
  /**
   * Correlation id for an `auto-commit-get`. Echoed back on the reply so the
   * client can tell its own answer from a newer broadcast or from the reply to
   * an earlier read (a stale answer must not repaint an edited panel).
   */
  requestId?: string;
}

/** A file upload entry buffered in the queue (decoded from FileUploadMeta). */
export interface FileUploadEntry {
  filename: string;
  data: string;
  mimeType: string;
  text?: string;
}

/**
 * A structured interactive card sent to the web UI (replaces ask() prompt).
 *
 * THE SHAPE IS DERIVED, NOT RESTATED. `AskWire` (src/loop/ask-spec.ts) is the
 * one definition of what a card carries: `query` is the QUESTION the user is
 * asked (never a question plus a surface's legend) and `kind` is the declared
 * answer mode (never inferred by the browser). Deriving `CardMessage` from it
 * means a field added to the wire cannot be forgotten here, and a field dropped
 * there breaks this file at compile time instead of at runtime in a browser.
 *
 * `pathscope` carries the external-path permission ask as DATA (the requested
 * path split into clickable chips). The answer still travels as one string
 * (`card-response.value`), encoded by src/loop/path-scope-ask.ts, so every
 * surface shares one channel.
 */
export type CardMessage = AskWire;
