import { describe, expect, it, vi } from 'vite-plus/test';
import type { WebSocket } from 'ws';
import { ClientRegistry } from '../../serve/serve-clients.js';
import { onWsClose, type WsEventHost } from '../../serve/serve-ws-events.js';
import type { DisconnectTimer } from '../../serve/serve-disconnect-timer.js';

/**
 * A lead-side ask is a BLOCKING card (docs/question-dock-prototype.md §3.4),
 * not a dock entry, so the last browser leaving cannot leave it unanswered: no
 * one can click it, and in persistent serve mode the reconnect timer never
 * expires. The close handler must therefore cancel the ask cards.
 */
function makeHost(clients: ClientRegistry, timer: DisconnectTimer, abortAskCards: () => void): WsEventHost {
  return {
    clients,
    disconnectTimer: timer,
    isRunning: () => true,
    abortAskCards,
    replayConnectionState: () => undefined,
    recordInboundFrame: () => undefined,
    clearPendingDiagFrame: () => undefined,
    dispatch: () => undefined
  };
}

describe('serve WS disconnect — lead-side ask cards', () => {
  it('cancels ask cards when the last browser disconnects', () => {
    const clients = new ClientRegistry();
    const timer = { start: vi.fn(), cancel: vi.fn() } as unknown as DisconnectTimer;
    const abortAskCards = vi.fn();
    const ws = {} as WebSocket;
    clients.add(ws);

    onWsClose(makeHost(clients, timer, abortAskCards), ws);

    expect(abortAskCards).toHaveBeenCalledOnce();
    expect(timer.start).toHaveBeenCalledOnce();
  });

  it('leaves ask cards alone while another browser remains connected', () => {
    const clients = new ClientRegistry();
    const timer = { start: vi.fn(), cancel: vi.fn() } as unknown as DisconnectTimer;
    const abortAskCards = vi.fn();
    const first = {} as WebSocket;
    const second = {} as WebSocket;
    clients.add(first);
    clients.add(second);

    onWsClose(makeHost(clients, timer, abortAskCards), first);

    expect(abortAskCards).not.toHaveBeenCalled();
    expect(timer.start).not.toHaveBeenCalled();
  });

  it('does nothing during shutdown (a stop() close must not re-arm the timer)', () => {
    const clients = new ClientRegistry();
    const timer = { start: vi.fn(), cancel: vi.fn() } as unknown as DisconnectTimer;
    const abortAskCards = vi.fn();
    const ws = {} as WebSocket;
    clients.add(ws);
    const host = { ...makeHost(clients, timer, abortAskCards), isRunning: () => false };

    onWsClose(host, ws);

    expect(abortAskCards).not.toHaveBeenCalled();
    expect(timer.start).not.toHaveBeenCalled();
  });
});
