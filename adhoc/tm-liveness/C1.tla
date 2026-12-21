------------------------ MODULE C1 ------------------------
(***************************************************************************)
(* C1 — WRITE SIDE / PERSISTENCE claims W10–W17.                             *)
(*                                                                          *)
(* Self-contained on purpose: it models ONLY the append path, what the       *)
(* writer BELIEVES is durable, and the parent's cursor. Reader replay and    *)
(* the receipt are other groups' business and are NOT modelled here.         *)
(*                                                                          *)
(* Every CONSTANT is a DIMENSION with two (or four) values: the value        *)
(* today's src/ code has, and the value a repaired implementation would      *)
(* have. A claim is accepted only if flipping EXACTLY ONE dimension refutes  *)
(* it while the all-repaired cell ("ok") satisfies it.                       *)
(*                                                                          *)
(*   SPW     worker.ts:216   fs.writeFileSync(triologuePath, '', 'utf-8')    *)
(*                           on EVERY spawn                                  *)
(*   SEQ     transcript.ts:715  nextSeq = lastSeqInFile(path) + 1            *)
(*   AFAIL   transcript.ts:783-795  append failure returns false and does    *)
(*                           NOT consume the seq; worker.ts:240 DISCARDS the  *)
(*                           return value.                                   *)
(*   TORN    transcript.ts:649  one appendFileSync per line with no leading   *)
(*                           newline, so a record appended after a torn tail  *)
(*                           is glued into the corrupt line (one lost line).   *)
(*   FLUSH   worker.ts:1265 / :896  exitLifecycle sends status then           *)
(*                           setImmediate(exit) while the cancellation branch  *)
(*                           still closes out pending tool calls.             *)
(*   JOURNAL worker.ts:457 / :1080 / :1095 / :1265  state changes go out over  *)
(*                           IPC only; no journal record is appended.          *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
  Names,        (* teammate names *)
  MaxLen,       (* journal slots per name *)
  MaxInc,       (* incarnation bound per name *)
  MaxStep,      (* Tick bound *)
  SPW,          (* "keep"     | "truncate" *)
  SEQ,          (* "continue" | "restart" *)
  AFAIL,        (* "noop" | "hole" | "swallow" | "rewrite" *)
  TORN,         (* "repair" | "concat" *)
  FLUSH,        (* "none"   | "late" *)
  JOURNAL       (* "all"    | "statusonly" *)

ASSUME Names # {}
ASSUME MaxLen \in Nat /\ MaxLen >= 3
ASSUME MaxInc \in Nat /\ MaxInc >= 2
ASSUME MaxStep \in Nat /\ MaxStep >= 4
ASSUME SPW \in {"keep", "truncate"}
ASSUME SEQ \in {"continue", "restart"}
ASSUME AFAIL \in {"noop", "hole", "swallow", "rewrite"}
ASSUME TORN \in {"repair", "concat"}
ASSUME FLUSH \in {"none", "late"}
ASSUME JOURNAL \in {"all", "statusonly"}

KINDS == {"working", "idle", "done"}

VARIABLES
  logK,      (* [n -> [i -> KINDS \cup {"empty"}]]  "empty" = no parsable record *)
  logS,      (* [n -> [i -> Nat]]  seq stamped on that slot (0 = none) *)
  logW,      (* [n -> [i -> {"alive","late","hole","torn","jbreaker","-"}]]  WHY *)
  len,       (* [n -> 0..MaxLen]  slots claimed *)
  durable,   (* [n -> 0..MaxLen]  highest slot the writer CONFIRMED *)
  believeHi, (* [n -> 0..MaxLen+1]  highest seq the writer BELIEVES durable *)
  prevSeq,   (* [n -> Nat]        last seq stamped by the current incarnation *)
  inc,       (* [n -> 1..MaxInc] *)
  alive,     (* [n -> BOOLEAN] *)
  torn,      (* [n -> BOOLEAN]  the tail line is unparsable *)
  cur,       (* [n -> 0..MaxLen]  parent cursor, keyed by NAME only *)
  wstate,    (* [n -> {"work","idle-breaker"}]  writer-visible state *)
  step

vars == <<logK, logS, logW, len, durable, believeHi, prevSeq, inc, alive, torn,
          cur, wstate, step>>

Zeroes == [n \in Names |-> 0]
Falses == [n \in Names |-> FALSE]
EmptyRow == [i \in 1..MaxLen |-> "empty"]
ZeroRow == [i \in 1..MaxLen |-> 0]
DashRow == [i \in 1..MaxLen |-> "-"]

Init ==
  /\ logK = [n \in Names |-> EmptyRow]
  /\ logS = [n \in Names |-> ZeroRow]
  /\ logW = [n \in Names |-> DashRow]
  /\ len = Zeroes
  /\ durable = Zeroes
  /\ believeHi = Zeroes
  /\ prevSeq = Zeroes
  /\ inc = [n \in Names |-> 1]
  /\ alive = [n \in Names |-> TRUE]
  /\ torn = Falses
  /\ cur = Zeroes
  /\ wstate = [n \in Names |-> "work"]
  /\ step = 0

(***************************************************************************)
(* WRITER — the append path.                                                 *)
(*                                                                          *)
(* TORN="repair": the append REUSES the torn slot, so no hole is left.       *)
(* TORN="concat": the append lands PAST the torn tail and is glued into it:  *)
(*   the slot is claimed and the writer is told it succeeded (the bytes are  *)
(*   on disk), but the record is unparsable and the NEXT append is a readable *)
(*   record that sits AFTER an unreadable slot.                              *)
(***************************************************************************)
CanAppend(n) == alive[n] /\ len[n] < MaxLen

(* The slot the next append lands on. TORN="repair" REUSES the torn tail, so *)
(* a tear never leaves an interior hole; TORN="concat" appends past it.      *)
NextSlot(n) == IF torn[n] /\ TORN = "repair" THEN len[n] ELSE len[n] + 1

Append(n, k) ==
  /\ CanAppend(n)
  /\ believeHi[n] < MaxLen + 1
  /\ LET glued == torn[n] /\ TORN = "concat"
         i == NextSlot(n)
     IN /\ len' = [len EXCEPT ![n] = i]
        /\ logK' = [logK EXCEPT ![n][i] = IF glued THEN "empty" ELSE k]
        /\ logS' = [logS EXCEPT ![n][i] = IF glued THEN 0 ELSE prevSeq[n] + 1]
        /\ logW' = [logW EXCEPT ![n][i] = IF glued THEN "torn" ELSE "alive"]
        /\ prevSeq' = [prevSeq EXCEPT ![n] = prevSeq[n] + 1]
        /\ durable' = [durable EXCEPT ![n] = i]
        /\ believeHi' = [believeHi EXCEPT ![n] = believeHi[n] + 1]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ UNCHANGED <<inc, alive, cur, wstate, step>>

(* The crash mid-append: the slot is claimed and holds no parsable record. *)
TearTail(n) ==
  /\ CanAppend(n)
  /\ LET i == NextSlot(n)
     IN /\ len' = [len EXCEPT ![n] = i]
        /\ logK' = [logK EXCEPT ![n][i] = "empty"]
        /\ logS' = [logS EXCEPT ![n][i] = 0]
        /\ logW' = [logW EXCEPT ![n][i] = "torn"]
        /\ torn' = [torn EXCEPT ![n] = TRUE]
        /\ UNCHANGED <<durable, believeHi, prevSeq, inc, alive, cur, wstate, step>>

(* A failed append. `noop` is today's shape (return false, seq NOT consumed). *)
(*  hole    — the caller still advances the slot, leaving an interior hole. *)
(*  swallow — the caller ignores the `false` (worker.ts:240), so the belief   *)
(*            advances and the journal does not.                            *)
(*  rewrite — the writer rebuilds the file from an in-memory copy, dropping   *)
(*            lines that were already durable.                              *)
FailAppend(n) ==
  /\ AFAIL # "noop"
  /\ alive[n]
  /\ believeHi[n] < MaxLen + 1
  /\ (AFAIL # "hole" \/ len[n] < MaxLen)
  /\ CASE AFAIL = "hole" ->
        /\ len' = [len EXCEPT ![n] = len[n] + 1]
        /\ logK' = [logK EXCEPT ![n][len[n] + 1] = "empty"]
        /\ logS' = [logS EXCEPT ![n][len[n] + 1] = 0]
        /\ logW' = [logW EXCEPT ![n][len[n] + 1] = "hole"]
        /\ UNCHANGED <<durable, believeHi, prevSeq, inc, alive, torn, cur, wstate, step>>
     [] AFAIL = "swallow" ->
        /\ believeHi' = [believeHi EXCEPT ![n] = believeHi[n] + 1]
        /\ UNCHANGED <<logK, logS, logW, len, durable, prevSeq, inc, alive, torn,
                       cur, wstate, step>>
     [] OTHER ->   (* "rewrite" *)
        /\ logK' = [logK EXCEPT ![n] = EmptyRow]
        /\ logS' = [logS EXCEPT ![n] = ZeroRow]
        /\ logW' = [logW EXCEPT ![n] = DashRow]
        /\ torn' = [torn EXCEPT ![n] = TRUE]
        /\ UNCHANGED <<len, durable, believeHi, prevSeq, inc, alive, cur, wstate, step>>

(* A writer-visible state change that is NOT a journal record: the circuit     *)
(* breaker that idles the worker (worker.ts:1080), and the shutdown status     *)
(* (worker.ts:1095 / :1265).                                                  *)
IdleBreaker(n) ==
  /\ JOURNAL = "statusonly"
  /\ wstate[n] # "idle-breaker"
  /\ wstate' = [wstate EXCEPT ![n] = "idle-breaker"]
  /\ UNCHANGED <<logK, logS, logW, len, durable, believeHi, prevSeq, inc, alive,
                 torn, cur, step>>

(* The same transition, journaled. logW="jbreaker" is the PROVENANCE W15 reads: *)
(* "a done record exists" is not the same fact as "this transition left one". *)
IdleBreakerJournaled(n) ==
  /\ JOURNAL = "all"
  /\ wstate[n] # "idle-breaker"
  /\ CanAppend(n)
  /\ believeHi[n] < MaxLen + 1
  /\ LET i == IF torn[n] /\ TORN = "repair" THEN len[n] ELSE len[n] + 1
     IN /\ len' = [len EXCEPT ![n] = i]
        /\ logK' = [logK EXCEPT ![n][i] = "done"]
        /\ logS' = [logS EXCEPT ![n][i] = prevSeq[n] + 1]
        /\ logW' = [logW EXCEPT ![n][i] = "jbreaker"]
        /\ prevSeq' = [prevSeq EXCEPT ![n] = prevSeq[n] + 1]
        /\ durable' = [durable EXCEPT ![n] = i]
        /\ believeHi' = [believeHi EXCEPT ![n] = believeHi[n] + 1]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ wstate' = [wstate EXCEPT ![n] = "idle-breaker"]
        /\ UNCHANGED <<inc, alive, cur, step>>

Die(n) ==
  /\ alive[n]
  /\ alive' = [alive EXCEPT ![n] = FALSE]
  /\ UNCHANGED <<logK, logS, logW, len, durable, believeHi, prevSeq, inc, torn,
                 cur, wstate, step>>

(* The exit tick is still appendable: exitLifecycle sends its status and then   *)
(* setImmediate(exit), and the cancellation branch closes out pending tool      *)
(* calls in that same window (worker.ts:896).                                  *)
LateFlush(n) ==
  /\ FLUSH = "late"
  /\ ~alive[n]
  /\ len[n] < MaxLen
  /\ believeHi[n] < MaxLen + 1
  /\ LET i == NextSlot(n)
     IN /\ len' = [len EXCEPT ![n] = i]
        /\ logK' = [logK EXCEPT ![n][i] = "done"]
        /\ logS' = [logS EXCEPT ![n][i] = prevSeq[n] + 1]
        /\ logW' = [logW EXCEPT ![n][i] = "late"]
        /\ prevSeq' = [prevSeq EXCEPT ![n] = prevSeq[n] + 1]
        /\ durable' = [durable EXCEPT ![n] = i]
        /\ believeHi' = [believeHi EXCEPT ![n] = believeHi[n] + 1]
        /\ UNCHANGED <<inc, alive, torn, cur, wstate, step>>

(* A same-name respawn. `cur` is NEVER reset: the parent has no notion that a  *)
(* new incarnation exists — that is exactly the question WalSync's KEY asks.   *)
Respawn(n) ==
  /\ ~alive[n]
  /\ inc[n] < MaxInc
  /\ inc' = [inc EXCEPT ![n] = inc[n] + 1]
  /\ alive' = [alive EXCEPT ![n] = TRUE]
  /\ prevSeq' = [prevSeq EXCEPT ![n] = IF SEQ = "restart" THEN 0 ELSE prevSeq[n]]
  /\ IF SPW = "truncate"
     THEN /\ logK' = [logK EXCEPT ![n] = EmptyRow]
          /\ logS' = [logS EXCEPT ![n] = ZeroRow]
          /\ logW' = [logW EXCEPT ![n] = DashRow]
          /\ len' = [len EXCEPT ![n] = 0]
          /\ durable' = [durable EXCEPT ![n] = 0]
          /\ torn' = [torn EXCEPT ![n] = FALSE]
          /\ UNCHANGED <<believeHi, cur, wstate, step>>
     ELSE /\ UNCHANGED <<logK, logS, logW, len, durable, believeHi, torn, cur, wstate, step>>

(***************************************************************************)
(* READER — the parent applies a parsable slot and advances its cursor.      *)
(***************************************************************************)
ApplyNext(n) ==
  /\ cur[n] < len[n]
  /\ logK[n][cur[n] + 1] # "empty"
  /\ cur' = [cur EXCEPT ![n] = cur[n] + 1]
  /\ UNCHANGED <<logK, logS, logW, len, durable, believeHi, prevSeq, inc, alive,
                 torn, wstate, step>>

Tick ==
  /\ step < MaxStep
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logS, logW, len, durable, believeHi, prevSeq, inc, alive,
                 torn, cur, wstate>>

Next ==
  \/ \E n \in Names, k \in KINDS : Append(n, k)
  \/ \E n \in Names : TearTail(n)
  \/ \E n \in Names : FailAppend(n)
  \/ \E n \in Names : IdleBreaker(n)
  \/ \E n \in Names : IdleBreakerJournaled(n)
  \/ \E n \in Names : Die(n)
  \/ \E n \in Names : LateFlush(n)
  \/ \E n \in Names : Respawn(n)
  \/ \E n \in Names : ApplyNext(n)
  \/ Tick

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* CLAIMS W10–W17 — writer / persistence.                                    *)
(***************************************************************************)

(* W10 — every journal record was appended by a LIVE writer. Refuted by        *)
(* FLUSH="late": the exit tick still writes.                                  *)
W10_WriteOnlyWhenLive ==
  \A n \in Names : \A i \in 1..MaxLen : logK[n][i] # "empty" => logW[n][i] # "late"

(* W11 — a FAILED append never consumes a journal slot. Refuted by             *)
(* AFAIL="hole".                                                              *)
W11_FailureClaimsNoSlot ==
  \A n \in Names : \A i \in 1..MaxLen : logW[n][i] # "hole"

(* W12 — the parent's cursor never points past the journal. Refuted by         *)
(* SPW="truncate": the journal shrinks under a cursor nobody reset.            *)
W12_CursorWithinJournal ==
  \A n \in Names : cur[n] <= len[n]

(* W13 — seq strictly increases down the journal of one NAME. Refuted by       *)
(* SEQ="restart" (with SPW="keep"): a respawned writer restarts at 1 while the *)
(* previous incarnation's records are still readable.                         *)
W13_SeqIncreasingPerName ==
  \A n \in Names : \A i, j \in 1..MaxLen :
    (i < j /\ logK[n][i] # "empty" /\ logK[n][j] # "empty") => logS[n][i] < logS[n][j]

(* W14 — nothing the writer BELIEVES durable is absent from the journal.       *)
(* Refuted by AFAIL="swallow" (worker.ts:240 drops the `false` return).        *)
W14_WriterBeliefIsDurable ==
  \A n \in Names : believeHi[n] <= durable[n]

(* W15 — a writer-visible state change leaves a journal record of its own.     *)
(* Refuted by JOURNAL="statusonly": the circuit-breaker idle only mails status. *)
W15_JournalCoversStateChange ==
  \A n \in Names :
    wstate[n] = "idle-breaker" => \E i \in 1..len[n] : logW[n][i] = "jbreaker"

(* W16 — a failed append does not damage the durable prefix. Refuted by        *)
(* AFAIL="rewrite".                                                           *)
W16_FailureKeepsDurablePrefix ==
  \A n \in Names : \A i \in 1..MaxLen : i <= durable[n] => logK[n][i] # "empty"

(* W17 — a torn tail costs at most the record glued into it: no READABLE       *)
(* record ever sits after an unreadable slot. Refuted by TORN="concat" (one    *)
(* appendFileSync per line, no leading newline).                              *)
W17_NoRecordAfterHole ==
  \A n \in Names : \A i, j \in 1..MaxLen :
    (i < j /\ logK[n][i] = "empty") => logK[n][j] = "empty"

=============================================================================
