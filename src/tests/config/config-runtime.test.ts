/**
 * config-runtime.test.ts — `/config` reports two columns and writes two knobs
 *
 * `/config` answers two different questions, and the surfaces must not blur
 * them:
 *   - Static values are fixed at launch. `/config <KEY>` reports one; nothing
 *     else may change them.
 *   - The hint and vision models are writable for THIS session, through
 *     `process.env`, with `--unset` restoring the unset semantics.
 *
 * Output goes through `agentIO.brief`, so the assertions collect the brief
 * calls: a bare console write would be invisible in the WebUI's replay.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

vi.mock('../../loop/agent-io.js', () => ({
  agentIO: { brief: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }
}));

vi.mock('../../setup/paths.js', () => ({
  getUserConfigPath: () => process.env.__TEST_USER_CFG as string,
  getProjectConfigPath: () => process.env.__TEST_PROJ_CFG as string
}));

import { agentIO } from '../../loop/agent-io.js';
import { configCommand } from '../../slashes/config.js';
import type { SlashCommandContext } from '../../types.js';

const briefMock = agentIO.brief as unknown as { mockClear: () => void; mock: { calls: unknown[][] } };

/** Collected (level, message) pairs from one handler run. */
function run(args: string[]): Array<{ level: string; message: string }> {
  briefMock.mockClear();
  configCommand.handler({ args: ['/config', ...args], query: ['/config', ...args].join(' '), ctx: {} } as unknown as SlashCommandContext);
  return briefMock.mock.calls.map((c) => ({ level: String(c[0]), message: String(c[2]) }));
}

/** The single message line that starts with `prefix`, if any. */
function lineStarting(lines: Array<{ message: string }>, prefix: string): string | undefined {
  return lines.map((l) => l.message).find((m) => m.trim().startsWith(prefix));
}

describe('/config', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    process.env.API_PROVIDER = 'ollama';
    process.env.OLLAMA_MODEL = 'chat-model';
    delete process.env.OLLAMA_HINT_MODEL;
    delete process.env.OLLAMA_VISION_MODEL;
    delete process.env.__TEST_USER_CFG;
    delete process.env.__TEST_PROJ_CFG;
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it('prints a Static column and a Configurable column, and no alias key in both', () => {
    const lines = run([]);
    const texts = lines.map((l) => l.message);
    expect(texts.some((t) => t.includes('Static'))).toBe(true);
    expect(texts.some((t) => t.includes('Configurable'))).toBe(true);

    const hintInStatic = texts.some((t) => t.trim().startsWith('OLLAMA_HINT_MODEL'));
    const visionInStatic = texts.some((t) => t.trim().startsWith('OLLAMA_VISION_MODEL'));
    expect(hintInStatic).toBe(false);
    expect(visionInStatic).toBe(false);

    // Exactly the two configurable rows, each naming the env key it writes.
    const hintRow = lineStarting(lines, 'hint');
    const visionRow = lineStarting(lines, 'vision');
    expect(hintRow).toContain('→ OLLAMA_HINT_MODEL');
    expect(visionRow).toContain('→ OLLAMA_VISION_MODEL');
  });

  it('reports the hint model falling back to the chat model', () => {
    const hintRow = lineStarting(run([]), 'hint');
    expect(hintRow).toContain('chat-model');
  });

  it('reports vision as disabled when the key is unset', () => {
    const visionRow = lineStarting(run([]), 'vision');
    expect(visionRow).toContain('not set');
  });

  it('a read-only alias report writes nothing', () => {
    run(['hint']);
    expect(process.env.OLLAMA_HINT_MODEL).toBeUndefined();
  });

  it('`/config hint <model>` writes the env key for this session', () => {
    const lines = run(['hint', 'override-hint']);
    expect(process.env.OLLAMA_HINT_MODEL).toBe('override-hint');
    expect(lines.some((l) => l.message.includes('OLLAMA_HINT_MODEL=override-hint'))).toBe(true);
  });

  it('`/config hint --unset` deletes the key', () => {
    process.env.OLLAMA_HINT_MODEL = 'override-hint';
    run(['hint', '--unset']);
    expect(process.env.OLLAMA_HINT_MODEL).toBeUndefined();
  });

  it('refuses `none` for the hint model and points at --unset', () => {
    process.env.OLLAMA_HINT_MODEL = 'override-hint';
    const lines = run(['hint', 'none']);
    expect(process.env.OLLAMA_HINT_MODEL).toBe('override-hint');
    const error = lines.find((l) => l.level === 'error');
    expect(error?.message).toContain('--unset');
  });

  it('accepts `none` for vision as an explicit disable', () => {
    const lines = run(['vision', 'none']);
    expect(process.env.OLLAMA_VISION_MODEL).toBe('none');
    const warn = lines.find((l) => l.level === 'warn');
    expect(warn?.message).toContain('disabled');
  });

  it('`/config vision --unset` deletes the key', () => {
    process.env.OLLAMA_VISION_MODEL = 'override-vision';
    run(['vision', '--unset']);
    expect(process.env.OLLAMA_VISION_MODEL).toBeUndefined();
  });

  it('errors when an alias gets more than one argument', () => {
    const lines = run(['vision', 'a', 'b']);
    expect(lines.some((l) => l.level === 'error')).toBe(true);
    expect(process.env.OLLAMA_VISION_MODEL).toBeUndefined();
  });

  it('a non-alias key is reported read-only, upper-cased', () => {
    const lines = run(['token_threshold']);
    expect(lines.every((l) => l.level !== 'error')).toBe(true);
    expect(lines.some((l) => l.message.includes('TOKEN_THRESHOLD'))).toBe(true);
  });

  it('targets the ACTIVE provider env key', () => {
    process.env.API_PROVIDER = 'deepseek';
    run(['vision', 'a-deepseek-vision']);
    expect(process.env.DEEPSEEK_VISION_MODEL).toBe('a-deepseek-vision');
    expect(process.env.OLLAMA_VISION_MODEL).toBeUndefined();
  });
});
