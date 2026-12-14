/**
 * serve-activate-port-guard.test.ts — the ENTRY-POINT contract: a `/serve`
 * (and a `--serve`) activation against an occupied port must FAIL, never
 * silently adopt the port.
 *
 * THE BUG: `--serve` at launch refused a taken port; the runtime `/serve`
 * command did not — it printed a line, returned, and the session kept running
 * against whatever already answered on that port ("串台"). Both entry points go
 * through `activateServe`, so this test drives that exact function: the hub's
 * `start()` must never be called, the error must reach the caller, and the
 * Coordinator must be told serve is off so stdin is not left filtered.
 *
 * `ensureServeHub` is stubbed to a recording fake (the real one loads
 * Express/Vite/WS), which is also what makes the collision reachable without a
 * real socket.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';
import * as net from 'node:net';

const sendToParent = vi.fn();
vi.mock('../../utils/parent-ipc.js', () => ({ sendToParent: (msg: unknown) => sendToParent(msg) }));

const fakeHub = {
  isRunning: () => false,
  getUrl: () => null,
  getUrls: () => null,
  getDisplayWriter: () => null,
  broadcast: () => undefined,
  broadcastDisplayRecord: () => undefined,
  start: vi.fn(async () => undefined)
};

vi.mock('../../serve/serve-registry.js', () => ({ ensureServeHub: async () => fakeHub }));

// The holder probe opens a raw TCP connection for the diagnostics line. Its
// behaviour against a REAL listener is pinned in serve-port-guard.test.ts; here
// it is stubbed so this file asserts the ENTRY-POINT contract only (and so no
// diagnostic socket outlives the test's squatter).
vi.mock('../../serve/serve-port-guard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../serve/serve-port-guard.js')>()),
  describePortHolder: async () => null
}));

import { activateServe } from '../../serve/activate.js';
import { ServePortInUseError } from '../../serve/serve-port-guard.js';

describe('activateServe() — the shared fail-fast gate for --serve and /serve', () => {
  let squatter: net.Server | null = null;
  let occupiedPort = 0;

  beforeEach(async () => {
    sendToParent.mockClear();
    fakeHub.start.mockClear();
    squatter = net.createServer();
    await new Promise<void>((resolve) => squatter!.listen(0, '127.0.0.1', () => resolve()));
    occupiedPort = (squatter!.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    if (squatter) {
      await new Promise<void>((resolve) => squatter!.close(() => resolve()));
      squatter = null;
    }
  });

  it('refuses an occupied port: throws, starts nothing, and releases serve mode', async () => {
    await expect(activateServe(occupiedPort, null)).rejects.toBeInstanceOf(ServePortInUseError);

    // THE REGRESSION: no stack was built, so nothing could mirror itself onto
    // the foreign service.
    expect(fakeHub.start, 'no start attempt on an occupied port').not.toHaveBeenCalled();
    // The Coordinator locked stdin when serve was requested; it must be told
    // serve is off or the terminal stays deaf.
    expect(sendToParent).toHaveBeenCalledWith({ type: 'serve_mode', active: false });
  });

  it('proceeds to the stack when the port is free', async () => {
    const freeServer = net.createServer();
    await new Promise<void>((resolve) => freeServer.listen(0, '127.0.0.1', () => resolve()));
    const freePort = (freeServer.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => freeServer.close(() => resolve()));

    await activateServe(freePort, null);
    expect(fakeHub.start).toHaveBeenCalledWith(freePort, null);
    expect(sendToParent).toHaveBeenCalledWith({ type: 'serve_mode', active: true });
  });
});
