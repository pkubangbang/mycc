# Plan Mode Hook Fix - Implementation Status

> **Status**: Implemented. `seq.isPlanMode()` is available in the hook condition system. See `src/hook/sequence.ts` (the `getMode` getter, `isPlanMode()`, and the `evaluate()` context injection), `src/hook/condition-validator.ts`, and `src/hook/evaluator.ts` (`EvalContext.isPlanMode`).

## Problem Statement

A post-edit lint/typecheck hook fires during plan mode (false positive) when the only reason no edit happened is that plan mode blocked it. Hook conditions had no way to ask whether the agent is in plan mode.

**Root Cause:**
- `Core` stores `modeState: 'plan' | 'normal'` but it was not exposed in the `CoreModule` interface
- `Sequence` (used by hook conditions) had no access to mode information
- A condition of the shape "an edit was attempted and no lint/typecheck has run" cannot distinguish a real edit from one plan mode refused

**Why It Happens:**
1. HOOK state evaluates conditions BEFORE tools execute
2. Tool calls like `edit_file` are present in the hook evaluation context
3. Even though tools are blocked by plan mode (via `requestGrant`), the hook sees the tool call and triggers
4. This causes unnecessary lint/typecheck injection during planning

## Solution (Shipped)

Added a `seq.isPlanMode()` predicate to the hook condition system so conditions can check if the agent is in plan mode.

### What Was Implemented

1. **`src/types.ts`** — `getMode(): 'plan' | 'normal'` on the `CoreModule` interface.

2. **`src/hook/sequence.ts`** — `Sequence` takes a `getMode` callable in its constructor (defaulting to `() => 'normal'`) and exposes `isPlanMode()` (`this.getMode() === 'plan'`). `evaluate()` / `evaluateWithCall()` put `isPlanMode: () => this.isPlanMode()` into the evaluation context.

3. **`src/hook/evaluator.ts`** — `EvalContext` declares `isPlanMode: () => boolean`; the expression preprocessor normalizes the `seq.` prefix away, so `seq.isPlanMode()` and a bare `isPlanMode()` both resolve to the same predicate.

4. **`src/hook/condition-validator.ts`** — `isPlanMode` is in the `ConditionContext` interface and in `FUNCTION_ONLY_NAMES`, so it is legal only as a call (`isPlanMode()`), never as a bare reference. Validation, the evaluation context and the no-op fallback (which reports `false`) all handle it.

5. **`src/hook/conditions.ts`** — Documents `isPlanMode()` in the condition function reference.

6. **`src/loop/agent-repl.ts`** — Passes the mode getter to the `Sequence` constructor.

7. **Skills** — `plan-quality` gates on `isPlanMode()` (fires only while planning) and `learn-from-past` gates on `!isPlanMode()` (never fires while planning).

## Implementation Plan

### Implementation Details

The original plan touched `src/hook/evaluator.ts` and `src/hook/sequence.ts`; the shipped code also updated `src/hook/condition-validator.ts`, which owns condition validation and the no-op fallback context. `FUNCTION_ONLY_NAMES` includes `'isPlanMode'`, so the validator accepts it as a call and rejects a bare reference.

### Skill Conditions

A skill keeps its own trigger narrow by ANDing `isPlanMode()` (or its negation) into its `condition:` frontmatter — `plan-quality` uses the positive form, `learn-from-past` the negated form.

## Testing Strategy

1. **Unit tests:** `Sequence.isPlanMode()` with different mode getters
2. **Integration test:** Test that the hook doesn't trigger in plan mode
3. **Manual test:** 
   - Enter plan mode with `plan_on`
   - Attempt to edit a file (should fail)
   - Verify no lint/typecheck injection happens

## Benefits

1. **Fixes false positive:** Hook won't trigger during planning
2. **Extensible:** Other hooks can now use `seq.isPlanMode()` if needed
3. **Minimal changes:** Only exposes what's needed, doesn't refactor the whole system
4. **Type-safe:** Mode getter is typed and validated

## Alternative Approaches Considered

### Alternative 1: Check Mode in Tool Handlers
Add mode check in `edit_file` and `write_file` handlers before they're added to sequence.
- **Rejected:** Too late in the pipeline - hooks check conditions before tools execute.

### Alternative 2: Add Mode to AugmentedToolCall
Add mode metadata to each tool call in the hook system.
- **Rejected:** Mode is session-level, not call-level. Would duplicate data unnecessarily.

### Alternative 3: Block Hooks for Plan Mode in HookExecutor
Short-circuit all hooks when in plan mode.
- **Rejected:** Some hooks might still be useful in plan mode (e.g., logging, validation). Let each hook decide via its condition.

## Conclusion

This solution provides a clean, minimal way to bridge the gap between the Core's mode state and the Sequence's hook condition evaluation. By adding `seq.isPlanMode()`, we enable hooks to make intelligent decisions about whether to trigger based on the agent's operational mode.