/**
 * serve-clients.ts - WebSocket client registry + message fan-out
 *
 * Encapsulates the connected-client set and ALL WebSocket send loops that were
 * previously scattered across ServeHub methods (broadcast, broadcastCard,
 * broadcastAuto, setAgentRunning, pushSteer's steer-echo, and the stop close loop).
 * Centralising fan-out here means the broadcast
 * boundary (ANSI stripping, message-log push, OPEN-state guard) has one
 * implementation, and the new `broadcastExcept` (multi-browser user-bubble
 * sync) lives next to its sibling.
 */
import { WebSocket } from 'ws';
import { stripAnsi } from './serve-utils.js';
import type { LogEntry } from './serve-types.js';
import type { CrossroadCardWire } from '../loop/crossroad-card.js';

/** Capped in-memory log for reconnect replay (sibling of ServeHub.messageLog). */
export interface MessageLogHolder {
  push(entry: LogEntry): void;
  length: number;
  shift(): LogEntry | undefined;
}

const MAX_LOG_SIZE = 1000;

export class ClientRegistry {
  private clients = new Set<WebSocket>();

  add(ws: WebSocket): void {
    this.clients.add(ws);
  }

  remove(ws: WebSocket): void {
    this.clients.delete(ws);
  }

  /** Alias for remove() — mirrors the Set API callers used before extraction. */
  delete(ws: WebSocket): void {
    this.clients.delete(ws);
  }

  get size(): number {
    return this.clients.size;
  }

  /**
   * Drop sockets that are no longer OPEN (CLOSING/CLOSED, or a zombie left by
   * a suspend/half-open TCP path whose close frame never arrived). Called
   * before a last-client decision so a phantom cannot keep the registry
   * non-empty and suppress the reaction.
   */
  pruneClosed(): void {
    for (const ws of this.clients) {
      if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) {
        this.clients.delete(ws);
      }
    }
  }

  /**
   * Invoke `fn(ws)` for every OPEN client. Used by callers that send a
   * bespoke payload (e.g. a CardMessage object, a steer-echo with steerId)
   * that cannot go through the flat-string {@link broadcast} path. The
   * OPEN-state guard and try/catch live here so callers stay terse.
   */
  forEachOpen(fn: (ws: WebSocket) => void): void {
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          fn(ws);
        } catch {
          /* ignore individual send errors */
        }
      }
    }
  }

  /**
   * Broadcast a BESPOKE payload to every OPEN client — the structured sibling
   * of {@link broadcast} for messages whose state lives in a structured field
   * rather than `content` (an interactive card, a revisioned steering
   * snapshot). Always stamped with `timestamp`, and NEVER appended to the
   * message log: these are transient state reports, not chat content, so they
   * must not replay through /history.messages.
   *
   * Extracted because bespoke sends had accumulated as ad-hoc `forEachOpen`
   * loops in ServeHub (steer-echo before, steer-state now, cards next). One
   * implementation keeps the OPEN-state guard and try/catch in a single place.
   *
   * @param type - the wire discriminator (e.g. 'steer-state').
   * @param fields - the structured payload; must not contain `type`/`timestamp`.
   */
  broadcastBespoke(type: string, fields: Record<string, unknown>): void {
    const payload = JSON.stringify({ type, timestamp: Date.now(), ...fields });
    this.forEachOpen((ws) => this.sendTo(ws, payload));
  }

  /** Close every connection and clear the set (stop / suspend-resume). */
  closeAll(): void {
    for (const ws of this.clients) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
  }

  /** Send a raw JSON string to a single client (no stripping, no logging). */
  sendTo(ws: WebSocket, payload: string): void {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(payload);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Broadcast an output message to all connected clients and append to the
   * message log (for reconnect replay).
   *
   * @param type - WS message type ('log' | 'warn' | 'error' | 'result' | 'prompt' | 'system')
   * @param content - message text (ANSI codes are stripped before send/store)
   * @param label - optional tool/module tag (e.g. 'bash', 'brief', 'question',
   *               'assistant'). Plain verbose logs pass no label.
   * @param detail - optional tool intent/description (e.g. bash command
   *                purpose). Rendered as an outlined box inside the bubble.
   * @param log - the message log to append to (ServeHub.messageLog). Omit for
   *             transient messages (auto/running flags) that must not pollute /history.
   */
  broadcast(
    type: string,
    content: string,
    label?: string,
    detail?: string,
    synthetic?: boolean,
    log?: MessageLogHolder,
    crossroad?: CrossroadCardWire
  ): void {
    const cleanContent = stripAnsi(content);
    // detail also carries chalk
    // color codes from the caller — strip it too so no field leaks ANSI into
    // the Web UI. Mirrors the cleanContent treatment above.
    const cleanDetail = detail ? stripAnsi(detail) : detail;
    const timestamp = Date.now();
    if (log) {
      const entry: LogEntry = { type, content: cleanContent, timestamp };
      if (label) entry.label = label;
      if (cleanDetail) entry.detail = cleanDetail;
      // `synthetic` marks machine-originated briefs (hook engine, debug
      // evaluator) that the WebUI hides from the
      // chat log. Omitted when falsy so the wire format and /history replay
      // stay unchanged for all normal messages.
      if (synthetic) entry.synthetic = true;
      // Structured crossroad card: attached to the note so a client can render
      // rows instead of parsing markdown, and so /history replays it verbatim.
      if (crossroad) entry.crossroad = crossroad;
      log.push(entry);
      if (log.length > MAX_LOG_SIZE) {
        log.shift();
      }
    }
    const payload = JSON.stringify({
      type,
      content: cleanContent,
      label,
      timestamp,
      detail: cleanDetail || undefined,
      synthetic: synthetic || undefined,
      // Structured crossroad card (see LogEntry.crossroad). Omitted when absent
      // so every other message keeps its exact wire shape.
      crossroad
    });
    for (const ws of this.clients) {
      this.sendTo(ws, payload);
    }
  }

  /**
   * Broadcast an already-projected chat row to every OPEN client.
   *
   * The live counterpart of a /history row: the payload is the LogEntry itself
   * (type/content/label/detail/timestamp/seq), so the browser receives exactly
   * the shape it hydrates from the history endpoint and can dedupe by `seq`
   * instead of guessing from content. Never logged to the message log — the
   * transcript record IS the store (see ServeHub.broadcastDisplayRecord).
   */
  broadcastRow(row: LogEntry): void {
    const payload = JSON.stringify(row);
    this.forEachOpen((ws) => this.sendTo(ws, payload));
  }

  /**
   * Broadcast a CONTENT-LESS state frame (no `seq`, no `content`) to every open
   * client. Used for signals that must not become chat rows — e.g.
   * `clear-history`, which tells each browser to empty its chat log at a
   * `/clear` boundary. `ClientRegistry.broadcast()` cannot serve that: it
   * always carries `content` and would render a bubble.
   */
  broadcastState(type: string): void {
    const payload = JSON.stringify({ type });
    this.forEachOpen((ws) => this.sendTo(ws, payload));
  }

  /**
   * Broadcast a message to all connected clients EXCEPT the sender. Used for
   * user-query/steer echo so the sending client (which already has a local
   * optimistic bubble via sendInput/sendSteer in main.ts) doesn't get a
   * duplicate.
   *
   * Never logged to the message log — user bubbles are persisted by the
   * triologue's user-input journal (a 'user'|'steer' transcript record), and
   * logging here would duplicate them on /history (messageLog + transcript
   * merge).
   */
  broadcastExcept(sender: WebSocket, type: string, content: string, label?: string, detail?: string): void {
    const cleanContent = stripAnsi(content);
    const cleanDetail = detail ? stripAnsi(detail) : detail;
    const timestamp = Date.now();
    const payload = JSON.stringify({ type, content: cleanContent, label, timestamp, detail: cleanDetail || undefined });
    for (const ws of this.clients) {
      if (ws === sender) continue;
      this.sendTo(ws, payload);
    }
  }
}
