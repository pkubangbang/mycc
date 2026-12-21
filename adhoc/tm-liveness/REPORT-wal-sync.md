# Round 6 P1 — WAL + idempotent replay (WalCore.tla)

Proves: is `append-only log + parent replay` a correct parent/child state sync, and does
losing/reordering a wake cost latency only?

Run: TLC 2 (2026.12.16), Java 21, `-cleanup`, 64 cfgs, 0 timeout.
`WalSync.tla` in this directory is a separate, larger module owned concurrently; this report and
`WalCore.tla` are self-contained (`Names={a,b}`, `MaxLen=3`, `MaxStep=5`).

Constants: `CHANNEL ∈ {wal, ipc, ipc-log}`, `LOSS ∈ {none, drop}`, `SEQ ∈ {on, off}`,
`DEATH_MODE ∈ {replay-visible, status-only}`, `TRIGGER ∈ {poll-and-wake, wake-only}`,
`FILE_ID ∈ {dedicated, shared}`, `READERS ∈ {single, dual}`.

## Assertion table

Default cell = `CHANNEL=wal, LOSS=drop, SEQ=on, DEATH_MODE=replay-visible,
TRIGGER=poll-and-wake, FILE_ID=dedicated, READERS=single`.

| claim | wal (default) | refuting config | refuted states |
|---|---|---|---|
| `ReplayIsMonotone` | **HOLDS** 34445/12967 | `CHANNEL=ipc, SEQ=off` | 1299/738 |
| `LedgerIsPrefixOfLog` | **HOLDS** 34445/12967 | `CHANNEL=ipc, SEQ=off` | 21/21 |
| `WakeLossBoundedLatency` | **HOLDS** 34445/12967 | `FILE_ID=shared` | 318/206 |
| `DeathIsObservable` | **HOLDS** 34445/12967 | `DEATH_MODE=status-only` | 1204/605 |
| `ReceiptSoundUnderAnyInterleaving` | **HOLDS** 34445/12967 | `CHANNEL=ipc, SEQ=off` | 857/528 |
| `RecordLossNeedsAReplay` | **HOLDS** 34445/12967 | `CHANNEL=ipc-log` | 2/2 |
| `WalNeedsItsOwnFile` | **HOLDS** 34445/12967 | `FILE_ID=shared` | 25/24 |
| `SingleReaderIsAPremise` | **HOLDS** 34445/12967 | `READERS=dual` | 286/188 |

Second refutation of `ReceiptSoundUnderAnyInterleaving`, and the interesting one: `FILE_ID=shared`
also refutes it (8560/3823) — a mailbox truncation can delete the terminal record the receipt
already reported. Full matrix in `wc-*.cfg` (64 files, one claim each).

`LOSS=drop` alone refutes NOTHING above: losing wakes and losing log records are different events,
and only the second one is dangerous (see `RecordLossNeedsAReplay`). `walpoll` (wake-only) also
passes all eight — an invariant cannot express "eventually", so the trigger question is answered by
W6's shape, not by a claim that HOLDS.

## The two old-design counterexamples

**Old design A — state on the wire, no seq** (`CHANNEL=ipc, SEQ=off`). Shortest falsification of
`LedgerIsPrefixOfLog` (2 steps; the log is empty, so the prefix cannot even be formed):
```
State 2: <Append("a","working")>   wire[a]={1}, len[a]=0
State 3: <DeliverIpc("a",1)>       led[a]="working", cur[a]=1  — but len[a]=0
→ LedgerIsPrefixOfLog violated: cur=1 > len=0
```
Without a seq the parent also cannot tell stale from fresh, so a later record can be overwritten
by an earlier one — `ReplayIsMonotone` refuted in 5 steps:
```
Append("a","working") ×2 → DeliverIpc("a",2) → DeliverIpc("a",1)   cur: 2 → 1
```
And the receipt asserts a completion the log never had — `ReceiptSoundUnderAnyInterleaving`
refuted in 4 steps:
```
Append("a","done") → DeliverIpc("a",1) → WaitEnd   asserted[a]="ended", log empty
```

**Old design B — state on the wire, seq present, parent never opens the log** (`CHANNEL=ipc-log`).
The durable truth is right there and the design does not read it, so a dropped record is permanent:
```
State 2: <Append("a","working")>   len[a]=1 (durable), wire[a]={1}
→ RecordLossNeedsAReplay violated at 2/2: cur[a]=0 < len[a]=1 while CHANNEL="ipc-log"
```
This is the W3 half that must not be over-claimed: losing a *wake* costs one tick; losing a *record*
on a reader that ignores the log costs the state forever.

**Third, and the one that decides the file layout** (`FILE_ID=shared`): the log is the mailbox file,
so `TruncateLog` (capReadmail, `mail.ts:355-365`) makes it non-append-only in 2 steps —
`Append("a","working") → TruncateLog("a")`, `WalNeedsItsOwnFile` refuted 25/24. Rename is the same
family: `clearUnread` (`team.ts:1114` → `mail.ts:101`) and `collectMails` (`mail.ts:251`).

## Conclusion

**The model supports WAL + idempotent replay, with four conditions**, and the conditions are what
the refuting configs above force:

1. **The WAL must be its own file.** Reusing `unread-*.jsonl` makes W2 false by construction
   (`WalNeedsItsOwnFile` 25/24, and `ReceiptSoundUnderAnyInterleaving` 8560/3823). Append-only is a
   property of the FILE, not of the data structure.
2. **The parent must replay on its own tick, not only on a wake.** `LOSS=drop` never refutes any
   claim, which proves the wake is not a state channel — and equally proves an invariant cannot
   show convergence. The trigger is a design requirement: a dropped wake leaves `cur < len` with
   nothing left to fire a Replay, so the wait's own poll is the only fallback. Periodically, or at
   each wait iteration — but not "only if woken".
3. **The parent must replay after observing a death**, before concluding. W4 holds only with
   `postDeath` (a Replay has run since the exit); without it the parent can conclude from a prefix
   that predates the final record. `DeathIsObservable` fails 1204/605 when the conclusion is built
   from status alone instead of the log's content (`DEATH_MODE=status-only`).
4. **One advancing reader per cursor.** `READERS=dual` refutes both `SingleReaderIsAPremise`
   (286/188) and, in the same run, the ledger's monotonicity: an abandoned wait draining an older
   prefix moves the visible state backwards. Either the cursor is per-reader-generation, or exactly
   one reader owns it.

A missing receipt entry is a **delay, not a lie**: `ReceiptSoundUnderAnyInterleaving` shows that a
receipt can only assert what the log contains, and `WakeLossBoundedLatency` shows the wake is absent
from every consequent. What is NOT merely delayed is a lost *record* on a reader that never opens
the log (2/2).

## Modelling boundary (declared)

- A record is one token `working | idle | done`; reason/delivery live in `WaitLedger.tla`. Torn
  tails are out of scope here (a torn record is simply not a record — `WalSync.tla` models that).
- The log's order is physical, so no seq is consulted under `wal`; that is why W1 holds there for
  every `LOSS`/`SEQ` setting rather than by vacuity.
- Not modelled: fsync, partial bytes, compaction, poll cadence as a clock, mailbox latency.

## Reproduce

```
java -XX:+UseParallelGC -cp D:/dev/mycc/.mycc/temp/tla/tla2tools.jar tlc2.TLC -cleanup `
     -config D:/dev/mycc/adhoc/tm-liveness/wc-wal-ledgerisprefixoflog.cfg `
     D:/dev/mycc/adhoc/tm-liveness/WalCore.tla
```
Copy the module to a writable directory first — TLC writes states next to the spec.
