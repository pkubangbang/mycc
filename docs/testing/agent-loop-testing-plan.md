# Agent-Loop Testing Plan

> **Goal**: Enhance agent-loop observability and cover every state transition path of the loop, grouped by the state module that owns the transition.
>
> **Status:** Implemented. Shipped: `src/loop/loop-events.ts` (15 event types), `src/tests/loop/loop-events-helper.ts`, `src/tests/loop/console-capture.ts`, `src/tests/loop/esc-test-helpers.ts`, and the per-state suites under `src/tests/loop/states/` (31 `*.test.ts` files named after their module: `collect-*`, `llm-*`, `stop-*`, `hook-*`, `prompt-*`, `tool-esc`, `esc-*`, `await-steering-reentry`).

---

## Background

The agent-loop uses an explicit state machine (`src/loop/state-machine.ts`) with 8 states: PROMPT, SLASH, COLLECT, LLM, HOOK, TOOL, STOP, AWAIT. Three data tiers (MachineEnv, TurnVars, PassData) manage state lifetime. The LLM call surface is `retryChat()` / `forkChat()` in `src/engine/chat-provider.ts`.

The suites in `src/tests/loop/states/` are grouped by state module rather than by enumerated path: `collect-*` (hint round, keyword discovery, skill scoring, transient retry), `llm-*` (ESC precheck/midcall/crossroad, crossroad cooldown, empty tool role), `hook-*` (brief batching, conclusion defer, crossroad merge, deferred feedback, plan scope), `stop-*` (prevent-stop arming matrix, steering surface, team event poll, conclusion gaps, ESC + steering), `prompt-*` (autofly engagement, upload rollback), plus `tool-esc`, `esc-full-loop`, `esc-wrap-up-lifecycle` and `await-steering-reentry`. Shared infrastructure: vite-plus test runner, `src/tests/test-utils/mock-context.ts`, `src/tests/loop/esc-test-helpers.ts` (TurnVars / ChatData / response / tool-call factories and a wired `MachineEnv`), `src/tests/loop/loop-events-helper.ts` and `src/tests/loop/console-capture.ts`.

---

## Topological Analysis: State Transition Paths

### The Cyclic Structure

The agent loop is cyclic. One **cycle** = PROMPT → ... → PROMPT. The **streak** x = number of LLM calls in one cycle. For daily usage, x ∈ {1, 2, 3} covers all practical scenarios (larger x decomposes into combinations of smaller x).

### Bridge vs Exit Alphabet

Each LLM call enters `LLM → HOOK`. From HOOK (and from LLM/TOOL/COLLECT), the transition is either a **bridge** (loop continues → COLLECT) or an **exit** (loop terminates → PROMPT).

**Bridges (continue the loop):**

| Symbol | Path | Meaning |
|--------|------|---------|
| **T** | HOOK→TOOL→COLLECT | Tool calls executed, normal tool round |
| **H** | HOOK→COLLECT | Hook-blocked / deferred messages / crossroad / plan-mode brief reflection → re-enter COLLECT |
| **W** | HOOK→STOP→COLLECT | No tools + team question/mail/timeout → STOP awaits → COLLECT |

**Exits (end the loop):**

| Symbol | Path | Meaning |
|--------|------|---------|
| **E** | LLM→PROMPT | ESC during LLM, empty retries exhausted, or transient error user-declined |
| **X** | HOOK→PROMPT | ESC during a hook-blocked step, or HOOK catch error |
| **P** | HOOK→TOOL→PROMPT | ESC during tool execution |
| **S** | HOOK→STOP→PROMPT | No tools + all-done / no teammates / neglected wrap-up |
| **CE** | COLLECT→PROMPT | ESC during hint round in COLLECT, or COLLECT catch error (zero-LLM exit) |

### Counting Formula

The formula below counts the *symbol sequences* of the design; the shipped suites cover the same transitions grouped by module. A path of streak x consists of:
- **(x−1) bridges** — each independently chosen from {T, H, W} → 3 choices each
- **1 exit** — chosen from {E, X, P, S} → 4 choices (CE is a zero-LLM exit, only counts for x=1 as an independent path)

**Special case:** CE (COLLECT→PROMPT) is a zero-LLM exit — it fires before any LLM call. It only forms an independent path at x=1 (streak=0 technically, but grouped with x=1 as "single-turn exits"). For x≥2, a CE would mean fewer actual LLM calls, belonging to a smaller streak.

**Formula:**
```
M(1) = 4 (exits E,X,P,S) + 1 (CE) = 5
M(2) = 3 (bridge) × 4 (exit)     = 12
M(3) = 3² (bridges) × 4 (exit)   = 36
```

### Complete Path Enumeration

#### x=1: 5 paths (single LLM call, no bridges)

| # | Path | Symbol |
|---|------|--------|
| 1 | PROMPT→COLLECT→LLM→HOOK→TOOL→COLLECT→... | T (bridge, not a complete cycle — only counted at x≥2) |
| — | **Exits:** | |
| 1 | PROMPT→COLLECT→LLM→PROMPT | E |
| 2 | PROMPT→COLLECT→LLM→HOOK→PROMPT | X |
| 3 | PROMPT→COLLECT→LLM→HOOK→TOOL→PROMPT | P |
| 4 | PROMPT→COLLECT→LLM→HOOK→STOP→PROMPT | S |
| 5 | PROMPT→COLLECT→PROMPT | CE |

#### x=2: 12 paths (1 bridge + 1 exit)

| # | Bridge | Exit | Full Path |
|---|--------|------|-----------|
| 1 | T | E | P→C→L→H→T(o)→C→L→P |
| 2 | T | X | P→C→L→H→T(o)→C→L→H→P |
| 3 | T | P | P→C→L→H→T(o)→C→L→H→T→P |
| 4 | T | S | P→C→L→H→T(o)→C→L→H→S→P |
| 5 | H | E | P→C→L→H→C→L→P |
| 6 | H | X | P→C→L→H→C→L→H→P |
| 7 | H | P | P→C→L→H→C→L→H→T→P |
| 8 | H | S | P→C→L→H→C→L→H→S→P |
| 9 | W | E | P→C→L→H→S→C→L→P |
| 10 | W | X | P→C→L→H→S→C→L→H→P |
| 11 | W | P | P→C→L→H→S→C→L→H→T→P |
| 12 | W | S | P→C→L→H→S→C→L→H→S→P |

*(P=PROMPT, C=COLLECT, L=LLM, H=HOOK, T=TOOL, S=STOP, o=tool execution→COLLECT)*

#### x=3: 36 paths (2 bridges + 1 exit)

Each of the 9 bridge combinations (TT, TH, TW, HT, HH, HW, WT, WH, WW) × 4 exits = 36 combinations. They are covered implicitly: each bridge and each exit is exercised by the suite that owns the transition (the `hook-*`, `llm-*`, `stop-*`, `tool-esc` and `collect-*` files), so a specific two-bridge sequence needs no dedicated file.

### How x≥4 Decomposes

A streak of x=4 (e.g., T-T-T-S) is simply three tool rounds then a stop — it's the composition of x=1 paths repeated. Testing x=1,2,3 covers all atomic transition types; longer streaks are compositions and need not be individually tested.

---

## Workstream 1: Observability Enhancement

### Problem

No structured event log exists. State transitions, tool execution results, hook decisions, confusion index changes, and triologue events are invisible to tests.

### Design

Create a lightweight **LoopEventEmitter** — a no-op singleton when no listeners are attached (zero production overhead). Tests subscribe to collect assertions.

### Files

| File | Purpose |
|------|---------|
| `src/loop/loop-events.ts` | **LoopEventEmitter** singleton. `LOOP_EVENT_TYPES` holds 15 types: `state_transition`, `llm_call`, `llm_empty`, `tool_executed`, `tool_error`, `hook_result`, `compact_triggered`, `confusion_score`, `triologue_event`, `esc_interrupt`, `brief_message`, `serve_state`, `crossroad_skipped`, `crossroad_fired`, `crossroad_merged`. Exports `loopEvents`, `LOOP_EVENT_TYPES`, `LoopEventType`, `TraceEntry`. |
| `src/tests/loop/loop-events-helper.ts` | `captureLoopEvents()` → `{ trace, cleanup }`. `getStateSequence(trace)` → `AgentState[]`. |

### Instrumentation points

| File | Instrumentation |
|------|-----------------|
| `src/loop/state-machine.ts` | Emit `state_transition` after each handler: `{ from, to }` |
| `src/loop/states/llm.ts` | Emit `llm_call`, `llm_empty`, `compact_triggered`, `esc_interrupt` |
| `src/loop/states/tool.ts` | Emit `tool_executed`, `tool_error`, `esc_interrupt` |
| `src/loop/states/hook.ts` | Emit `hook_result: { blocked, compactRequested }` |
| `src/loop/states/collect.ts` | Emit `confusion_score` |
| `src/loop/triologue.ts` | Emit `triologue_event` on `onCompact`/`onMisorder`/`onToolMisalign` |

### Acceptance Criteria

- [x] Emitter is silent when no listeners attached (no production impact)
- [x] `state_transition` events capture the full state sequence
- [x] `tool_executed` / `tool_error` events capture tool outcomes
- [x] `compact_triggered` fires on auto-compact
- [x] All tests pass
- [x] `pnpm typecheck` passes

---

## Workstream 2: Shared Test Fixtures + Console Capture

### Problem

Every test file repeats `vi.mock()` blocks with hardcoded paths — any import path refactor breaks them all. LLM responses are hand-assembled per test, and console output is not capturable.

### Design

Shared factories plus a console interceptor. `src/tests/loop/esc-test-helpers.ts` owns the fixtures: `createTurnVars()`, `createChatData()`, `createMockChatResponse()`, `createMockToolCall()`, `createMockHookResult()`, and a wired `MachineEnv` whose dependencies are mocked. Test files install their own `vi.mock()` blocks (for `agent-io.js`, `ollama.js`, `chat-provider.js`) because the mock registry is per-module-graph and cannot be centralized without leaking state between suites. `ConsoleCapture` intercepts console output.

### Files

| File | Purpose |
|------|---------|
| `src/tests/loop/esc-test-helpers.ts` | Factories for `TurnVars`, `ChatData`, `ChatResponse`, `ToolCall`, `HookResult`, and a fully-wired `MachineEnv`. A test file imports `Triologue` itself after installing its `vi.mock()` blocks. |
| `src/tests/loop/console-capture.ts` | `ConsoleCapture` — `start()/stop()/getOutput()/filter()`. Intercepts `console.log/warn/error` and restores the originals on `stop()`. |
| `src/tests/loop/loop-events-helper.ts` | `captureLoopEvents()` → `{ trace, cleanup }`; `getStateSequence(trace)` → `AgentState[]`. |

### Acceptance Criteria

- [x] Fixtures cover every `MachineEnv` dependency, so a suite builds a runnable env in a few lines
- [x] `ConsoleCapture.stop()` fully restores the originals
- [x] `getStateSequence()` turns a trace into the ordered `AgentState` list
- [x] `pnpm typecheck` passes

---

## Workstream 3: State-Module Test Suites

### Problem

Hand-writing one test per enumerated transition path does not survive refactoring: a renamed state handler invalidates dozens of files that encode a symbol sequence rather than a behaviour.

### Design

Coverage is organized by the state module that owns the transition. Each suite drives the real handler with the shared fixtures and asserts on behaviour (state returned, events emitted, console output), not on an enumerated path id. Shared helpers live next to the suites: `stop-test-helpers.ts` and `collect-helpers.test.ts` provide per-module fixtures.

### Shipped layout (`src/tests/loop/states/`)

| Area | Suites |
|------|--------|
| COLLECT | `collect-esc-hint`, `collect-helpers`, `collect-keyword-discovery`, `collect-keyword-integration`, `collect-repeated`, `collect-skill-scoring`, `collect-transient-retry` |
| LLM | `llm-esc-precheck`, `llm-esc-midcall`, `llm-esc-crossroad`, `llm-esc`, `llm-crossroad-cooldown`, `llm-empty-tool-role` |
| HOOK | `hook-brief-batching`, `hook-conclusion-defer`, `hook-crossroad-merge`, `hook-deferred-feedback`, `hook-plan-scope` |
| STOP | `stop-prevent-stop`, `stop-prevent-stop-arming-matrix`, `stop-esc`, `stop-esc-and-steering`, `stop-steering-surface`, `stop-team-event-poll`, `stop-conclusion-gaps`, `stop-test-helpers` |
| PROMPT | `prompt-autofly`, `prompt-upload-rollback` |
| TOOL + end-to-end ESC | `tool-esc`, `esc-full-loop`, `esc-wrap-up-lifecycle`, `await-steering-reentry` |

### Acceptance Criteria

- [x] Every state handler has at least one suite asserting the state it returns
- [x] ESC is covered at each interruptible stage (COLLECT hint round, LLM precheck/midcall, HOOK crossroad, TOOL, STOP, wrap-up lifecycle)
- [x] Loop-level events are asserted through `captureLoopEvents()` rather than by spying on internals
- [x] `pnpm test` passes

---

## Workstream Ownership

| Workstream | Owns |
|------------|------|
| WS1 — observability | `src/loop/loop-events.ts` plus the emit calls in the state handlers |
| WS2 — fixtures | `src/tests/loop/esc-test-helpers.ts`, `console-capture.ts`, `loop-events-helper.ts` |
| WS3 — suites | every `*.test.ts` under `src/tests/loop/states/` |

WS3 depends on both: a suite asserts the events WS1 emits and builds its env from WS2's factories.

---

## Key Files Reference

| File | Role |
|------|------|
| `src/loop/state-machine.ts` | State machine runner — instrument for state_transition |
| `src/loop/states/*.ts` | 8 state handlers — instrument for specific events |
| `src/loop/triologue.ts` | Message management — instrument for compact/misorder |
| `src/engine/chat-provider.ts` | LLM facade — the mock target for `retryChat()` / `forkChat()` |
| `src/tests/loop/esc-test-helpers.ts` | TurnVars / ChatData / response / tool-call factories + a wired `MachineEnv` |
| `src/tests/test-utils/mock-context.ts` | AgentContext mocks — used by every suite |
| `src/tests/test-utils/TESTING_STANDARDS.md` | Testing conventions |