# Bash Judging Plan: Intent Language and Mode Safety

## Overview

Improve the bash tool behavior to ensure no unintended changes are made in plan mode. The solution uses a structured intent language and a multi-step judging process implemented by `judgeBash()` in `src/context/grant/bash-judge.ts`.

## Intent Language Specification

```
VERB OBJECT [PARAM PARAM ...] TO PURPOSE
```

**Note:** Neither VERB nor OBJECT is wrapped in brackets. PARAMs are optional `key=value` pairs.

### VERB (Action Category)

| Verb | Meaning | Plan Mode | Examples |
|------|---------|-----------|----------|
| `READ` | Observe without changing | ✅ Allow | `cat`, `ls`, `grep`, `git status` |
| `FIND` | Search for or locate content | ✅ Allow | `find`, `grep`, `rg`, `locate` |
| `WRITE` | Create new content | ❌ Block | Create new file, write output |
| `EDIT` | Modify existing content | ❌ Block | Edit existing file |
| `DELETE` | Remove content | ❌ Block | `rm file`, `git clean` |
| `BUILD` | Compile/build artifacts | ❌ Block | `npm run build`, `make` |
| `TEST` | Run tests | ✅ Allow | `npm test`, `pytest` |
| `INSTALL` | Add dependencies | ❌ Block | `npm install`, `pip install` |
| `RUN` | Execute a command or process | ⚠️ Judge | Fallback for ambiguous cases |

`READ`, `FIND` and `TEST` form `READ_ONLY_VERBS`; `WRITE`, `EDIT`, `DELETE`, `BUILD` and `INSTALL` form `MUTATION_VERBS`. `RUN` belongs to neither — it is the LLM-judged fall-through. Both lists, the `VALID_VERBS` / `VALID_OBJECTS` constants, and the meanings in these two tables live in `src/context/grant/intent-parser.ts`; the system-prompt wording built from them is emitted by `buildIntentLanguageSection()` in `src/loop/prompts/intent-lang.ts`.

### OBJECT (Target Domain)

| Object | Meaning |
|--------|---------|
| `SOURCE` | Source code files (.ts, .js, .py, etc.) |
| `CONFIG` | Configuration files (.env, package.json, tsconfig.json) |
| `DEPENDENCY` | External packages (node_modules/, venv/) |
| `ARTIFACT` | Build outputs (dist/, build/, *.o) |
| `SYSTEM` | System operations (processes, network, environment) |
| `DATA` | Data files, databases, logs (*.json, *.db, *.log) |
| `TEMP` | Temporary/ephemeral files (/tmp/*, .cache/) |
| `USER` | User interaction and terminal sessions |

### PURPOSE (Required)

A brief explanation of why this action is needed. Forces explicit reasoning.

### Examples

```
READ SOURCE path=package.json TO check available scripts
READ CONFIG TO understand the codebase structure before planning
WRITE SOURCE path=src/utils.ts TO create utility functions
EDIT SOURCE path=src/index.ts TO add new feature implementation
DELETE ARTIFACT path=dist/ TO clean build outputs
BUILD ARTIFACT TO compile TypeScript to JavaScript
TEST SOURCE TO verify the implementation works correctly
INSTALL DEPENDENCY name=express TO add web framework
RUN SYSTEM command=ps aux TO check running processes
DELETE DATA path=build/ dangerous=i_know TO reclaim disk space before rebuild
DELETE TEMP batch=i_know TO clean build artifacts before rebuild
```

## Bash Judging Logic

```
┌─────────────────────────────────────────────────────────────┐
│                    BASH JUDGING FLOW                         │
└─────────────────────────────────────────────────────────────┘

Input: command, intent, mode, isChildProcess

┌─────────────────────────────────────────────────────────────┐
│ 1. DANGEROUS COMMAND CHECK (pattern matching)                │
│ - rm -rf /, sudo rm, mkfs, dd if=, git commit, etc.          │
│ - category 'system' → BLOCK, no escape hatch                 │
│ - category destructive/irreversible:                         │
│     · `dangerous=i_know` in the intent (grammar-validated    │
│       first) → ask the user [y/N]; skips steps 4-6           │
│     · no PARAM → BLOCK with a Socratic hint                  │
│ - child process + escape PARAM → BLOCK (no human to ask)     │
└─────────────────────────────────────────────────────────────┘
                           │
                           ▼ Not dangerous
┌─────────────────────────────────────────────────────────────┐
│ 2. MISSING INTENT                                            │
│ - no intent string → BLOCK with the format example           │
└─────────────────────────────────────────────────────────────┘
                           │
                           ▼
┌─────────────────────────────────────────────────────────────┐
│ 3. INTENT GRAMMAR CHECK                                      │
│ - Parse intent: VERB OBJECT [PARAM ...] TO PURPOSE           │
│ - Validate VERB / OBJECT are known, PURPOSE exists           │
│ → INVALID: BLOCK with an error + hint for the LLM to retry   │
└─────────────────────────────────────────────────────────────┘
                           │
                           ▼ Valid grammar
┌─────────────────────────────────────────────────────────────┐
│ 3.5 OUTPUT-SMELL GUARD                                       │
│ - `2>&1` / stdin-to-EOF matches → BLOCK with the hint        │
│   unless the intent declares `output_smell=i_know`           │
│ - a timeout guard, not a danger guard; applies to children   │
└─────────────────────────────────────────────────────────────┘
                           │
                           ▼
┌─────────────────────────────────────────────────────────────┐
│ 4. MODE + VERB CHECK (local decision)                        │
│ NORMAL mode: every verb allows, EXCEPT a batch DELETE        │
│   (DELETE + isBatchDelete):                                  │
│   - child → BLOCK (no LLM judge available)                   │
│   - `batch=i_know` → ask the user [y/N] directly             │
│   - otherwise → LLM analyses the deletion: allow / block /   │
│     uncertain → ask the user                                 │
│ PLAN mode:                                                   │
│   - VERB ∈ {READ, FIND, TEST}:                               │
│       · planModeHardBlock() hit → BLOCK                      │
│       · isComplexCommandShape() → escalate to step 5         │
│       · else → ALLOW                                         │
│   - VERB ∈ {WRITE, EDIT, DELETE, BUILD, INSTALL} → BLOCK     │
└─────────────────────────────────────────────────────────────┘
                           │
                           ▼ VERB = RUN, or a complex read-only shape
┌─────────────────────────────────────────────────────────────┐
│ 5. LLM JUDGING (parent process only)                         │
│ - isChildProcess → BLOCK (cannot use the LLM judge)          │
│ - Ask the LLM whether the command mutates state              │
│ → read-only: ALLOW, mutating: BLOCK, cannot tell → step 6    │
└─────────────────────────────────────────────────────────────┘
                           │
                           ▼ uncertain / LLM error / ESC
┌─────────────────────────────────────────────────────────────┐
│ 6. USER PROMPT (parent process only)                         │
│ - core.question() with `onEsc: 'n'`                          │
│ → answered y/yes: ALLOW, anything else (or ESC): BLOCK       │
└─────────────────────────────────────────────────────────────┘
```

Plan mode fails closed: the declared verb is agent-authored, so it is never the only gate — an LLM error, an ESC, or an unanswered prompt all deny.

## Code Structure

```
src/context/grant/
├── index.ts                    # Barrel export
├── types.ts                    # Type interfaces (no enums)
├── intent-parser.ts            # Parse and validate intent
├── dangerous-commands.ts       # Step 1: Pattern-based blocking
├── bash-judge.ts              # Steps 2-5 orchestration
└── grant-evaluator.ts         # Main evaluator (integrates with Core)
```

## Implementation Details

### Types (`types.ts`)

```typescript
export interface ParsedIntent {
  verb: string;           // e.g., 'READ', 'WRITE', 'RUN'
  object: string;         // e.g., 'SOURCE', 'CONFIG'
  params: Record<string, string>;  // key=value pairs
  purpose: string;        // The TO clause
  raw: string;            // Original intent string
}

export interface IntentValidation {
  valid: boolean;
  error?: string;         // Human-readable error for LLM to fix
  hint?: string;           // Suggested correction
}

export interface BashJudgeResult {
  decision: 'allow' | 'block' | 'ask_user';
  reason?: string;
}

export interface DangerousCommand {
  pattern: RegExp;
  reason: string;
  category: 'destructive' | 'irreversible' | 'system';
}
```

### Intent Parser (`intent-parser.ts`)

- Parse intent using a rigid single-pass tokenizer: `VERB OBJECT [PARAM...] TO PURPOSE`
- Validate verb against known list: `['READ', 'FIND', 'WRITE', 'EDIT', 'DELETE', 'BUILD', 'TEST', 'INSTALL', 'RUN']`
- Validate object against known list: `['SOURCE', 'CONFIG', 'DEPENDENCY', 'ARTIFACT', 'SYSTEM', 'DATA', 'TEMP', 'USER']`
- Each PARAM is `key=value` (one `=`, no spaces). Repeated keys enumerate multiple values.
- Two reserved PARAMs alter routing: `dangerous=i_know` (escape hatch for destructive/irreversible) and `batch=i_know` (skip LLM safeguard for batch deletions)
- Return structured error with Socratic hint on failure

### Dangerous Commands (`dangerous-commands.ts`)

Pattern-based blocking for:
- `rm -rf /`, `sudo rm` - Destructive deletion
- `mkfs`, `dd if=` - Irreversible operations
- `git commit`, `git push --force` - System operations
- `npm publish`, `pip upload` - Publishing

### Bash Judge (`bash-judge.ts`)

Implements the judging sequence:
1. Dangerous command check (pattern matching), with the `dangerous=i_know` escape hatch for destructive/irreversible patterns
2. Missing-intent check
3. Intent grammar parse/validate
4. Output-smell guard (stderr merged into stdout / stdin fed to EOF), bypassable with `output_smell=i_know`
5. Mode + verb decision, including the batch-DELETE path (`batch=i_know` skips the LLM safeguard)
6. LLM analysis for the RUN verb and for complex read-only shapes (parent only, ESC-aware)
7. User prompt for uncertain cases (parent only, `onEsc: 'n'`)

**Step 4: LLM Judge**
- Uses structured chat from `src/engine/chat-provider.ts` for structured LLM responses
- Validates response matches exactly one of: READ, WRITE, UNCERTAIN
- On invalid response, retries with hint (max 2 retries)
- Wrapped in `escAware()` for ESC handling during LLM call
- If ESC pressed, returns `uncertain` to fall through to user prompt

### Grant Evaluator (`grant-evaluator.ts`)

Integrates with Core:
- For bash: delegates to `judgeBash()`
- For files: checks mode and worktree ownership

## Error Handling

### Intent Grammar Errors

When intent is invalid, return structured error:
```
Invalid intent format: Unknown verb: "LOOK"
Hint: Use one of: READ, WRITE, EDIT, DELETE, BUILD, TEST, INSTALL, RUN
Example: [READ] SOURCE TO check dependencies
```

### ESC Handling During User Prompt

- `core.question()` uses `agentIO.ask()` which is ESC-aware
- If user presses ESC, `ask()` returns empty string
- Empty response is treated as "no" (block the command)

### LLM Judge Failures

- If LLM call fails, be conservative: return `uncertain`
- Fall through to the user prompt

## Implementation Status

This plan has been fully implemented. All files exist in `src/context/grant/`:

| File | Status | Description |
|------|--------|-------------|
| `src/context/grant/types.ts` | ✅ Implemented | Type interfaces |
| `src/context/grant/intent-parser.ts` | ✅ Implemented | Parse and validate intent |
| `src/context/grant/dangerous-commands.ts` | ✅ Implemented | Pattern-based blocking |
| `src/context/grant/bash-judge.ts` | ✅ Implemented | `judgeBash()` — the judging sequence |
| `src/context/grant/grant-evaluator.ts` | ✅ Implemented | Main evaluator |
| `src/context/grant/index.ts` | ✅ Implemented | Barrel export |
| `src/engine/chat-provider.ts` | ✅ Implemented | Structured chat (replaces `ollama.ts`) |
| `src/tools/bash.ts` | ✅ Implemented | Uses requestGrant call |
| `src/context/parent-context.ts` | ✅ Implemented | requestGrant for bash |
| `src/context/child-context.ts` | ✅ Implemented | Pass intent in requestGrant IPC |
| `src/loop/prompts/intent-lang.ts` | ✅ Implemented | Intent language section via `buildIntentLanguageSection()` |

## Testing Strategy

1. **Intent Parsing Tests**
   - Valid intents with various formats
   - Invalid intents (unknown verb, missing purpose)
   - Edge cases (extra whitespace, lowercase)

2. **Dangerous Command Tests**
   - Each pattern in the list
   - Variations (flags, paths)

3. **Verb Classification Tests**
   - Read-only verbs (READ, FIND, TEST)
   - Mutation verbs (WRITE, EDIT, DELETE, BUILD, INSTALL)
   - RUN (LLM-judged fall-through)

4. **Mode Tests**
   - Plan mode blocks mutation verbs
   - Normal mode allows all verbs
   - Child process restrictions

5. **LLM Judge Tests**
   - Mocked LLM responses
   - Timeout/failure handling

6. **User Prompt Tests**
   - Accept/reject responses
   - ESC handling (empty response)

## Extensibility

- Add new verbs: Update `VALID_VERBS` in `intent-parser.ts`
- Add new objects: Update `VALID_OBJECTS` in `intent-parser.ts`
- Add dangerous patterns: Update `DANGEROUS_COMMANDS` array
- Add new grant types: Extend `GrantTool` type