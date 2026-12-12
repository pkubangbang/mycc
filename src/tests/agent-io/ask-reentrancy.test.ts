/**
 * ask-reentrancy.test.ts - Verify ask() re-entrancy guard
 *
 * Reproduces the bug where two concurrent ask() calls (e.g. from two
 * teammates sending external_path_access IPC simultaneously) cause the
 * second call to overwrite the first's askResolver singleton, orphaning
 * the first call's Promise and permanently blocking the first caller.
 *
 * The fix queues the second ask() until the first resolves.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const { tryGetServeHub } = vi.hoisted(() => ({ tryGetServeHub: vi.fn() }));

vi.mock('../../serve/serve-registry.js', () => ({
  tryGetServeHub,
  onServeHubReady: vi.fn()
}));

// Capture the onDone callback so tests can simulate user input.
let capturedOnDone: ((value: string) => void) | null = null;

// Mock LineEditor — capture onDone so we can trigger resolution manually.
// Must be a constructor (used with `new` in agent-io.ts).
vi.mock('../../utils/line-editor.js', () => {
  return {
    LineEditor: vi.fn().mockImplementation(function (this: unknown, opts: { onDone: (value: string) => void }) {
      capturedOnDone = opts.onDone;
      return {
        handleKey: vi.fn(),
        resize: vi.fn(),
        getHistory: vi.fn().mockReturnValue([]),
        close: vi.fn(),
        setContent: vi.fn(),
        setWhisper: vi.fn(),
        clearScreen: vi.fn(),
        insertAtCursor: vi.fn()
      };
    })
  };
});

// Mock esc-wrap-up so ask() doesn't try to poll real wrap-up state.
vi.mock('../../loop/esc-wrap-up.js', () => ({
  getWrapUpState: vi.fn(() => ({ promise: null })),
  tryDisplayWrapUp: vi.fn(() => false),
  startWrapUp: vi.fn(),
  clearWrapUp: vi.fn()
}));

import { agentIO } from '../../loop/agent-io.js';

// Helper to access private fields
const io = agentIO as unknown as {
  isMainProcessFlag: boolean;
  askResolver: ((value: string) => void) | null;
  askOnEsc: string | null;
  askOnEnter: string | null;
  activeLineEditor: unknown;
  activeQuestionPromptId: number | null;
  activeAskSubmit: ((value: string) => void) | null;
  askQueue: Array<() => void>;
  neglectedModeFlag: boolean;
  outputBuffer: Array<{ method: string; args: unknown[] }>;
};

describe('ask() re-entrancy guard', () => {
  beforeEach(() => {
    io.isMainProcessFlag = true;
    io.askResolver = null;
    io.askOnEsc = null;
    io.askOnEnter = null;
    io.activeLineEditor = null;
    io.activeQuestionPromptId = null;
    io.activeAskSubmit = null;
    io.askQueue = [];
    io.neglectedModeFlag = false;
    io.outputBuffer = [];
    capturedOnDone = null;
    tryGetServeHub.mockReturnValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the terminal LineEditor when serve is running without a browser', async () => {
    tryGetServeHub.mockReturnValue({
      isRunning: () => true,
      hasWebClient: () => false
    } as never);

    const pending = agentIO.ask('Question for terminal', { useAsPrompt: true, onEsc: '' });
    expect(capturedOnDone).toBeTypeOf('function');

    capturedOnDone!('terminal answer');
    await expect(pending).resolves.toBe('terminal answer');
  });

  it('forceTerminal keeps a terminal prompt even if a browser connects concurrently', async () => {
    tryGetServeHub.mockReturnValue({
      isRunning: () => true,
      hasWebClient: () => true,
      broadcastCard: vi.fn(),
      waitForCardResponse: vi.fn()
    } as never);

    const pending = agentIO.ask('Question for terminal', { useAsPrompt: true, forceTerminal: true, onEsc: '' });
    expect(capturedOnDone).toBeTypeOf('function');

    capturedOnDone!('terminal answer');
    await expect(pending).resolves.toBe('terminal answer');
  });

  it('a WebUI answer completes the matching active terminal question prompt', async () => {
    const pending = agentIO.ask('Teammate question', {
      useAsPrompt: true,
      onEsc: '',
      questionId: 42
    });

    expect(agentIO.resolveQuestionPrompt(41, 'wrong question')).toBe(false);
    expect(agentIO.resolveQuestionPrompt(42, 'answer from dock')).toBe(true);
    await expect(pending).resolves.toBe('answer from dock');
    expect(agentIO.resolveQuestionPrompt(42, 'duplicate answer')).toBe(false);
  });

  it('should queue the second concurrent ask() until the first resolves', async () => {
    // Start first ask() — sets askResolver and activeLineEditor
    const ask1 = agentIO.ask('Q1: first question');
    // capturedOnDone belongs to Q1's LineEditor
    const q1OnDone = capturedOnDone;
    expect(q1OnDone).not.toBeNull();
    expect(io.askResolver).not.toBeNull();
    expect(io.askQueue.length).toBe(0);

    // Start second ask() CONCURRENTLY while Q1 is still pending.
    // Without the guard this would overwrite askResolver, orphaning ask1.
    const ask2 = agentIO.ask('Q2: second question');

    // Q2 should be queued — not started yet.
    // askResolver still points to Q1, askQueue has one waiting entry.
    expect(io.askQueue.length).toBe(1);
    // capturedOnDone is still Q1's (Q2's LineEditor was not created yet)
    expect(capturedOnDone).toBe(q1OnDone);

    // Resolve Q1 by simulating user pressing Enter with "answer1"
    q1OnDone!('answer1');
    const result1 = await ask1;
    expect(result1).toBe('answer1');

    // Q1 resolved — the queue should have been drained, waking Q2.
    // Now Q2's LineEditor is created and askResolver points to Q2.
    expect(io.askQueue.length).toBe(0);
    expect(io.askResolver).not.toBeNull();
    // capturedOnDone is now Q2's
    const q2OnDone = capturedOnDone;
    expect(q2OnDone).not.toBeNull();
    expect(q2OnDone).not.toBe(q1OnDone);

    // Resolve Q2
    q2OnDone!('answer2');
    const result2 = await ask2;
    expect(result2).toBe('answer2');

    // Both resolved, ask state cleared
    expect(io.askResolver).toBeNull();
  });

  it('should not orphan the first ask() Promise (regression test)', async () => {
    // This is the core regression: before the fix, the second ask()
    // would overwrite askResolver, so ask1's Promise would NEVER resolve.
    const ask1 = agentIO.ask('Q1');
    const q1OnDone = capturedOnDone!;

    const ask2 = agentIO.ask('Q2');

    // With the guard, Q1 is still the active ask — resolving Q1 works.
    q1OnDone('first-answer');
    const r1 = await ask1;
    expect(r1).toBe('first-answer');

    // Now resolve Q2
    const q2OnDone = capturedOnDone!;
    q2OnDone('second-answer');
    const r2 = await ask2;
    expect(r2).toBe('second-answer');
  });

  it('should handle three concurrent ask() calls in FIFO order', async () => {
    const ask1 = agentIO.ask('Q1');
    const q1Done = capturedOnDone!;
    const ask2 = agentIO.ask('Q2');
    const ask3 = agentIO.ask('Q3');

    expect(io.askQueue.length).toBe(2);

    // Resolve Q1
    q1Done('a1');
    expect(await ask1).toBe('a1');
    // Q2 is now active
    const q2Done = capturedOnDone!;
    q2Done('a2');
    expect(await ask2).toBe('a2');
    // Q3 is now active
    const q3Done = capturedOnDone!;
    q3Done('a3');
    expect(await ask3).toBe('a3');

    expect(io.askResolver).toBeNull();
  });

  it('broadcasts a serve card built from the AskSpec (question + declared kind)', async () => {
    const broadcastCard = vi.fn();
    let settle: ((value: string | null) => void) | null = null;
    tryGetServeHub.mockReturnValue({
      isRunning: () => true,
      hasWebClient: () => true,
      broadcastCard,
      waitForCardResponse: (_id: string, opts: { askCard?: boolean }): Promise<string | null> => {
        expect(opts).toEqual({ askCard: true });
        return new Promise<string | null>((resolve) => {
          settle = resolve;
        });
      }
    } as never);

    // The ask IS the question now: no legend is glued on, because the terminal
    // prints it from the card's `kind` and the browser renders chips instead.
    const question = 'mycc wants to edit the file at "D:\\\\x".';
    const pending = agentIO.ask(question, {
      onEsc: 'n',
      pathScope: {
        requestedPath: 'D:\\\\x',
        tool: 'edit_file',
        segments: [{ label: 'D:\\\\', prefix: 'D:\\\\' }, { label: 'x', prefix: 'D:\\\\x', terminal: true }]
      }
    });

    // The card MUST keep its kind: CardItem branches on it, and a missing kind
    // degrades the pathscope card to an unanswerable plain input.
    expect(broadcastCard).toHaveBeenCalledTimes(1);
    const card = broadcastCard.mock.calls[0][0] as { kind: string; query: string; pathscope?: unknown };
    expect(card.kind).toBe('pathscope');
    expect(card.pathscope).toBeDefined();
    expect(card.query).toBe(question);

    settle!('n');
    await expect(pending).resolves.toBe('n');
  });
});
