------------------------------ MODULE WaitLedger ------------------------------
(***************************************************************************)
(* The wait ledger of `tm_await`: what the parent REMEMBERS about the        *)
(* interval a wait covered, as opposed to what a roster row happens to look  *)
(* like when the wait ends.                                                 *)
(*                                                                          *)
(* TARGET: src/context/parent/team.ts and src/tools/tm_await.ts.            *)
(* History pinned by the mode constants below:                              *)
(*   3cb82aab  parent keeps the ledger; no `waitRecording` guard            *)
(*   975d6c68  interval opened/closed, mail wake deferred while WORKING,     *)
(*             timeout receipt drops the terminal projection                *)
(*   working tree  interval closed from `finally`, deferral keyed on the    *)
(*             OUTCOME in flight, timeout receipt MERGED with the terminal  *)
(*             projection                                                   *)
(*                                                                          *)
(* THE ACTIONS                                                              *)
(*   Reset(s)                     beginWaitLedger: clear, scope, snapshot,   *)
(*                                OPEN the interval.                        *)
(*   EndInterval                  endWaitInterval: close acceptance, keep    *)
(*                                entries (C7).                             *)
(*   ReturnWait                   the wait returns normally: project the     *)
(*                                ledger FIRST, then close (C8).            *)
(*   WaitAborts                   `waitInSlices` throws: no projection, but  *)
(*                                the interval must still close (C8).       *)
(*   PhaseEndInInterval(n, r)     a phase ends while open: record as seen.   *)
(*   PhaseEndOutsideInterval(n,r) a phase ends after the close: must not     *)
(*                                enter the ledger (C6).                    *)
(*   Deferral                     a mail wake is deferred because a terminal *)
(*                                outcome is in flight (C9).                *)
(*   Wake(r)                      build the `timeout` and `all done`         *)
(*                                receipts from ONE ledger snapshot (C10).   *)
(*   Read                         getWaitPhaseEnds() twice, no step between. *)
(*   BeginPhase(n)                `working` clears reason/delivery and the  *)
(*                                ledger entry (C5).                        *)
(*                                                                          *)
(* ABSTRACTION BOUNDARY (declared, not hidden)                              *)
(*   - NO TIME. "During the wait" is `inWait`. Polling cadence, slice       *)
(*     boundaries, first-tick `all done` and the wait's own timeout are out  *)
(*     of scope: they are the primitive's boundary, not the ledger's.        *)
(*   - NO CHANNELS. The mailbox file and the IPC socket are not modelled;    *)
(*     what IS modelled is the PREDICATE the deferral decision reads        *)
(*     (`Deferral`), not the transport that delivers it. That is why C9 can  *)
(*     be stated and refuted without a visibility-order variable — see §6    *)
(*     of REPORT-wait-ledger.md for why adding channels would not pay.       *)
(*   - A phase end is ONE atomic step that writes the row and, iff           *)
(*     acceptance is open, the ledger.                                       *)
(*                                                                          *)
(* THE EIGHT CONSTANTS THAT MAKE THE TEN CLAIMS REFUTABLE                   *)
(*   DETECT_MODE  "ledger" | "state-diff" | "row-terminal"                   *)
(*   READ_MODE    "snapshot" | "take"                                        *)
(*   INTERVAL_GUARD "on" | "off"           (off = 3cb82aab)                  *)
(*   CLOSE_MODE   "keep" | "drain"                                           *)
(*   FORGET_MODE  "forget" | "keep"                                          *)
(*   EXIT_MODE    "finally" | "success-only"   (success-only = 975d6c68)     *)
(*   DEFER_MODE   "outcome" | "working"        (working = 975d6c68)          *)
(*   RECEIPT_MODE "merged" | "exclusive"       (exclusive = 975d6c68)        *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Names, MaxEpoch,
          DETECT_MODE, READ_MODE, INTERVAL_GUARD, CLOSE_MODE, FORGET_MODE,
          EXIT_MODE, DEFER_MODE, RECEIPT_MODE

ASSUME Names # {}
ASSUME MaxEpoch \in Nat /\ MaxEpoch >= 3
ASSUME DETECT_MODE \in {"ledger", "state-diff", "row-terminal"}
ASSUME READ_MODE \in {"snapshot", "take"}
ASSUME INTERVAL_GUARD \in {"on", "off"}
ASSUME CLOSE_MODE \in {"keep", "drain"}
ASSUME FORGET_MODE \in {"forget", "keep"}
ASSUME EXIT_MODE \in {"finally", "success-only"}
ASSUME DEFER_MODE \in {"outcome", "working"}
ASSUME RECEIPT_MODE \in {"merged", "exclusive"}

(***************************************************************************)
(* A roster row. A row CANNOT say "a phase ran and ended the same way" —    *)
(* that is the defect the ledger exists to fix.                             *)
(***************************************************************************)
Idle == [status |-> "idle", reason |-> "none", delivery |-> "none"]
Working == [status |-> "working", reason |-> "none", delivery |-> "none"]
TerminalRow(r) == [status |-> "idle", reason |-> r, delivery |-> "delivered"]

RowValues == {Idle, Working} \cup { TerminalRow(r) : r \in {"completed", "blocked"} }

ReasonValues == {"none", "completed", "blocked"}
DeliveryValues == {"none", "delivered"}

VARIABLES
  store,     \* [name -> row]      the authoritative roster rows
  preWait,   \* [name -> row]      the snapshot a state-diff implementation compares against
  inWait,    \* BOOLEAN            the interval is OPEN (Rec: beginWaitLedger .. close)
  lReason,   \* [name -> reason]   the ledger: reason observed during the interval
  lDelivery, \* [name -> delivery] the ledger: delivery observed with it
  scope,     \* "all" | name       namedWaitTarget (+ waitRoster, as InScope)
  ends,      \* [name -> 0..1]     phase ends that occurred INSIDE the current interval
  epoch,     \* Nat (bounded)      counts every step
  read1,     \* SUBSET Names       first  getWaitPhaseEnds() projection
  read2,     \* SUBSET Names       second getWaitPhaseEnds() projection, no step in between
  closedAt,  \* 0..MaxEpoch        epoch of the last close (0 = none since Reset)
  readAt,    \* 0..MaxEpoch        epoch of the last Read (0 = none since Reset)
  aux        \* the wait's own outcome record (see AuxType below)

vars == <<store, preWait, inWait, lReason, lDelivery, scope, ends, epoch,
          read1, read2, closedAt, readAt, aux>>

NoneReason == [n \in Names |-> "none"]
NoneDelivery == [n \in Names |-> "none"]

(* A SET of records uses `:` (function-set constructor). With `|->` this      *)
(* would be ONE record value, and `aux \in AuxType` would then be false for    *)
(* every state — measured: exit 75 at the very first state, 1 state only.      *)
AuxType ==
  [ returned : BOOLEAN,     \* the wait has RETURNED (normally or by throw)
    deferred : BOOLEAN,     \* a mail wake was deferred
    dOutcome : BOOLEAN,     \* SNAPSHOT, at the deferral decision, of "an outcome really is in flight"
    tRec     : SUBSET Names,  \* terminal entries in the `timeout` receipt
    aRec     : SUBSET Names,  \* terminal entries in the `all done` receipt
    rRec     : SUBSET Names ] \* terminal projection built by the RETURNING wait itself

InitAux == [returned |-> FALSE, deferred |-> FALSE, dOutcome |-> FALSE,
            tRec |-> {}, aRec |-> {}, rRec |-> {}]

TypeOK ==
  /\ store \in [Names -> RowValues]
  /\ preWait \in [Names -> RowValues]
  /\ inWait \in BOOLEAN
  /\ lReason \in [Names -> ReasonValues]
  /\ lDelivery \in [Names -> DeliveryValues]
  /\ scope \in {"all"} \cup Names
  /\ ends \in [Names -> 0..1]
  /\ epoch \in 0..MaxEpoch
  /\ read1 \in SUBSET Names
  /\ read2 \in SUBSET Names
  /\ closedAt \in 0..MaxEpoch
  /\ readAt \in 0..MaxEpoch
  /\ aux \in AuxType      \* a set of records: NOT { AuxType }
  /\ aux.returned \in BOOLEAN
  /\ aux.deferred \in BOOLEAN
  /\ aux.dOutcome \in BOOLEAN
  /\ aux.tRec \in SUBSET Names
  /\ aux.aRec \in SUBSET Names
  /\ aux.rRec \in SUBSET Names

(***************************************************************************)
(* Acceptance: does `recordPhaseEndDuringWait` ADMIT this event?            *)
(*   INTERVAL_GUARD = "on"  iff the interval is still open (:772).          *)
(*   INTERVAL_GUARD = "off" always — 3cb82aab had no such guard.            *)
(***************************************************************************)
Accepts == INTERVAL_GUARD = "off" \/ inWait

(***************************************************************************)
(* THE PROJECTION — what `terminalReceipt` renders.                         *)
(* `InScope` is `namedWaitTarget` + the roster snapshot at beginWaitLedger. *)
(***************************************************************************)
InScope(n) == scope = "all" \/ scope = n

ReceiptFrom(lr) ==
  CASE DETECT_MODE = "ledger" ->
         { n \in Names : InScope(n) /\ lr[n] /= "none" }
    [] DETECT_MODE = "state-diff" ->
         { n \in Names : InScope(n) /\ store[n] /= preWait[n] }
    [] OTHER ->
         { n \in Names : InScope(n) /\ store[n].reason /= "none" }

Receipt == ReceiptFrom(lReason)

ReceiptAfterTake == ReceiptFrom(NoneReason)

(***************************************************************************)
(* Init: no wait has begun, and BOTH teammates already carry a terminal      *)
(* record from before it. That pre-existing record is what the naive        *)
(* projections mistake for participation.                                   *)
(***************************************************************************)
Init ==
  /\ store = [n \in Names |-> TerminalRow("completed")]
  /\ preWait = [n \in Names |-> TerminalRow("completed")]
  /\ inWait = FALSE
  /\ lReason = NoneReason
  /\ lDelivery = NoneDelivery
  /\ scope = "all"
  /\ ends = [n \in Names |-> 0]
  /\ epoch = 0
  /\ read1 = {}
  /\ read2 = {}
  /\ closedAt = 0
  /\ readAt = 0
  /\ aux = InitAux

(***************************************************************************)
(* A new phase starts: `working` CLEARS the recorded outcome and the ledger  *)
(* entry for that name (C5).                                                *)
(***************************************************************************)
BeginPhase(n) ==
  /\ epoch < MaxEpoch
  /\ store' = [store EXCEPT ![n] = Working]
  /\ lReason' = IF FORGET_MODE = "forget" THEN [lReason EXCEPT ![n] = "none"] ELSE lReason
  /\ lDelivery' = IF FORGET_MODE = "forget" THEN [lDelivery EXCEPT ![n] = "none"] ELSE lDelivery
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<preWait, inWait, scope, ends, read1, read2, closedAt, readAt, aux>>

(***************************************************************************)
(* Reset — a wait BEGINS. Clear the ledger, narrow the scope, snapshot the   *)
(* roster, OPEN acceptance, and forget the previous wait's outcome record.   *)
(***************************************************************************)
Reset(s) ==
  /\ epoch < MaxEpoch
  /\ s \in {"all"} \cup Names
  /\ inWait' = TRUE
  /\ scope' = s
  /\ lReason' = NoneReason
  /\ lDelivery' = NoneDelivery
  /\ ends' = [n \in Names |-> 0]
  /\ preWait' = store
  /\ epoch' = epoch + 1
  /\ closedAt' = 0
  /\ readAt' = 0
  /\ aux' = InitAux
  /\ UNCHANGED <<store, read1, read2>>

(***************************************************************************)
(* Close — the shared closing step. `keep` only stops ACCEPTANCE; `drain`    *)
(* also empties the ledger, the tempting "clean up after yourself" mistake   *)
(* C7 forbids.                                                              *)
(***************************************************************************)
CloseLedger ==
  /\ inWait' = FALSE
  /\ lReason' = IF CLOSE_MODE = "drain" THEN NoneReason ELSE lReason
  /\ lDelivery' = IF CLOSE_MODE = "drain" THEN NoneDelivery ELSE lDelivery
  /\ closedAt' = epoch + 1

EndInterval ==
  /\ epoch < MaxEpoch
  /\ inWait
  /\ CloseLedger
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<store, preWait, scope, ends, read1, read2, readAt, aux>>

(***************************************************************************)
(* ReturnWait — the NORMAL exit: project the ledger, THEN close             *)
(* (tm_await.ts:95-101). The order matters: a `drain` close before the      *)
(* projection would empty the very receipt being built.                     *)
(***************************************************************************)
ReturnWait ==
  /\ epoch < MaxEpoch
  /\ inWait
  /\ CloseLedger
  /\ epoch' = epoch + 1
  /\ aux' = [aux EXCEPT !.returned = TRUE, !.rRec = Receipt]
  /\ UNCHANGED <<store, preWait, scope, ends, read1, read2, readAt>>
(***************************************************************************)
(* `ReturnWait` must NOT write `read1`: C4 (ReadDoesNotConsume) compares the  *)
(* two reads of `getWaitPhaseEnds()` and knows nothing about a returning wait. *)
(* Measured before this fix: the default cfg refuted C4 at depth 5 purely      *)
(* because `ReturnWait` wrote `read1` while leaving `read2` stale. The         *)
(* returned projection lives in `aux.rRec` instead.                           *)
(***************************************************************************)

(***************************************************************************)
(* WaitAborts — `waitInSlices` THROWS (tm_await.ts:104-112). No projection, *)
(* but the interval must still close, or every later phase end is recorded   *)
(* into a wait that already returned.                                       *)
(*                                                                          *)
(*   EXIT_MODE = "finally"       the `finally` closes it        (C8 HOLDS)   *)
(*   EXIT_MODE = "success-only"  975d6c68: nothing closes it   (C8 REFUTED)  *)
(*                                                                          *)
(* This is the only exit path whose successor depends on EXIT_MODE, because it  *)
(* is the only exit path the old code did not handle. It is TWO actions rather *)
(* than `IF EXIT_MODE = ... THEN CloseLedger ELSE UNCHANGED ...`: TLC treats   *)
(* an `IF` in conjunct position as a single boolean conjunct, so the THEN      *)
(* branch never assigns and the successor comes back with `inWait = null`      *)
(* (measured: exit 75, "Successor state is not completely specified").        *)
(***************************************************************************)
WaitAbortsFinally ==
  /\ EXIT_MODE = "finally"
  /\ epoch < MaxEpoch
  /\ inWait
  /\ CloseLedger
  /\ epoch' = epoch + 1
  /\ aux' = [aux EXCEPT !.returned = TRUE]
  /\ UNCHANGED <<store, preWait, scope, ends, read1, read2, readAt>>

WaitAbortsOpen ==
  /\ EXIT_MODE = "success-only"
  /\ epoch < MaxEpoch
  /\ inWait
  /\ epoch' = epoch + 1
  /\ aux' = [aux EXCEPT !.returned = TRUE]
  /\ UNCHANGED <<store, preWait, inWait, lReason, lDelivery, scope, ends,
                 read1, read2, closedAt, readAt>>

(***************************************************************************)
(* A phase ENDS INSIDE the interval: the row becomes Terminal(r) and the     *)
(* ledger keeps the outcome AS OBSERVED.                                    *)
(***************************************************************************)
PhaseEndInInterval(n, r) ==
  /\ epoch < MaxEpoch
  /\ inWait
  /\ r \in {"completed", "blocked"}
  /\ store[n].status = "working"
  /\ ends[n] = 0
  /\ store' = [store EXCEPT ![n] = TerminalRow(r)]
  /\ ends' = [ends EXCEPT ![n] = 1]
  /\ lReason' = IF (InScope(n) /\ Accepts) THEN [lReason EXCEPT ![n] = r] ELSE lReason
  /\ lDelivery' = IF (InScope(n) /\ Accepts) THEN [lDelivery EXCEPT ![n] = "delivered"] ELSE lDelivery
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<preWait, inWait, scope, read1, read2, closedAt, readAt, aux>>

(***************************************************************************)
(* A phase ENDS OUTSIDE the interval: it belongs to no wait, so the ledger   *)
(* must not grow (C6). The guard IS the code's guard (:772);                *)
(* INTERVAL_GUARD = "off" deletes exactly that line (3cb82aab).             *)
(***************************************************************************)
PhaseEndOutsideInterval(n, r) ==
  /\ epoch < MaxEpoch
  /\ ~inWait
  /\ r \in {"completed", "blocked"}
  /\ store[n].status = "working"
  /\ store' = [store EXCEPT ![n] = TerminalRow(r)]
  /\ lReason' = IF (InScope(n) /\ Accepts) THEN [lReason EXCEPT ![n] = r] ELSE lReason
  /\ lDelivery' = IF (InScope(n) /\ Accepts) THEN [lDelivery EXCEPT ![n] = "delivered"] ELSE lDelivery
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<preWait, inWait, scope, ends, read1, read2, closedAt, readAt, aux>>

(***************************************************************************)
(* Deferral — a mail wake arrives and the wait defers ONE tick.             *)
(*                                                                          *)
(* The decision reads a PREDICATE, not a transport. Which predicate is the  *)
(* whole of C9:                                                             *)
(*   DEFER_MODE = "outcome"  `rows.some(t => t.status === 'idle' &&         *)
(*                            !waitPhaseEnds.has(t.name))` — an outcome is   *)
(*                            recorded in the row but not yet in the ledger. *)
(*   DEFER_MODE = "working"  `rows.some(t => t.status === 'working' &&       *)
(*                            waitRecording)` — 975d6c68, which is true for *)
(*                            ANY working teammate, mail-related or not.     *)
(*                                                                          *)
(* The deferral is bounded at one tick (`mailWakeDeferred <= 1`) and does     *)
(* not touch the ledger, so it cannot change any other claim here.           *)
(*                                                                           *)
(* `dOutcome` snapshots "an outcome was in flight" AT THE MOMENT OF THE       *)
(* DECISION. C9 is stated over this snapshot, not over the final state,       *)
(* because the deferral is a DECISION: a later `BeginPhase` legitimately      *)
(* clears the row, so judging it by the final state makes C9 refutable for a  *)
(* reason unrelated to the defect (measured: the end-state form was refuted   *)
(* in `outcome` mode as well, i.e. the claim would have been vacuous).        *)
(***************************************************************************)
Deferral ==
  /\ epoch < MaxEpoch
  /\ inWait
  /\ aux.deferred = FALSE
  /\ ( DEFER_MODE = "outcome"
         => \E n \in Names : store[n].status = "idle" /\ lReason[n] = "none"
     )
  /\ ( DEFER_MODE = "working"
         => \E n \in Names : store[n].status = "working"
     )
  /\ aux' = [aux EXCEPT
               !.deferred = TRUE,
               !.dOutcome = \E n \in Names : store[n].status = "idle" /\ lReason[n] = "none"]
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<store, preWait, inWait, lReason, lDelivery, scope, ends,
                 read1, read2, closedAt, readAt>>

(***************************************************************************)
(* Wake — build the two receipts from ONE ledger snapshot.                  *)
(*   aRec  the `all done` receipt  = the terminal projection                *)
(*   tRec  the `timeout`  receipt  = terminal projection IF merged,         *)
(*                                   {} (status/ETA only) IF exclusive      *)
(* The pair is computed in ONE step on purpose: C10 compares them, so they  *)
(* must describe the same snapshot.                                        *)
(***************************************************************************)
Wake ==
  /\ epoch < MaxEpoch
  /\ ~inWait
  /\ aux'
      = [aux EXCEPT
          !.aRec = Receipt,
          !.tRec = IF RECEIPT_MODE = "merged" THEN Receipt ELSE {}]
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<store, preWait, inWait, lReason, lDelivery, scope, ends,
                 read1, read2, closedAt, readAt>>

(***************************************************************************)
(* READ — `getWaitPhaseEnds()` called TWICE with no step in between.        *)
(* `take` clears the ledger as a side effect of the first call.             *)
(***************************************************************************)
Read ==
  /\ epoch < MaxEpoch
  /\ read1' = Receipt
  /\ read2' = IF READ_MODE = "take" THEN ReceiptAfterTake ELSE Receipt
  /\ lReason' = IF READ_MODE = "take" THEN NoneReason ELSE lReason
  /\ lDelivery' = IF READ_MODE = "take" THEN NoneDelivery ELSE lDelivery
  /\ epoch' = epoch + 1
  /\ readAt' = epoch + 1
  /\ UNCHANGED <<store, preWait, inWait, scope, ends, closedAt, aux>>

Next ==
  \/ \E n \in Names : BeginPhase(n)
  \/ \E s \in {"all"} \cup Names : Reset(s)
  \/ EndInterval
  \/ ReturnWait
  \/ WaitAbortsFinally
  \/ WaitAbortsOpen
  \/ \E n \in Names, r \in {"completed", "blocked"} : PhaseEndInInterval(n, r)
  \/ \E n \in Names, r \in {"completed", "blocked"} : PhaseEndOutsideInterval(n, r)
  \/ Deferral
  \/ Wake
  \/ Read

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* C1 — PhaseEndRecordedDuringWait                                         *)
(*   A teammate that ended a phase inside the interval, in scope, and whose  *)
(*   outcome was NOT superseded by a later phase is in the ledger with the   *)
(*   reason/delivery observed then.                                        *)
(*   Refuted by: READ_MODE = "take", CLOSE_MODE = "drain".                 *)
(*                                                                          *)
(* The `store[n].status /= "working"` qualifier is not a weakening: a new   *)
(* phase legitimately invalidates the entry (C5), so "ended during the      *)
(* interval" alone would make THIS claim contradict C5.                     *)
(***************************************************************************)
PhaseEndRecordedDuringWait ==
  \A n \in Names :
    (ends[n] = 1 /\ InScope(n) /\ store[n].status /= "working")
      => (lReason[n] /= "none" /\ lDelivery[n] /= "none")

(***************************************************************************)
(* C2 — IdenticalOutcomeStillReported (judgment P1)                         *)
(*   `idle(completed) -> working -> idle(completed)`: the row is restored    *)
(*   field for field, so any row-comparing projection is blind to it.       *)
(*   Refuted by: DETECT_MODE = "state-diff".                                *)
(***************************************************************************)
IdenticalOutcomeStillReported ==
  \A n \in Names :
    (ends[n] = 1 /\ InScope(n) /\ store[n] = preWait[n] /\ store[n].status /= "working")
      => n \in Receipt

(***************************************************************************)
(* C3 — BystanderExcluded                                                  *)
(*   A teammate that carried a terminal record BEFORE the wait and ended     *)
(*   nothing during it must not appear.                                     *)
(*   Refuted by: row-terminal (from the initial state), state-diff.          *)
(***************************************************************************)
BystanderExcluded ==
  \A n \in Names :
    (ends[n] = 0 /\ InScope(n) /\ preWait[n].reason /= "none") => n \notin Receipt

(***************************************************************************)
(* C4 — ReadDoesNotConsume                                                 *)
(*   Two consecutive getWaitPhaseEnds() calls agree.                        *)
(*   Refuted by: READ_MODE = "take".                                        *)
(***************************************************************************)
ReadDoesNotConsume ==
  read1 = read2

(***************************************************************************)
(* C5 — LedgerEntryBelongsToTheInterval                                    *)
(*   The receipt must not report a teammate that has since started ANOTHER   *)
(*   phase: the entry describes a phase that is no longer current.          *)
(*   Refuted by: FORGET_MODE = "keep" (the pre-fix state).                   *)
(***************************************************************************)
LedgerEntryBelongsToTheInterval ==
  \A n \in Names :
    (lReason[n] /= "none" /\ store[n].status = "working") => n \notin Receipt

(***************************************************************************)
(* C6 — PhaseEndAfterCloseIsNotRecorded                                     *)
(*   After the interval closed, a phase that ends must not enter the ledger. *)
(*   Refuted by: INTERVAL_GUARD = "off" (3cb82aab).                          *)
(***************************************************************************)
PhaseEndAfterCloseIsNotRecorded ==
  \A n \in Names :
    (~inWait /\ store[n].status /= "working" /\ ends[n] = 0) => lReason[n] = "none"

(***************************************************************************)
(* C7 — ReadAfterCloseStillSeesRecorded                                    *)
(*   Closing stops ACCEPTANCE; it must not discard what was observed. A read *)
(*   taken after the close still reports the entry.                        *)
(*   Refuted by: CLOSE_MODE = "drain".                                      *)
(***************************************************************************)
ReadAfterCloseStillSeesRecorded ==
  \A n \in Names :
    (~inWait /\ ends[n] = 1 /\ InScope(n) /\ readAt > closedAt) => n \in read1

(***************************************************************************)
(* C8 — IntervalClosedOnEveryExit  (judgment P2-2)                          *)
(*   Whenever the wait has RETURNED — normally or by a throw — the interval  *)
(*   is closed. An interval left open by an exception records every later    *)
(*   phase end into a wait that already returned.                          *)
(*                                                                          *)
(*   Refuted by: EXIT_MODE = "success-only" (975d6c68).                     *)
(***************************************************************************)
IntervalClosedOnEveryExit ==
  aux.returned => ~inWait

(***************************************************************************)
(* C9 — DeferralOnlyWhenOutcomeInFlight  (judgment P2-3)                    *)
(*   A mail-wake deferral happens only when some teammate's outcome is       *)
(*   already visible in its ROW but not yet in the LEDGER — i.e. a terminal  *)
(*   report really is on its way.                                          *)
(*                                                                          *)
(*   Refuted by: DEFER_MODE = "working" (975d6c68), where ANY working        *)
(*   teammate triggers the deferral and an unrelated mail costs a tick.     *)
(*                                                                          *)
(*   KNOWN RESIDUAL, stated rather than hidden: the `outcome` predicate is   *)
(*   `status='idle' /\ no-entry`, which is ALSO true of a teammate that was  *)
(*   idle before the wait began and ended nothing during it. So the shipped  *)
(*   predicate still over-defers in that one shape (one tick, no ledger       *)
(*   effect). C9 certifies the predicate the code now uses; it does NOT      *)
(*   certify "no spurious deferral ever", which would need the pre-wait     *)
(*   status per teammate and is out of this module's scope.                 *)
(***************************************************************************)
DeferralOnlyWhenOutcomeInFlight ==
  aux.deferred => aux.dOutcome

(***************************************************************************)
(* C10 — ReceiptIsMonotoneOverWakeKind  (judgment P2-1)                     *)
(*   For ONE ledger snapshot, the terminal entries carried by the `timeout`  *)
(*   receipt are a SUPERSET of those carried by `all done`. A timeout and     *)
(*   "what already ended" are independent facts: teammate A can finish while  *)
(*   B keeps working, and if A's report never reached the mailbox there is    *)
(*   no mail wake at all — the wait runs to timeout holding A's outcome.     *)
(*   Reporting only status and ETA there tells the lead A is `idle` and      *)
(*   leaves it unable to say whether A completed, blocked or gave up.        *)
(*                                                                          *)
(*   Refuted by: RECEIPT_MODE = "exclusive" (975d6c68).                      *)
(***************************************************************************)
ReceiptIsMonotoneOverWakeKind ==
  aux.aRec \subseteq aux.tRec

=============================================================================
