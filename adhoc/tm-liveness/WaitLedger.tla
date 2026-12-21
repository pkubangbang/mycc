------------------------------ MODULE WaitLedger ------------------------------
(***************************************************************************)
(* The wait ledger of `tm_await`: what the parent REMEMBERS about the        *)
(* interval a wait covered, as opposed to what a roster row happens to look  *)
(* like when the wait ends.                                                 *)
(*                                                                          *)
(* TARGET (working tree, uncommitted): src/context/parent/team.ts           *)
(*   waitPhaseEnds / namedWaitTarget / waitRoster / waitRecording           *)
(*                                              (:75, :77, :84, :109)       *)
(*   beginWaitLedger(name?)   — clear, scope, roster snapshot, OPEN   (:734) *)
(*   endWaitInterval()        — CLOSE acceptance, keep entries        (:751) *)
(*   recordPhaseEndDuringWait — scope + roster + recording guards     (:764) *)
(*   forgetPhaseEndOnNewPhase — a new phase invalidates the entry     (:799) *)
(*   getWaitPhaseEnds()       — non-consuming read                    (:813) *)
(*   listTeammates() overlay of the recorded outcome               (:674-678) *)
(* and the projection in src/tools/tm_await.ts:67-94.                        *)
(*                                                                          *)
(* THE FIVE ACTIONS:                                                        *)
(*   Reset(s)                    beginWaitLedger: clear the ledger, narrow   *)
(*                               the scope, take the pre-wait snapshot, OPEN *)
(*                               the interval.                              *)
(*   EndInterval                 endWaitInterval: close acceptance. Entries  *)
(*                               stay readable (that is C7).                *)
(*   PhaseEndInInterval(n, r)    a phase ends while the interval is open:    *)
(*                               record the outcome AS OBSERVED.            *)
(*   PhaseEndOutsideInterval(n,r) a phase ends after the interval closed:    *)
(*                               the recorded interval must not grow (C6).  *)
(*   Read                        `getWaitPhaseEnds()` called TWICE with no   *)
(*                               step in between (C4), and readable after    *)
(*                               the close (C7).                            *)
(* `BeginPhase` exists because a phase end requires a running phase —      *)
(* without it the counterexample would not be the real circle               *)
(* `idle(completed) -> working -> idle(completed)` — and it is also where   *)
(* `forgetPhaseEndOnNewPhase` fires (C5).                                   *)
(*                                                                          *)
(* ABSTRACTION BOUNDARY (declared, not hidden)                              *)
(*   - NO TIME. "During the wait" is `inWait`, set by `Reset` and cleared    *)
(*     by `EndInterval`. Polling cadence, slice boundaries, `awaitTeammates` *)
(*     returning `all done` on the first tick, and the wait's own timeout    *)
(*     are OUT OF SCOPE: they are the primitive's boundary, not a property   *)
(*     of the ledger.                                                       *)
(*   - THE MAIL / IPC RACE IS NOT MODELLED, and that is deliberate: it is a  *)
(*     VISIBILITY ORDER between two channels (synchronous mailbox file vs    *)
(*     async IPC), and this module has no channels. The deferral at          *)
(*     parent/team.ts:940-948 is bounded at ONE tick (`mailWakeDeferred <=1`) *)
(*     and it does not change the ledger's semantics: it only lets the       *)
(*     `terminal_idle` IPC land before the wake is answered. Whatever the    *)
(*     deferral does, the receipt is still projected from whatever the       *)
(*     ledger HELD when the wait returned — which is what C1-C7 constrain.   *)
(*     `MailWakeBeforeRecorded` would need a second visible channel to be    *)
(*     falsifiable, and adding one would grow the state space for a property *)
(*     this module cannot state faithfully. See REPORT-wait-ledger.md §7.    *)
(*   - `waitRoster` (the roster snapshot taken at `beginWaitLedger`) is a    *)
(*     SCOPE input, modelled only as `InScope`; a teammate spawned after the *)
(*     wait began is out of scope by construction and is not given its own   *)
(*     variable. Declared, not hidden.                                      *)
(*   - The mail queue, the IPC order between `terminal_reason` /            *)
(*     `terminal_idle` and the status flip, delivery latency and retries are *)
(*     NOT modelled. A phase end is one atomic step that writes the row and, *)
(*     iff acceptance is open, the ledger.                                  *)
(*   - `delivery` is carried as the token "none" | "delivered"; the          *)
(*     "failed" case belongs to TeammateLiveness.tla.                       *)
(*                                                                          *)
(* THE FOUR CONSTANTS THAT MAKE THE CLAIMS REFUTABLE                        *)
(*   DETECT_MODE   = "ledger"      shipped projection                       *)
(*                   "state-diff"  the previous implementation (row diff)   *)
(*                   "row-terminal" the older one (any row with a reason)   *)
(*   READ_MODE     = "snapshot"    read, leave intact                       *)
(*                   "take"        the take* variant: read, then clear      *)
(*   INTERVAL_GUARD= "on"          `if (!this.waitRecording) return;`       *)
(*                   "off"         commit 3cb82aab, no such guard           *)
(*   CLOSE_MODE    = "keep"        `endWaitInterval` only stops acceptance   *)
(*                   "drain"       a close that also empties the ledger     *)
(*   FORGET_MODE   = "forget"      `forgetPhaseEndOnNewPhase` on `working`  *)
(*                   "keep"        the entry outlives its phase (C5)        *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Names, MaxEpoch, DETECT_MODE, READ_MODE, INTERVAL_GUARD, CLOSE_MODE, FORGET_MODE

\* `Names` is a cfg constant so the module is not tied to one roster. Two
\* names are enough (one actor, one bystander); a third adds states without
\* adding a shape.
ASSUME Names # {}
ASSUME MaxEpoch \in Nat /\ MaxEpoch >= 3
ASSUME DETECT_MODE \in {"ledger", "state-diff", "row-terminal"}
ASSUME READ_MODE \in {"snapshot", "take"}
ASSUME INTERVAL_GUARD \in {"on", "off"}
ASSUME CLOSE_MODE \in {"keep", "drain"}
ASSUME FORGET_MODE \in {"forget", "keep"}

(***************************************************************************)
(* A roster row. Three shapes are enough to state every claim:              *)
(*   Idle        no phase has ended (resting between phases)                *)
(*   Terminal(r) a phase ended with outcome r                               *)
(*   Working     a phase is running; `working` CLEARS reason and delivery   *)
(* The point is what a row CANNOT say: "a phase ran and ended the same way" *)
(* is indistinguishable from "nothing happened". That is the defect the     *)
(* ledger exists to fix.                                                    *)
(***************************************************************************)
Idle == [status |-> "idle", reason |-> "none", delivery |-> "none"]
Working == [status |-> "working", reason |-> "none", delivery |-> "none"]
TerminalRow(r) == [status |-> "idle", reason |-> r, delivery |-> "delivered"]

RowValues == {Idle, Working} \cup { TerminalRow(r) : r \in {"completed", "blocked"} }

\* The parent's record: which ending was observed, per name. "none" is the
\* ABSENCE of the fact — never to be confused with an observed outcome.
ReasonValues == {"none", "completed", "blocked"}
DeliveryValues == {"none", "delivered"}

VARIABLES
  store,     \* [name -> row]      the authoritative roster rows
  preWait,   \* [name -> row]      the snapshot a state-diff implementation compares against
  inWait,    \* BOOLEAN            the interval is OPEN (beginWaitLedger .. endWaitInterval)
  lReason,   \* [name -> reason]   the ledger: reason observed during the interval
  lDelivery, \* [name -> delivery] the ledger: delivery observed with it
  scope,     \* "all" | name       namedWaitTarget
  ends,      \* [name -> 0..1]     phase ends that occurred INSIDE the current interval
  epoch,     \* Nat (bounded)      counts every step
  read1,     \* SUBSET Names       first  getWaitPhaseEnds() projection
  read2,     \* SUBSET Names       second getWaitPhaseEnds() projection, no step in between
  closedAt,  \* 0..MaxEpoch        epoch of the last EndInterval (0 = none since Reset)
  readAt     \* 0..MaxEpoch        epoch of the last Read (0 = none since Reset)

vars == <<store, preWait, inWait, lReason, lDelivery, scope, ends, epoch, read1, read2,
          closedAt, readAt>>

NoneReason == [n \in Names |-> "none"]
NoneDelivery == [n \in Names |-> "none"]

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

(***************************************************************************)
(* Acceptance: does `recordPhaseEndDuringWait` ADMIT this event?            *)
(*   INTERVAL_GUARD = "on"   iff the interval is still open (:772).         *)
(*   INTERVAL_GUARD = "off"  always — 3cb82aab had no guard, so a phase      *)
(*                           ending after the wait returned was recorded    *)
(*                           and later overlaid onto a live row.            *)
(***************************************************************************)
Accepts == INTERVAL_GUARD = "off" \/ inWait

(***************************************************************************)
(* THE PROJECTION — the only thing tm_await reads.                          *)
(*                                                                          *)
(* `InScope` is `namedWaitTarget` (+ the roster snapshot at              *)
(* `beginWaitLedger`, modelled as a per-name predicate): a NAMED wait must  *)
(* not report a bystander (parent/team.ts:765/:769).                        *)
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

\* What a CONSUMING read returns on its second call: the ledger is gone, so
\* the ledger-based projection is empty. A state-diff projection never looked
\* at the ledger, so it is unaffected — worth knowing, and reported.
ReceiptAfterTake == ReceiptFrom(NoneReason)

(***************************************************************************)
(* Init: no wait has begun yet, and BOTH teammates already carry a terminal  *)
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
(***************************************************************************)
(* A new phase starts: `working` CLEARS the recorded outcome             *)
(* (parent/team.ts:371-377), including the LEDGER entry (:376) — without    *)
(* that, an entry outlives the phase it describes and the receipt reports  *)
(* a `completed` phase that is no longer current (C5).                     *)
(***************************************************************************)
BeginPhase(n) ==
  /\ epoch < MaxEpoch
  /\ store' = [store EXCEPT ![n] = Working]
  /\ lReason' = IF FORGET_MODE = "forget" THEN [lReason EXCEPT ![n] = "none"] ELSE lReason
  /\ lDelivery' = IF FORGET_MODE = "forget" THEN [lDelivery EXCEPT ![n] = "none"] ELSE lDelivery
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<preWait, inWait, scope, ends, read1, read2, closedAt, readAt>>

(***************************************************************************)
(* Reset — a wait BEGINS (parent/team.ts:734-739). The previous interval's  *)
(* ledger is dropped, the scope narrowed, the pre-wait snapshot taken, and  *)
(* acceptance OPENED. The ledger is empty not because a read consumed it but *)
(* because a DIFFERENT wait owns it now — that distinction is C4.          *)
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
  /\ UNCHANGED <<store, read1, read2>>

(***************************************************************************)
(* EndInterval — the wait has RETURNED and its receipt is built            *)
(* (parent/team.ts:751-753, called at tm_await.ts:93 AFTER the projection).  *)
(*                                                                          *)
(* `keep` only stops ACCEPTANCE; `drain` additionally empties the ledger,   *)
(* which is the tempting "clean up after yourself" mistake C7 forbids: the  *)
(* receipt has already been projected, but `listTeammates` still overlays   *)
(* the recorded outcome and a second read still has to work.                *)
(***************************************************************************)
EndInterval ==
  /\ epoch < MaxEpoch
  /\ inWait
  /\ inWait' = FALSE
  /\ lReason' = IF CLOSE_MODE = "drain" THEN NoneReason ELSE lReason
  /\ lDelivery' = IF CLOSE_MODE = "drain" THEN NoneDelivery ELSE lDelivery
  /\ epoch' = epoch + 1
  /\ closedAt' = epoch + 1
  /\ UNCHANGED <<store, preWait, scope, ends, read1, read2, readAt>>

(***************************************************************************)
(* A phase ENDS INSIDE the interval. One step, two effects, in the code's   *)
(* order (parent/team.ts:371/:399 record; the same handler writes the row): *)
(*   - the row becomes Terminal(r);                                         *)
(*   - the ledger keeps the outcome AS OBSERVED.                           *)
(* The row cannot remember this afterwards; the ledger can. That asymmetry  *)
(* is the whole subject of the module.                                     *)
(*                                                                          *)
(* `store[n].status = "working"` makes the trace the REAL circle: a phase   *)
(* must run before it can end, so the only way to re-end on the same        *)
(* outcome is `idle(completed) -> working -> idle(completed)`.              *)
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
  /\ UNCHANGED <<preWait, inWait, scope, read1, read2, closedAt, readAt>>
(***************************************************************************)
(* A phase ENDS OUTSIDE the interval — after `endWaitInterval`. It belongs   *)
(* to no wait, so the ledger must not grow (C6).                            *)
(*                                                                          *)
(* The guard here is the CODE's guard, not a wish: `recordPhaseEndDuringWait`*)
(* returns early on `!this.waitRecording` (parent/team.ts:772).            *)
(* INTERVAL_GUARD = "off" removes exactly that line, reproducing            *)
(* 3cb82aab — and then this action DOES record, which is what makes C6      *)
(* refutable.                                                               *)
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
  /\ UNCHANGED <<preWait, inWait, scope, ends, read1, read2, closedAt, readAt>>

(***************************************************************************)
(* READ — `getWaitPhaseEnds()` called TWICE with no step in between.        *)
(*                                                                          *)
(* The two calls are one step on purpose: "consecutive calls" is exactly the *)
(* property to test, so no other action may interleave. `take` clears the   *)
(* ledger as a side effect of the first call, which is what makes the second *)
(* differ. Readable after the close too (C7): closing is not consuming.     *)
(***************************************************************************)
Read ==
  /\ epoch < MaxEpoch
  /\ read1' = Receipt
  /\ read2' = IF READ_MODE = "take" THEN ReceiptAfterTake ELSE Receipt
  /\ lReason' = IF READ_MODE = "take" THEN NoneReason ELSE lReason
  /\ lDelivery' = IF READ_MODE = "take" THEN NoneDelivery ELSE lDelivery
  /\ epoch' = epoch + 1
  /\ readAt' = epoch + 1
  /\ UNCHANGED <<store, preWait, inWait, scope, ends, closedAt>>

Next ==
  \/ \E n \in Names : BeginPhase(n)
  \/ \E s \in {"all"} \cup Names : Reset(s)
  \/ EndInterval
  \/ \E n \in Names, r \in {"completed", "blocked"} : PhaseEndInInterval(n, r)
  \/ \E n \in Names, r \in {"completed", "blocked"} : PhaseEndOutsideInterval(n, r)
  \/ Read

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* CLAIM 1 — PhaseEndRecordedDuringWait                                    *)
(*   If a teammate ended a phase inside this wait's interval and inside its *)
(*   scope, the ledger holds its name AND the outcome observed then.        *)
(*                                                                          *)
(* About the RECORDING mechanism, so it does not depend on DETECT_MODE. It  *)
(* IS broken by READ_MODE = "take" (a consuming read empties the very fact  *)
(* the claim asserts — the honest coupling, reported rather than hidden),   *)
(* and by CLOSE_MODE = "drain".                                            *)
(***************************************************************************)
PhaseEndRecordedDuringWait ==
  \A n \in Names :
    (ends[n] = 1 /\ InScope(n) /\ store[n].status /= "working")
      => (lReason[n] /= "none" /\ lDelivery[n] /= "none")

(***************************************************************************)
(* CLAIM 2 — IdenticalOutcomeStillReported  (judgment P1)                   *)
(*   A teammate that ended a phase during the wait and whose row now looks   *)
(*   EXACTLY as it did before the wait must still appear in the receipt.     *)
(*                                                                          *)
(* The shape it names is `idle(completed) -> working -> idle(completed)`:    *)
(* the second completion restores the row, so any projection built on        *)
(* comparing rows cannot see it. `DETECT_MODE = "state-diff"` is that        *)
(* implementation and it is REFUTED here — that refutation is the evidence   *)
(* that the ledger is NECESSARY, not merely convenient.                    *)
(***************************************************************************)
IdenticalOutcomeStillReported ==
  \A n \in Names :
    (ends[n] = 1 /\ InScope(n) /\ store[n] = preWait[n] /\ store[n].status /= "working")
      => n \in Receipt

(***************************************************************************)
(* CLAIM 3 — BystanderExcluded                                             *)
(*   A teammate that already carried a terminal record BEFORE the wait and   *)
(*   ended nothing during it must not appear in the receipt.                *)
(*                                                                          *)
(* Broken by `DETECT_MODE = "row-terminal"` (report every row carrying a     *)
(* reason) from the INITIAL STATE, and by `state-diff`, where merely        *)
(* BEGINNING a phase changes the row and is read as completion.             *)
(***************************************************************************)
BystanderExcluded ==
  \A n \in Names :
    (ends[n] = 0 /\ InScope(n) /\ preWait[n].reason /= "none") => n \notin Receipt

(***************************************************************************)
(* CLAIM 4 — ReadDoesNotConsume                                            *)
(*   Two consecutive `getWaitPhaseEnds()` calls return the same projection.  *)
(*                                                                          *)
(* Broken by READ_MODE = "take" whenever the projection is derived from the  *)
(* ledger. It still HOLDS under `DETECT_MODE = "state-diff"` + "take",       *)
(* because that projection never touches the ledger — a consuming read only  *)
(* damages a consuming source, and saying so is part of the evidence.        *)
(***************************************************************************)
ReadDoesNotConsume ==
  read1 = read2

(***************************************************************************)
(* CLAIM 5 — LedgerEntryBelongsToTheInterval (out of the C1-C4 brief)        *)
(*   The receipt must not report a teammate whose phase ended in the         *)
(*   interval but which has since started ANOTHER phase: the ledger entry    *)
(*   describes a phase that is no longer current.                           *)
(*                                                                          *)
(* Broken by FORGET_MODE = "keep" — that was the state before              *)
(* `forgetPhaseEndOnNewPhase` (parent/team.ts:376/:799) existed, and TLC     *)
(* found the shape.                                                         *)
(***************************************************************************)
LedgerEntryBelongsToTheInterval ==
  \A n \in Names :
    (lReason[n] /= "none" /\ store[n].status = "working") => n \notin Receipt

(***************************************************************************)
(* CLAIM 6 — PhaseEndAfterCloseIsNotRecorded                               *)
(*   After the interval CLOSED, a phase that ends must not enter the ledger: *)
(*   it belongs to no wait. The receipt of the finished wait is final.      *)
(*                                                                          *)
(* Broken by INTERVAL_GUARD = "off", which is commit 3cb82aab: without       *)
(* `if (!this.waitRecording) return;` a late phase end is recorded and      *)
(* `listTeammates` then overlays an out-of-interval outcome onto a live row. *)
(***************************************************************************)
PhaseEndAfterCloseIsNotRecorded ==
  \A n \in Names :
    (~inWait /\ store[n].status /= "working" /\ ends[n] = 0) => lReason[n] = "none"

(***************************************************************************)
(* CLAIM 7 — ReadAfterCloseStillSeesRecorded                               *)
(*   Closing the interval stops ACCEPTANCE; it must not discard what was    *)
(*   already observed. A read after the close still reports the entry.      *)
(*                                                                          *)
(* Broken by CLOSE_MODE = "drain" — the tempting "clean up after yourself"  *)
(* close. It is also what a `take*` read does, which is why C4 and C7 fail  *)
(* together in practice.                                                    *)
(***************************************************************************)
ReadAfterCloseStillSeesRecorded ==
  \A n \in Names :
    (~inWait /\ ends[n] = 1 /\ InScope(n) /\ readAt > closedAt) => n \in read1

=============================================================================
