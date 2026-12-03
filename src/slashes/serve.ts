/**
 * /serve command - Start the web chat UI
 *
 * Usage:
 *   /serve             - Start web UI on default port (3173), loopback-only bind
 *   /serve [port]      - Start web UI on the specified port, loopback-only bind
 *   /serve [port] --host - Start on the specified port, bound to THIS process's
 *                        launch `--host` value
 *
 * `--host` NEVER takes a value here — `--host`, `--host=<anything>` and a
 * stray token after it all reduce to "use the launch value". The address comes
 * from the launch flag (`mycc --host 0.0.0.0`) through getServeHost(), so a
 * chat prompt cannot supply a bind address. The launch flag is a STANDING
 * grant: whichever value mycc was started with is what `/serve --host` uses,
 * and activateServe prints the off-box exposure warning when that value is not
 * loopback. Without a launch `--host` the flag adds nothing: the bind stays
 * loopback-only.
 *
 * Port rule: the FIRST all-digit token wins (a legacy `parseInt` prefix match
 * is deliberately gone — `/serve 4000abc` falls back to 3173 instead of 4000).
 *
 * The web UI runs on Express + Vite (middleware mode) + WebSocket, all on a
 * single port. While active, terminal input is disabled (only ESC and Ctrl+C
 * are forwarded by the Coordinator). Exit via ESC, the in-UI exit button, or
 * by the parent process ending — all are warm (no neglection, no LLM abort).
 * Closing the browser does NOT stop the server: it waits for the next client.
 *
 * See docs/webui/serve-plan.md for the full design.
 */

import type { SlashCommand } from '../types.js';
import { activateServe } from '../serve/activate.js';
import { getServeHost } from '../config.js';

const DEFAULT_SERVE_PORT = 3173;

/**
 * Whether the raw argument list asks for the launch `--host` bind. Both
 * spellings count (`--host`, `--host=<anything>`); the value, if any, is
 * always DISCARDED — the bind comes from getServeHost().
 */
export function wantsLaunchHost(args: string[]): boolean {
  return args.slice(1).some((t) => t === '--host' || t.startsWith('--host='));
}

/**
 * Parse the port and host for one `/serve` invocation.
 *
 * `args` is the tokenized query (`args[0] === '/serve'`). Non-numeric tokens
 * and the `--host` flag are ignored; an out-of-range port falls back to the
 * default. The host is the LAUNCH value (null when none was given) and is only
 * consulted when `--host` is present.
 */
export function parseServeArgs(args: string[]): { port: number; host: string | null } {
  const tokens = args.slice(1);
  const portToken = tokens.find((t) => !t.startsWith('--') && /^\d+$/.test(t));
  const parsed = portToken ? parseInt(portToken, 10) : DEFAULT_SERVE_PORT;
  const port = Number.isFinite(parsed) && parsed > 0 && parsed <= 65535 ? parsed : DEFAULT_SERVE_PORT;
  const host = wantsLaunchHost(args) ? getServeHost() : null;
  return { port, host };
}

export const serveCommand: SlashCommand = {
  name: 'serve',
  description: 'Start web chat UI. Usage: /serve [port] [--host] (host comes from the launch --host flag)',
  handler: async (context) => {
    const { port, host } = parseServeArgs(context.args);
    await activateServe(port, host);
  }
};
