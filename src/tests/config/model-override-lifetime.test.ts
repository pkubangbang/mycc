/**
 * model-override-lifetime.test.ts — a model override is per-session, not sticky
 *
 * The three model entry points (`getChatModel`, `getHintModel`, `getVisionModel`)
 * read `process.env` on EVERY call. There is no boot snapshot, so:
 *   - a write lands immediately (the same tick reads it back),
 *   - deleting the key restores the unset semantics (hint falls back to the chat
 *     model; vision becomes disabled),
 *   - nothing is persisted to disk, so a later session starts from the launch
 *     value again.
 *
 * The last point is what these tests pin from the outside: the only place a
 * write could leak is a `.env` file, so after an override the config files must
 * be byte-for-byte what they were.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mycc-model-lifetime-'));

vi.mock('../../setup/paths.js', () => ({
  getUserConfigPath: () => process.env.__TEST_USER_CFG as string,
  getProjectConfigPath: () => process.env.__TEST_PROJ_CFG as string
}));

// The real brief() writes to the journal and the terminal; this suite only
// needs the override to happen, so the writer is a no-op double.
vi.mock('../../loop/agent-io.js', () => ({
  agentIO: { brief: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }
}));

import { getChatModel, getHintModel, getVisionModel, isVisionEnabled } from '../../config.js';
import { configCommand } from '../../slashes/config.js';
import type { SlashCommandContext } from '../../types.js';

/** Drive `/config` exactly as the slash registry does: args[0] is the command word. */
function runConfig(...args: string[]): void {
  configCommand.handler({
    args: ['/config', ...args],
    query: ['/config', ...args].join(' '),
    ctx: {}
  } as unknown as SlashCommandContext);
}

describe('model override lifetime', () => {
  const saved = { ...process.env };
  let userCfg: string;
  let projCfg: string;

  beforeEach(() => {
    userCfg = path.join(tmp, 'user.env');
    projCfg = path.join(tmp, 'proj.env');
    fs.writeFileSync(userCfg, 'OLLAMA_MODEL=launch-chat\n', 'utf-8');
    fs.writeFileSync(projCfg, 'DEEPSEEK_MODEL=launch-deepseek\n', 'utf-8');
    process.env.__TEST_USER_CFG = userCfg;
    process.env.__TEST_PROJ_CFG = projCfg;
    process.env.API_PROVIDER = 'ollama';
    process.env.OLLAMA_MODEL = 'launch-chat';
    delete process.env.OLLAMA_HINT_MODEL;
    delete process.env.OLLAMA_VISION_MODEL;
    delete process.env.DEEPSEEK_HINT_MODEL;
    delete process.env.DEEPSEEK_VISION_MODEL;
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it('a hint-model write is visible to the very next read', () => {
    expect(getHintModel()).toBe('launch-chat');
    process.env.OLLAMA_HINT_MODEL = 'override-hint';
    expect(getHintModel()).toBe('override-hint');
  });

  it('deleting the hint key restores the chat-model fallback', () => {
    process.env.OLLAMA_HINT_MODEL = 'override-hint';
    expect(getHintModel()).toBe('override-hint');
    delete process.env.OLLAMA_HINT_MODEL;
    expect(getHintModel()).toBe('launch-chat');
  });

  it('the hint key of the INACTIVE provider never leaks through', () => {
    process.env.API_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_MODEL = 'launch-deepseek';
    process.env.OLLAMA_HINT_MODEL = 'other-provider-hint';
    expect(getHintModel()).toBe('launch-deepseek');
  });

  it('a vision write enables vision; deleting it disables it again', () => {
    expect(isVisionEnabled()).toBe(false);
    process.env.OLLAMA_VISION_MODEL = 'override-vision';
    expect(isVisionEnabled()).toBe(true);
    expect(getVisionModel()).toBe('override-vision');
    delete process.env.OLLAMA_VISION_MODEL;
    expect(isVisionEnabled()).toBe(false);
    expect(() => getVisionModel()).toThrow(/OLLAMA_VISION_MODEL is not set/);
  });

  it('the chat model follows the active provider env key, not a frozen name', () => {
    expect(getChatModel()).toBe('launch-chat');
    process.env.OLLAMA_MODEL = 'switched-chat';
    expect(getChatModel()).toBe('switched-chat');
    process.env.API_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_MODEL = 'switched-deepseek';
    expect(getChatModel()).toBe('switched-deepseek');
  });

  it('a /config write never touches the .env layers', () => {
    const userBefore = fs.readFileSync(userCfg, 'utf-8');
    const projBefore = fs.readFileSync(projCfg, 'utf-8');

    // Drive the real write path — not process.env directly — so a future
    // /config that persisted its value would be caught here.
    runConfig('hint', 'override-hint');
    runConfig('vision', 'override-vision');

    expect(process.env.OLLAMA_HINT_MODEL).toBe('override-hint');
    expect(process.env.OLLAMA_VISION_MODEL).toBe('override-vision');
    expect(fs.readFileSync(userCfg, 'utf-8')).toBe(userBefore);
    expect(fs.readFileSync(projCfg, 'utf-8')).toBe(projBefore);
  });

  it('a /config --unset removes the key without rewriting the .env layers', () => {
    const userBefore = fs.readFileSync(userCfg, 'utf-8');
    const projBefore = fs.readFileSync(projCfg, 'utf-8');
    process.env.OLLAMA_HINT_MODEL = 'override-hint';

    runConfig('hint', '--unset');

    expect(process.env.OLLAMA_HINT_MODEL).toBeUndefined();
    expect(fs.readFileSync(userCfg, 'utf-8')).toBe(userBefore);
    expect(fs.readFileSync(projCfg, 'utf-8')).toBe(projBefore);
  });
});
