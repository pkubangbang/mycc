------------------------------ MODULE WaitLedger ------------------------------
(***************************************************************************)
(* The wait ledger of `tm_await`: what the parent REMEMBERS about the        *)
(* interval a wait covered, as opposed to what a roster row happens to look  *)
(* like when the wait ends.                                                 *)
(*                                                                          *)
(* TARGET (working tree, uncommitted): src/context/parent/team.ts           *)
(*   waitPhaseEnds / namedWaitTarget            (:75, :77)                  *)
(*   resetWaitLedger(name?)                     (:688-691)                  *)
(*   recordPhaseEndDuringWait(sender, r, d)     (:702-709, called :371,:399)*)
(*   getWaitPhaseEnds()  — non-consuming read    (:721-723)                  *)
(*   listTeammates() overlay of the recorded outcome (:674-678)             *)
(* and the projection in src/tools/tm_await.ts:67-90.                        *)
(*                                                                          *)
(* THE FOUR ACTIONS, and nothing else:                                       *)
(*   Reset(s)                  a wait begins: clear the ledger, narrow the  *)
(*                             scope to `s`, take the pre-wait snapshot.    *)
(*   PhaseEndInInterval(n, r)  a phase ends while `inWait` — the ledger      *)
(*                             keeps the outcome AS OBSERVED.               *)
(*   PhaseEndOutsideInterval(n, r) a phase ends while no wait is open — the  *)
(*                             row changes, the ledger must not.            *)
(*   Read                      `getWaitPhaseEnds()` called TWICE with no     *)
(*                             step in between.                             *)
(* `BeginPhase` exists only because a phase end requires a running phase:   *)
(* without it the counterexample would not be the real circle               *)
(* `idle(completed) -> working -> idle(completed)`.                         *)
(*                                                                          *)
(* ABSTRACTION BOUNDARY (declared, not hidden)                              *)
(*   - NO TIME. "During the wait" is not a clock reading: it is `inWait`,    *)
(*     set by `Reset` and cleared by the next `Reset`. Polling cadence,      *)
(*     slice boundaries, `awaitTeammates` returning `all done` on the first  *)
(*     tick, and the wait's own timeout are OUT OF SCOPE — they are the      *)
(*     primitive's boundary, not a property of the ledger.                  *)
(*   - The mail queue, the IPC order between `terminal_reason` /            *)
(*     `terminal_idle` and the status flip, delivery latency and retries are *)
(*     NOT modelled. A phase end is one atomic step that writes the row and, *)
(*     iff `inWait`, the ledger. That is exactly the granularity the four    *)
(*     claims need: they are about "the event fell inside or outside the     *)
(*     interval", not about transport.                                      *)
(*   - `status` is modelled only because the row comparison depends on it    *)
(*     (`working` clears reason/delivery, parent/team.ts:318-320) and        *)
(*     because the naive projection needs a way to be wrong.                *)
(*   - `delivery` is carried with the reason as the token                   *)
(*     "none" | "delivered"; the `failed` case belongs to TeammateLiveness.  *)
(*   - One teammate per claim shape is enough: `a` acts, `b` is the          *)
(*     bystander that must stay out of the receipt.                         *)
(*                                                                          *)
(* THE TWO CONSTANTS THAT MAKE THE CLAIMS REFUTABLE                         *)
(*   DETECT_MODE = "ledger"      the shipped projection: names come from the *)
(*                               ledger the parent filled.                  *)
(*                 "state-diff"  the PREVIOUS implementation: a teammate is  *)
(*                               reported iff its row differs from the       *)
(*                               pre-wait snapshot.                          *)
(*                 "row-terminal" the OLDER one: report every in-scope row   *)
(*                               that carries a terminal reason, regardless  *)
(*                               of the interval.                            *)
(*   READ_MODE  = "snapshot"     getWaitPhaseEnds(): read, leave intact.     *)
(*                "take"         the take* variant: read, then clear.        *)
(*                                                                          *)
(* A claim that no value of these constants could break would not be a claim *)
(* about the mechanism. Each is refuted below exactly where it should be.   *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Names, MaxEpoch, DETECT_MODE, READ_MODE

\* `Names` is a cfg constant so the module is not tied to one roster. Two
\* names are enough (one actor, one bystander); a third adds states without
\* adding a shape.
ASSUME Names # {}
ASSUME MaxEpoch \in Nat /\ MaxEpoch >= 3
ASSUME DETECT_MODE \in {"ledger", "state-diff", "row-terminal"}
ASSUME READ_MODE \in {"snapshot", "take"}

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
  inWait,    \* BOOLEAN            the wait interval is open (set by Reset)
  lReason,   \* [name -> reason]   the ledger: reason observed during the interval
  lDelivery, \* [name -> delivery] the ledger: delivery observed with it
  scope,     \* "all" | name       namedWaitTarget
  ends,      \* [name -> 0..1]     phase ends recorded during the CURRENT interval
  epoch,     \* Nat (bounded)      counts every step
  read1,     \* SUBSET Names       first  getWaitPhaseEnds() projection
  read2      \* SUBSET Names       second getWaitPhaseEnds() projection, no step in between

vars == <<store, preWait, inWait, lReason, lDelivery, scope, ends, epoch, read1, read2>>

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

(***************************************************************************)
(* THE PROJECTION — the only thing tm_await reads.                          *)
(*                                                                          *)
(* `InScope` is `namedWaitTarget`: a NAMED wait must not report a bystander *)
(* (parent/team.ts:707).                                                    *)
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
(* Init: a wait has NOT started yet, and BOTH teammates already carry a      *)
(* terminal record from before it. That pre-existing record is what the      *)
(* naive projections mistake for participation.                             *)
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

(***************************************************************************)
(* A new phase starts. The parent CLEARS the recorded outcome, because the   *)
(* reason describes ONE phase (parent/team.ts:318-320).                     *)
(***************************************************************************)
BeginPhase(n) ==
  /\ epoch < MaxEpoch
  /\ store' = [store EXCEPT ![n] = Working]
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<preWait, inWait, lReason, lDelivery, scope, ends, read1, read2>>

(***************************************************************************)
(* Reset — a wait BEGINS (parent/team.ts:688-691). The previous interval's   *)
(* ledger is dropped, the scope is narrowed, and the pre-wait snapshot is    *)
(* taken. The ledger is empty not because a read consumed it, but because a  *)
(* DIFFERENT wait owns it now — that distinction is CLAIM 4.               *)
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
  /\ UNCHANGED <<store, read1, read2>>

(***************************************************************************)
(* A phase ENDS INSIDE the interval. One step, two effects, in the code's    *)
(* order (parent/team.ts:371/:399 record; the same handler writes the row):  *)
(*   - the row becomes Terminal(r);                                          *)
(*   - the ledger keeps the outcome AS OBSERVED.                            *)
(* The row cannot remember this afterwards; the ledger can. That asymmetry   *)
(* is the whole subject of the module.                                      *)
(*                                                                          *)
(* `store[n].status = "working"` makes the trace the REAL circle: a phase    *)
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
  /\ lReason' = IF InScope(n) THEN [lReason EXCEPT ![n] = r] ELSE lReason
  /\ lDelivery' = IF InScope(n) THEN [lDelivery EXCEPT ![n] = "delivered"] ELSE lDelivery
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<preWait, inWait, scope, read1, read2>>

(***************************************************************************)
(* A phase ENDS OUTSIDE the interval: it is not this wait's business, so the *)
(* ledger must not change. (The code path is the same handler; what keeps it *)
(* out of the ledger is that no wait is open — parent/team.ts records        *)
(* unconditionally and `resetWaitLedger` is what scopes it, so the model     *)
(* states the REQUIREMENT rather than the code's current lack of a guard.    *)
(* See the report: this is a modelling decision, declared.)                 *)
(***************************************************************************)
PhaseEndOutsideInterval(n, r) ==
  /\ epoch < MaxEpoch
  /\ ~inWait
  /\ r \in {"completed", "blocked"}
  /\ store[n].status = "working"
  /\ store' = [store EXCEPT ![n] = TerminalRow(r)]
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<preWait, inWait, lReason, lDelivery, scope, ends, read1, read2>>

(***************************************************************************)
(* READ — `getWaitPhaseEnds()` called TWICE with no step in between.        *)
(*                                                                          *)
(* The two calls are one step on purpose: "consecutive calls" is exactly the *)
(* property to test, so no other action may interleave. `take` clears the    *)
(* ledger as a side effect of the first call, which is what makes the second *)
(* differ.                                                                  *)
(***************************************************************************)
Read ==
  /\ epoch < MaxEpoch
  /\ inWait
  /\ read1' = Receipt
  /\ read2' = IF READ_MODE = "take" THEN ReceiptAfterTake ELSE Receipt
  /\ lReason' = IF READ_MODE = "take" THEN NoneReason ELSE lReason
  /\ lDelivery' = IF READ_MODE = "take" THEN NoneDelivery ELSE lDelivery
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<store, preWait, inWait, scope, ends>>

Next ==
  \/ \E n \in Names : BeginPhase(n)
  \/ \E s \in {"all"} \cup Names : Reset(s)
  \/ \E n \in Names, r \in {"completed", "blocked"} : PhaseEndInInterval(n, r)
  \/ \E n \in Names, r \in {"completed", "blocked"} : PhaseEndOutsideInterval(n, r)
  \/ Read

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* CLAIM 1 — PhaseEndRecordedDuringWait                                    *)
(*   If a teammate ended a phase inside this wait's interval and inside its *)
(*   scope, the ledger holds its name AND the outcome observed then.        *)
(*                                                                          *)
(* This is about the RECORDING mechanism, so it does not depend on          *)
(* DETECT_MODE: the ledger is filled in all three modes. It IS broken by    *)
(* READ_MODE = "take", because a consuming read empties the very fact the   *)
(* claim asserts — the honest coupling, reported rather than hidden.        *)
(***************************************************************************)
PhaseEndRecordedDuringWait ==
  \A n \in Names :
    (ends[n] = 1 /\ InScope(n)) => (lReason[n] /= "none" /\ lDelivery[n] /= "none")

(***************************************************************************)
(* CLAIM 2 — IdenticalOutcomeStillReported  (judgment P1)                   *)
(*   A teammate that ended a phase during the wait and whose row now looks   *)
(*   EXACTLY as it did before the wait must still appear in the receipt.     *)
(*                                                                          *)
(* The shape it names is `idle(completed) -> working -> idle(completed)`:    *)
(* the second completion restores the row, so any projection built on        *)
(* comparing rows cannot see it. `DETECT_MODE = "state-diff"` is that         *)
(* implementation and it is REFUTED here — that refutation is the evidence   *)
(* that the ledger is NECESSARY, not merely convenient.                     *)
(***************************************************************************)
IdenticalOutcomeStillReported ==
  \A n \in Names :
    (ends[n] = 1 /\ InScope(n) /\ store[n] = preWait[n]) => n \in Receipt

(***************************************************************************)
(* CLAIM 3 — BystanderExcluded                                             *)
(*   A teammate that already carried a terminal record BEFORE the wait and   *)
(*   ended nothing during it must not appear in the receipt.                *)
(*                                                                          *)
(* Broken by `DETECT_MODE = "row-terminal"` (report every row carrying a     *)
(* reason) from the INITIAL STATE — the bystander is reported as if it had    *)
(* just finished. Broken a SECOND way by `state-diff`, where merely         *)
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
(* CLAIM 5 — LedgerEntryBelongsToTheInterval (probe, NOT in the brief).     *)
(*   The receipt must not report a teammate whose phase ended in the         *)
(*   interval but which has since started ANOTHER phase: the wait observed   *)
(*   an ending, and the row is now `working`. The ledger keeps the entry     *)
(*   (it is reset only by the next wait), so the receipt names a teammate    *)
(*   that is working again.                                                  *)
(*                                                                          *)
(* This is the ONE place where the ledger's own strength is its weakness:    *)
(* "entries survive until the next reset" is what makes the read             *)
(* non-consuming (CLAIM 4), and the same property is what lets a stale entry *)
(* describe a phase that is no longer current.                              *)
(*                                                                          *)
(* REFUTED here on purpose — the refutation is the deliverable. It is NOT a  *)
(* defect in tm_await's usual case (the wait ends as soon as nobody is        *)
(* working), which is why it is reported as an out-of-brief finding and not  *)
(* folded into the four claims.                                              *)
(***************************************************************************)
LedgerEntryBelongsToTheInterval ==
  \A n \in Names :
    (lReason[n] /= "none" /\ store[n].status = "working") => n \notin Receipt

=============================================================================
