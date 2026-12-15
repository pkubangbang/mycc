/**
 * collect.ts step 3 landing contract — the COLLECT-side write of the hint focus.
 *
 * `HintRound` reports `{kind:'inject', note, focusOn}`; COLLECT is the ONLY
 * writer of `turn.lastHintFocus` (collect.ts:667) and that field is the sole
 * input the skill suggester's composite text takes from the hint. The sibling
 * suite (collect-esc-hint.test.ts) stubs step 6 out entirely, so an inject
 * outcome that omitted `focusOn` — writing `undefined` — used to pass every
 * assertion in the repo.
 *
 * The fixtures here are self-contained on purpose: the hint round is mocked at
 * its seam, the skill suggester is mocked at ITS seam, and nothing else about
 * the loop is simulated. That keeps this contract from perturbing (or being
 * perturbed by) the ESC/stop cases in the sibling file.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { AgentState } from '../../../loop/state-machine.js';
import { handleCollect } from '../../../loop/states/collect.js';
import type { Triologue } from '../../../loop/triologue.js';
import { createTurnVars, createChatData, createMockMachineEnv } from '../esc-test-helpers.js';

const { hintRun, suggestSkillRun } = vi.hoisted(() => ({
  hintRun: vi.fn(),
  suggestSkillRun: vi.fn()
}));

vi.mock('../../../loop/hint-round.js', () => ({
  HintRound: class {
    run = hintRun;
  }
}));

// Step 6 is exercised elsewhere; here ONLY the write of the focus matters, and
// stubbing the suggester keeps this test independent of its throttle state.
vi.mock('../../../loop/states/collect-skill.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../loop/states/collect-skill.js')>();
  return {
    ...actual,
    skillSuggester: { ...actual.skillSuggester, suggestSkill: suggestSkillRun }
  };
});

vi.mock('../../../loop/agent-io.js', () => {
  let neglected = false;
  return {
    agentIO: {
      isNeglectedMode: vi.fn(() => neglected),
      setNeglectedMode: vi.fn((v: boolean) => {
        neglected = v;
      }),
      log: vi.fn(),
      verbose: vi.fn(),
      brief: vi.fn()
    }
  };
});

vi.mock('../../../context/shared/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../context/shared/loader.js')>();
  return {
    ...actual,
    loader: {
      ...actual.loader,
      getToolsForScope: vi.fn(() => [{ function: { name: 'bash' } }])
    }
  };
});

vi.mock('../../../context/worktree-store.js', () => ({
  listWorktrees: vi.fn(async () => [])
}));

vi.mock('../../../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../config.js')>();
  return { ...actual, isVerbose: vi.fn(() => false) };
});

describe('COLLECT step 3 — the hint focus lands on the turn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    suggestSkillRun.mockResolvedValue(undefined);
  });

  it('records focusOn on turn.lastHintFocus after an inject outcome', async () => {
    hintRun.mockResolvedValue({
      kind: 'inject',
      note: '**Blocker:** stuck on the parser',
      focusOn: 'parser recovery'
    } as never);
    const env = createMockMachineEnv({ triologue: makeTriologue(), hintRound: { run: hintRun } as never });
    const turn = createTurnVars();

    const result = await handleCollect(env as never, turn, createChatData());

    // The write itself: without this assertion an inject outcome whose
    // `focusOn` is undefined still passes everywhere else in the repo.
    expect(turn.lastHintFocus).toBe('parser recovery');
    // The returned state is NOT this contract: which downstream step the pass
    // reaches depends on mocks this file does not own (skill extraction, the
    // retention sweep). Asserting LLM here made the test fail for reasons the
    // contract has nothing to say about.
    expect([AgentState.LLM, AgentState.PROMPT]).toContain(result);
  });

  it('does not invent a focus when the outcome omits it', async () => {
    // The regression this contract exists for: an outcome shape that carries
    // the note but no focus must not silently write `undefined`.
    hintRun.mockResolvedValue({ kind: 'inject', note: '**Blocker:** x' } as never);
    const env = createMockMachineEnv({ triologue: makeTriologue(), hintRound: { run: hintRun } as never });
    // Seeded, not left at the fixture default: `toBeFalsy()` accepted both ''
    // and undefined, so "wrote undefined" and "deleted the assignment" were
    // both green. A stale value makes the two behaviours distinguishable.
    const turn = createTurnVars({ lastHintFocus: 'stale focus' });

    await handleCollect(env as never, turn, createChatData());

    expect(turn.lastHintFocus).toBe('stale focus');
  });
});

/** A triologue stub with enough history for the gate and a recordable note(). */
function makeTriologue(): Triologue {
  const messages: Array<{ role: string; content: string }> = Array.from({ length: 8 }, () => ({
    role: 'user',
    content: 'x'
  }));
  return {
    getMessagesRaw: vi.fn(() => messages),
    getMessages: vi.fn(() => messages),
    note: vi.fn(),
    compact: vi.fn(async () => {}),
    getTokenCount: vi.fn(() => 100),
    getTokenThreshold: vi.fn(() => 50000),
    getLastRole: vi.fn(() => null)
  } as unknown as Triologue;
}
