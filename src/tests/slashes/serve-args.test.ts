/**
 * serve-args.test.ts - `/serve` port + `--host` parsing and handler wiring.
 *
 * THE INVARIANT: `/serve --host` never carries an address. The bind value is
 * read from the LAUNCH flag through getServeHost(), so the chat prompt cannot
 * widen the unauthenticated Web UI surface by naming an interface itself.
 * `config.js` is mocked: `getServeHost()` returns whatever the launch flag
 * would have produced, and the module-level minimist parse in config.ts (which
 * reads THIS test process's argv) never leaks in.
 *
 * The handler is exercised too: parsing alone cannot prove the wiring line
 * forwards the host, so a regression to `activateServe(port, null)` would
 * otherwise stay green.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../config.js', () => ({ getServeHost: vi.fn(() => null) }));
vi.mock('../../serve/activate.js', () => ({ activateServe: vi.fn() }));

import { activateServe } from '../../serve/activate.js';
import { getServeHost } from '../../config.js';
import { parseServeArgs, serveCommand, wantsLaunchHost } from '../../slashes/serve.js';

const launchHost = (value: string | null): void => {
  vi.mocked(getServeHost).mockReturnValue(value);
};

describe('/serve argument parsing', () => {
  it('defaults to port 3173 and a loopback bind', () => {
    launchHost('0.0.0.0');
    expect(parseServeArgs(['/serve'])).toEqual({ port: 3173, host: null });
  });

  it('uses the given port and still ignores the launch host without --host', () => {
    launchHost('0.0.0.0');
    expect(parseServeArgs(['/serve', '4000'])).toEqual({ port: 4000, host: null });
  });

  it('--host takes the LAUNCH value, not a typed address', () => {
    launchHost('0.0.0.0');
    expect(parseServeArgs(['/serve', '--host'])).toEqual({ port: 3173, host: '0.0.0.0' });
    launchHost('192.168.1.5');
    expect(parseServeArgs(['/serve', '4000', '--host'])).toEqual({ port: 4000, host: '192.168.1.5' });
  });

  it('--host adds nothing when the launch had no --host', () => {
    launchHost(null);
    expect(parseServeArgs(['/serve', '--host'])).toEqual({ port: 3173, host: null });
    expect(parseServeArgs(['/serve', '4000', '--host'])).toEqual({ port: 4000, host: null });
  });

  it('a typed address after --host is NOT a bind value (only the launch host counts)', () => {
    launchHost('0.0.0.0');
    expect(parseServeArgs(['/serve', '--host', '10.0.1.2'])).toEqual({ port: 3173, host: '0.0.0.0' });
    expect(parseServeArgs(['/serve', '--host=10.0.1.2'])).toEqual({ port: 3173, host: '0.0.0.0' });
  });

  it('falls back to the default port for a malformed or out-of-range value', () => {
    expect(parseServeArgs(['/serve', 'abc']).port).toBe(3173);
    expect(parseServeArgs(['/serve', '0']).port).toBe(3173);
    expect(parseServeArgs(['/serve', '70000']).port).toBe(3173);
  });

  it('wantsLaunchHost accepts both spellings and ignores the value', () => {
    expect(wantsLaunchHost(['/serve', '--host'])).toBe(true);
    expect(wantsLaunchHost(['/serve', '4000', '--host'])).toBe(true);
    expect(wantsLaunchHost(['/serve', '--host=10.0.1.2'])).toBe(true);
    expect(wantsLaunchHost(['/serve', '4000'])).toBe(false);
    expect(wantsLaunchHost(['/serve'])).toBe(false);
  });
});

describe('/serve handler wiring', () => {
  it('activates the hub with the parsed port AND launch host', async () => {
    launchHost('0.0.0.0');
    vi.mocked(activateServe).mockClear();

    await serveCommand.handler({ args: ['/serve', '4000', '--host'] } as never);

    expect(activateServe).toHaveBeenCalledWith(4000, '0.0.0.0');
  });

  it('passes a null host when --host is absent', async () => {
    launchHost('0.0.0.0');
    vi.mocked(activateServe).mockClear();

    await serveCommand.handler({ args: ['/serve', '4000'] } as never);

    expect(activateServe).toHaveBeenCalledWith(4000, null);
  });
});
