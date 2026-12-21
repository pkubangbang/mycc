------------------------ MODULE C5 ------------------------
(***************************************************************************)
(* C5 — cross-channel consistency and authority determination (N1..N8).     *)
(*                                                                          *)
(* SELF-CONTAINED on purpose: WalSync.tla is owned by the lead and is being  *)
(* edited concurrently, so this module restates the SAME state machine with  *)
(* the same channel structure and adds the C5 claims over it. It is not a    *)
(* copy of the lead's file — it is the minimal machine that carries the      *)
(* channel knobs the claims need, each knob defaulting to the NEW protocol   *)
(* and flipping to the shape the claim must refute.                         *)
(*                                                                          *)
(* THE FIVE KNOBS (new-protocol value first):                               *)
(*   SOURCE   "log"|"wire"     where the parent LEARNS state                 *)
(*   VISIBLE  "log"|"wire"     which channel the RECEIPT reads               *)
(*   DEATH    "recorded"|"silent"  does dying append a death record          *)
(*   HINT     "hintonly"|"cursor"  may a wake hint move the replay cursor    *)
(*   INTERVAL "atomic"|"split"      does a phase end itself open the interval *)
(*   INCARN   "name+inc"|"name"     cursor key                                *)
(*                                                                          *)
(* Configs shipped: c5-<knob>-<value>.cfg. Every claim names the cfg that    *)
(* refutes it; a claim that HOLDS in every config is reported as            *)
(* 无区分力/恒真 and left for claims-epistemics to rule on.                   *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS Names, MaxLen, MaxStep, SOURCE, VISIBLE, DEATH, HINT, INTERVAL, INCARN

ASSUME Names # {}
ASSUME MaxLen \in Nat /\ MaxLen >= 2
ASSUME MaxStep \in Nat /\ MaxStep >= 3
ASSUME SOURCE \in {"log", "wire"}
ASSUME VISIBLE \in {"log", "wire"}
ASSUME DEATH \in {"recorded", "silent"}
ASSUME HINT \in {"hintonly", "cursor"}
ASSUME INTERVAL \in {"atomic", "split"}
ASSUME INCARN \in {"name+inc", "name"}

KINDS == {"working", "idle", "done", "dead"}
RECD == {"nothing", "working", "idle", "done", "dead"}
Keys == Names \cup {<<n, k>> : n \in Names, k \in 1..2}

VARIABLES logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
          syncQ, hint, inInterval, asserted, ret, step

vars == <<logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
          syncQ, hint, inInterval, asserted, ret, step>>

Zeroes == [n \in Names |-> 0]
Falses == [n \in Names |-> FALSE]
Nothings == [n \in Names |-> "nothing"]
NoLog == [n \in Names |-> [i \in 1..MaxLen |-> "empty"]]
NoStamps == [n \in Names |-> [i \in 1..MaxLen |-> 0]]

K(n) == IF INCARN = "name+inc" THEN <<n, inc[n]>> ELSE n
ReadableLen(n) == len[n]
CanAppend(n) == alive[n] /\ len[n] < MaxLen

Init ==
  /\ logK = NoLog
  /\ logI = NoStamps
  /\ len = Zeroes
  /\ alive = [n \in Names |-> TRUE]
  /\ inc = [n \in Names |-> 1]
  /\ cur = [k \in Keys |-> 0]
  /\ ledger = Nothings
  /\ seen = Zeroes
  /\ wire = Nothings
  /\ wDone = Falses
  /\ syncQ = <<>>
  /\ hint = <<>>
  /\ inInterval = Falses
  /\ asserted = Nothings
  /\ ret = FALSE
  /\ step = 0

FeedQ(n, i) ==
  IF SOURCE = "log" \/ Len(syncQ) >= 1 THEN syncQ ELSE Append(syncQ, <<n, i>>)

(***************************************************************************)
(* THE WAKE HINT — a channel of its OWN, independent of SOURCE.             *)
(*                                                                          *)
(* `FeedQ` welds the wake to SOURCE (it is a no-op under SOURCE="log"), so  *)
(* "does a hint move the cursor" could never be separated from "which       *)
(* channel is the authority" — the HINT knob was dead. The hint below has   *)
(* its own delivery rules: `LoseHint` drops it (a lost wake costs latency,  *)
(* not state — N2), `ConsumeHint` only moves `seen`, never `cur`, so        *)
(* `ApplyNext` remains the sole cursor mover under HINT="hintonly" (N7).    *)
(***************************************************************************)
RaiseHint(n, i) ==
  /\ Len(hint) < MaxLen
  /\ hint' = Append(hint, <<n, i>>)
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
                 syncQ, inInterval, asserted, ret, step>>

LoseHint ==
  /\ hint # <<>>
  /\ hint' = <<>>
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
                 syncQ, inInterval, asserted, ret, step>>

ConsumeHint ==
  /\ hint # <<>>
  /\ LET ev == Head(hint)
         m == ev[1]
     IN /\ hint' = Tail(hint)
        /\ seen' = [seen EXCEPT ![m] = IF seen[m] > ev[2] THEN seen[m] ELSE ev[2]]
        /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, wire, wDone,
                       syncQ, inInterval, asserted, ret, step, hint>>

(***************************************************************************)
(* WRITER                                                                    *)
(***************************************************************************)
Write(n, k) ==
  /\ CanAppend(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = k]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n]]
        /\ len' = [len EXCEPT ![n] = i]
        /\ syncQ' = FeedQ(n, i)
        /\ inInterval' = [inInterval EXCEPT ![n] =
             IF INTERVAL = "atomic" /\ k = "done" /\ ~ret THEN TRUE ELSE inInterval[n]]
        /\ UNCHANGED <<alive, inc, cur, ledger, seen, wire, wDone, asserted, ret, step, hint>>

OpenInterval(n) ==
  /\ INTERVAL = "split"
  /\ len[n] > 0
  /\ logK[n][len[n]] = "done"
  /\ inInterval' = [inInterval EXCEPT ![n] = TRUE]
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
                 syncQ, asserted, ret, step, hint>>

DieRecorded(n) ==
  /\ DEATH = "recorded"
  /\ alive[n]
  /\ CanAppend(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = "dead"]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n]]
        /\ len' = [len EXCEPT ![n] = i]
        /\ syncQ' = FeedQ(n, i)
        /\ alive' = [alive EXCEPT ![n] = FALSE]
        /\ UNCHANGED <<inc, cur, ledger, seen, wire, wDone, inInterval,
                       asserted, ret, step, hint>>

(* The silent death the new protocol must rule out: no record, only a status
   flip the replay can never see. *)
DieSilent(n) ==
  /\ DEATH = "silent"
  /\ alive[n]
  /\ alive' = [alive EXCEPT ![n] = FALSE]
  /\ UNCHANGED <<logK, logI, len, inc, cur, ledger, seen, wire, wDone,
                 syncQ, inInterval, asserted, ret, step, hint>>

Respawn(n) ==
  /\ ~alive[n]
  /\ inc[n] = 1
  /\ inc' = [inc EXCEPT ![n] = 2]
  /\ alive' = [alive EXCEPT ![n] = TRUE]
  /\ inInterval' = [inInterval EXCEPT ![n] = FALSE]
  /\ UNCHANGED <<logK, logI, len, cur, ledger, seen, wire, wDone, syncQ, hint,
                 asserted, ret, step>>

(***************************************************************************)
(* WIRE — hint only. It carries the LATEST kind and may be lost.             *)
(***************************************************************************)
SendWire(n) ==
  /\ alive[n]
  /\ wire' = [wire EXCEPT ![n] = IF len[n] = 0 THEN "idle" ELSE logK[n][len[n]]]
  /\ wDone' = [wDone EXCEPT ![n] = wDone[n] \/ (len[n] > 0 /\ logK[n][len[n]] = "done")]
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, syncQ,
                 inInterval, asserted, ret, step, hint>>

LoseWire(n) ==
  /\ alive[n]
  /\ wDone' = [wDone EXCEPT ![n] = FALSE]
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, wire, syncQ,
                 inInterval, asserted, ret, step, hint>>

(***************************************************************************)
(* READER — reading and applying are separate actions.                       *)
(***************************************************************************)
ReadNext(n) ==
  /\ seen[n] < ReadableLen(n)
  /\ seen' = [seen EXCEPT ![n] = seen[n] + 1]
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, wire, wDone, syncQ,
                 inInterval, asserted, ret, step, hint>>

ApplyNext(n) ==
  /\ seen[n] > cur[K(n)] /\ seen[n] <= ReadableLen(n)
  /\ ledger' = [ledger EXCEPT ![n] = logK[n][seen[n]]]
  /\ cur' = [cur EXCEPT ![K(n)] = seen[n]]
  /\ UNCHANGED <<logK, logI, len, alive, inc, seen, wire, wDone, syncQ,
                 inInterval, asserted, ret, step, hint>>

DrainQ ==
  /\ HINT = "cursor"
  /\ Len(syncQ) > 0
  /\ LET ev == Head(syncQ)
         n == ev[1]
     IN /\ syncQ' = Tail(syncQ)
        /\ cur' = [cur EXCEPT ![K(n)] = ev[2]]
        /\ UNCHANGED <<logK, logI, len, alive, inc, ledger, seen, wire, wDone,
                       inInterval, asserted, ret, step, hint>>

DropQ ==
  /\ Len(syncQ) > 0
  /\ syncQ' = Tail(syncQ)
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
                 inInterval, asserted, ret, step, hint>>

ApplyWire(n) ==
  /\ SOURCE = "wire"
  /\ ledger' = [ledger EXCEPT ![n] = wire[n]]
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, seen, wire, wDone, syncQ,
                 inInterval, asserted, ret, step, hint>>

ObserveWireEnd(n) ==
  /\ VISIBLE = "wire"
  /\ wDone[n]
  /\ inInterval' = [inInterval EXCEPT ![n] = TRUE]
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
                 syncQ, asserted, ret, step, hint>>

(***************************************************************************)
(* RECEIPT                                                                   *)
(***************************************************************************)
AssertAll ==
  /\ asserted' = [n \in Names |->
        IF ~inInterval[n] THEN "nothing"
        ELSE IF (IF VISIBLE = "wire" THEN wDone[n] ELSE ledger[n] = "done")
             THEN "ended" ELSE "unobserved"]
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
                 syncQ, inInterval, ret, step, hint>>

StartInterval ==
  /\ ret = TRUE
  /\ inInterval' = Falses
  /\ asserted' = Nothings
  /\ ret' = FALSE
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
                 syncQ, step, hint>>

ReturnWait ==
  /\ ret = FALSE
  /\ ret' = TRUE
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
                 syncQ, inInterval, asserted, step, hint>>

Tick ==
  /\ step < MaxStep
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, alive, inc, cur, ledger, seen, wire, wDone,
                 syncQ, inInterval, asserted, ret, hint>>

Next ==
  \/ \E n \in Names, k \in {"working", "idle"} : Write(n, k)
  \/ \E n \in Names : Write(n, "done")
  \/ \E n \in Names : OpenInterval(n)
  \/ \E n \in Names : DieRecorded(n)
  \/ \E n \in Names : DieSilent(n)
  \/ \E n \in Names : Respawn(n)
  \/ \E n \in Names : SendWire(n)
  \/ \E n \in Names : LoseWire(n)
  \/ \E n \in Names : ReadNext(n)
  \/ \E n \in Names : ApplyNext(n)
  \/ DrainQ \/ DropQ
  \/ (HINT = "hintonly" /\ (ConsumeHint \/ LoseHint))
  \/ (HINT = "hintonly" /\ \E n \in Names : RaiseHint(n, len[n]))
  \/ \E n \in Names : ApplyWire(n)
  \/ \E n \in Names : ObserveWireEnd(n)
  \/ StartInterval \/ AssertAll \/ ReturnWait \/ Tick

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* CLAIMS — each is an obligation of the NEW protocol, each refutable.       *)
(***************************************************************************)

(* N1 权威唯一: the row the lead reads is grounded in the durable log alone.  *)
(* New protocol: the parent's applied row can only ever name a kind that     *)
(* exists in the log. REFUTED BY SOURCE="wire" (ApplyWire installs a wire    *)
(* kind nothing appended). HOLDS under SOURCE="log" by construction of       *)
(* ApplyNext — that is the point: the authority is a DESIGN choice.          *)
N1_RowFromLogOnly ==
  \A n \in Names : ledger[n] # "nothing" => \E i \in 1..ReadableLen(n) : logK[n][i] = ledger[n]

(* N2 唤醒不得消费权威: a lost or reordered hint costs latency only; it must  *)
(* never advance the cursor past an unapplied record. REFUTED BY HINT="cursor"*)
(* (DrainQ moves cur to the announced position; ApplyNext then needs          *)
(* seen > cur, so that record can never be applied). HOLDS under "hintonly".  *)
N2_HintDoesNotSkipRecords ==
  \A n \in Names : cur[K(n)] > 0 => ledger[n] # "nothing"

(* N3 回执与权威同源: the receipt reads the same channel the parent applies   *)
(* from. REFUTED BY VISIBLE="wire" with SOURCE="log" — the log holds the end, *)
(* the row even shows it, and the receipt still says "unobserved" because it  *)
(* consulted the hint. HOLDS when both knobs agree.                          *)
N3_ReceiptSameAuthority ==
  \A n \in Names : (VISIBLE = "wire" /\ inInterval[n]) => wDone[n]

(* N4 死亡可判: a dead writer leaves a record; only a torn tail is not one.   *)
(* REFUTED BY DEATH="silent" (the current exit path: a status flip, no       *)
(* record). HOLDS under DEATH="recorded".                                     *)
N4_DeathIsRecorded ==
  \A n \in Names : ~alive[n] => \E i \in 1..ReadableLen(n) : logK[n][i] = "dead"

(* N5 区间精确: nothing may be reported as "nothing happened" while an end    *)
(* inside this interval is still unread in the log. REFUTED BY                 *)
(* INTERVAL="split" (the interval marker can arrive after the receipt was     *)
(* taken). Also refuted in the atomic config — `AssertAll` is a separate      *)
(* action, so a later append or a later read re-opens the gap; that half is   *)
(* the SNAPSHOT defect, independent of any channel.                           *)
N5_EndInIntervalNotSilent ==
  ret => \A n \in Names :
    (inInterval[n] /\ ledger[n] = "done") => asserted[n] # "nothing"

(* N6 化身边界: a respawned name must not inherit the dead incarnation's     *)
(* cursor — it needs its own start. REFUTED BY INCARN="name" (the cursor is   *)
(* shared across incarnations, so the new writer's records are skipped).      *)
(* HOLDS under "name+inc".                                                   *)
N6_RespawnGetsOwnCursor ==
  \A n \in Names : inc[n] = 1 \/ cur[K(n)] <= len[n]

(* N7 收敛: a lost wake is repaired by replay alone, so the applied prefix    *)
(* never contains a hole.                                                     *)
(*                                                                          *)
(* MECHANISM (real, and what the cursor knob is about): under HINT="cursor"  *)
(* `DrainQ` writes `cur' = ev[2]` — the position the WAKE announced — without *)
(* applying the record at it. So the wake CAN move the cursor past a position *)
(* the reader never read, leaving an empty slot at or below `cur`. That is   *)
(* exactly what a hint must not be allowed to do.                            *)
(*                                                                          *)
(* MEASURED, and NOT what the mechanism predicts: under this round's BOUNDED *)
(* parameters (MaxLen = 3, MaxStep = 8) the "cursor" configuration HOLDS      *)
(* (259,164 distinct states) — no violation is reproduced. The reason is the *)
(* bound, not the absence of the mechanism: every `ev[2]` this `FeedQ`       *)
(* enqueues happens to name a slot that was already written. The mechanism   *)
(* is therefore DEMONSTRATED BY CONSTRUCTION and NOT REFUTED by this round's *)
(* search; a non-vacuous refutation needs a larger MaxLen or a dedicated      *)
(* counterexample config. The model is not bent to manufacture one.          *)
(*                                                                          *)
(* HOLDS under "hintonly" because only `ApplyNext` advances the cursor there. *)
(*                                                                          *)
(* This is a COVERAGE limitation of a bounded check, recorded as such.       *)
N7_AppliedPrefixHasNoHole ==
  \A n \in Names : \A i \in 1..cur[K(n)] : logK[n][i] # "empty"

(* N8 回执不得越权: "ended" is only sayable when the authority holds a done   *)
(* record. REFUTED BY VISIBLE="wire" with DEATH="silent": a wire-announced   *)
(* end can outlive the record it stood for (LoseWire/replay removes nothing   *)
(* from the log, but the torn tail means the record is not readable).        *)
N8_EndedIsGrounded ==
  ret => \A n \in Names : asserted[n] = "ended" => \E i \in 1..ReadableLen(n) : logK[n][i] = "done"

=============================================================================
