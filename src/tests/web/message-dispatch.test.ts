/**
 * message-dispatch.test.ts - L2 unit tests for the DOM-free message dispatch
 *
 * `applyServerMessage` is the single chokepoint for frontend phase transitions.
 * It consumes a `DispatchState` (satisfied by the Pinia store, but typed as a
 * structural interface so it can be stubbed in node without an active Pinia)
 * and an injected `DispatchContext` (nextId/chatApi). Tested directly in the
 * node environment with zero DOM/browser dependencies — no jsdom, no Playwright.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { reactive, ref, computed } from 'vue';
import { applyServerMessage } from '../../web/src/message-dispatch.js';
import type { DispatchState } from '../../web/src/message-dispatch.js';
import type { ChatMessage, SteeringNote, WebuiPhase } from '../../web/src/types.js';

/**
 * Build a stub `DispatchState` that mirrors the Pinia store's reactive
 * surface without requiring `setActivePinia(createPinia())`. The derived
 * getters (`isWaiting` / `isRunning` / `hasPendingCard`) are computeds over
 * `phase`, exactly as in the real store. `setPhase` / `setAutoMode` mutate
 * the reactive refs. This keeps the dispatch tests fast and isolated from
 * Pinia initialization while exercising the exact same transition logic.
 */
function makeState(): DispatchState & {
  isWaiting: boolean;
  isRunning: boolean;
  hasPendingCard: boolean;
  hasReview: boolean;
} {
  const phase = ref<WebuiPhase>('idle');
  const isAutoMode = ref(false);
  const isPlanMode = ref(false);
  const steeringQueue = reactive<SteeringNote[]>([]);
  const steeringBuffer = reactive<SteeringNote[]>([]);
  const steeringRevision = ref(-1);
  const pendingSteeringReview = reactive<SteeringNote[]>([]);
  const messages = reactive<ChatMessage[]>([]);
  const teammateMessages = reactive<ChatMessage[]>([]);
  const showRetry = ref(false);
  const lastServerMsg = ref<{ type: string; at: number } | undefined>(undefined);

  const isWaiting = computed(() => phase.value === 'prompt' || phase.value === 'card');
  const isRunning = computed(() => phase.value === 'working' || phase.value === 'submitted');
  const hasPendingCard = computed(() => phase.value === 'card');
  const hasReview = computed(() => pendingSteeringReview.length > 0);

  function setPhase(newPhase: WebuiPhase): void {
    phase.value = newPhase;
  }
  function setAutoMode(value: boolean): void {
    isAutoMode.value = value;
    if (value) pendingSteeringReview.splice(0);
  }
  /** Mirror of the store's setPlanMode (row obs-002). */
  function setPlanMode(value: boolean): void {
    isPlanMode.value = value;
  }
  // Mirror of the store's lastBrief surface (the composer placeholder's text).
  const lastBrief = ref<string | null>(null);
  function setBrief(message: string): void {
    const text = message.trim();
    if (text) lastBrief.value = text;
  }
  function clearBrief(): void {
    lastBrief.value = null;
  }
  // Mirror of stores/chat-store.ts adoptSteering/populateSteeringReview — the
  // dispatch tests exercise the WIRING, and the real rule itself is pinned by
  // the store suite. Kept identical in intent so a divergence shows up here.
  function adoptSteering(revision: number, notes: SteeringNote[]): boolean {
    if (revision <= steeringRevision.value) return false;
    steeringRevision.value = revision;
    steeringQueue.splice(0, steeringQueue.length, ...notes.slice());
    const liveIds = new Set(notes.map((n) => n.id));
    const kept = pendingSteeringReview.filter((n) => liveIds.has(n.id));
    pendingSteeringReview.splice(0, pendingSteeringReview.length, ...kept);
    const reviewIds = new Set(kept.map((n) => n.id));
    steeringBuffer.splice(0, steeringBuffer.length, ...steeringQueue.filter((n) => !reviewIds.has(n.id)));
    return true;
  }
  function populateSteeringReview(): void {
    if (isAutoMode.value) {
      pendingSteeringReview.splice(0);
      steeringBuffer.splice(0, steeringBuffer.length, ...steeringQueue.slice());
      return;
    }
    const seen = new Set(pendingSteeringReview.map((n) => n.id));
    for (const note of steeringQueue) {
      if (seen.has(note.id)) continue;
      seen.add(note.id);
      pendingSteeringReview.push(note);
    }
    steeringBuffer.splice(0, steeringBuffer.length, ...steeringQueue.filter((n) => !seen.has(n.id)));
  }

  // Return a reactive proxy so .value refs are unwrapped on access (matching
  // how a Pinia store instance exposes its state). Using reactive() on an
  // object holding refs auto-unwraps them.
  return reactive({
    phase,
    isAutoMode,
    isPlanMode,
    steeringQueue,
    steeringBuffer,
    pendingSteeringReview,
    messages,
    teammateMessages,
    showRetry,
    lastServerMsg,
    isWaiting,
    isRunning,
    hasPendingCard,
    hasReview,
    setPhase,
    setAutoMode,
    setPlanMode,
    lastBrief,
    setBrief,
    clearBrief,
    adoptSteering,
    populateSteeringReview
  }) as DispatchState & {
    isWaiting: boolean;
    isRunning: boolean;
    hasPendingCard: boolean;
    hasReview: boolean;
  };
}

function makeCtx(overrides: { sendInput?: (text: string) => void } = {}) {
  let id = 0;
  return {
    nextId: () => ++id,
    chatApi: {
      sendInput: overrides.sendInput ?? vi.fn()
    }
  };
}

/**
 * Build a 'steer-state' snapshot frame. `revision` is the queue version the
 * server stamped; the client adopts only strictly newer ones.
 */
function steerState(revision: number, notes: { id: number; text: string }[]): ChatMessage {
  return { type: 'steer-state', content: '', steeringRevision: revision, notes };
}

describe('applyServerMessage — steering snapshot adoption', () => {
  it('adopts a snapshot into the buffer bar and moves notes into review at prompt (non-auto)', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(
      state,
      steerState(1, [
        { id: 1, text: 'note A' },
        { id: 2, text: 'note B' }
      ]),
      ctx
    );
    expect(state.steeringBuffer.map((n) => n.id)).toEqual([1, 2]);
    expect(state.pendingSteeringReview).toEqual([]);

    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);
    expect(state.steeringBuffer).toEqual([]);
    expect(state.pendingSteeringReview.map((n) => n.id)).toEqual([1, 2]);
    expect(state.phase).toBe('prompt');
    expect(state.isWaiting).toBe(true);
  });

  it('a STALE snapshot is rejected — a consumed id cannot come back (the boomerang)', () => {
    const state = makeState();
    const ctx = makeCtx();
    // Queued (rev 1), surfaced at prompt (rev 1), then resolved server-side.
    applyServerMessage(state, steerState(1, [{ id: 7, text: 'consumed' }]), ctx);
    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);
    expect(state.pendingSteeringReview.map((n) => n.id)).toEqual([7]);
    // The resolve drained the queue: rev 2, empty.
    applyServerMessage(state, steerState(2, []), ctx);
    expect(state.pendingSteeringReview).toEqual([]);
    expect(state.steeringBuffer).toEqual([]);
    expect(state.steeringQueue).toEqual([]);

    // An in-flight /history reply snapshotted BEFORE the resolve arrives late.
    // It must be ignored: older revision, and it still carries id 7.
    const adopted = state.adoptSteering(1, [{ id: 7, text: 'consumed' }]);
    expect(adopted).toBe(false);
    expect(state.steeringBuffer).toEqual([]);
    expect(state.pendingSteeringReview).toEqual([]);
  });

  it('an equal revision is a no-op (idempotent replay)', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, steerState(3, [{ id: 1, text: 'a' }]), ctx);
    applyServerMessage(
      state,
      steerState(3, [
        { id: 1, text: 'a' },
        { id: 2, text: 'b' }
      ]),
      ctx
    );
    expect(state.steeringQueue.map((n) => n.id)).toEqual([1]);
  });

  it('review is pruned to live ids — the ESC contract survives', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(
      state,
      steerState(1, [
        { id: 1, text: 'a' },
        { id: 2, text: 'b' }
      ]),
      ctx
    );
    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);
    expect(state.pendingSteeringReview.map((n) => n.id)).toEqual([1, 2]);
    // ESC kept both notes queued; a later snapshot still holds both → the card
    // must NOT be emptied by the adoption itself.
    applyServerMessage(
      state,
      steerState(2, [
        { id: 1, text: 'a' },
        { id: 2, text: 'b' }
      ]),
      ctx
    );
    expect(state.pendingSteeringReview.map((n) => n.id)).toEqual([1, 2]);
    // The agent consumes id 1: the card drops exactly that one.
    applyServerMessage(state, steerState(3, [{ id: 2, text: 'b' }]), ctx);
    expect(state.pendingSteeringReview.map((n) => n.id)).toEqual([2]);
  });

  it('does NOT stack duplicate review cards when the same id is reviewed twice (reconnect prompt)', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, steerState(1, [{ id: 1, text: 'once' }]), ctx);
    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);
    expect(state.pendingSteeringReview.map((n) => n.id)).toEqual([1]);

    // A reconnect re-sends prompt against the same snapshot (304 path).
    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);
    expect(state.pendingSteeringReview.map((n) => n.id)).toEqual([1]);
  });

  it('still surfaces a genuinely NEW note alongside an already-reviewed one', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, steerState(1, [{ id: 1, text: 'first' }]), ctx);
    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);
    applyServerMessage(
      state,
      steerState(2, [
        { id: 1, text: 'first' },
        { id: 2, text: 'second' }
      ]),
      ctx
    );
    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);

    expect(state.pendingSteeringReview.map((n) => n.id)).toEqual([1, 2]);
  });

  it('a drained snapshot clears only the buffer, never populates review', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, steerState(1, [{ id: 1, text: 'consumed' }]), ctx);
    applyServerMessage(state, steerState(2, []), ctx);
    expect(state.steeringBuffer).toEqual([]);
    expect(state.pendingSteeringReview).toEqual([]);
    expect(state.isWaiting).toBe(false);
  });

  it('auto:on abandons any pending review', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, steerState(1, [{ id: 1, text: 'note A' }]), ctx);
    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);
    expect(state.pendingSteeringReview).toHaveLength(1);
    applyServerMessage(state, { type: 'auto', content: 'on' }, ctx);
    expect(state.isAutoMode).toBe(true);
    expect(state.pendingSteeringReview).toEqual([]);
  });

  it('a steer-state frame NEVER lands in the chat log (unknown-type fallthrough guard)', () => {
    const state = makeState();
    const ctx = makeCtx();
    const before = state.messages.length;
    applyServerMessage(state, steerState(1, [{ id: 1, text: 'note' }]), ctx);
    expect(state.messages.length).toBe(before);
    expect(state.teammateMessages.length).toBe(0);
  });
});

describe('applyServerMessage — phase transitions', () => {
  it('running:on/off transitions working → idle', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'running', content: 'on' }, ctx);
    expect(state.phase).toBe('working');
    expect(state.isRunning).toBe(true);
    applyServerMessage(state, { type: 'running', content: 'off' }, ctx);
    expect(state.phase).toBe('idle');
    expect(state.isRunning).toBe(false);
  });

  it('card message transitions to card phase', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'card', content: 'Confirm?', cardId: 'c1', kind: 'confirm' }, ctx);
    expect(state.phase).toBe('card');
    expect(state.isWaiting).toBe(true);
    expect(state.hasPendingCard).toBe(true);
    expect(state.messages.some((m) => m.type === 'card' && m.card?.cardId === 'c1')).toBe(true);
  });

  it('the SAME card arriving twice renders ONE row (the Duplicate keys warning)', () => {
    // Three routes deliver the same card: broadcastCard's own send (flat, no
    // seq), a journal-projected /history row (nested under `card`, WITH a seq)
    // and a re-broadcast on reconnect (flat, no seq). Each push used to mint a
    // fresh v-for key, so Vue reported `Duplicate keys "id:N"`.
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'card', content: 'Confirm?', cardId: 'c9', kind: 'confirm' }, ctx);
    applyServerMessage(
      state,
      { type: 'card', content: 'Confirm?', seq: 42, card: { cardId: 'c9', query: 'Confirm?', kind: 'confirm' } },
      ctx
    );
    applyServerMessage(state, { type: 'card', content: 'Confirm?', cardId: 'c9', kind: 'confirm' }, ctx);

    const rows = state.messages.filter((m) => m.type === 'card');
    expect(rows).toHaveLength(1);
    expect(new Set(rows.map((m) => m.id)).size).toBe(1);
    // The phase transition still happens on every delivery — dedupe is about
    // the ROW, not about the state.
    expect(state.phase).toBe('card');
  });

  it('a DIFFERENT card still renders its own row', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'card', content: 'A?', cardId: 'c1', kind: 'confirm' }, ctx);
    applyServerMessage(state, { type: 'card', content: 'B?', cardId: 'c2', kind: 'confirm' }, ctx);
    expect(state.messages.filter((m) => m.type === 'card')).toHaveLength(2);
  });

  it('auto:on from idle transitions to await', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'auto', content: 'on' }, ctx);
    expect(state.phase).toBe('await');
    expect(state.isAutoMode).toBe(true);
  });

  it('running:off routes working → await when auto mode is on (空窗 vacuum fix)', () => {
    const state = makeState();
    const ctx = makeCtx();
    // Auto mode turn in progress: auto:on, then running:on as work starts.
    applyServerMessage(state, { type: 'auto', content: 'on' }, ctx);
    applyServerMessage(state, { type: 'running', content: 'on' }, ctx);
    expect(state.phase).toBe('working');
    // Turn ends: running:off fires (state_transition STOP→prompt), but the
    // auto loop redirects to AWAIT — no 'prompt' broadcast ever follows
    // (prompt.ts returns AWAIT before getInput(), and the idempotent
    // setAuto(true) fires no corrective auto:on). The client must rest at
    // 'await', NOT 'idle' — idle+auto would light the 空窗(疑似失同步) vacuum
    // warning forever (the long-lived-client bug from the 09:44 screenshot).
    applyServerMessage(state, { type: 'running', content: 'off' }, ctx);
    expect(state.phase).toBe('await');
    expect(state.isAutoMode).toBe(true);
    expect(state.isRunning).toBe(false);
    expect(state.isWaiting).toBe(false);
    // The next auto-mode turn still transitions correctly from await:
    applyServerMessage(state, { type: 'running', content: 'on' }, ctx);
    expect(state.phase).toBe('working');
  });

  it('running:off routes submitted → await when auto mode is on', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'auto', content: 'on' }, ctx);
    // Simulate the optimistic submitted phase (chatApi.sendInput latch).
    state.setPhase('submitted');
    applyServerMessage(state, { type: 'running', content: 'off' }, ctx);
    expect(state.phase).toBe('await');
  });

  it('running:off still routes working → idle when auto mode is off (manual regression guard)', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'running', content: 'on' }, ctx);
    applyServerMessage(state, { type: 'running', content: 'off' }, ctx);
    expect(state.phase).toBe('idle');
  });

  it('reconnect replay [auto:on, running:off] from fresh store settles at await', () => {
    const state = makeState();
    const ctx = makeCtx();
    // serve-hub.ts onWsConnection replay order: auto:on (if auto) first,
    // then running:off (agentRunning=false in AWAIT).
    applyServerMessage(state, { type: 'auto', content: 'on' }, ctx);
    applyServerMessage(state, { type: 'running', content: 'off' }, ctx);
    expect(state.phase).toBe('await');
  });

  it('auto:on while working stays working (flips boolean only)', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'running', content: 'on' }, ctx);
    expect(state.phase).toBe('working');
    applyServerMessage(state, { type: 'auto', content: 'on' }, ctx);
    expect(state.phase).toBe('working');
    expect(state.isAutoMode).toBe(true);
  });

  it('manual mode: result-at-prompt does NOT flip to working (C5/A3 no-flip guard)', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);
    expect(state.phase).toBe('prompt');
    // The wrap-up letterbox broadcasts 'result' AFTER the prompt broadcast —
    // the old default branch flipped prompt → working, killing the send
    // button and stranding the parked-prompt turn (vacuum working). Manual
    // mode + phase !== working/submitted: display-only, NO phase flip.
    applyServerMessage(state, { type: 'result', content: 'done' }, ctx);
    expect(state.phase).toBe('prompt');
    // The message itself still lands in the chat log (visual parity).
    expect(state.messages.some((m) => m.type === 'result' && m.content === 'done')).toBe(true);
  });

  it('manual mode: result-at-card does NOT flip to working (no-flip guard)', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'card', content: 'Pick one', cardId: 'c1', kind: 'confirm', options: [] }, ctx);
    expect(state.phase).toBe('card');
    applyServerMessage(state, { type: 'result', content: 'straggler' }, ctx);
    expect(state.phase).toBe('card');
  });

  it('auto mode: result-at-redirect still flips to working (flip preserved)', () => {
    const state = makeState();
    const ctx = makeCtx();
    // Simulate the auto-mode parked prompt that immediately redirects to
    // AWAIT: chatApi latches submitted... actually the parked prompt phase in
    // auto mode comes from prompt.ts returning AWAIT — the frontend sees
    // prompt then auto:on which redirects prompt → await (existing rule).
    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);
    expect(state.phase).toBe('prompt');
    applyServerMessage(state, { type: 'auto', content: 'on' }, ctx);
    expect(state.phase).toBe('await');
    // Auto mode: the agent is autonomous; a result proves the next stage is
    // running. From 'await' the pre-existing default branch never flipped
    // (only prompt/card flip) — 'await' is the agent-active resting phase in
    // auto mode, and running:on will repaint it to working when the next LLM
    // stage starts. Assert the PRESERVED semantics: no flip from await, and
    // a subsequent running:on does repaint.
    applyServerMessage(state, { type: 'result', content: 'done' }, ctx);
    expect(state.phase).toBe('await');
    applyServerMessage(state, { type: 'running', content: 'on' }, ctx);
    expect(state.phase).toBe('working');
  });

  it('working phase: result keeps working (flip preserved)', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'running', content: 'on' }, ctx);
    expect(state.phase).toBe('working');
    applyServerMessage(state, { type: 'result', content: 'chunk' }, ctx);
    expect(state.phase).toBe('working');
  });

  it('submitted phase: result does NOT flip (submitted is the optimistic latch)', () => {
    const state = makeState();
    const ctx = makeCtx();
    // Simulate the optimistic submitted latch (chatApi.sendInput sets it).
    state.setPhase('submitted');
    applyServerMessage(state, { type: 'result', content: 'chunk' }, ctx);
    // 'submitted' was never a flip source in the default branch (only
    // prompt/card flipped) — the latch resolves via the subsequent
    // running:on (→ working) or prompt broadcast, unchanged.
    expect(state.phase).toBe('submitted');
    applyServerMessage(state, { type: 'running', content: 'on' }, ctx);
    expect(state.phase).toBe('working');
  });
});

describe('applyServerMessage — routing', () => {
  it('routes @-prefixed labels to teammateMessages', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'result', content: 'hi', label: '@bob/tool' }, ctx);
    expect(state.teammateMessages).toHaveLength(1);
    expect(state.messages).toHaveLength(0);
  });

  it('routes unlabelled non-control messages to messages', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'result', content: 'done' }, ctx);
    expect(state.messages).toHaveLength(1);
    expect(state.teammateMessages).toHaveLength(0);
  });

  it('retry prompt flips showRetry', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'prompt', content: 'Retry? [Y/n]' }, ctx);
    expect(state.showRetry).toBe(true);
    expect(state.phase).toBe('prompt');
  });
});

describe('applyServerMessage — synthetic filter (machine-originated briefs)', () => {
  it('does NOT push a synthetic message into messages or teammateMessages', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'log', content: 'hook brief', label: 'hook', synthetic: true }, ctx);
    applyServerMessage(state, { type: 'log', content: 'hook @team', label: '@bob/hook', synthetic: true }, ctx);
    expect(state.messages).toHaveLength(0);
    expect(state.teammateMessages).toHaveLength(0);
  });
});

describe('applyServerMessage — the composer placeholder brief (lastBrief)', () => {
  it('records the newest brief line, live frame or history fold alike', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'log', content: 'first note', label: 'brief' }, ctx);
    expect(state.lastBrief).toBe('first note');
    // A later brief replaces it — the placeholder echoes the LATEST progress.
    applyServerMessage(state, { type: 'log', content: 'second note', label: 'brief' }, ctx);
    expect(state.lastBrief).toBe('second note');
    // Both rows still render in the log; the brief is an echo, not a filter.
    expect(state.messages).toHaveLength(2);
  });

  it('ignores non-brief lines that share the log surface', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'log', content: 'rm -rf build', label: 'bash' }, ctx);
    applyServerMessage(state, { type: 'result', content: 'reply text', label: 'assistant' }, ctx);
    expect(state.lastBrief).toBeNull();
  });

  it('ignores a TEAMMATE brief (`@name/brief`) — it is the child\'s report, not the lead\'s', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'log', content: 'child progress', label: '@bob/brief' }, ctx);
    expect(state.lastBrief).toBeNull();
    expect(state.teammateMessages).toHaveLength(1);
  });

  it('ignores a synthetic (machine-originated) brief', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'log', content: 'hook bookkeeping', label: 'brief', synthetic: true }, ctx);
    expect(state.lastBrief).toBeNull();
  });

  it('is cleared by /clear — the placeholder never quotes a cleared conversation', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'log', content: 'work in progress', label: 'brief', seq: 3 }, ctx);
    expect(state.lastBrief).toBe('work in progress');
    applyServerMessage(state, { type: 'clear-history', content: '' }, ctx);
    expect(state.lastBrief).toBeNull();
    expect(state.messages).toHaveLength(0);
  });

  it('is not resurrected by a pre-clear brief frame that was in flight', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'log', content: 'old note', label: 'brief', seq: 3 }, ctx);
    applyServerMessage(state, { type: 'clear-history', content: '' }, ctx);
    // The /clear epoch gate drops the replayed frame before the brief write.
    applyServerMessage(state, { type: 'log', content: 'old note', label: 'brief', seq: 3 }, ctx);
    expect(state.lastBrief).toBeNull();
  });
});

describe('applyServerMessage — lastServerMsg diagnostic recording', () => {
  it('records type+timestamp for explicitly handled messages', () => {
    const state = makeState();
    const ctx = makeCtx();
    applyServerMessage(state, { type: 'prompt', content: '' }, ctx);
    expect(state.lastServerMsg?.type).toBe('prompt');
    expect(typeof state.lastServerMsg?.at).toBe('number');

    applyServerMessage(state, { type: 'running', content: 'on' }, ctx);
    expect(state.lastServerMsg?.type).toBe('running');
  });
});

describe('applyServerMessage - plan/normal mode mirror (row obs-002)', () => {
  it('sets the plan-mode flag from a mode:plan frame without touching phase or chat log', () => {
    const state = makeState();
    const ctx = makeCtx();

    applyServerMessage(state, { type: 'mode', content: 'plan' }, ctx);

    expect(state.isPlanMode).toBe(true);
    // Orthogonal state: unchanged phase, no chat bubble.
    expect(state.phase).toBe('idle');
    expect(state.messages).toHaveLength(0);

    applyServerMessage(state, { type: 'mode', content: 'normal' }, ctx);
    expect(state.isPlanMode).toBe(false);
  });
});
