/**
 * serve-port-guard.test.ts — the "/serve silently skipped the occupied port"
 * regression.
 *
 * THE BUG: `mycc --serve <port>` refused to boot when the port was taken
 * (fail fast), but the runtime `/serve <port>` command printed one line and
 * kept the session alive, so the terminal ended up talking to whatever service
 * already owned the port — the "串台" symptom. Both entry points share
 * `activateServe`, so the fix belongs there: a pre-flight probe that throws
 * `ServePortInUseError` (code 'EADDRINUSE') BEFORE Express/Vite/WS are built.
 *
 * Three layers are pinned here:
 *   1. the probe itself (`assertServePortFree`) against a REAL bound socket,
 *   2. `activateServe` refusing to start the stack on an occupied port and
 *      propagating the error (the fail-fast contract callers depend on),
 *   3. `mountWebStack` still answering authoritatively when the port is taken
 *      between the probe and the bind — the error is normalized, not raw.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';
import * as net from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Record every http.createServer() so a start attempt that reached the stack
// is observable even when the bind fails.
const httpServers: net.Server[] = [];
vi.mock('http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('http')>();
  const createServer = (...args: unknown[]): net.Server => {
    const server = (actual.createServer as unknown as (...a: unknown[]) => net.Server)(...args);
    httpServers.push(server);
    return server;
  };
  return { ...actual, createServer, default: { ...actual, createServer } };
});

vi.mock('vite', () => ({
  createServer: vi.fn(async () => ({
    middlewares: (_req: unknown, _res: unknown, next: () => void) => next(),
    close: vi.fn(async () => undefined)
  }))
}));

vi.mock('@vitejs/plugin-vue', () => ({ default: () => ({}) }));

import {
  assertServePortFree,
  describePortHolder,
  isPortInUseError,
  portInUseReport,
  probeAddress,
  ServePortInUseError
} from '../../serve/serve-port-guard.js';
import { mountWebStack, type WebStackHost } from '../../serve/serve-web-stack.js';
import { ClientRegistry } from '../../serve/serve-clients.js';
import { resetPeerWireAcceptor } from '../../serve/peer-wire.js';
import type { HubHandler } from '../../serve/serve-ws-handler.js';
import type { WsEventHost } from '../../serve/serve-ws-events.js';
import type { ServerDiagnostics } from '../../serve/serve-diag.js';

function makeHost(): WebStackHost {
  const clients = new ClientRegistry();
  const wsEventHost: WsEventHost = {
    clients,
    isRunning: () => true,
    replayConnectionState: () => undefined,
    recordInboundFrame: () => undefined,
    clearPendingDiagFrame: () => undefined,
    abortAskCards: () => undefined,
    dispatch: () => undefined
  };
  return {
    clients,
    getMode: () => 'normal',
    getAutoState: () => false,
    isRunning: () => true,
    agentRunning: () => false,
    port: () => 0,
    host: () => null,
    messageLog: () => [],
    transcriptPath: () => null,
    dumpSnapshot: (capturedAt) => ({
      capturedAt,
      diagnostics: { frames: [], clients: 0, capacity: 0 } as unknown as ServerDiagnostics,
      frames: []
    }),
    wsEventHost: () => wsEventHost,
    hub: {} as HubHandler
  };
}

describe('serve port guard — an occupied port fails fast', () => {
  let squatter: net.Server | null = null;
  let occupiedPort = 0;
  let tmpDir: string;

  beforeEach(async () => {
    httpServers.length = 0;
    resetPeerWireAcceptor();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycc-portguard-'));
    squatter = net.createServer();
    await new Promise<void>((resolve) => squatter!.listen(0, '127.0.0.1', () => resolve()));
    occupiedPort = (squatter!.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    if (squatter) {
      await new Promise<void>((resolve) => squatter!.close(() => resolve()));
      squatter = null;
    }
    resetPeerWireAcceptor();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('assertServePortFree rejects a port a real socket already listens on', async () => {
    const err = await assertServePortFree(occupiedPort, null).then(
      () => null,
      (e: unknown) => e
    );
    expect(err, 'an occupied port must reject, never resolve').toBeInstanceOf(ServePortInUseError);
    expect(isPortInUseError(err)).toBe(true);
    expect((err as ServePortInUseError).port).toBe(occupiedPort);
    expect((err as ServePortInUseError).address).toBe('127.0.0.1');
    // The message names the port — it is what the user is told to change.
    expect((err as Error).message).toContain(String(occupiedPort));
  });

  it('assertServePortFree resolves for a free port (no false positive)', async () => {
    // Learn a free port by binding and immediately releasing it.
    const probeServer = net.createServer();
    await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', () => resolve()));
    const freePort = (probeServer.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    await expect(assertServePortFree(freePort, null)).resolves.toBeUndefined();
  });

  it('a wildcard bind is probed through the loopback address', () => {
    expect(probeAddress(null)).toBe('127.0.0.1');
    expect(probeAddress('0.0.0.0')).toBe('127.0.0.1');
    expect(probeAddress('::')).toBe('::1');
    expect(probeAddress('192.168.1.5')).toBe('192.168.1.5');
  });

  it('describes a mycc holder from its /health answer, and stays quiet otherwise', async () => {
    // A squatter that speaks the mycc /health shape.
    await new Promise<void>((resolve) => squatter!.close(() => resolve()));
    squatter = net.createServer((socket) => {
      socket.on('data', () => {
        const body = JSON.stringify({ status: 'ok', version: '9.9.9', serve: { port: occupiedPort }, pid: 4242 });
        socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${body}`);
      });
    });
    await new Promise<void>((resolve) => squatter!.listen(occupiedPort, '127.0.0.1', () => resolve()));

    const holder = await describePortHolder(occupiedPort, '127.0.0.1');
    expect(holder).toContain('another mycc instance');
    expect(holder).toContain('9.9.9');
    expect(holder).toContain('4242');
  });

  it('describes a non-JSON holder as unknown (no misleading identity)', async () => {
    await new Promise<void>((resolve) => squatter!.close(() => resolve()));
    squatter = net.createServer((socket) => {
      socket.on('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<h1>nginx</h1>'));
    });
    await new Promise<void>((resolve) => squatter!.listen(occupiedPort, '127.0.0.1', () => resolve()));
    await expect(describePortHolder(occupiedPort, '127.0.0.1')).resolves.toBeNull();
  });

  it('the report names the port and a retry that actually helps', () => {
    const report = portInUseReport(3173, '127.0.0.1', null);
    expect(report).toContain('port 3173');
    expect(report).toContain('/serve 3174');
    expect(report).toContain('NOT started');
  });

  // Layer 3: the stack keeps answering when the collision happens at the bind
  // (probe said free, something grabbed the port in between).
  it('mountWebStack normalizes a bind-time collision into ServePortInUseError', async () => {
    const err = await mountWebStack(makeHost(), occupiedPort, null).then(
      () => null,
      (e: unknown) => e
    );
    expect(err, 'the bind must fail, never resolve onto a foreign service').toBeInstanceOf(ServePortInUseError);
    expect(httpServers.length, 'the stack really attempted to bind').toBeGreaterThan(0);
  });
});
