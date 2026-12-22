/**
 * collect.ts step 3 — the DEBIT of a failed hint round.
 *
 * `HintRound` reports `{kind:'continue', confusionSpend}` when its analysis
 * failed; COLLECT is the only place that acts on it. Without this suite the
 * debit branch can be deleted, moved into the `inject` arm, or turned into a
 * `resetConfusionIndex()` and every other test still passes — the producer-side
 * suite (hint-round.test.ts) only asserts the OUTCOME carries the amount.
 *
 * The two arms are asserted to be MUTUALLY EXCLUSIVE, which is the property that
 * keeps one round from being accounted twice: an inject outcome resets and must
 * not debit; a failed outcome debits and must not reset; a skipped outcome does
 * neither.
 *
 * The hint round is mocked at its seam and step 6 is stubbed, exactly like the
 * sibling collect-hint-focus suite, so nothing else about the loop is simulated.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { handleCollect } from '../../../loop/states/collect.js';
import { createTurnVars, createChatData, createMockMachineEnv } from '../esc-test-helpers.js';
import type { Triologue } from '../../../loop/triologue.js';

const { hintRun, suggestSkillRun } = vi.hoisted(() => ({
  hintRun: vi.fn(),
  suggestSkillRun: vi.fn()
}));

vi.mock('../../../loop/hint-round.js', () => ({
  HintRound: class {
    run = hintRun;
  }
}));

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

/** A triologue double that only needs to accept the [HINT] note. */
function makeTriologue(): Triologue {
  const messages: Array<Record<string, unknown>> = [];
  return {
    note: vi.fn((category: string, content: string) => messages.push({ category, content })),
    getMessagesRaw: vi.fn(() => messages),
    getTokenCount: vi.fn(() => 0),
    getTokenThreshold: vi.fn(() => 100000),
    recomputeTokenCount: vi.fn(),
    blankNotesByTopic: vi.fn(() => 0),
    evictNotesByTopic: vi.fn(() => ({ evicted: 0, blanked: 0 })),
    getLastRole: vi.fn(() => 'assistant')
  } as unknown as Triologue;
}

/** Build the env with spies for BOTH confusion acts. */
function makeEnv() {
  const increase = vi.fn();
  const reset = vi.fn();
  const env = createMockMachineEnv({
    triologue: makeTriologue(),
    hintRound: { run: hintRun } as never,
    // The two confusion acts are the CONTRACT under test, so they are injected
    // through ctxOptions.core — the same seam createMockContext exposes — rather
    // than patched onto the finished ctx afterwards.
    ctxOptions: { core: { increaseConfusionIndex: increase, resetConfusionIndex: reset } }
  });
  return { env, increase, reset };
}

describe('COLLECT step 3 — a failed hint round debits the confusion signal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    suggestSkillRun.mockResolvedValue(undefined);
  });

  it('debits the reported spend and does NOT reset', async () => {
    hintRun.mockResolvedValue({ kind: 'continue', confusionSpend: 5 } as never);
    const { env, increase, reset } = makeEnv();

    const next = await handleCollect(env, createTurnVars(), createChatData());

    // The turn still proceeds: a failed advisory round must never block the loop.
    expect(next).toBeTruthy();
    expect(increase).toHaveBeenCalledTimes(1);
    expect(increase).toHaveBeenCalledWith(-5);
    // The signal was NOT treated as delivered guidance.
    expect(reset).not.toHaveBeenCalled();
  });

  it('resets and does NOT debit on an inject outcome', async () => {
    hintRun.mockResolvedValue({ kind: 'inject', note: 'Problem Analysis:', focusOn: 'parser recovery' } as never);
    const { env, increase, reset } = makeEnv();

    await handleCollect(env, createTurnVars(), createChatData());

    expect(reset).toHaveBeenCalledTimes(1);
    // One round is accounted exactly once: the inject arm must not also debit.
    expect(increase).not.toHaveBeenCalled();
  });

  it('neither resets nor debits when the gate closed', async () => {
    hintRun.mockResolvedValue({ kind: 'continue' } as never);
    const { env, increase, reset } = makeEnv();

    await handleCollect(env, createTurnVars(), createChatData());

    expect(reset).not.toHaveBeenCalled();
    expect(increase).not.toHaveBeenCalled();
  });
});
