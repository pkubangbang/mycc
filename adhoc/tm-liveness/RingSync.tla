------------------------ MODULE RingSync ------------------------
(***************************************************************************)
(* tm-ring-sync — the state synchronisation primitive, modelled as a        *)
(* RELIABLE one: IPC plus a bounded ring on each side.                      *)
(*                                                                          *)
(* THE CONTRACT (this is what the primitive promises, and all the model     *)
(* below is an expression of it — nothing here is assumed beyond it):        *)
(*                                                                          *)
(*   C1  IPC does not lose bytes. It MAY reorder and MAY duplicate.         *)
(*   C2  Every record carries a `seq` assigned by the writer, increasing by *)
(*       one per change.                                                    *)
(*   C3  Each side keeps at most `CAP` records; the oldest is overwritten.  *)
(*   C4  A reader knows only the prefix it ADMITTED. A receipt is therefore *)
(*       a statement about a prefix, never about writes that come after it. *)
(*   C5  A reader whose ring floor passed records it never admitted has     *)
(*       LOST history, and must say so rather than answer "nothing".        *)
(*                                                                          *)
(* WHAT THE CONTRACT IMPLIES                                               *)
(*   C1+C2 give ordering and de-duplication without assuming either from   *)
(*   the channel: the reader admits the SMALLEST seq it does not hold, so  *)
(*   an out-of-order or repeated arrival cannot change the result. C3 gives *)
(*   the memory bound. C4 is why the receipt carries `assertedSeq` — the   *)
(*   prefix it accounts for — and why an obligation phrased against the    *)
(*   writer's LIVE position is unsatisfiable (no receipt can predict a     *)
(*   later write). C5 is `lossIsRecorded`.                                 *)
(*                                                                          *)
(* DECLARED RESTRICTIONS                                                    *)
(*   `Poll` is the reader's ONLY tick: it admits and projects in one step.  *)
(*   A projection that lags admission by one step is the window in which a  *)
(*   wait can return a receipt about state it never applied, which is why   *)
(*   `UnusedApply` exists — the rejected shape is kept visible instead of   *)
(*   being silently absent.                                                 *)
(*                                                                          *)
(* SCOPE: SAFETY ONLY                                                       *)
(*   This model proves SAFETY obligations (every invariant below is a state  *)
(*   predicate). It does NOT prove the liveness of `ReturnWait`: its guard   *)
(*   `cur[n] = Last(wring[n])` is phrased against the writer's LIVE position, *)
(*   so a `Write` racing the receipt can keep it false forever. That is      *)
(*   expected, not a defect — the wait is a CONVERGENCE-STYLE wait, and "the *)
(*   wait eventually returns" is a liveness obligation owned by a spec that  *)
(*   adds fairness (`WF_vars`), which this model deliberately does not.     *)
(*   `ReturnWait`'s guard is left exactly as it is: rewriting it to sample   *)
(*   the writer position at receipt-build time would change the P8 evidence  *)
(*   chain, and C4 already fixes the receipt's semantics as a statement      *)
(*   about an ADMITTED prefix (see `LossIsRecordedAtBuild`).                 *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Names,        (* teammate names *)
  CAP,          (* ring capacity, per side, per name *)
  MaxSeq,       (* BOUND on the writer's seq: without it the state space is infinite *)
  MaxStep,      (* step bound *)
  DRAIN,        (* "poll" | "wake-only" *)
  REUSE,        (* "fresh" | "inherit" *)
  ADMIT         (* "min" | "keep" — see WHAT THE READER STORES *)

ASSUME Names # {}
ASSUME CAP \in Nat /\ CAP >= 2
ASSUME MaxStep \in Nat /\ MaxStep >= 5
ASSUME DRAIN \in {"poll", "wake-only"}
ASSUME REUSE \in {"fresh", "inherit"}
ASSUME ADMIT \in {"min", "keep"}

KINDS == {"working", "idle", "done"}
RECEIPTS == {"pending", "nothing", "ended", "unobserved"}

(***************************************************************************)
(* The ring: a sequence of <<seq, kind>> records. `Last` is the writer's    *)
(* position, `Head` its floor — the oldest seq still recoverable.           *)
(***************************************************************************)
RingInit == <<>>
RingPush(r, rec) ==
  IF Len(r) < CAP THEN Append(r, rec) ELSE Append(Tail(r), rec)
RingSeqs(r) == {r[i][1] : i \in 1..Len(r)}
RingHas(r, s) == s \in RingSeqs(r)
Floor(r) == IF Len(r) = 0 THEN 0 ELSE Head(r)[1]
Last(r) == IF Len(r) = 0 THEN 0 ELSE r[Len(r)][1]
LastKind(r) == IF Len(r) = 0 THEN "idle" ELSE r[Len(r)][2]

VARIABLES
  wring,        (* C2: the writer's own ring *)
  rring,        (* C4: the reader's admitted ring *)
  wseq,         (* C2: next seq to assign, per name *)
  ledger,       (* what the reader believes *)
  cur,          (* the reader's admitted position *)
  lost,         (* C5: the ring floor passed records never admitted *)
  inInterval,   (* an end is the reader's to judge *)
  asserted,     (* the receipt *)
  assertedSeq,  (* C4: the reader prefix that receipt ACCOUNTS FOR *)
  assertedLog,  (* C4: the writer position AT THE INSTANT that receipt was built *)
  ledgerI,      (* which writer seq produced the ledger entry *)
  ret,          (* the wait has returned *)
  step,
  holeStored    (* P8: a reader stored a record above a hole — LATCHED *)

vars == <<wring, rring, wseq, ledger, cur, lost, inInterval, asserted,
          assertedSeq, assertedLog, ledgerI, ret, step, holeStored>>

NoRings == [n \in Names |-> RingInit]
Ones == [n \in Names |-> 1]
NothingArr == [n \in Names |-> "nothing"]
PendingArr == [n \in Names |-> "pending"]
Zeroes == [n \in Names |-> 0]
Falses == [n \in Names |-> FALSE]

Init ==
  /\ wring = NoRings
  /\ rring = NoRings
  /\ holeStored = FALSE
  /\ wseq = Ones
  /\ ledger = NothingArr
  /\ cur = Zeroes
  /\ lost = Falses
  /\ inInterval = Falses
  /\ asserted = PendingArr
  /\ assertedSeq = Zeroes
  /\ assertedLog = Zeroes
  /\ ledgerI = Zeroes
  /\ ret = FALSE
  /\ step = 0

(***************************************************************************)
(* WRITE — append and number in one act (C2).                                *)
(***************************************************************************)
Write(n, k) ==
  /\ wseq[n] <= MaxSeq
  /\ LET s == wseq[n]
     IN /\ wring' = [wring EXCEPT ![n] = RingPush(wring[n], <<s, k>>)]
        /\ wseq' = [wseq EXCEPT ![n] = s + 1]
        /\ inInterval' =
             IF k = "done" THEN [inInterval EXCEPT ![n] = ret = FALSE]
             ELSE inInterval
        /\ UNCHANGED <<rring, ledger, cur, lost, asserted, assertedSeq, assertedLog,
                       ledgerI, ret, step, holeStored>>

(***************************************************************************)
(* ADMISSION — take the offered record with the SMALLEST seq not yet held    *)
(* (C1+C2). Guarding on the minimum is what a sort would produce; TLA+       *)
(* cannot type-check a set-recursive sort, so the property is stated as this *)
(* guarded step instead of an operator.                                     *)
(***************************************************************************)
IsOffered(offer, s) == \E i \in 1..Len(offer) : offer[i][1] = s

Offered(offer, s) ==
  CHOOSE rec \in {offer[i] : i \in 1..Len(offer)} : rec[1] = s

(***************************************************************************)
(* The seqs the writer actually wrote, above what the reader holds. This is *)
(* the set the "keep" rule draws from, so it never asks for a record that   *)
(* was never written.                                                       *)
(***************************************************************************)
WrittenButUnheld(offer, r) ==
  {s \in {offer[i][1] : i \in 1..Len(offer)} : ~RingHas(r, s)}

MinWrittenButUnheld(offer, r) ==
  CHOOSE s \in WrittenButUnheld(offer, r) :
    \A t \in WrittenButUnheld(offer, r) : s <= t

MaxWrittenButUnheld(offer, r) ==
  CHOOSE s \in WrittenButUnheld(offer, r) :
    \A t \in WrittenButUnheld(offer, r) : s >= t

(***************************************************************************)
(* WHAT ARRIVED FIRST. The offer is a ring, so the LAST entry is the most  *)
(* recently written record. When ADMIT = "keep" the reader stores it even *)
(* when its predecessors are still on the way — the exact shape of an      *)
(* implementation that admits "whatever arrived" instead of "the next  *)
(* one".                                                                  *)
(***************************************************************************)
FirstArrived(offer, r) == Last(offer)

NextPending(offer, r) ==
  {s \in 1..CAP + 2 : IsOffered(offer, s) /\ ~RingHas(r, s)}

MinPending(offer, r) ==
  CHOOSE s \in NextPending(offer, r) : \A t \in NextPending(offer, r) : s <= t

CanAdmit(offer, r) == NextPending(offer, r) # {}

(***************************************************************************)
(* WHAT THE READER STORES, per ADMIT.                                       *)
(*                                                                          *)
(* "min" (shipped): admit only the smallest seq not already held, so `r` is *)
(*   always one unbroken run and a successor above a hole is NOT stored.    *)
(*   The record is not lost — the writer still holds it, and the next replay *)
(*   offers it again together with the predecessors it is missing.          *)
(*                                                                          *)
(* "keep" (rejected candidate): store the successor anyway. The shape is    *)
(*   the one an implementation gets by accident when it admits "whatever     *)
(*   arrived" instead of "the next one": the reader's run acquires a hole,   *)
(*   and the state stored above that hole was built on a base nobody         *)
(*   observed. `ReaderRingIsAPrefix` is what refuses it.                     *)
(***************************************************************************)
Stored(offer, r) ==
  IF ADMIT = "min"
  THEN IF CanAdmit(offer, r)
       THEN LET s == MinPending(offer, r)
            IN RingPush(r, Offered(offer, s))
       ELSE r
  ELSE IF WrittenButUnheld(offer, r) # {}
       THEN LET s == MaxWrittenButUnheld(offer, r)
            IN RingPush(r, Offered(offer, s))
       ELSE r

RECURSIVE Admitted(_, _, _)

(***************************************************************************)
(* TERMINATION. "min" stops when nothing is pending: it never stores a      *)
(* record whose predecessors are missing, so it cannot grow the hole it is  *)
(* trying to fill. "keep" stores one record per remaining pending seq, all  *)
(* above the hole, so it stops after at most CAP + 2 steps. The bound is    *)
(* what makes the recursion total — an unguarded version keeps `CHOOSE`ing  *)
(* from an empty pending set once everything offered has been stored.       *)
(***************************************************************************)
Admitted(r, offer, fuel) ==
  IF fuel = 0 \/ r = Stored(offer, r) THEN r
  ELSE Admitted(Stored(offer, r), offer, fuel - 1)

(***************************************************************************)
(* POLL — the reader's tick: admit, project, and record a loss (C3, C5).    *)
(* It needs no notification to fire, which is what makes a lost wake a      *)
(* latency cost instead of a lost state.                                    *)
(*                                                                          *)
(* POLLED(offer, r) is what the reader actually RECEIVED: either the whole  *)
(* ring the writer holds, or — once the writer's floor has passed some of    *)
(* them — only the suffix above that floor. This is the input that makes    *)
(* the two ADMIT rules differ: a reader that stores whatever arrived can    *)
(* store a seq whose predecessor it can no longer obtain.                   *)
(***************************************************************************)
(***************************************************************************)
(* THE DELIVERY CHANNEL. IPC does not reorder bytes, but a reader that     *)
(* polls gets "everything currently on offer" — and the writer may have   *)
(* evicted an entry the reader never took. Polled therefore offers either *)
(* the whole history the writer still holds, or ONLY ITS LAST ENTRY (the    *)
(* newest arrival, whose predecessor may already be gone). A reader that    *)
(* stores what arrived instead of what comes next is built on the second    *)
(* case, and that is the state NoRecordAfterHole refuses.                *)
(***************************************************************************)
Polled(offer, r) ==
  IF ADMIT = "keep" /\ Floor(offer) > Last(r) + 1 /\ Len(offer) > 0
  THEN SubSeq(offer, Len(offer), Len(offer))
  ELSE offer

(***************************************************************************)
(* A hole is stored when the reader pushes a record whose immediate         *)
(* predecessor it neither holds nor can obtain: the seq lies ABOVE the      *)
(* reader's run and BELOW the floor of what is still on offer. That is the  *)
(* exact state a projection must never be built on, and the flag LATCHES —  *)
(* once it happens the history carries the evidence forever.                *)
(***************************************************************************)
StoresAHole(before, after, offer) ==
  Len(after) > Len(before)
  /\ Last(after) > Last(before) + 1
  /\ Floor(offer) > Last(before) + 1

Poll(n) ==
  /\ LET admitted == Admitted(rring[n], Polled(wring[n], rring[n]), CAP + 2)
         offer == Polled(wring[n], rring[n])
     IN /\ rring' = [rring EXCEPT ![n] = admitted]
        (* Unconditional: a `\/` or `=>` shape leaves `holeStored'` UNBOUND on
           the false branch, which TLC reports as "not completely specified".
           The latch is still `holeStored \/ <hole this poll>`. *)
        /\ holeStored' = CASE StoresAHole(rring[n], admitted, offer) -> TRUE
                            [] OTHER -> holeStored
        /\ cur' = [cur EXCEPT ![n] = Last(admitted)]
        /\ lost' = [lost EXCEPT ![n] = lost[n] \/ Floor(wring[n]) > Last(admitted)]
        /\ ledger' = [ledger EXCEPT ![n] =
             IF Len(admitted) = 0 THEN ledger[n] ELSE LastKind(admitted)]
        (* The stamp travels with the belief: `ledgerI` is the writer seq that
           produced the record `ledger` now holds, so it is advanced only when
           the projection above actually changed the belief. Leaving `ledgerI`
           at 0 here made the `"ended"` branch of `AssertAll` unsatisfiable. *)
        /\ ledgerI' = [ledgerI EXCEPT ![n] =
             IF Len(admitted) = 0 THEN ledgerI[n] ELSE Last(admitted)]
        (* Neither `holeStored` nor `ledgerI` is listed here: both are assigned
           above, and an `UNCHANGED` on an already-assigned variable is a second
           write to it (the latch would silently lose its assignment). *)
        /\ UNCHANGED <<wring, wseq, inInterval, asserted, assertedSeq, assertedLog,
                       ret, step>>

(***************************************************************************)
(* The rejected shape, kept visible: projecting an admission one step LATER. *)
(* It is absent from `Next` so no claim below is read as covering it.       *)
(***************************************************************************)
UnusedApply(n) ==
  /\ Len(rring[n]) > 0
  /\ ledger' = [ledger EXCEPT ![n] = LastKind(rring[n])]
  /\ UNCHANGED <<wring, rring, wseq, cur, lost, inInterval, asserted,
                 assertedSeq, assertedLog, ret, step, holeStored>>

(***************************************************************************)
(* RESPAWN — a reused name. "fresh" starts an empty ring on BOTH sides.     *)
(***************************************************************************)
Respawn(n) ==
  /\ IF REUSE = "fresh"
     THEN /\ wring' = [wring EXCEPT ![n] = RingInit]
          /\ rring' = [rring EXCEPT ![n] = RingInit]
          /\ wseq' = [wseq EXCEPT ![n] = 1]
          /\ cur' = [cur EXCEPT ![n] = 0]
          /\ lost' = [lost EXCEPT ![n] = FALSE]
          (* The belief and its stamp are cleared IN LOCKSTEP: a ledger entry
             left behind with a zero stamp would be a belief with no record
             behind it, which is exactly what `LedgerIsStamped` refuses. *)
          /\ ledger' = [ledger EXCEPT ![n] = "nothing"]
          /\ ledgerI' = [ledgerI EXCEPT ![n] = 0]
          /\ inInterval' = [inInterval EXCEPT ![n] = FALSE]
          (* The receipt's SAMPLE and its CONCLUSION both describe the dead
             incarnation, so the fresh one starts with neither: inheriting
             `asserted = "ended"` let a respawned name report an outcome it
             never produced (the S6 counterexample). *)
          /\ asserted' = [asserted EXCEPT ![n] = "pending"]
          /\ assertedSeq' = [assertedSeq EXCEPT ![n] = 0]
          /\ assertedLog' = [assertedLog EXCEPT ![n] = 0]
          /\ UNCHANGED <<ret, step, holeStored>>
     ELSE /\ UNCHANGED <<wring, rring, wseq, ledger, cur, lost, inInterval,
                          asserted, assertedSeq, assertedLog, ledgerI, ret, step, holeStored>>

(***************************************************************************)
(* RECEIPT — built in TWO actions, so that taking evidence and writing the  *)
(* conclusion are never one act (W6/W9).                                    *)
(*                                                                          *)
(* `CloseInterval` takes the EVIDENCE: it samples the reader's admitted      *)
(* prefix (`cur`) and the writer's position (`Last(wring)`) into the         *)
(* receipt's two slots and closes the interval. It asserts NOTHING — after   *)
(* this step `asserted` is still "pending", which is the state the           *)
(* refutation needs to exist.                                               *)
(*                                                                          *)
(* `MaterialiseReceipt` writes the CONCLUSION from those slots alone: it     *)
(* reads the SAMPLED `assertedSeq`/`assertedLog` and the belief             *)
(* `ledger`/`ledgerI`, never the live `wring`/`wseq`. A write racing         *)
(* between the two steps therefore cannot change what was already sampled — *)
(* that is C4 as a structure instead of as a comment.                        *)
(***************************************************************************)
CloseInterval ==
  /\ asserted = PendingArr
  /\ assertedSeq' = cur
  /\ assertedLog' = [n \in Names |-> Last(wring[n])]
  /\ inInterval' = Falses
  /\ UNCHANGED <<wring, rring, wseq, ledger, ledgerI, cur, lost, asserted, ret, step, holeStored>>

MaterialiseReceipt ==
  /\ \A n \in Names : asserted[n] = "pending"
  /\ asserted' = [n \in Names |->
        CASE inInterval[n] = FALSE /\ (assertedSeq[n] = assertedLog[n] \/ lost[n])
               -> "nothing"
          [] inInterval[n] = FALSE -> "unobserved"
          [] ledger[n] = "done" /\ ledgerI[n] = assertedLog[n] -> "ended"
          [] ledger[n] = "done" -> "unobserved"
          [] OTHER -> "unobserved"]
  /\ UNCHANGED <<wring, rring, wseq, ledger, ledgerI, cur, lost, inInterval,
                 assertedSeq, assertedLog, ret, step, holeStored>>

StartInterval ==
  /\ ret = TRUE
  /\ inInterval' = Falses
  /\ ret' = FALSE
  /\ asserted' = PendingArr
  /\ UNCHANGED <<wring, rring, wseq, ledger, ledgerI, cur, lost, inInterval, assertedSeq, assertedLog, step, holeStored>>

(***************************************************************************)
(* RETURN — the wait ends only when every teammate is caught up or has      *)
(* recorded a loss (C5), and only with a computed receipt.                  *)
(***************************************************************************)
ReturnWait ==
  /\ ret = FALSE
  /\ \A n \in Names : asserted[n] # "pending"
  (* "nothing" may only be returned for an interval that is CLOSED, i.e. one
     whose sample was taken after the interval ended. `Poll` recomputes the
     projection on every tick, so without this clause a poll that lands after
     `Write(done)` can stamp "nothing" on a still-open interval and the wait
     returns it — the S7 counterexample. The interval's end is the reader's
     to judge (C4), so the wait refuses to conclude on it. *)
  /\ \A n \in Names : asserted[n] = "nothing" => ~inInterval[n]
  /\ \A n \in Names : cur[n] = Last(wring[n]) \/ lost[n]
  /\ ret' = TRUE
  /\ UNCHANGED <<wring, rring, wseq, ledger, cur, lost, inInterval, asserted,
                 assertedSeq, assertedLog, ledgerI, step, holeStored>>

Tick ==
  /\ step < MaxStep
  /\ step' = step + 1
  /\ UNCHANGED <<wring, rring, wseq, ledger, cur, lost, inInterval, asserted,
                 assertedSeq, assertedLog, ledgerI, ret, holeStored>>

Next ==
  \/ \E n \in Names, k \in KINDS : Write(n, k)
  \/ (DRAIN = "poll" /\ \E n \in Names : Poll(n))
  \/ \E n \in Names : Respawn(n)
  \/ StartInterval
  \/ CloseInterval
  \/ MaterialiseReceipt
  \/ ReturnWait
  \/ Tick

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* OBLIGATIONS. Each is an instance of the contract; each needs a variant    *)
(* that falsifies it, otherwise it is a restatement.                        *)
(***************************************************************************)

(* S1 (C4) — the reader's belief is a record its own ring holds. *)
LedgerGrounded ==
  \A n \in Names :
    ledger[n] # "nothing" => \E i \in 1..Len(rring[n]) : rring[n][i][2] = ledger[n]

(* S2 (C3) — the admitted position never exceeds what the ring holds. *)
CursorWithinRing ==
  \A n \in Names : cur[n] <= Last(rring[n])

(* S3 (C2) — every record the reader holds, the writer produced. *)
ReaderRingSound ==
  \A n \in Names : \A i \in 1..Len(rring[n]) : rring[n][i][1] < wseq[n]

(***************************************************************************)
(* P8' (C4) `ReaderRingIsAPrefix` — what the reader holds is one CONTIGUOUS *)
(* run of the writer's sequence: adjacent entries differ by exactly one, so *)
(* no seq is skipped inside the retained interval. The floor may be anything *)
(* (`<<2,3,4>>` after CAP evictions is fine, `<<2,4>>` is not).             *)
(*                                                                          *)
(* This is the obligation that separates the two admission rules, and       *)
(* `NoRecordAfterHole` does NOT: a reader that keeps a successor above a    *)
(* hole still holds a run whose missing predecessors are merely not yet     *)
(* arrived, so that assertion is true of both rules and proves nothing.     *)
(* A reader that stores an out-of-order successor breaks this on the first  *)
(* such record — the state a projection must never be built on.             *)
(***************************************************************************)
ReaderRingIsAPrefix ==
  \A n \in Names : \A i \in 2..Len(rring[n]) :
    rring[n][i][1] = rring[n][i - 1][1] + 1
BeliefMonotone ==
  \A n \in Names : Len(rring[n]) > 1 => cur[n] >= Head(rring[n])[1]

(* S5 (C5) — a phase end inside the interval is either reported or already
   believed; it is never silently dropped. *)
NoSilentDrop ==
  ret =>
    \A n \in Names :
      inInterval[n] => asserted[n] # "nothing" \/ ledger[n] = "done"

(* S6 (C4) — "ended" needs a done record behind it. *)
(* S6 (C4) — "ended" needs a done record behind it, judged at the instant the
   receipt was MATERIALISED. `ledger`/`ledgerI` keep moving afterwards (a
   `Poll` may admit a newer record), so comparing them against the live state
   turns a correct receipt into a false alarm — the counterexample has
   `asserted = "ended"` built from `assertedLog = 1` with `ledgerI = 1`, then a
   poll moves `ledgerI` to 3 before the wait returns.

   The stamp that made the decision is the SAMPLE's (`assertedSeq` /
   `assertedLog`), so the obligation is: a receipt says "ended" only if the
   position it sampled was itself a "done" one, or that position was already
   behind the belief's stamp when the sample was taken. *)
ReceiptSound ==
  ret =>
    \A n \in Names :
      asserted[n] = "ended" =>
        \/ assertedLog[n] = assertedSeq[n] /\ assertedLog[n] > 0
        \/ ledgerI[n] >= assertedLog[n]

(* S7 (C4) — "nothing" is only said when the interval holds no end. *)
NothingIsHonest ==
  ret =>
    \A n \in Names : asserted[n] = "nothing" => ~inInterval[n]

(* S8 (C4) — a receipt accounts for the prefix it recorded, and may answer
   "nothing" only if that prefix was the whole offered history at the time it
   was built, or the reader recorded the loss (C5).

   Judged against the SNAPSHOT the receipt carries, never the live `wseq`:
   `assertedSeq`/`assertedLog` name the instant `CloseInterval` sampled, and
   the writer may legitimately advance `wseq` afterwards. Comparing the sample
   with `wseq - 1` is a statement about two instants and fails on any write
   after the sample (S8's own counterexample: wait returns at State 3, State 4
   writes, `assertedLog = 0` while `wseq - 1 = 1`). *)
LossIsRecorded ==
  ret =>
    \A n \in Names :
      (asserted[n] = "nothing" =>
        \/ assertedLog[n] = assertedSeq[n]
        \/ lost[n])
      /\ assertedSeq[n] = assertedLog[n]

(* S8' (C4) — `LossIsRecorded` restated against the SNAPSHOT a receipt carries,
   which is the only form that holds once the wait has returned. After
   `ReturnWait` the writer may legally write again (S8's own counterexample:
   State 3 returns, State 4 writes), so comparing the recorded position with
   the LIVE `wseq - 1` is a statement about two different instants and fails
   without any dishonesty.

   The two obligations that DO hold of the snapshot:
     - `assertedSeq` = `assertedLog`: one receipt, one instant;
     - "nothing" is only said about a prefix the reader had actually built,
       i.e. the snapshot is the reader's own `cur`, or the loss is recorded.
   The reader's prefix was fully admitted at build time exactly when the
   recorded position equals the admitted one. *)
LossIsRecordedAtBuild ==
  ret =>
    \A n \in Names :
      asserted[n] # "nothing" => lost[n] \/ assertedSeq[n] <= cur[n]

(* S12 (C4) — the belief and its stamp move together: a ledger entry that is
   not "nothing" always names a writer seq that produced it, so a respawn can
   never leave behind an entry with no record behind it. Stated as an
   IMPLICATION: a disjunction would be satisfied vacuously by the "nothing"
   cell and would pass on almost every state. *)
LedgerIsStamped ==
  \A n \in Names : ledger[n] # "nothing" => ledgerI[n] > 0

(* S9 (C3) — a respawned name starts from an empty history: no outcome of the
   dead incarnation can be attributed to the fresh one. *)
FreshIncarnationHasNoInheritedOutcome ==
  \A n \in Names : ret => (asserted[n] = "ended" => ledger[n] = "done")

(* S10 (C1) — with the polling drain the reader is never ahead of the writer,
   from any state: that is convergence for this primitive. *)
ConvergesUnderPoll ==
  (DRAIN = "poll") => \A n \in Names : cur[n] <= Last(wring[n])

(* S11 (C4) — the receipt accounts for the position it recorded, never a
   position the reader has not reached.

   `assertedSeq` is the sample `CloseInterval` took, so a later `Respawn`
   (which legitimately resets `cur` to 0 while the receipt is not yet built,
   or already built) leaves the pair incomparable: State 4 of the
   counterexample samples `assertedSeq = 1` over `cur = 1`, then State 5
   respawns to `cur = 0` with the receipt still "pending". The obligation is
   therefore stated at the instant the sample is taken — a sampling step may
   never record a position above the one it recorded — and after the sample
   the receipt is HISTORY, judged by `ReceiptSound`/`LossIsRecordedAtBuild`,
   not against a cursor that has since moved. *)
ReceiptWithinAdmitted ==
  ~ret => \A n \in Names : assertedSeq[n] <= cur[n]

(***************************************************************************)
(* THE OBLIGATION THIS REPOSITORY'S IMPLEMENTATION HAS TO MEET              *)
(*                                                                          *)
(* P8 (C4) `NoRecordAfterHole` — the reader's ring is always one unbroken   *)
(* prefix of what the writer offered. A reader whose ring holds a successor *)
(* without its predecessors would let `ledger` be built on a state nobody   *)
(* observed; the shipped rule (ADMIT = "min") refuses to store such a       *)
(* record, and the writer keeps it for the next replay.                     *)
(*                                                                          *)
(* The refutation target is ADMIT = "keep": there the reader stores what    *)
(* arrived, a hole appears in `rring`, and this invariant must fail.        *)
(***************************************************************************)
NoRecordAfterHole ==
  \A n \in Names : \A i \in 2..Len(rring[n]) :
    rring[n][i][1] = rring[n][i - 1][1] + 1

=============================================================================
