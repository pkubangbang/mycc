/**
 * team-question-auto-shortcircuit.test.ts - in auto mode a child's question
 * is settled at the IPC intake (提问无效化) with the negative onEsc default
 * (source:'auto'), mirroring Core.question()'s auto contract. The question
 * must never reach the QuestionCenter queue (no dock entry, no Stage-B
 * card, no trace). In non-auto mode the intake enqueues as before.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

vi.mock('../../loop/agent-io.js', () => ({
  agentIO: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), brief: vi.fn() }
}));
vi.mock('../../engine/chat-helpers.js', () => ({
  stopSpinner: vi.fn()
}));
vi.mock('../../config.js', () => ({
  getSessionDir: vi.fn(() => os.tmpdir()),
  isVerbose: vi.fn(() => false),
  getOllamaModel: vi.fn(() => 'test-model'),
  getChatModel: vi.fn(() => 'test-model'),
  getVisionModel: vi.fn(() => 'test-vision-model'),
  isVisionEnabled: vi.fn(() => false),
  getApiProvider: vi.fn(() => 'ollama'),
  getOllamaHost: vi.fn(() => 'http://127.0.0.1:11434'),
  getOllamaApiKey: vi.fn(() => undefined),
  getTokenThreshold: vi.fn(() => 50000),
  getRagProvider: vi.fn(() => 'nomic'),
  getImgCacheDir: vi.fn(() => '.mycc/imgcache')
}));

import { TeamManager } from '../../context/parent/team.js';
import { getQuestionCenter } from '../../loop/question-center.js';
import { autoState } from '../../loop/auto-state.js';
import type { AgentContext } from '../../types.js';

function makeContext(brief: ReturnType<typeof vi.fn>): AgentContext {
  return {
    core: { brief, getWorkDir: () => os.tmpdir() }
  } as unknown as AgentContext;
}

function makeTeam(brief: ReturnType<typeof vi.fn>): TeamManager {
  return new TeamManager(makeContext(brief), sessionFile);
}

const dispatch = (team: TeamManager, msg: Record<string, unknown>): Promise<void> =>
  (
    team as unknown as { handleChildMessage(s: string, m: Record<string, unknown>): Promise<void> }
  ).handleChildMessage('worker-1', msg);

let sessionFile: string;
let tempDir: string;

describe('auto-mode question settlement at the IPC intake', () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycc-q-auto-'));
    sessionFile = path.join(tempDir, 'session.json');
    fs.writeFileSync(
      sessionFile,
      JSON.stringify({
        id: 'test-session',
        started_at: new Date().toISOString(),
        teammates: [],
        child_triologues: []
      })
    );
    vi.clearAllMocks();
  });

  afterEach(() => {
    autoState.setAuto(false);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('settles with the onEsc default instead of enqueueing', async () => {
    autoState.setAuto(true);
    const brief = vi.fn();
    const team = makeTeam(brief);
    const enqueue = vi.spyOn(getQuestionCenter(), 'enqueue');
    // Minimal fake child process receiving the IPC response.
    const sends: unknown[] = [];
    (team as unknown as { processes: Map<string, { connected: boolean; send: (m: unknown) => void }> }).processes.set(
      'worker-1',
      { connected: true, send: (m: unknown) => sends.push(m) }
    );

    await dispatch(team, { type: 'question', reqId: 7, query: 'commit now?', options: { onEsc: 'n' } });

    expect(enqueue).not.toHaveBeenCalled();
    expect(sends.length).toBe(1);
    expect(sends[0]).toMatchObject({
      type: 'question_result',
      reqId: 7,
      success: true,
      data: { question: 'commit now?', answer: 'n', source: 'auto' }
    });
    // No trace: no brief notification about the question.
    expect(brief).not.toHaveBeenCalled();
  });

  it('answers with empty string when no onEsc default exists', async () => {
    autoState.setAuto(true);
    const team = makeTeam(vi.fn());
    const sends: unknown[] = [];
    (team as unknown as { processes: Map<string, { connected: boolean; send: (m: unknown) => void }> }).processes.set(
      'worker-1',
      { connected: true, send: (m: unknown) => sends.push(m) }
    );

    await dispatch(team, { type: 'question', reqId: 8, query: 'grant external path?' });

    expect(sends[0]).toMatchObject({
      type: 'question_result',
      reqId: 8,
      success: true,
      data: {
        question: 'grant external path?',
        answer: '',
        reason: 'Auto mode: no onEsc default provided, answered with empty string',
        source: 'auto'
      }
    });
  });

  it('enqueues in non-auto mode and sends no response', async () => {
    autoState.setAuto(false);
    const team = makeTeam(vi.fn());
    const enqueue = vi.spyOn(getQuestionCenter(), 'enqueue');
    const sends: unknown[] = [];
    (team as unknown as { processes: Map<string, { connected: boolean; send: (m: unknown) => void }> }).processes.set(
      'worker-1',
      { connected: true, send: (m: unknown) => sends.push(m) }
    );

    await dispatch(team, { type: 'question', reqId: 9, query: 'commit now?', options: { onEsc: 'n' } });

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(sends.length).toBe(0);
    // Clean the queue entry the non-auto path added.
    getQuestionCenter().clear();
  });
});
