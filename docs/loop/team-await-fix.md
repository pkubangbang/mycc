# Event-driven teammate wait: the unified `awaitTeammates` primitive

- **Status**: implemented
- **Scope**: `src/loop/states/stop.ts`, `src/loop/states/await.ts`, `src/tools/tm_await.ts`, `src/context/parent/team.ts`
- **Direction**: dir-1 (agent-loop-state-machine)

## The problem the design eliminates

Two hangs on the lead's teammate-wait path:

### Reproduction 1 (deadline passed, WebUI snapshot)

A peer hung. The WebUI showed `isWaiting=false`, `isRunning=false`, an
"awaiting teammate(s)" banner and an amber scratchpad notice about the passed
deadline, and the loop did not self-resume — the operator had to toggle auto mode
to pump it.

The teammate stayed `working` past its declared ETA. A one-shot wait path that
read the final state only for `holding` then reported "all done", so STOP routed
to PROMPT and `waitForInput()` parked the loop. Toggling auto mode worked
because `enterAutoProvider` (serve-wiring) rejects the blocked `waitForInput()`
promise — it broke the PROMPT wait, not the teammate wait.

### Reproduction 2 (idle transition missed)

A teammate sent its idle IPC *before* the wait began (the IPC handler runs
between STOP's `presentResult()` and the wait call). A snapshot-then-subscribe
wait subscribed for the *start-working* transition that never came, so it slept
until its own timeout and then reported "all done" → PROMPT → park.

### Root cause

Both come from a one-shot architecture — snapshot → subscribe → resolve once →
route on a single return value:

1. It can miss transitions (snapshot-vs-event mismatch).
2. It can misreport "all done" while a teammate is still working.
3. It leaves no self-resume path: the lead parks at PROMPT.

## The fix: one poll-based primitive

`awaitTeammates(opts?)` on `TeamManager` (`src/context/parent/team.ts`) owns the
whole wait. It is called by STOP, by AWAIT, and by the `tm_await` tool — there is
no second wait path.

```ts
awaitTeammates(opts?: {
  name?: string;                    // wait for one teammate; omit = all
  timeoutMs?: number;               // max-wait safety valve, default 10 min
  reasons?: TeammateWaitReason[];   // which reasons break the wait, default all
}): Promise<TeammateWaitReason>
```

The typed reason (`src/types.ts`) is what callers route on:

| Reason | Meaning |
|---|---|
| `'all done'` | no teammate is `working` any more (idle/shutdown are the resting states) |
| `'failed'` | a teammate CRASHED without finishing — checked before `'all done'`, since both fire when nothing is working |
| `'holding'` | a teammate is blocked on a question for a human |
| `'mail'` | new mail in the lead's mailbox (teammate or peer) |
| `'steering'` | the user queued a WebUI steering note (peeked, not drained) |
| `'esc'` | the user pressed ESC / 停止 |
| `'timeout'` | the max-wait valve fired while a teammate was still working |

Loop shape, every 1s tick (first tick immediate):

1. `isNeglectedMode()` → `'esc'`. This check comes FIRST and is not gated by
   `reasons`: the user interrupt is out-of-band and a caller cannot opt out of
   it.
2. any `holding` teammate → `'holding'`.
3. a `failed` teammate with nobody working → `'failed'`.
4. nobody working → `'all done'`.
5. `hasNewMails()` → `'mail'`; a queued steering note → `'steering'`.
6. elapsed ≥ `timeoutMs` → `'timeout'`.

Status arrives on the event loop from the teammate worker's `status` IPC
(`handleChildMessage` writes both `statuses` and the memory store), so the next
tick sees it; there is no subscriber plumbing. The 1s poll is what makes the
teammate's event stream — status transitions, 30s `[PROGRESS]` heartbeat mail,
`reportStuckTurn()` watchdog mail, the circuit-breaker `network failures` mail —
drive the loop instead of a single snapshot.

## STOP's consumption (`src/loop/states/stop.ts`)

STOP first runs chapter naming and `presentResult()`, then shows
`awaiting teammate(s) — use ESC to interrupt` when a teammate is working. The
wait itself is MODE-AWARE:

- **AUTO mode** — STOP SKIPS the wait and returns PROMPT. PROMPT's auto gate
  (`if (getAuto()) return AWAIT`) hands off to AWAIT, which owns the unbounded
  teammate-event wait. STOP therefore never re-enters COLLECT on a teammate
  event, so a still-working teammate's periodic heartbeat mail cannot build a
  STOP→COLLECT→LLM→STOP cycle that never reaches PROMPT.
- **INTERACTIVE mode** — a bounded wait:

  ```ts
  const reason = await ctx.team.awaitTeammates({
    reasons: ['all done', 'failed', 'holding', 'mail', 'steering', 'esc', 'timeout'],
    timeoutMs: 60_000
  });
  ```

  `'esc'` must stay in the list: the primitive reports it through
  `accepts('esc') && isNeglectedMode()`, so omitting it silently disables the
  interrupt and the lead waits out the full 60s.

Routing:

| Reason | Next state |
|---|---|
| `'mail'`, `'steering'` | COLLECT — the lead must act |
| `'holding'` | PROMPT — the lead cannot answer a teammate's question; the answer surfaces are the terminal Stage-B card and the WebUI dock, which live at PROMPT. New mail, a queued steering note, or a `failed` teammate wins the tie → COLLECT once, because the primitive reports `'holding'` before those, and COLLECT consumes them so nothing sits unread behind the prompt |
| `'failed'` | PROMPT — a crash ends the turn exactly like `'all done'`; the status is sticky until `tm_remove`/`dismissTeam`, so COLLECT here would re-enter STOP forever |
| `'timeout'` | PROMPT + a `warn` brief naming the team and pointing at `tm_await` / `tm_remove`. The timeout IS the end of the wait — returning COLLECT re-ran the whole cycle and reproduced the "prompt never reached" bug |
| `'esc'`, `'all done'` | PROMPT (ESC also clears neglected mode first) |

Every exit path calls `markTurnBoundary()`; the `finally` block flushes any
message held back for chapter naming exactly once.

## AWAIT's consumption (`src/loop/states/await.ts`)

AWAIT loops while `autoState.getAuto()`, calling

```ts
await ctx.team.awaitTeammates({
  reasons: ['holding', 'mail', 'steering', 'esc', 'timeout'],
  timeoutMs: 60_000
});
```

`'all done'` and `'timeout'` are not exits: an idle teammate is not a new event,
and the next event may be peer mail or a teammate waking up. `'timeout'` just
increments a tick counter (verbose only — the loop is unbounded, so a brief per
tick would add a bubble a minute) and re-checks auto mode. `'esc'` calls
`exitAutoMode('await')`; `'holding'`/`'mail'`/`'steering'` go to COLLECT.
`holding` routes to COLLECT here, unlike in STOP, because in auto mode a
teammate question is settled at IPC intake with its `onEsc` default — it is never
a bare queue entry waiting on a human.

## `tm_await` (`src/tools/tm_await.ts`)

The LLM-callable tool is a thin wrapper over the same primitive. An explicit
`timeout` is a hard bound: exactly one `awaitTeammates({ name, timeoutMs })` call,
answer returned verbatim. With no explicit bound it follows the teammate's
declared `eta` deadline (`getTeammateEtaDeadline`) in slices of
`min(remaining, ETA_SLICE_MS)`, returning as soon as a reason other than
`'timeout'` arrives and extending the deadline if the teammate declares more.

## Tests

`src/tests/loop/states/stop-team-event-poll.test.ts` pins STOP's routing table
against `awaitTeammates`: the reasons array and 60s bound it passes in
interactive mode, the letter box printed before the wait, mail/steering →
COLLECT, `holding` → PROMPT (and `holding` + pending mail → COLLECT once),
`all done` → PROMPT, `esc` → PROMPT with neglected mode cleared, `timeout` →
PROMPT with a SYSTEM report, auto mode skipping the wait entirely, and the turn
boundary firing on every exit. `src/tests/loop/states/stop-esc-and-steering.test.ts`
covers the neglection branches; `src/tests/tools/tm_await.test.ts` covers the
tool wrapper.

## Resources

- `src/context/parent/team.ts` — `awaitTeammates`, `handleChildMessage`, status map
- `src/types.ts` — `TeammateWaitReason`, `TeammateStatus`, `awaitTeammates` signature
- `src/loop/states/stop.ts` — mode-aware wait + routing
- `src/loop/states/await.ts` — unbounded event wait
- `src/tools/tm_await.ts` — tool wrapper + ETA slicing
- `src/context/teammate-worker.ts` — status IPC, heartbeat, watchdog, circuit breaker
- `src/loop/state-machine.ts` — `markTurnBoundary`, turn tiers
