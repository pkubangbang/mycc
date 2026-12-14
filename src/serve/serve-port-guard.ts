/**
 * serve-port-guard.ts — decide, BEFORE anything is built, whether the serve
 * port can be bound.
 *
 * WHY THIS MODULE EXISTS: `--serve` and `/serve` share one activation seam
 * (`activateServe` → `ServeHub.start` → `mountWebStack`), but the two paths
 * failed differently when the port was taken:
 *
 *   - `--serve <port>` at launch: the bind failure happened during boot, the
 *     activation error was reported and the process exited — fail fast.
 *   - `/serve <port>` at runtime: the same error was reported as one grey
 *     line and the terminal REPL kept going, so the session SILENTLY ended up
 *     talking to whatever foreign service already held the port (another mycc
 *     instance, an unrelated server) — "串台".
 *
 * The fix is a pre-flight probe shared by both entry points plus a single
 * error shape for a real bind failure. Nothing here mounts Express/Vite/WS: the
 * probe is a bare `net` connect, so it costs no module edges on a plain boot.
 *
 * This module is pure with respect to the console: it decides and classifies,
 * the caller prints. Errors are thrown as plain `Error`s carrying
 * `code === 'EADDRINUSE'`, the same code Node's own `listen()` raises, so
 * downstream handlers need exactly one classification rule.
 */

import * as net from 'node:net';
import { classifyBind } from './serve-host-guard.js';

/** Codes Node uses for "this address/port cannot be bound because it is taken". */
const PORT_TAKEN_CODES = new Set(['EADDRINUSE', 'EACCES']);

/** The narrow socket surface the probe needs (test seam). */
export interface PortProbe {
  /** True when something already accepts connections on host:port. */
  isOccupied(host: string, port: number): Promise<boolean>;
}

/**
 * The production probe: a plain TCP connect.
 *
 * A refused connection means the port is free (nothing listens there). A
 * SUCCESSFUL connection means the port is taken — and, unlike a bind attempt,
 * it does not depend on SO_REUSEADDR semantics or on the listener's backlog
 * state, so it also catches a squatter that bound a different local address of
 * the same wildcard family.
 *
 * An ambiguous failure (timeout, DNS failure, permission) is reported as
 * "not occupied" on purpose: the caller then attempts the real bind, whose own
 * EADDRINUSE is the authoritative answer. The probe only ever SHORT-CIRCUITS a
 * start that is guaranteed to fail; it never blocks one that might succeed.
 */
export const tcpPortProbe: PortProbe = {
  isOccupied(host: string, port: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const socket = new net.Socket();
      let settled = false;
      const finish = (occupied: boolean): void => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(occupied);
      };
      socket.setTimeout(800);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
      try {
        socket.connect(port, host);
      } catch {
        finish(false);
      }
    });
  }
};

/**
 * The bind address a `/serve` (or `--serve`) activation will actually use.
 * `null`/`''` mean "no --host given" → loopback, exactly like
 * `listeningAddress()` at the bind site. A wildcard bind is probed through the
 * loopback address, which is the narrowest truthful question: "would a plain
 * loopback bind of this port collide?".
 */
export function probeAddress(bindHost: string | null | undefined): string {
  if (!bindHost) return '127.0.0.1';
  const { listenHost } = classifyBind(bindHost);
  if (listenHost === '0.0.0.0') return '127.0.0.1';
  if (listenHost === '::') return '::1';
  return listenHost;
}

/**
 * The error thrown when the serve port is already taken.
 *
 * `code: 'EADDRINUSE'` is deliberate: whether the collision is detected by the
 * pre-flight probe or by Node's `listen()`, callers classify it the same way.
 */
export class ServePortInUseError extends Error {
  readonly code = 'EADDRINUSE';
  constructor(
    readonly port: number,
    readonly address: string,
    cause?: unknown
  ) {
    super(`port ${port} on ${address} is already in use`, cause instanceof Error ? { cause } : undefined);
    this.name = 'ServePortInUseError';
  }
}

/** Normalize a bind failure so EADDRINUSE always carries the serve-port message. */
export function asServeBindError(err: unknown, port: number, address: string): unknown {
  const code = (err as { code?: string } | null)?.code;
  if (code && PORT_TAKEN_CODES.has(code) && !(err instanceof ServePortInUseError)) {
    return new ServePortInUseError(port, address, err);
  }
  return err;
}

/** True when the error means "somebody else already owns this port". */
export function isPortInUseError(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'EADDRINUSE';
}

/**
 * The pre-flight gate. Resolves normally when the port looks free; THROWS a
 * {@link ServePortInUseError} when something is already accepting there.
 *
 * Call this from the activation seam (never from the stack mount) so both
 * entry points — launch-time `--serve` and runtime `/serve` — refuse to start
 * before a single Express/Vite/WS resource is allocated.
 */
export async function assertServePortFree(
  port: number,
  bindHost: string | null | undefined,
  probe: PortProbe = tcpPortProbe
): Promise<void> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
  const address = probeAddress(bindHost);
  if (await probe.isOccupied(address, port)) {
    throw new ServePortInUseError(port, address);
  }
}

/**
 * Resolve what is SERVING on the port, for the diagnostics line printed on a
 * collision. Best-effort: returns null when nothing answers or the answer is
 * not JSON (an unrelated service), so the caller can stay quiet rather than
 * print a misleading identity.
 *
 * Only GET /health is probed — the route both mycc flavours (`--serve` and
 * `--daemon`) register FIRST, before Vite's middlewares.
 */
export async function describePortHolder(port: number, address = '127.0.0.1'): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const req = net.connect({ port, host: address }, () => {
      req.write(
        `GET /health HTTP/1.1\r\nHost: ${address}:${port}\r\nConnection: close\r\nAccept: application/json\r\n\r\n`
      );
    });
    let raw = '';
    const done = (value: string | null): void => {
      req.destroy();
      resolve(value);
    };
    req.setTimeout(800, () => done(null));
    req.on('error', () => done(null));
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.length > 16 * 1024) done(parseHealth(raw));
    });
    req.on('end', () => done(parseHealth(raw)));
  });
}

/** Extract a human identity from a raw HTTP /health response, else null. */
function parseHealth(raw: string): string | null {
  const splitAt = raw.indexOf('\r\n\r\n');
  if (splitAt < 0) return null;
  const body = raw.slice(splitAt + 4);
  let parsed: { serve?: { port?: number }; version?: string; pid?: number };
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.serve) return null;
  const parts = ['another mycc instance is already serving here'];
  if (parsed.version) parts.push(`version ${parsed.version}`);
  if (typeof parsed.serve.port === 'number') parts.push(`port ${parsed.serve.port}`);
  if (typeof parsed.pid === 'number') parts.push(`pid ${parsed.pid}`);
  return parts.join(', ');
}

/** The multi-line diagnostic an occupied port prints. Plain text (caller colours it). */
export function portInUseReport(port: number, address: string, holder: string | null): string {
  const lines = [
    `Cannot start the Web UI: port ${port} on ${address} is already in use.`,
    '  Serve was NOT started — the terminal session keeps running in CLI mode.'
  ];
  if (holder) {
    lines.push(`  Bound by: ${holder}`);
    lines.push('  Stop that instance (or its /serve) before retrying.');
  } else {
    lines.push('  Another process (or another mycc instance) owns the port.');
  }
  lines.push(`  Retry on a free port:  /serve <port>   (e.g. /serve ${port + 1})`);
  return lines.join('\n');
}
