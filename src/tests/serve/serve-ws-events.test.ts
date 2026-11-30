import { describe, expect, it, vi, beforeEach } from 'vite-plus/test';
import type { WebSocket } from 'ws';
import { ClientRegistry } from '../../serve/serve-clients.js';
import { onWsClose, type WsEventHost } from '../../serve/serve-ws-events.js';
import type { DisconnectTimer } from '../../serve/serve-disconnect-timer.js';
import { getQuestionCenter, resetQuestionCenter } from '../../loop/question-center.js';

describe('serve WS disconnect — pending dock asks', () => {
  beforeEach(() => {
    resetQuestionCenter();
  });

  it('settles asks with onEsc when the last browser disconnects', async () => {
    const clients = new ClientRegistry();
    const timer = { start: vi.fn(), cancel: vi.fn() } as unknown as DisconnectTimer;
    const host: WsEventHost = {
      clients,
      disconnectTimer: timer,
      isRunning: () => true,
      replayConnectionState: () => undefined,
      recordInboundFrame: () => undefined,
      clearPendingDiagFrame: () => undefined,
      dispatch: () => undefined
    };
    const ws = {} as WebSocket;
    clients.add(ws);

    const { promise } = getQuestionCenter().registerAsk({
      asker: 'bash-judge',
      query: 'Commit? [y/N]',
      options: { onEsc: 'n' }
    });

    onWsClose(host, ws);

    await expect(promise).resolves.toBe('n');
    expect(getQuestionCenter().peekAsks()).toHaveLength(0);
    expect(timer.start).toHaveBeenCalledOnce();
  });

  it('does not flush asks while another browser remains connected', async () => {
    const clients = new ClientRegistry();
    const timer = { start: vi.fn(), cancel: vi.fn() } as unknown as DisconnectTimer;
    const host: WsEventHost = {
      clients,
      disconnectTimer: timer,
      isRunning: () => true,
      replayConnectionState: () => undefined,
      recordInboundFrame: () => undefined,
      clearPendingDiagFrame: () => undefined,
      dispatch: () => undefined
    };
    const first = {} as WebSocket;
    const second = {} as WebSocket;
    clients.add(first);
    clients.add(second);

    const { promise } = getQuestionCenter().registerAsk({ asker: 'lead', query: 'Continue?' });
    let settled = false;
    void promise.then(() => {
      settled = true;
    });

    onWsClose(host, first);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(timer.start).not.toHaveBeenCalled();

    onWsClose(host, second);
    await expect(promise).resolves.toBe('');
    expect(timer.start).toHaveBeenCalledOnce();
  });
});
