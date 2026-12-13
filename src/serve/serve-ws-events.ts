/**
 * serve-ws-events.ts — the hub's WebSocket server-side event handlers
 *
 * Extracted from ServeHub (behaviour-preserving): the three `ws` callbacks the
 * WS server installs for a browser connection. They are pure "hub reactions", so
 * they live here as free functions over a narrow host interface instead of three
 * more private methods on a 1500-line class.
 *
 * WHY THE HOST SHAPE IS EXPLICIT: each handler touches a different slice of the
 * hub (client registry, replay state, inbound dispatch). The interface spells
 * out exactly how much of ServeHub a connection's lifecycle may touch.
 *
 * A browser leaving NEVER stops the server: the hub keeps running with zero
 * clients and the loop stays parked in waitForInput(). Shutdown is explicit
 * (退出 / ESC / Ctrl+C) or comes from the parent process dying — see
 * signal-handlers.ts.
 */

import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { agentIO } from '../loop/agent-io.js';
import type { ClientRegistry } from './serve-clients.js';

/** The hub surface a connection's lifecycle is allowed to touch. */
export interface WsEventHost {
  readonly clients: ClientRegistry;
  /** Whether the HTTP/WS stack is up (stop() clears it FIRST). */
  isRunning(): boolean;
  /**
   * Cancel outstanding lead-side ask cards (the blocking card a lead ask
   * awaits), resolving each to null. Called when the LAST browser drops:
   * with no client left, nothing can answer a card, so leaving it pending
   * would hang the tool that awaits it forever.
   */
  abortAskCards(): void;
  /**
   * Re-send the transient state /history does not carry to a fresh socket: the
   * blocked prompt (so the composer enables), the auto flag, the running flag
   * and the plan/normal mode. History itself is NOT replayed — the client
   * fetches /history at load, before connecting.
   */
  replayConnectionState(ws: WebSocket): void;
  /** Journal one inbound frame into the diagnostics ring (before dispatch). */
  recordInboundFrame(rawText: string): void;
  /** The diagnostics slot waiting for its outcome (cleared around dispatch). */
  clearPendingDiagFrame(): void;
  /** Route one inbound WS frame (serve-ws-handler). */
  dispatch(ws: WebSocket, rawText: string): void;
}

/**
 * Decode a ws message payload to text.
 *
 * ws types message data as RawData (Buffer | ArrayBuffer | Buffer[]), which has
 * no default string conversion worth trusting — String(rawData) can yield
 * "[object Object]" for a Buffer[]. Decode through Buffer instead.
 */
export function wsDataToText(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

/**
 * Grace timers for the last-client abort, keyed by host. A page REFRESH
 * momentarily drops every client and reconnects within a second or two —
 * aborting the pending ask card on that transient gap auto-rejects a
 * question the reloaded page was about to answer. The abort is therefore
 * delayed; a reconnect (onWsConnection) cancels the pending timer.
 */
const lastClientAbortTimers = new WeakMap<WsEventHost, ReturnType<typeof setTimeout>>();

/** Grace period before the last-client disconnect aborts ask cards. */
const ASK_CARD_ABORT_GRACE_MS = 2000;

/** A browser connected: register it and sync its state. */
export function onWsConnection(host: WsEventHost, ws: WebSocket): void {
  host.clients.add(ws);
  // A reload reconnects quickly: cancel the pending last-client abort so a
  // refresh never auto-rejects the very card the reloaded page will show.
  const pending = lastClientAbortTimers.get(host);
  if (pending !== undefined) {
    clearTimeout(pending);
    lastClientAbortTimers.delete(host);
  }
  host.replayConnectionState(ws);
  ws.on('message', (data) => {
    const text = wsDataToText(data);
    // Record BEFORE dispatch, sampling the input bridge at ARRIVAL — see
    // recordInboundFrame for why the sample must precede the handler
    // (submitInput consumes the resolver it is about to be judged by).
    host.recordInboundFrame(text);
    // Close the slot: a frame that never reached submitInput (steer, exit,
    // interrupt, malformed) must not leave a status pending for the NEXT one.
    host.clearPendingDiagFrame();
    host.dispatch(ws, text);
    host.clearPendingDiagFrame();
  });
  ws.on('close', () => onWsClose(host, ws));
  ws.on('error', (err) => onWsError(ws, err));
}

/**
 * A browser disconnected. The server itself is untouched — it waits for the
 * next browser, however long that takes.
 *
 * The `isRunning()` guard is load-bearing: `stop()` closes every client, and a
 * close during shutdown must not run the last-client reaction against a
 * stopped stack.
 *
 * DEAD-SOCKET PRUNE before the zero-check: a suspend/hibernate or a half-open
 * TCP path can leave a socket in the registry whose close frame never arrives
 * (there is no ping/pong keepalive). Without the prune, such a phantom keeps
 * `clients.size > 0`, so the last-client reaction never fires and the loop can
 * park on an ask card no browser is able to see. The reaction is idempotent, so
 * pruning on every close is safe.
 */
export function onWsClose(host: WsEventHost, ws: WebSocket): void {
  if (!host.isRunning()) return;
  host.clients.delete(ws);
  host.clients.pruneClosed();
  if (host.clients.size === 0) {
    // No browser can answer a lead-side ask card now — cancel it so the tool
    // awaiting the card receives its "no answer" verdict instead of hanging.
    // A page refresh momentarily drops every client and reconnects within a
    // second: delay the abort past that grace window so a reload does NOT
    // auto-reject the card the reloaded page is about to render and answer.
    // A reconnect cancels the timer (see onWsConnection).
    const timer = setTimeout(() => {
      lastClientAbortTimers.delete(host);
      if (host.isRunning() && host.clients.size === 0) host.abortAskCards();
    }, ASK_CARD_ABORT_GRACE_MS);
    lastClientAbortTimers.set(host, timer);
  }
}

/** A socket-level error. Verbose only — a broken client must not break serve. */
export function onWsError(_ws: WebSocket, err: Error): void {
  agentIO.verbose('serve', `WebSocket error: ${err.message}`);
}
