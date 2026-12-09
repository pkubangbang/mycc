/**
 * restart-serve.mjs — ask the running /serve stack to recycle its Vite/Express
 * layer IN PROCESS via the `restart-webui` WS frame the WebUI itself sends.
 *
 * Why not kill the PID: this process is the agent's own serve hub — killing it
 * tears down the session and the WebUI channel the user is watching. The hub
 * exposes an explicit recycle path for exactly this case (the 重启 button),
 * which re-runs activateServe → createViteServer, so a module directory that
 * appeared AFTER the server started becomes resolvable.
 *
 * Usage: node scripts/restart-serve.mjs [port]
 */
import WebSocket from 'ws';

const port = Number(process.argv[2] ?? 8000);
const url = `ws://127.0.0.1:${port}/ws`;

const ws = new WebSocket(url);
const timer = setTimeout(() => {
  console.error('timeout: no reply from serve');
  process.exit(1);
}, 10000);

ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'restart-webui' }));
  // The hub does not reply; give the recycle a moment, then exit cleanly.
  setTimeout(() => {
    clearTimeout(timer);
    ws.close();
    console.log('restart-webui frame sent');
    process.exit(0);
  }, 1500);
});

ws.on('error', (err) => {
  clearTimeout(timer);
  console.error('ws error:', err.message);
  process.exit(1);
});
