---
updated_at: 2026-05-03
changelog:
  - "2026-05-03: Updated database references - now uses in-memory storage (memory-store.ts)"
  - "2026-05-03: Removed SQLite database references, updated implementation section"
---

# Teammate Status State Machine

## Overview

Teammates (child process agents) have a status state machine that tracks their current state. This document describes the states, transitions, and semantics.

## Status Values

| Status | Meaning | Can Accept New Work? | Active LLM? | `awaitTeammates` Returns? |
|--------|---------|---------------------|-------------|--------------------------|
| `working` | Actively processing (executing tools, thinking) | No | Yes | No (the wait keeps polling) |
| `holding` | Blocked waiting for external input (e.g., user answer) | No | No | Yes (immediate — `'holding'`) |
| `idle` | Waiting for new task (polling for mails/issues) | Yes | No | Yes, as `'all done'` once nobody is working |
| `shutdown` | Process has exited | No | No | Yes, as `'all done'` once nobody is working |
| `failed` | Crashed without finishing (sticky until dismissed) | No | No | Yes (immediate — `'failed'`, checked before `'all done'`) |

`awaitTeammates(opts?: { name?, timeoutMs?, reasons? })`
(`src/context/parent/team.ts`) is the single wait primitive; `timeoutMs`
defaults to 10 minutes and `reasons` restricts which of
`'all done' | 'failed' | 'holding' | 'mail' | 'steering' | 'esc' | 'timeout'`
break the wait (default: all of them). The last column therefore reads "does
this status make `awaitTeammates` return immediately". STOP's reason list is in
`src/loop/states/stop.ts` and AWAIT's in `src/loop/states/await.ts`; both are
described in `docs/loop/team-await-fix.md`.

## State Diagram

```
                    ┌──────────────┐
                    │   spawned    │
                    └──────┬───────┘
                           │ spawn complete
                           ▼
                    ┌──────────────┐
         ┌──────────│   working    │◄──────────┐
         │          └──────────────┘           │
         │                    │                │
         │                    │ ask question   │ get answer
         │                    ▼                │
         │              ┌──────────────┐       │
         │              │   holding    │───────┘
         │              └──────────────┘
         │                    
         │ no tool calls     
         ▼                    
   ┌──────────────┐           
   │    idle      │◄──────┐   
   └──────────────┘       │   
         │    find work   │   
         └────────────────┘   
         │                    
         │ shutdown / SIGTERM
         ▼                    
   ┌──────────────┐
   │   shutdown   │
   └──────────────┘

  any state ── dies without finishing ──▶ failed (sticky until tm_remove)
```

## Transitions

### Spawn → Working
When a teammate is spawned, it immediately enters `working` status and processes its initial prompt.

### Working → Holding
When a teammate asks a question via `core.question()`, it transitions to `holding` status. This signals:
- The teammate is blocked and cannot proceed
- `awaitTeammates` should return immediately (the lead can continue)
- The teammate should NOT be assigned new work

### Holding → Working
When the answer is received, the teammate transitions back to `working` status and continues processing.

### Working → Idle
When a teammate finishes its turn (no more tool calls), it enters the `idle` state:
- Checks for new mail
- Polls for auto-claimable issues
- Waits for new work

### Idle → Working
When a teammate finds new work (new mail or auto-claimed issue), it transitions back to `working`.

### Any → Shutdown
When the teammate process exits (gracefully or via signal), status becomes `shutdown`.

### Working → Failed
When the teammate dies without finishing (spawn/exit failure, a watchdog kill), the parent sets `failed`. The status is sticky until `tm_remove` / `dismissTeam`, so a crashed teammate is never reported as `'all done'`.

## Semantics

### Working
- The teammate is actively using LLM or executing tools
- Should NOT receive new tasks
- `awaitTeammates` keeps polling until the status changes or the mail/steering/ESC events fire

### Holding
- The teammate is blocked on external input (user answer, lead response)
- Should NOT receive new tasks
- `awaitTeammates` returns `'holding'` immediately - lead can proceed
- No polling for issues (the teammate has unfinished work)

### Idle
- The teammate has no current task
- CAN receive new work via mail or auto-claim issues
- With nobody `working`, `awaitTeammates` returns `'all done'` - lead can proceed
- Polling loop checks for new work every 5 seconds

### Shutdown
- The teammate process has exited
- No further activity possible
- Counted as `'all done'` by `awaitTeammates`

### Failed
- The teammate crashed without finishing
- `awaitTeammates` returns `'failed'` (checked ahead of `'all done'`)
- Sticky until `tm_remove` / `dismissTeam`, so a new teammate of the same name cannot be spawned before that

## Implementation

### Type Definition (`src/types.ts`)
```typescript
export type TeammateStatus = 'working' | 'idle' | 'holding' | 'shutdown' | 'failed';
```

### Status Updates (`src/context/parent/team.ts`)

`handleChildMessage` records a `status` notification on the event loop:
```typescript
if (msg.type === 'status') {
  const status = msg.status as TeammateStatus;
  this.statuses.set(sender, status);
  MemoryStore.updateTeammateStatus(sender, status);
  return;   // awaitTeammates sees it on its next 1s tick — no subscriber plumbing
}
```

The parent also sets `working` on spawn (`createTeammate`) and `failed` when a
teammate dies without finishing.

### Question Handling (`src/context/child/core.ts`)

When asking a question:
```typescript
async question(query: string, asker: string, options?: { onEsc?: string; onEnter?: string }): Promise<AskResult> {
  sendStatus('holding');  // Transition to holding
  try {
    return await ipc.sendRequest<AskResult>('question', { query, asker, options }, 0);
  } finally {
    sendStatus('working');  // Resume working
  }
}
```

The parent settles the question at IPC intake: in auto mode it answers with the
caller's `onEsc` default (the question is invalidated, never queued), otherwise
it queues for a human answer surface.

### `awaitTeammates` Logic (`src/context/parent/team.ts`)
```typescript
async awaitTeammates(opts?: {
  name?: string;
  timeoutMs?: number;                  // default 10 minutes
  reasons?: TeammateWaitReason[];      // default: all reasons
}): Promise<TeammateWaitReason> {
  // Every 1s tick (first tick immediate), in this order:
  //   1. accepts('esc') && isNeglectedMode()  → 'esc'  (never gated by `reasons`)
  //   2. any teammate 'holding'               → 'holding'
  //   3. any 'failed' && nobody 'working'     → 'failed'
  //   4. nobody 'working'                     → 'all done'
  //   5. hasNewMails()                        → 'mail'
  //   6. a queued steering note               → 'steering'
  //   7. elapsed >= timeoutMs                 → 'timeout'
  // opts.name narrows the status checks to one teammate (the tm_await tool).
}
```

The same primitive serves STOP (bounded interactive wait, full reason set, 60s),
AWAIT (unbounded event wait, excludes 'all done'/'timeout') and `tm_await`
(optional single-teammate name, ETA-derived deadline slices).

## Storage

The status is stored in-memory via `memory-store.ts`:

```typescript
// src/context/memory-store.ts
const teammates: Map<string, Teammate> = new Map();

export function updateTeammateStatus(name: string, status: TeammateStatus): boolean {
  const teammate = teammates.get(name);
  if (!teammate) return false;
  teammate.status = status;
  return true;
}
```

**Note**: Teammate data is session-scoped and lost when the process exits. No database persistence.