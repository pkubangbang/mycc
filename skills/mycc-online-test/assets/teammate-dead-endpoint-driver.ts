// Demo asset for the mycc-online-test skill (Recipe 5: dead-endpoint teammate).
//
// Spawns src/context/teammate-worker.ts exactly like TeamManager.createTeammate
// does (IPC 'spawn' message), but with OLLAMA_HOST pointed at a closed port so
// every LLM call throws a transient "fetch failed". Expected post-fix behavior:
// the worker retries forever with capped exponential backoff (1s→2s→…→10s) and
// never transitions to idle; pre-fix it idled after 3 consecutive failures.
//
// Run from the project root:  pnpm exec tsx skills/mycc-online-test/assets/teammate-dead-endpoint-driver.ts
// Then inspect the triologue it prints: .mycc/livetest/triologue-<name>-<ts>.jsonl
import * as path from 'path';
import * as fs from 'fs';
import { spawnTsx, getProjectRoot } from '../../../src/utils/tsx-run.js';

const ROOT = getProjectRoot();
const OUT = path.join(ROOT, '.mycc', 'livetest');
fs.mkdirSync(OUT, { recursive: true });
const triologuePath = path.join(OUT, `triologue-livetest-${Date.now()}.jsonl`);

const child = spawnTsx({
  script: path.join(ROOT, 'src', 'context', 'teammate-worker.ts'),
  cwd: ROOT,
  env: { ...process.env, OLLAMA_HOST: 'http://127.0.0.1:1' }, // closed port -> fetch failed
  stdio: ['pipe', 'pipe', 'pipe', 'ipc']
});

child.stdout.on('data', (d) => process.stdout.write(`[child] ${d}`));
child.stderr.on('data', (d) => process.stdout.write(`[child-err] ${d}`));
child.on('message', (msg: any) => {
  console.log('[ipc]', JSON.stringify(msg).slice(0, 300));
});
child.on('exit', (code, signal) => {
  console.log(`[exit] code=${code} signal=${signal}`);
  process.exit(0);
});

// Send spawn config like TeamManager.createTeammate does
child.send({
  type: 'spawn',
  name: 'livetest',
  role: 'tester',
  prompt: 'Reply with the single word OK.',
  triologuePath,
  sessionId: 'livetest-session'
});

console.log('spawned, triologue:', triologuePath);

// Observe for 75s, then soft-shutdown and report
setTimeout(() => {
  console.log('--- 75s elapsed, sending shutdown ---');
  if (child.connected) child.send({ type: 'shutdown' });
  setTimeout(() => { child.kill('SIGTERM'); }, 5000);
}, 75000);
// Safety exit
setTimeout(() => process.exit(0), 90000);
