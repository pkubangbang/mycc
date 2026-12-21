# Round 6 P1 — D0 / D1 / D2 comparison (TerminalWindow.tla)

Question: can a `tm_await` receipt MISS a phase that ended inside the interval it watched,
and which of the three designs removes that possibility?

Run: TLC 2 (2026.12.16), Java 21, `-cleanup`, 64 cfgs, 0 timeout, 0 specification warnings.
Constants: `Names={a,b}`, `MaxStep=4`, `DESIGN`, `MAIL_MODE ∈ {ok,lost}`, `OTHER_MAIL ∈ {none,pending}`.

## Claim table

| claim | meaning | D0 | D1 | D2 |
|---|---|---|---|---|
| `EveryReturnIsComplete` | every phase that ended inside the interval appears in the receipt | REFUTED 6/6 (`ok`,`none`) | REFUTED 6/6, 7/7, 15/12 | **HOLDS** 9/7, 13/7, 13/11, 17/11 |
| `NoEmptyReceiptWhenSomethingEnded` | a returned receipt is never empty when something ended | REFUTED 6/6, 7/7 | REFUTED 7/7 (`lost`,`pending`) | **HOLDS** all four |
| `ReceiptIsSound` | nothing in the receipt failed to end inside the interval | HOLDS all | HOLDS all | HOLDS all |
| `DeferralCoversTheWindow` | a deferral is taken only while an outcome is really in the gap | REFUTED 11/9, 15/12, 19/13 | HOLDS (vacuous) | HOLDS (vacuous) |

`states generated / distinct`, for the HOLDS cells: D2 `MaxStep=4` gives 9/7 … 17/11 depending on the
`MAIL_MODE`×`OTHER_MAIL` combination; D1's N5 refutation is 7/7 at depth 4.

## Verdicts

**D0 (current).** Two independent defects.
- `terminalReportsInFlight` is filled by the `terminal_idle` HANDLER (`team.ts:471`), i.e. at the moment
  the outcome is being RECORDED. So the mark names outcomes that are already in the ledger, and the
  deferral fires exactly when the receipt would have been correct anyway. Shortest refutation of
  `EveryReturnIsComplete`: `WorkerEnd("a")` → `MailWake`, 2 states, 6/6.
- The deferral is therefore never on the real window: `DeferralCoversTheWindow` is refuted in all four
  `MAIL_MODE`×`OTHER_MAIL` combinations (11/9, 15/12, 19/13, 19/13).

**D1 (drop the deferral).** Sound but incomplete.
- With a DELIVERED terminal mail, a missing entry is only an information delay: the report is in the
  mailbox, and `ReceiptIsSound` HOLDS everywhere — the receipt never asserts anything false.
- With a LOST terminal mail (`sendTerminalMail` throws at `mail.ts:130`; the worker reports
  `delivered=false`, `teammate-worker.ts:165-172`) there is no mailbox copy, and `terminalReceipt`
  returns `''` for an empty projection (`tm_await.ts:227`) — so the "delivery UNRECORDED" verdict
  sentence is not emitted either. The receipt then reads `All teammates finished their work.` while a
  phase of unknown outcome is missing. That is a false assertion about completion, not a delay.
- Shortest N5 refutation (4 steps): `WorkerEnd("a")`[lost] → `WorkerEnd("b")` → `ProcessIpc("a")` →
  `AllDoneWake`, `receipt={}`, `a` ended.

**D2 (order-independent).** No defect found in 64 cfgs.
- `WorkerEnd` is ONE atomic step: the outcome record and the mail belong to the same synchronous write
  sequence, so `stored[a]` is already `"completed"` before `a`'s mail is attempted. The state
  "ended but the projection is empty" is constructively unreachable, not merely postponed.
- Both `EveryReturnIsComplete` and `NoEmptyReceiptWhenSomethingEnded` HOLD in every mode combination.

## Implementation constraints the model imposes

1. D2 must write the REASON first and the mail after. `delivery` is knowable only after the mail
   attempt, so one atomic write cannot fix both; what D2 can guarantee is
   `NoEmptyReceiptWhenSomethingEnded` (non-empty receipt, the teammate named, delivery reported as
   UNRECORDED). It cannot guarantee `NoSilentLossOnLostMail` — the model shows that claim HOLDS only
   because the modelled atomic step also writes `delivery`, which the real code cannot do.
2. The whole `terminalInFlight` / `mailWakeDeferred` deferral should be DELETED under D2: its predicate
   is proven never to cover the window, so it only costs a tick on unrelated mail.

## Modelling boundary (declared)

- `all done` is gated on `stored`, never on `ended`: the parent records the outcome and sets `idle` in
  the same `terminal_idle` handler (`team.ts:448-478`), so "finished but not recorded" is not a
  reachable roster shape. Modelling it would over-approximate in D1's favour.
- `OTHER_MAIL=pending` models a wake not caused by the terminal report (a teammate question, a peer
  message). It is what makes D1 refutable; with terminal mail as the only wake source D1 would look
  strictly better than it is.
- Not modelled: mailbox read latency, poll cadence, the wait's timeout, retries, process death.
- The empty-projection behaviour of `terminalReceipt` comes from reading `tm_await.ts:226-227`.

## Reproduce

```
java -XX:+UseParallelGC -cp D:/dev/mycc/.mycc/temp/tla/tla2tools.jar tlc2.TLC -cleanup `
     -config D:/dev/mycc/adhoc/tm-liveness/tw-d2-ok-none-everyreturniscomplete.cfg `
     D:/dev/mycc/adhoc/tm-liveness/TerminalWindow.tla
```

40 of the 64 cfgs are single-claim (`tw-<design>-<mail>-<other>-<claim>.cfg`); the rest pair a design
with each claim. Copy the module to a writable directory first: TLC writes states next to the spec.
