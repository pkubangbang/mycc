--------------------------- MODULE C4concurrency --------------------------
(***************************************************************************)
(* C4 — CONCURRENCY, INCARNATION BOUNDARY AND TWO WRITERS (K1–K8).          *)
(*                                                                          *)
(* SELF-CONTAINED on purpose: WalSync.tla is being edited by the lead, so   *)
(* importing it makes this group unrunnable mid-flight. The writer/reader    *)
(* shape, variable names and action names follow WalSync.tla verbatim; only  *)
(* the dimensions this group needs are added.                               *)
(*                                                                          *)
(* NEW DIMENSIONS (each is a variant axis, default = the NEW PROTOCOL):     *)
(*   STALE          absent | present   a dead incarnation appends again      *)
(*   SHAREDFILE     shared | reset     teardown truncates the name's log     *)
(*   READERS        single | dual      a second replay driver runs           *)
(*   TEAR           on     | off       a crash mid-append tears the tail     *)
(*   TORN_FIX       repair | overwrite  how the next append treats a tear    *)
(*   RESPAWN_CLEARS no     | yes       a respawn clears the applied ledger   *)
(*   STAMP          on     | off       every record carries its identity     *)
(*   REPLAY_SCOPE   incarnation | log  which records a replay may apply      *)
(*   RETURN_GUARD   armed | raw        does returning require a receipt      *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS Names, MaxLen, MaxInc, MaxQ, MaxStep
CONSTANTS SOURCE, KEY, DEATH, VISIBLE
CONSTANTS STALE, SHAREDFILE, READERS, TEAR, TORN_FIX, RESPAWN_CLEARS, STAMP
CONSTANTS REPLAY_SCOPE, RETURN_GUARD, RESPAWN_TEAR

ASSUME Names # {}
ASSUME MaxLen \in Nat /\ MaxLen >= 2
ASSUME MaxInc \in Nat /\ MaxInc >= 2
ASSUME MaxQ \in Nat /\ MaxQ >= 1
ASSUME MaxStep \in Nat /\ MaxStep >= 5
ASSUME SOURCE \in {"log", "wire"}
ASSUME KEY \in {"name", "name+inc"}
ASSUME DEATH \in {"recorded", "silent"}
ASSUME VISIBLE \in {"log", "wire"}
ASSUME STALE \in {"absent", "present"}
ASSUME SHAREDFILE \in {"shared", "reset"}
ASSUME READERS \in {"single", "dual"}
ASSUME TEAR \in {"on", "off"}
ASSUME TORN_FIX \in {"repair", "overwrite"}
ASSUME RESPAWN_CLEARS \in {"no", "yes"}
ASSUME STAMP \in {"on", "off"}
ASSUME REPLAY_SCOPE \in {"incarnation", "log"}
ASSUME RETURN_GUARD \in {"armed", "raw"}
ASSUME RESPAWN_TEAR \in {"drop", "keep"}

VARIABLES
  logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
  syncQ, wire, wDone, inInterval, asserted, armed, ret, step

vars == <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
          syncQ, wire, wDone, inInterval, asserted, armed, ret, step>>

Keys == {<<nn, k>> : nn \in Names, k \in 0..MaxInc}

Zeroes == [n \in Names |-> 0]
Falses == [n \in Names |-> FALSE]
NothingArr == [n \in Names |-> "nothing"]
PendingArr == [n \in Names |-> "pending"]
NoLog == [n \in Names |-> [i \in 1..MaxLen |-> "empty"]]
NoStamps == [n \in Names |-> [i \in 1..MaxLen |-> 0]]

K(n) == IF KEY = "name" THEN <<n, 0>> ELSE <<n, inc[n]>>

Init ==
  /\ logK = NoLog
  /\ logI = NoStamps
  /\ len = Zeroes
  /\ inc = [n \in Names |-> 1]
  /\ alive = [n \in Names |-> TRUE]
  /\ cur = [k \in Keys |-> 0]
  /\ ledger = NothingArr
  /\ ledgerI = Zeroes
  /\ seen = Zeroes
  /\ torn = Falses
  /\ syncQ = <<>>
  /\ wire = NothingArr
  /\ wDone = Falses
  /\ inInterval = Falses
  /\ asserted = PendingArr
  /\ armed = FALSE
  /\ ret = FALSE
  /\ step = 0

(***************************************************************************)
(* WRITER                                                                   *)
(***************************************************************************)
CanAppend(n) == alive[n] /\ len[n] < MaxLen
NotTorn(n) == TORN_FIX = "overwrite" \/ ~torn[n]

FeedQ(n, i) ==
  IF SOURCE = "log" \/ Len(syncQ) >= MaxQ
     THEN syncQ
     ELSE Append(syncQ, <<n, inc[n], i>>)

Write(n, k) ==
  /\ CanAppend(n)
  /\ NotTorn(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = k]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n]]
        /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ syncQ' = FeedQ(n, i)
        /\ UNCHANGED <<inc, alive, cur, ledger, ledgerI, seen, wire, wDone,
                       inInterval, asserted, armed, ret, step>>

WritePhaseEnd(n) ==
  /\ CanAppend(n)
  /\ NotTorn(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = "done"]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n]]
        /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ syncQ' = FeedQ(n, i)
        /\ inInterval' = [inInterval EXCEPT ![n] = ret = FALSE]
        /\ UNCHANGED <<inc, alive, cur, ledger, ledgerI, seen, wire, wDone,
                       asserted, armed, ret, step>>

DieRecorded(n) ==
  /\ DEATH = "recorded"
  /\ CanAppend(n)
  /\ NotTorn(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = "dead"]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n]]
        /\ len' = [len EXCEPT ![n] = i]
        /\ alive' = [alive EXCEPT ![n] = FALSE]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ syncQ' = FeedQ(n, i)
        /\ UNCHANGED <<inc, cur, ledger, ledgerI, seen, wire, wDone,
                       inInterval, asserted, armed, ret, step>>

DieSilent(n) ==
  /\ DEATH = "silent"
  /\ alive[n]
  /\ alive' = [alive EXCEPT ![n] = FALSE]
  /\ UNCHANGED <<logK, logI, len, inc, cur, ledger, ledgerI, seen, torn,
                 syncQ, wire, wDone, inInterval, asserted, armed, ret, step>>

(* The crash mid-append: the slot is claimed but holds no record. *)
TearTail(n) ==
  /\ TEAR = "on"
  /\ CanAppend(n)
  /\ ~torn[n]
  /\ LET i == len[n] + 1
     IN /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = TRUE]
        /\ logK' = [logK EXCEPT ![n][i] = "empty"]
        /\ logI' = [logI EXCEPT ![n][i] = 0]
        /\ UNCHANGED <<inc, alive, cur, ledger, ledgerI, seen, syncQ, wire,
                       wDone, inInterval, asserted, armed, ret, step>>

(* A stale writer: the PREVIOUS incarnation was declared dead but its loop is
   still running and appends one more phase end, stamped with the OLD id. *)
StaleAppend(n) ==
  /\ STALE = "present"
  /\ inc[n] > 1
  /\ CanAppend(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = "done"]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n] - 1]
        /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ UNCHANGED <<inc, alive, cur, ledger, ledgerI, seen, syncQ, wire,
                       wDone, inInterval, asserted, armed, ret, step>>

(* A record written without its identity stamp. *)
UnstampedAppend(n) ==
  /\ STAMP = "off"
  /\ CanAppend(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = "done"]
        /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ UNCHANGED <<logI, inc, alive, cur, ledger, ledgerI, seen, syncQ,
                       wire, wDone, inInterval, asserted, armed, ret, step>>

Respawn(n) ==
  /\ ~alive[n]
  /\ inc[n] < MaxInc
  /\ inc' = [inc EXCEPT ![n] = inc[n] + 1]
  /\ alive' = [alive EXCEPT ![n] = TRUE]
  /\ torn' = [torn EXCEPT ![n] = FALSE]
  /\ inInterval' = [inInterval EXCEPT ![n] = FALSE]
  /\ ledger' = IF RESPAWN_CLEARS = "yes"
                 THEN [ledger EXCEPT ![n] = "nothing"] ELSE ledger
  /\ ledgerI' = IF RESPAWN_CLEARS = "yes"
                  THEN [ledgerI EXCEPT ![n] = 0] ELSE ledgerI
  /\ len' = IF RESPAWN_TEAR = "drop"
              THEN [len EXCEPT ![n] = (IF torn[n] THEN len[n] - 1 ELSE len[n])] ELSE len
  /\ UNCHANGED <<logK, logI, len, cur, seen, syncQ, wire, wDone, asserted,
                 armed, ret, step>>

(* Teardown truncates the name's log (`clearUnread`: truncateSync) and no code
   resets the cursor with it. *)
TruncateLog(n) ==
  /\ SHAREDFILE = "reset"
  /\ logK' = [logK EXCEPT ![n] = [i \in 1..MaxLen |-> "empty"]]
  /\ logI' = [logI EXCEPT ![n] = [i \in 1..MaxLen |-> 0]]
  /\ len' = [len EXCEPT ![n] = 0]
  /\ torn' = [torn EXCEPT ![n] = FALSE]
  /\ UNCHANGED <<inc, alive, cur, ledger, ledgerI, seen, syncQ, wire, wDone,
                 inInterval, asserted, armed, ret, step>>

(***************************************************************************)
(* READER                                                                   *)
(***************************************************************************)
ReadableLen(n) == IF torn[n] THEN len[n] - 1 ELSE len[n]

ReadNext(n) ==
  /\ SOURCE = "log"
  /\ LET from == seen[n]
         hi == ReadableLen(n)
     IN /\ from < hi
        /\ seen' = [seen EXCEPT ![n] = from + 1]
        /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI,
                       torn, syncQ, wire, wDone, inInterval, asserted,
                       armed, ret, step>>

ApplyNext(n) ==
  /\ SOURCE = "log"
  /\ LET i == seen[n]
         hi == ReadableLen(n)
     IN /\ i > cur[K(n)] /\ i <= hi
        /\ (REPLAY_SCOPE = "log" \/ logI[n][i] = inc[n])
        /\ ledger' = [ledger EXCEPT ![n] = logK[n][i]]
        /\ ledgerI' = [ledgerI EXCEPT ![n] = logI[n][i]]
        /\ cur' = [cur EXCEPT ![K(n)] = i]
        /\ UNCHANGED <<logK, logI, len, inc, alive, seen, torn, syncQ, wire,
                       wDone, inInterval, asserted, armed, ret, step>>

SendWire(n) ==
  /\ SOURCE = "wire" \/ VISIBLE = "wire"
  /\ alive[n]
  /\ wire' = [wire EXCEPT ![n] = (IF len[n] = 0 THEN "idle" ELSE logK[n][len[n]])]
  /\ wDone' = [wDone EXCEPT ![n] =
        wDone[n] \/ (len[n] > 0 /\ logK[n][len[n]] = "done")]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen,
                 torn, syncQ, inInterval, asserted, armed, ret, step>>

ApplyWire(n) ==
  /\ SOURCE = "wire"
  /\ ledger' = [ledger EXCEPT ![n] = wire[n]]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledgerI, seen, torn,
                 syncQ, wire, wDone, inInterval, asserted, armed, ret, step>>

(* A second replay driver: an abandoned tm_await whose slice still runs. *)
Reader2Rewind(n) ==
  /\ READERS = "dual"
  /\ cur' = [cur EXCEPT ![K(n)] = 0]
  /\ UNCHANGED <<logK, logI, len, inc, alive, ledger, ledgerI, seen, torn,
                 syncQ, wire, wDone, inInterval, asserted, armed, ret, step>>

Reader2ClearsReceipt ==
  /\ READERS = "dual"
  /\ asserted' = PendingArr
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen,
                 torn, syncQ, wire, wDone, inInterval, armed, ret, step>>

(***************************************************************************)
(* RECEIPT                                                                  *)
(***************************************************************************)
AssertAll ==
  /\ asserted' = [n \in Names |->
        CASE inInterval[n] = FALSE -> "nothing"
          [] (IF VISIBLE = "wire" THEN wDone[n] ELSE ledger[n] = "done") -> "ended"
          [] OTHER -> "unobserved"]
  /\ armed' = TRUE
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen,
                 torn, syncQ, wire, wDone, inInterval, ret, step>>

StartInterval ==
  /\ ret = TRUE
  /\ inInterval' = Falses
  /\ ret' = FALSE
  /\ asserted' = PendingArr
  /\ armed' = FALSE
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen,
                 torn, syncQ, wire, wDone, step>>

ReturnWait ==
  /\ ret = FALSE
  /\ (RETURN_GUARD = "raw" \/ armed)
  /\ ret' = TRUE
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen,
                 torn, syncQ, wire, wDone, inInterval, asserted, armed, step>>

Tick ==
  /\ step < MaxStep
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen,
                 torn, syncQ, wire, wDone, inInterval, asserted, armed, ret>>

Next ==
  \/ \E n \in Names, k \in {"working", "idle"} : Write(n, k)
  \/ \E n \in Names : WritePhaseEnd(n)
  \/ \E n \in Names : DieRecorded(n)
  \/ \E n \in Names : DieSilent(n)
  \/ \E n \in Names : TearTail(n)
  \/ \E n \in Names : StaleAppend(n)
  \/ \E n \in Names : UnstampedAppend(n)
  \/ \E n \in Names : Respawn(n)
  \/ \E n \in Names : TruncateLog(n)
  \/ \E n \in Names : ReadNext(n)
  \/ \E n \in Names : ApplyNext(n)
  \/ \E n \in Names : SendWire(n)
  \/ \E n \in Names : ApplyWire(n)
  \/ \E n \in Names : Reader2Rewind(n)
  \/ Reader2ClearsReceipt
  \/ StartInterval
  \/ AssertAll
  \/ ReturnWait
  \/ Tick

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* CLAIMS — obligations of the NEW protocol.                                *)
(***************************************************************************)

(* K1 身份单调：一条日志里记录所属的化身号不随位置下降。重生后旧化身再写
   一条，就会在更高的位置留下更小的号。 *)
K1 ==
  \A n \in Names :
    \A i, j \in 1..len[n] :
      (i <= j /\ logK[n][i] # "empty" /\ logK[n][j] # "empty")
        => logI[n][i] <= logI[n][j]

(* K2 游标有界：重放游标不得越过日志末尾。日志被截断而游标不动，游标就会
   悬在末尾之外，之后每条记录都被当成"已应用"。 *)
K2 ==
  \A n \in Names : cur[K(n)] <= len[n]

(* K3 空日志即原点：日志为空时游标必须回到原点。 *)
K3 ==
  \A n \in Names : len[n] = 0 => cur[K(n)] = 0

(* K4 账本有读支撑：账本里的每个结局都必须有一次读把它读上来。 *)
K4 ==
  \A n \in Names : ledger[n] = "nothing" \/ cur[K(n)] > 0

(* K5 回执已物化：返回的回执不得是 pending——它必须已经针对本次区间算过。 *)
K5 ==
  ret => \A n \in Names : asserted[n] # "pending"

(* K6 可读即真记录：可读区间内的每个位置都必须是一条真记录，撕裂尾不得被
   当作可读，也不得被越过而留下洞。 *)
K6 ==
  \A n \in Names : \A i \in 1..ReadableLen(n) : logK[n][i] # "empty"

(* K7 结局归属当前化身：账本里的结局必须由当前化身的记录产生。 *)
K7 ==
  \A n \in Names : ledger[n] = "nothing" \/ ledgerI[n] = inc[n]

(* K8 记录带身份：每条可读记录都必须带写者身份，否则任何键都无法核对。 *)
K8 ==
  \A n \in Names :
    \A i \in 1..ReadableLen(n) : logK[n][i] = "empty" \/ logI[n][i] # 0

=============================================================================
