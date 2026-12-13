import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { WebSocket } from 'ws';
import { ClientRegistry } from '../../serve/serve-clients.js';
import { onWsClose, type WsEventHost } from '../../serve/serve-ws-events.js';

/**
 * A lead-side ask is a BLOCKING card (docs/question-dock-prototype.md §3.4),
 * not a dock entry, so the last browser leaving cannot leave it unanswered: no
 * one can click it. The close handler must therefore cancel the ask cards —
 * and do nothing else: the server keeps running with zero clients.
 */
function makeHost(clients: ClientRegistry, abortAskCards: () => void): WsEventHost {
  return {
    clients,
    isRunning: () => true,
    abortAskCards,
    replayConnectionState: () => undefined,
    recordInboundFrame: () => undefined,
    clearPendingDiagFrame: () => undefined,
    dispatch: () => undefined
  };
}

describe('serve WS disconnect — lead-side ask cards', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cancels ask cards when the last browser disconnects (after the reload grace period)', () => {
    const clients = new ClientRegistry();
    const abortAskCards = vi.fn();
    const ws = { readyState: WebSocket.OPEN } as WebSocket;
    clients.add(ws);

    onWsClose(makeHost(clients, abortAskCards), ws);

    // The abort is delayed: a page refresh momentarily drops every client
    // and reconnects, and that transient gap must not auto-reject the card.
    expect(abortAskCards).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(abortAskCards).toHaveBeenCalledOnce();
    expect(clients.size).toBe(0);
  });

  it('leaves ask cards alone while another browser remains connected', () => {
    const clients = new ClientRegistry();
    const abortAskCards = vi.fn();
    const first = { readyState: WebSocket.OPEN } as WebSocket;
    const second = { readyState: WebSocket.OPEN } as WebSocket;
    clients.add(first);
    clients.add(second);

    onWsClose(makeHost(clients, abortAskCards), first);

    expect(abortAskCards).not.toHaveBeenCalled();
    expect(clients.size).toBe(1);
  });

  it('does nothing during shutdown (a stop() close must not run the last-client reaction)', () => {
    const clients = new ClientRegistry();
    const abortAskCards = vi.fn();
    const ws = { readyState: WebSocket.OPEN } as WebSocket;
    clients.add(ws);
    const host = { ...makeHost(clients, abortAskCards), isRunning: () => false };

    onWsClose(host, ws);

    expect(abortAskCards).not.toHaveBeenCalled();
  });
});
