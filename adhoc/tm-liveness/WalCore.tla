------------------------ MODULE WalCore ------------------------
(***************************************************************************)
(* Companion to WalSync.tla. That module owns a writer that appends a        *)
(* `dead` record and a batch-draining reader; this one owns the three things *)
(* it does not model, and which decide whether WAL is a correct design at    *)
(* all:                                                                     *)
(*   - the log is a FILE that other actors truncate and rename (W7),         *)
(*   - the reader is not necessarily alone (W9),                             *)
(*   - a death can leave no record at all, and a torn tail is not a record. *)
(* W1-W6 are restated here over this smaller state so that the refuting      *)
(* configurations are one-variable changes.                                 *)
(*                                                                          *)
(* THE CHANNELS                                                             *)
(*   "wal"      Append lands in the log; the parent reads the log. The wake  *)
(*              is a hint and appears in no consequent.                     *)
(*   "ipc"      the pre-WAL design: the record exists ONLY on the wire, so   *)
(*              the log stays empty. State travels, order does not.         *)
(*   "ipc-log"  the durable truth exists AND a copy is on the wire, and the  *)
(*              parent still reads only the wire. This is the shape that     *)
(*              isolates a lost record: the log could answer, and the design *)
(*              does not ask.                                              *)
(*                                                                          *)
(* ABSTRACTION, DECLARED                                                    *)
(*   - A record is ONE token: "working" | "idle" | "done". `done` stands for *)
(*     every terminal outcome; reason/delivery are modelled in               *)
(*     WaitLedger.tla and are orthogonal to "can the parent's state be       *)
(*     wrong".                                                              *)
(*   - The log's order is physical (index = seq). A FILE READ IS ORDERED, so *)
(*     replay never consults a seq to stay monotone; only a WIRE needs one. *)
(*     That is the substantive content of W1 under "wal", not vacuity.      *)
(*   - NOT modelled: fsync, partial bytes inside a record, compaction that  *)
(*     preserves order, poll cadence as a clock, mailbox latency.           *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Names, MaxLen, MaxStep, CHANNEL, LOSS, SEQ, DEATH_MODE,
          TRIGGER, FILE_ID, READERS, RETURN_GATE, CONFLATE

ASSUME Names # {}
ASSUME MaxLen \in Nat /\ MaxLen >= 3
ASSUME MaxStep \in Nat /\ MaxStep >= 3
ASSUME CHANNEL \in {"wal", "ipc", "ipc-log"}
ASSUME LOSS \in {"none", "drop"}
ASSUME SEQ \in {"on", "off"}
(* "replay-visible" the parent concludes "died without an outcome".
   "status-only"    a dead teammate with no terminal record reads as still
                    running — indistinguishable from work in progress. *)
ASSUME DEATH_MODE \in {"replay-visible", "status-only"}
(* "poll-and-wake" the reader's own tick replays, so a lost wake is recovered.
   "wake-only"     only a wake replays, so a lost wake stalls it for good. *)
ASSUME TRIGGER \in {"poll-and-wake", "wake-only"}
(* "dedicated"  the log is its own file; nothing else truncates or renames it.
   "shared"     the log IS a file other actors mutate: capReadmail truncates
                it (mail.ts:355-365), clearUnread renames it away
                (team.ts:1114 -> mail.ts:101), collectMails renames it
                (mail.ts:251).                                                  *)
ASSUME FILE_ID \in {"dedicated", "shared"}
(* "single" one reader advances `cur`; "dual" an abandoned wait still drains. *)
ASSUME READERS \in {"single", "dual"}
(* The NEW-PROTOCOL obligation this constant decides: may a wait return a
   receipt that has not been materialised yet?
   "materialized"  the receipt is computed BEFORE the wait returns, so every
                   end inside the interval is already either "ended" or
                   "unobserved". This is what the protocol requires.
   "direct"        the wait returns at once and the receipt is whatever the
                   ledger happens to say. That is the shape which made W6/W9
                   unfalsifiable in WalSync.tla: `ret` became TRUE while
                   `asserted` was still "pending".                            *)
ASSUME RETURN_GATE \in {"materialized", "direct"}
(* Does the receipt distinguish "did not run in this interval" from "ran, but
   the parent cannot see the end"? Under the protocol it MUST: the first is
   silence, the second is a fault the lead has to see.
   "protocol"  inInterval => (ledger done ? "ended" : "unobserved")
               ~inInterval => "none"            -- genuine silence
   "conflate"  ledger done ? "ended" : "none"  -- both cases read as silence *)
ASSUME CONFLATE \in {"protocol", "conflate"}

KINDS == {"empty", "working", "idle", "done"}
Terminal == "done"

VARIABLES
  log,       \* [n -> [1..MaxLen -> KINDS]]  the durable records
  len,       \* [n -> 0..MaxLen]             how many are IN the log
  wsent,     \* [n -> 0..MaxLen]             how many were emitted
  wire,      \* [n -> SUBSET 1..MaxLen]      indices sitting on the wire
  cur,       \* [n -> 0..MaxLen]             the position `led` reflects
  led,       \* [n -> KINDS]                 what the PARENT believes
  wake,      \* [n -> BOOLEAN]               a hint is pending
  regressed, \* [n -> BOOLEAN]               sticky: cur moved BACKWARDS
  intact,    \* [n -> BOOLEAN]               nobody truncated/renamed the log
  alive,     \* [n -> BOOLEAN]               the writer process exists
  died,      \* [n -> BOOLEAN]               the parent observed the exit
  postDeath, \* [n -> BOOLEAN]               a Replay has run SINCE the exit
  verdict,   \* [n -> {"working","ended","died-no-terminal"}]
  asserted,  \* [n -> pending|none|ended|unobserved]  frozen into the receipt
  inInterval,\* [n -> BOOLEAN]               an end happened inside THIS wait
  closed,    \* BOOLEAN                      the interval stopped accepting ends
  ret,       \* BOOLEAN                      the wait has returned
  step       \* 0..MaxStep                   one step per action

vars == <<log, len, wsent, wire, cur, led, wake, regressed, intact,
          alive, died, postDeath, verdict, asserted, inInterval, closed, ret, step>>

NoneLog == [n \in Names |-> [i \in 1..MaxLen |-> "empty"]]
Zeroes == [n \in Names |-> 0]
AllFalse == [n \in Names |-> FALSE]
EmptySets == [n \in Names |-> {}]

TypeOK ==
  /\ log \in [Names -> [1..MaxLen -> KINDS]]
  /\ len \in [Names -> 0..MaxLen]
  /\ wsent \in [Names -> 0..MaxLen]
  /\ wire \in [Names -> SUBSET 1..MaxLen]
  /\ cur \in [Names -> 0..MaxLen]
  /\ led \in [Names -> KINDS]
  /\ wake \in [Names -> BOOLEAN]
  /\ regressed \in [Names -> BOOLEAN]
  /\ intact \in [Names -> BOOLEAN]
  /\ alive \in [Names -> BOOLEAN]
  /\ died \in [Names -> BOOLEAN]
  /\ postDeath \in [Names -> BOOLEAN]
  /\ verdict \in [Names -> {"working", "ended", "died-no-terminal"}]
  /\ asserted \in [Names -> {"pending", "none", "ended", "unobserved"}]
  /\ ret \in BOOLEAN
  /\ inInterval \in [Names -> BOOLEAN]
  /\ closed \in BOOLEAN
  /\ step \in 0..MaxStep

Init ==
  /\ log = NoneLog
  /\ len = Zeroes
  /\ wsent = Zeroes
  /\ wire = EmptySets
  /\ cur = Zeroes
  /\ led = [n \in Names |-> "empty"]
  /\ wake = AllFalse
  /\ regressed = AllFalse
  /\ intact = [n \in Names |-> TRUE]
  /\ alive = [n \in Names |-> TRUE]
  /\ died = AllFalse
  /\ postDeath = AllFalse
  /\ verdict = [n \in Names |-> "working"]
  /\ asserted = [n \in Names |-> "pending"]
  /\ inInterval = [n \in Names |-> FALSE]
  /\ closed = FALSE
  /\ ret = FALSE
  /\ step = 0

RecAt(n, i) == IF i = 0 THEN "empty" ELSE log[n][i]
LastRec(n) == RecAt(n, len[n])

HasTerminalInLog(n) == \E i \in 1..len[n] : log[n][i] = Terminal

ExpectedVerdict(n) ==
  IF led[n] = Terminal THEN "ended"
  ELSE IF died[n] THEN "died-no-terminal"
  ELSE "working"

VerdictFrom(n, r) ==
  IF r = Terminal THEN "ended"
  ELSE IF DEATH_MODE = "status-only" THEN "working"
  ELSE IF died[n] THEN "died-no-terminal"
  ELSE "working"

(***************************************************************************)
(* Append — the writer records a status or an outcome. `wal` and `ipc-log`  *)
(* make it durable at once; `ipc` has no log and puts it on the wire only. *)
(***************************************************************************)
Append(n, v) ==
  /\ step < MaxStep
  /\ alive[n]
  /\ v \in {"working", "idle", Terminal}
  /\ wsent[n] < MaxLen
  /\ log' = [log EXCEPT ![n][wsent[n] + 1] = v]
  /\ wsent' = [wsent EXCEPT ![n] = wsent[n] + 1]
  /\ len' = IF CHANNEL = "ipc" THEN len
             ELSE [len EXCEPT ![n] = wsent[n] + 1]
  /\ wire' = IF CHANNEL = "wal" THEN wire
               ELSE [wire EXCEPT ![n] = wire[n] \cup {wsent[n] + 1}]
  /\ inInterval' = IF v = Terminal /\ ~closed THEN [inInterval EXCEPT ![n] = TRUE] ELSE inInterval
  /\ step' = step + 1
  /\ UNCHANGED <<cur, led, wake, regressed, intact, alive, died, postDeath, verdict,
                 asserted, ret, closed>>

(***************************************************************************)
(* EmitWake / DropWake — the hint. No consequent below mentions `wake`, so  *)
(* losing or reordering one can only change WHEN the parent learns.        *)
(***************************************************************************)
EmitWake(n) ==
  /\ step < MaxStep
  /\ alive[n]
  /\ wake' = [wake EXCEPT ![n] = TRUE]
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, wire, cur, led, regressed, intact,
                 alive, died, postDeath, verdict, asserted, ret, inInterval, closed>>

DropWake(n) ==
  /\ LOSS = "drop"
  /\ step < MaxStep
  /\ wake[n]
  /\ wake' = [wake EXCEPT ![n] = FALSE]
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, wire, cur, led, regressed, intact,
                 alive, died, postDeath, verdict, asserted, ret, inInterval, closed>>

(***************************************************************************)
(* Replay — drains the LOG to its tail. A file read returns an ordered      *)
(* prefix, so the drain target is len[n] and no seq is consulted: that is   *)
(* why W1 holds under "wal" for every LOSS and SEQ setting.                 *)
(***************************************************************************)
ReplayCore(n) ==
  /\ cur' = [cur EXCEPT ![n] = len[n]]
  /\ led' = [led EXCEPT ![n] = LastRec(n)]
  /\ verdict' = [verdict EXCEPT ![n] = VerdictFrom(n, LastRec(n))]
  /\ regressed' = [regressed EXCEPT ![n] = (regressed[n] \/ len[n] < cur[n])]
  /\ postDeath' = [postDeath EXCEPT ![n] = (postDeath[n] \/ died[n])]
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, wire, intact, alive, died, asserted, ret, inInterval, closed>>

ReplayOnWake(n) ==
  /\ CHANNEL /= "ipc"
  /\ step < MaxStep
  /\ wake[n]
  /\ wake' = [wake EXCEPT ![n] = FALSE]
  /\ ReplayCore(n)

ReplayOnPoll(n) ==
  /\ CHANNEL /= "ipc"
  /\ TRIGGER = "poll-and-wake"
  /\ step < MaxStep
  /\ UNCHANGED wake
  /\ ReplayCore(n)

(***************************************************************************)
(* DeliverIpc — the OLD read path: the record arrives on the wire and the    *)
(* parent applies it. SEQ="off" means it cannot tell a stale message from a  *)
(* fresh one, so an older record can replace a newer one (W1); under "ipc"   *)
(* there is no log to check the payload against, so the ledger can hold a    *)
(* state the durable truth does not contain (W2/W5).                        *)
(***************************************************************************)
DeliverIpc(n, i) ==
  /\ CHANNEL /= "wal"
  /\ step < MaxStep
  /\ i \in wire[n]
  /\ (SEQ = "on" => i > cur[n])
  /\ cur' = [cur EXCEPT ![n] = i]
  /\ led' = [led EXCEPT ![n] = log[n][i]]
  /\ verdict' = [verdict EXCEPT ![n] = VerdictFrom(n, log[n][i])]
  /\ regressed' = [regressed EXCEPT ![n] = (regressed[n] \/ i < cur[n])]
  /\ wire' = [wire EXCEPT ![n] = wire[n] \ {i}]
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, wake, intact, alive, died, postDeath, asserted, ret, inInterval, closed>>

(* A wire record that never arrives. Under "ipc-log" the log still holds it *)
(* and a Replay would recover it — which this design never performs.       *)
DropIpc(n, i) ==
  /\ CHANNEL /= "wal"
  /\ LOSS = "drop"
  /\ step < MaxStep
  /\ i \in wire[n]
  /\ wire' = [wire EXCEPT ![n] = wire[n] \ {i}]
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, cur, led, wake, regressed, intact,
                 alive, died, postDeath, verdict, asserted, ret, inInterval, closed>>

(***************************************************************************)
(* THE TWO WAYS APPEND-ONLY DIES. Both are operations of the mailbox that    *)
(* owns the same file, and both are disabled when the WAL is its own file.  *)
(*                                                                          *)
(* TruncateLog  capReadmail rewrites the log shorter (mail.ts:355-365).     *)
(* RenameLog    clearUnread renames it away (team.ts:1114 -> mail.ts:101);  *)
(*              collectMails does the same (mail.ts:251). The writer's next *)
(*              append creates a NEW file at the old path, so the reader's   *)
(*              cursor now refers to a file that no longer exists.          *)
(***************************************************************************)
TruncateLog(n) ==
  /\ FILE_ID = "shared"
  /\ step < MaxStep
  /\ len[n] > 0
  /\ len' = [len EXCEPT ![n] = len[n] - 1]
  /\ intact' = [intact EXCEPT ![n] = FALSE]
  /\ cur' = [cur EXCEPT ![n] = IF cur[n] > len[n] - 1 THEN len[n] - 1 ELSE cur[n]]
  /\ regressed' = [regressed EXCEPT ![n] = (regressed[n] \/ cur[n] > len[n] - 1)]
  /\ step' = step + 1
  /\ UNCHANGED <<log, wsent, wire, led, wake, alive, died, postDeath, verdict, asserted, ret, inInterval, closed>>

RenameLog(n) ==
  /\ FILE_ID = "shared"
  /\ step < MaxStep
  /\ len[n] > 0
  /\ len' = [len EXCEPT ![n] = 0]
  /\ intact' = [intact EXCEPT ![n] = FALSE]
  /\ cur' = [cur EXCEPT ![n] = 0]
  /\ regressed' = [regressed EXCEPT ![n] = (regressed[n] \/ cur[n] > 0)]
  /\ step' = step + 1
  /\ UNCHANGED <<log, wsent, wire, led, wake, alive, died, postDeath, verdict, asserted, ret, inInterval, closed>>

(***************************************************************************)
(* Death — the writer is gone. ObserveDeath — the parent saw the exit,      *)
(* which is a process event: reliable, out of band, not a wire message.    *)
(***************************************************************************)
Death(n) ==
  /\ step < MaxStep
  /\ alive[n]
  /\ alive' = [alive EXCEPT ![n] = FALSE]
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, wire, cur, led, wake, regressed, intact,
                 died, postDeath, verdict, asserted, ret, inInterval, closed>>

ObserveDeath(n) ==
  /\ step < MaxStep
  /\ ~alive[n]
  /\ ~died[n]
  /\ died' = [died EXCEPT ![n] = TRUE]
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, wire, cur, led, wake, regressed, intact,
                 alive, postDeath, verdict, asserted, ret, inInterval, closed>>

(***************************************************************************)
(* ZombieReplay — a SECOND reader: an ESC-abandoned wait drains to a prefix *)
(* it computed earlier, after the live reader moved past it. The visible     *)
(* prefix becomes the intersection of the two positions, so the ledger can  *)
(* regress AFTER the parent already reported a newer state. Disabled under   *)
(* READERS="single", which is what makes W2's premise honest.              *)
(***************************************************************************)
ZombieReplay(n, e) ==
  /\ READERS = "dual"
  /\ CHANNEL /= "ipc"
  /\ step < MaxStep
  /\ e \in 0..len[n]
  /\ e < cur[n]
  /\ cur' = [cur EXCEPT ![n] = e]
  /\ led' = [led EXCEPT ![n] = RecAt(n, e)]
  /\ verdict' = [verdict EXCEPT ![n] = VerdictFrom(n, RecAt(n, e))]
  /\ regressed' = [regressed EXCEPT ![n] = TRUE]
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, wire, wake, intact, alive, died, postDeath, asserted, ret, inInterval, closed>>

(***************************************************************************)
(* MaterialiseReceipt — the ONLY action that writes `asserted`. It is kept
   apart from WaitEnd on purpose: if one step both read the evidence and froze
   the conclusion, every claim about the receipt would be a restatement of this
   definition instead of a constraint on the protocol.
   "ended" is asserted only from the ledger; an end the ledger does not
   explain is "unobserved" — a fault the lead must see, never silence.       *)
MaterialiseReceipt ==
  /\ step < MaxStep
  /\ closed
  /\ \A n \in Names : asserted[n] = "pending"
  /\ asserted' = [n \in Names |->
        IF led[n] = Terminal THEN "ended"
        ELSE IF CONFLATE = "conflate" THEN "none"
        ELSE IF inInterval[n] THEN "unobserved"
        ELSE "none"]
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, wire, cur, led, wake, regressed, intact,
                 alive, died, postDeath, verdict, ret, inInterval, closed>>

CloseInterval ==
  /\ step < MaxStep
  /\ ~closed
  /\ closed' = TRUE
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, wire, cur, led, wake, regressed, intact,
                 alive, died, postDeath, verdict, asserted, inInterval, closed, ret>>

(* WaitEnd — the wait hands the receipt back. Under the protocol
   (RETURN_GATE="materialized") it may NOT return while an assertion is still
   "pending": a returned receipt must already answer for every teammate.
   "direct" lets it return anyway, which is the pre-protocol shape.           *)
WaitEnd ==
  /\ step < MaxStep
  /\ ~ret
  /\ ( RETURN_GATE = "direct" \/ \A n \in Names : asserted[n] # "pending" )
  /\ ret' = TRUE
  /\ step' = step + 1
  /\ UNCHANGED <<log, len, wsent, wire, cur, led, wake, regressed, intact,
                 alive, died, postDeath, verdict, asserted, inInterval, closed>>

Next ==
  \/ \E n \in Names, v \in {"working", "idle", Terminal} : Append(n, v)
  \/ \E n \in Names : EmitWake(n)
  \/ \E n \in Names : DropWake(n)
  \/ \E n \in Names : ReplayOnWake(n)
  \/ \E n \in Names : ReplayOnPoll(n)
  \/ \E n \in Names, i \in 1..MaxLen : DeliverIpc(n, i)
  \/ \E n \in Names, i \in 1..MaxLen : DropIpc(n, i)
  \/ \E n \in Names : TruncateLog(n)
  \/ \E n \in Names : RenameLog(n)
  \/ \E n \in Names : Death(n)
  \/ \E n \in Names : ObserveDeath(n)
  \/ \E n \in Names, e \in 0..MaxLen : ZombieReplay(n, e)
  \/ CloseInterval
  \/ MaterialiseReceipt
  \/ WaitEnd

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* W1 — ReplayIsMonotone                                                    *)
(*   `cur` never moves backwards, so a record already applied is never      *)
(*   replaced by an older one. Stated over the sticky flag, so it covers    *)
(*   the run and not one transition. Scoped by `intact` because truncation  *)
(*   can legitimately force the cursor back — that is W7's subject, and     *)
(*   without the scope W1 would be refuted by a defect it is not about.    *)
(***************************************************************************)
ReplayIsMonotone ==
  \A n \in Names : (intact[n] /\ READERS = "single") => ~regressed[n]

(***************************************************************************)
(* W2 — LedgerIsPrefixOfLog                                                *)
(*   What the parent believes is the log's prefix ending at `cur`, and      *)
(*   `cur` never points past the log. The premise is ONE reader: with a     *)
(*   second reader the visible prefix is the intersection of two cursors    *)
(*   (W9), and the statement would be false — a premise has to be stated,   *)
(*   not assumed.                                                          *)
(***************************************************************************)
LedgerIsPrefixOfLog ==
  \A n \in Names :
    (intact[n] /\ READERS = "single") =>
      /\ cur[n] <= len[n]
      /\ led[n] = RecAt(n, cur[n])

(***************************************************************************)
(* W3 — WakeLossBoundedLatency                                             *)
(*   Having caught up, the parent agrees with the log, and `wake` appears   *)
(*   nowhere in the consequent: its delivery, loss or order can only delay. *)
(*   The bound (one poll tick plus one Replay) is W6's subject, because an  *)
(*   invariant cannot say "eventually".                                    *)
(*   This claim says NOTHING about losing a record — see W6.                *)
(***************************************************************************)
WakeLossBoundedLatency ==
  \A n \in Names : cur[n] = len[n] => led[n] = LastRec(n)

(***************************************************************************)
(* W4 — DeathIsObservable (weak form)                                      *)
(*   Once the writer is gone and the parent has drained, its conclusion     *)
(*   must be built from the log's content: no terminal record plus a known *)
(*   death reads as "died without an outcome", never as still running. It   *)
(*   does NOT promise the parent can name an outcome — a death during the   *)
(*   append leaves none to name.                                          *)
(***************************************************************************)
DeathIsObservable ==
  \A n \in Names :
    (died[n] /\ postDeath[n] /\ cur[n] = len[n] /\ ~HasTerminalInLog(n))
      => verdict[n] = "died-no-terminal"

(***************************************************************************)
(* W5 — ReceiptSoundUnderAnyInterleaving                                   *)
(*   Every "ended" the receipt asserts is backed by a terminal record in the *)
(*   log. Omitting one is allowed (information late); asserting one the log *)
(*   does not contain is not.                                              *)
(***************************************************************************)
ReceiptSoundUnderAnyInterleaving ==
  ret =>
    \A n \in Names : asserted[n] = "ended" => HasTerminalInLog(n)

(***************************************************************************)
(* N2a — ReceiptIsMaterialisedBeforeReturn                                  *)
(*   PROTOCOL OBLIGATION. A returned receipt has already answered for every  *)
(*   teammate: no assertion is left "pending". Without this, the wait can    *)
(*   hand the lead a receipt whose entries are still being computed, and any *)
(*   statement about the receipt becomes untestable — the defect that made   *)
(*   W6/W9 unfalsifiable in WalSync.tla.                                    *)
(*   Refuted by RETURN_GATE="direct" (the wait returns on stale `pending`).  *)
(***************************************************************************)
ReceiptIsMaterialisedBeforeReturn ==
  ret => \A n \in Names : asserted[n] # "pending"

(***************************************************************************)
(* N2b — NoSilentDropInsideInterval                                         *)
(*   PROTOCOL OBLIGATION. An end that happened inside the interval is never  *)
(*   reported as "nothing": it is either "ended" (backed by a record) or     *)
(*   "unobserved" (a fault the lead sees). Silence is only allowed for a     *)
(*   teammate whose interval never opened.                                  *)
(*   Refuted when MaterialiseReceipt writes "none" for an end it cannot     *)
(*   see, i.e. if the receipt conflates "did not run" with "ran, unobserved". *)
(***************************************************************************)
NoSilentDropInsideInterval ==
  ret =>
    \A n \in Names :
      (inInterval[n] /\ HasTerminalInLog(n)) => asserted[n] # "none"

(***************************************************************************)
(* N5 — RecordLossNeedsAReplay                                              *)
(*   A design whose reader never opens the log cannot recover a lost        *)
(*   record: its cursor stays behind for good. So whenever the log is       *)
(*   ahead, the reader must be one that reads it. This is the claim W3 does *)
(*   NOT make, and it is the one that fails for "state on the wire only".  *)
(***************************************************************************)
RecordLossNeedsAReplay ==
  \A n \in Names : cur[n] < len[n] => CHANNEL /= "ipc-log"

(***************************************************************************)
(* W7 — WalNeedsItsOwnFile                                                 *)
(*   Append-only survives only if nothing else mutates the file. Sharing it *)
(*   with the mailbox makes W1/W2 false. Refuted by FILE_ID="shared".      *)
(***************************************************************************)
WalNeedsItsOwnFile ==
  \A n \in Names : intact[n]

(***************************************************************************)
(* W9 — SingleReaderIsAPremise                                             *)
(*   With two readers the ledger regresses after being correct. Refuted by  *)
(* READERS="dual". Widening W2 past this needs a reader generation.        *)
(***************************************************************************)
SingleReaderIsAPremise ==
  \A n \in Names : ~regressed[n]

=============================================================================