------------------------ MODULE IpcLifecycle ------------------------
(***************************************************************************)
(* rev-r6-ipc-lifecycle — the IPC-LIFECYCLE dimension of the WAL model.    *)
(*                                                                          *)
(* WalSync.tla models a record as ONE token ("working"|"idle"|"done"), so   *)
(* it cannot express the shape this review is about: in the product ONE     *)
(* `terminal_idle` IPC carries BOTH the status flip and the terminal        *)
(* reason (src/context/child/ipc-helpers.ts:186-199, consumed at            *)
(* src/context/parent/team.ts:448-476), while `status` carries the status    *)
(* alone (team.ts:383-390) and the legacy `terminal_reason` carries the      *)
(* reason alone (team.ts:412-446). A one-token record collapses all three   *)
(* into one, so every claim of the form "the parent saw idle but holds no   *)
(* outcome" is INEXPRESSIBLE — the model is vacuously safe on exactly the    *)
(* defect class this review found. Hence: separate facts (stat / ledg /      *)
(* deliv) plus the lifecycle events the product really has.                 *)
(*                                                                          *)
(* Modelled lifecycle events and where they come from:                      *)
(*   NotifyTerminal   the terminal signal reaches the parent BEFORE the      *)
(*                    record is applied — the window `terminalReportsIn-     *)
(*                    Flight` (team.ts:142) exists to guess.                *)
(*   ObserveDeath     team.ts:301-305 writes status DIRECTLY, out of band,   *)
(*                    without appending any record.                         *)
(*   DeliverOutOfOrder team.ts:280-282 fires `void handleChildMessage(...)`, *)
(*                    so two bodies may complete out of arrival order.      *)
(*   KillMidAppend    shared/mail.ts:284-289 — a torn tail is not a record.  *)
(*   ZombieReplay     core.ts:1205-1211 does not cancel the operation, so an *)
(*                    ESC-abandoned wait keeps polling.                     *)
(*   Respawn          state-wal.ts:59 keys the log on `name` ALONE, so a     *)
(*                    reused name reads the dead incarnation's records.     *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Names, MaxStep, CHANNEL, ATOMICITY, MARK, EXIT_WRITES, WALKEY,
          HANDLER, TORN, READERS, DELIV_SOURCE

ASSUME Names # {}
ASSUME MaxStep \in Nat /\ MaxStep >= 3
(* "wal" the parent replays a durable log; "ipc" state rides the wire.      *)
ASSUME CHANNEL \in {"wal", "ipc"}
(* "atomic" one message carries status+reason (sendTerminalIdle)
   "split"  the status flip and the reason arrive as separate messages      *)
ASSUME ATOMICITY \in {"atomic", "split"}
(* Who clears terminalReportsInFlight (team.ts:142,404,471).
   "cleared-on-replay"  the apply step clears it — replay already knows
   "cleared-on-working" today's code: only a NEW `working` clears it, so a
                        dead or respawned name keeps the mark forever       *)
ASSUME MARK \in {"cleared-on-replay", "cleared-on-working"}
(* "none"   the exit handler records death only
   "direct" team.ts:301-305 writes a status no record accounts for          *)
ASSUME EXIT_WRITES \in {"none", "direct"}
(* "name+inc" a respawn starts a fresh segment (len reset)
   "name"     state-wal.ts:59 -> state-${name}.wal.jsonl, one file forever  *)
ASSUME WALKEY \in {"name+inc", "name"}
(* "arrival" message bodies complete in arrival order
   "async"   `void handleChildMessage(...)` lets them complete out of order *)
ASSUME HANDLER \in {"arrival", "async"}
(* "skip"    a torn tail is not a record (shared/mail.ts:284-289)
   "trusted" the partial line is read as the outcome                        *)
ASSUME TORN \in {"skip", "trusted"}
(* "single" one reader owns the cursor; "dual" an ESC zombie reader remains *)
ASSUME READERS \in {"single", "dual"}
(* "record"    delivered/failed is copied from the record the writer emitted
   "inferred"  the reader marks an applied terminal report as delivered
               without consulting what the writer observed (the defect the
               writer-side `delivery` field exists to prevent)              *)
ASSUME DELIV_SOURCE \in {"record", "inferred"}

RECS == {"empty", "w", "i", "d"}
Terminal == "d"

VARIABLES
  rec, rinc, len, wsent, pending, wake, cursor, stat, ledg, deliv, inflight,
  tornTail, alive, deathSeen, inc, regressed, ooo, step

vars == <<rec, rinc, len, wsent, pending, wake, cursor, stat, ledg, deliv,
          inflight, tornTail, alive, deathSeen, inc, regressed, ooo, step>>

IncOf(n, i) == IF i = 0 THEN 0 ELSE rinc[n][i]

ReadableLen(n) ==
  IF TORN = "skip" /\ tornTail[n] /\ len[n] > 0 THEN len[n] - 1 ELSE len[n]

ReadableRec(n, i) ==
  IF i = 0 THEN "empty"
  ELSE IF i <= ReadableLen(n) THEN rec[n][i]
  ELSE IF TORN = "trusted" /\ tornTail[n] /\ i = len[n] THEN rec[n][i]
  ELSE "empty"

LastReadable(n) == ReadableRec(n, ReadableLen(n))

TypeOK ==
  /\ rec \in [Names -> [1..3 -> RECS]]
  /\ rinc \in [Names -> [1..3 -> 0..2]]
  /\ len \in [Names -> 0..3]
  /\ wsent \in [Names -> 0..3]
  /\ pending \in [Names -> SUBSET 1..3]
  /\ wake \in [Names -> BOOLEAN]
  /\ cursor \in [Names -> 0..3]
  /\ stat \in [Names -> {"none", "working", "idle", "shutdown", "failed"}]
  /\ ledg \in [Names -> RECS]
  /\ deliv \in [Names -> {"none", "delivered", "failed"}]
  /\ inflight \in [Names -> BOOLEAN]
  /\ tornTail \in [Names -> BOOLEAN]
  /\ alive \in [Names -> BOOLEAN]
  /\ deathSeen \in [Names -> BOOLEAN]
  /\ inc \in [Names -> 0..2]
  /\ regressed \in [Names -> BOOLEAN]
  /\ ooo \in [Names -> BOOLEAN]
  /\ step \in 0..MaxStep

Init ==
  /\ rec = [n \in Names |-> [i \in 1..3 |-> "empty"]]
  /\ rinc = [n \in Names |-> [i \in 1..3 |-> 0]]
  /\ len = [n \in Names |-> 0]
  /\ wsent = [n \in Names |-> 0]
  /\ pending = [n \in Names |-> {}]
  /\ wake = [n \in Names |-> FALSE]
  /\ cursor = [n \in Names |-> 0]
  /\ stat = [n \in Names |-> "none"]
  /\ ledg = [n \in Names |-> "empty"]
  /\ deliv = [n \in Names |-> "none"]
  /\ inflight = [n \in Names |-> FALSE]
  /\ tornTail = [n \in Names |-> FALSE]
  /\ alive = [n \in Names |-> TRUE]
  /\ deathSeen = [n \in Names |-> FALSE]
  /\ inc = [n \in Names |-> 0]
  /\ regressed = [n \in Names |-> FALSE]
  /\ ooo = [n \in Names |-> FALSE]
  /\ step = 0

(***************************************************************************)
(* The writer. `dv` is the transport outcome the WRITER observed for the    *)
(* terminal record; it rides ON the record so the reader never guesses it   *)
(* (ipc-helpers.ts:157-166 passes `delivery` for exactly this reason).      *)
(***************************************************************************)
WriteRec(n, v, dv) ==
  /\ rec' = [rec EXCEPT ![n][wsent[n] + 1] = v]
  /\ rinc' = [rinc EXCEPT ![n][wsent[n] + 1] = inc[n]]
  /\ wsent' = [wsent EXCEPT ![n] = wsent[n] + 1]
  /\ len' = IF CHANNEL = "ipc" THEN len
             ELSE [len EXCEPT ![n] = wsent[n] + 1]
  /\ pending' = IF CHANNEL = "wal" THEN pending
                  ELSE [pending EXCEPT ![n] = pending[n] \cup {wsent[n] + 1}]
  /\ deliv' = IF v = Terminal /\ CHANNEL = "wal"
                THEN [deliv EXCEPT ![n] = dv] ELSE deliv
  /\ step' = step + 1
  /\ UNCHANGED <<wake, cursor, stat, ledg, inflight, tornTail, alive,
                 deathSeen, inc, regressed, ooo>>

EmitStatus(n) ==
  /\ step < MaxStep
  /\ alive[n]
  /\ wsent[n] < 3
  /\ WriteRec(n, "w", "none")

EmitTerminal(n, dv) ==
  /\ step < MaxStep
  /\ alive[n]
  /\ wsent[n] < 3
  /\ dv \in {"delivered", "failed"}
  /\ WriteRec(n, Terminal, dv)

(***************************************************************************)
(* The terminal SIGNAL reaches the parent. This is the window the in-flight *)
(* mark exists to cover: the signal is visible before the record is applied *)
(* (terminalReportsInFlight, team.ts:142).                                 *)
(***************************************************************************)
NotifyTerminal(n) ==
  /\ MARK = "cleared-on-working"
  /\ step < MaxStep
  /\ wsent[n] > 0
  /\ rec[n][wsent[n]] = Terminal
  /\ inflight' = [inflight EXCEPT ![n] = TRUE]
  /\ wake' = [wake EXCEPT ![n] = TRUE]
  /\ step' = step + 1
  /\ UNCHANGED <<rec, rinc, len, wsent, pending, cursor, stat, ledg, deliv,
                 tornTail, alive, deathSeen, inc, regressed, ooo>>

KillMidAppend(n) ==
  /\ step < MaxStep
  /\ alive[n]
  /\ wsent[n] > 0
  /\ rec[n][wsent[n]] = Terminal
  (* The parent has NOT applied that record yet: this is "killed while
     writing the outcome", not "wrote it, then died". *)
  /\ cursor[n] < wsent[n]
  /\ tornTail' = [tornTail EXCEPT ![n] = TRUE]
  /\ alive' = [alive EXCEPT ![n] = FALSE]
  /\ step' = step + 1
  /\ UNCHANGED <<rec, rinc, len, wsent, pending, wake, cursor, stat, ledg,
                 deliv, inflight, deathSeen, inc, regressed, ooo>>

(***************************************************************************)
(* Replay: apply the readable tail. Under the WAL design the APPLY step is  *)
(* what clears the in-flight mark, because the mark was only ever a guess    *)
(* about what replay now knows.                                            *)
(***************************************************************************)
ReplayCore(n) ==
  /\ cursor' = [cursor EXCEPT ![n] = ReadableLen(n)]
  /\ ledg' = [ledg EXCEPT ![n] = LastReadable(n)]
  /\ stat' = [stat EXCEPT ![n] =
       IF LastReadable(n) = Terminal THEN "idle"
       ELSE IF LastReadable(n) = "w" THEN "working"
       ELSE stat[n]]
  /\ inflight' = IF MARK = "cleared-on-replay"
                   THEN [inflight EXCEPT ![n] = FALSE] ELSE inflight
  /\ regressed' = [regressed EXCEPT ![n] =
       (regressed[n] \/ ReadableLen(n) < cursor[n])]
  /\ step' = step + 1

ReplayOnPoll(n) ==
  /\ CHANNEL /= "ipc"
  /\ step < MaxStep
  /\ ReplayCore(n)
  /\ UNCHANGED <<rec, rinc, len, wsent, pending, wake, deliv, tornTail,
                 alive, deathSeen, inc, ooo>>

ReplayOnWake(n) ==
  /\ CHANNEL /= "ipc"
  /\ step < MaxStep
  /\ wake[n]
  /\ wake' = [wake EXCEPT ![n] = FALSE]
  /\ ReplayCore(n)
  /\ UNCHANGED <<rec, rinc, len, wsent, pending, deliv, tornTail, alive,
                 deathSeen, inc, ooo>>

(***************************************************************************)
(* The old wire path, kept so ATOMICITY can be varied.
   "atomic" the ONE message carries reason AND status (terminal_idle).
   "split"  the reason arrives on one message, the status flip on another.  *)
(***************************************************************************)
DeliverReasonIpc(n) ==
  /\ CHANNEL = "ipc"
  /\ step < MaxStep
  /\ \E i \in pending[n] :
       /\ rec[n][i] = Terminal
       /\ cursor' = [cursor EXCEPT ![n] = i]
       /\ ledg' = [ledg EXCEPT ![n] = Terminal]
       /\ deliv' = [deliv EXCEPT ![n] = IF DELIV_SOURCE = "inferred" THEN "delivered" ELSE deliv[n]]
       /\ inflight' = [inflight EXCEPT ![n] = TRUE]
       /\ pending' = [pending EXCEPT ![n] = pending[n] \ {i}]
  /\ stat' = IF ATOMICITY = "atomic"
               THEN [stat EXCEPT ![n] = "idle"] ELSE stat
  /\ step' = step + 1
  /\ UNCHANGED <<rec, rinc, len, wsent, wake, tornTail, alive, deathSeen,
                 inc, regressed, ooo>>

(***************************************************************************)
(* split only: the STATUS flip lands while the reason is still pending.     *)
(***************************************************************************)
DeliverStatusIdleIpc(n) ==
  /\ CHANNEL = "ipc"
  /\ ATOMICITY = "split"
  /\ step < MaxStep
  /\ \E i \in pending[n] :
       /\ rec[n][i] = Terminal
       /\ stat' = [stat EXCEPT ![n] = "idle"]
       /\ pending' = [pending EXCEPT ![n] = pending[n] \ {i}]
  /\ step' = step + 1
  /\ UNCHANGED <<rec, rinc, len, wsent, wake, cursor, ledg, deliv, inflight,
                 tornTail, alive, deathSeen, inc, regressed, ooo>>

(***************************************************************************)
(* HANDLER="async": a body fired with `void` completes LATE, so a record    *)
(* older than the cursor is applied on top of a newer one.                  *)
(***************************************************************************)
DeliverOutOfOrderIpc(n) ==
  /\ CHANNEL = "ipc"
  /\ HANDLER = "async"
  /\ step < MaxStep
  /\ \E i \in pending[n] :
       /\ i < cursor[n]
       /\ ledg' = [ledg EXCEPT ![n] = rec[n][i]]
       /\ deliv' = [deliv EXCEPT ![n] = "delivered"]
       /\ ooo' = [ooo EXCEPT ![n] = TRUE]
       /\ pending' = [pending EXCEPT ![n] = pending[n] \ {i}]
  /\ step' = step + 1
  /\ UNCHANGED <<rec, rinc, len, wsent, wake, cursor, stat, inflight,
                 tornTail, alive, deathSeen, inc, regressed>>

(***************************************************************************)
(* Lifecycle.                                                              *)
(***************************************************************************)
Death(n) ==
  /\ step < MaxStep
  /\ alive[n]
  /\ alive' = [alive EXCEPT ![n] = FALSE]
  /\ step' = step + 1
  /\ UNCHANGED <<rec, rinc, len, wsent, pending, wake, cursor, stat, ledg,
                 deliv, inflight, tornTail, deathSeen, inc, regressed, ooo>>

ObserveDeath(n) ==
  /\ step < MaxStep
  /\ ~alive[n]
  /\ ~deathSeen[n]
  /\ deathSeen' = [deathSeen EXCEPT ![n] = TRUE]
  /\ stat' = IF EXIT_WRITES = "direct" /\ stat[n] /= "idle"
               THEN [stat EXCEPT ![n] = "shutdown"] ELSE stat
  /\ step' = step + 1
  /\ UNCHANGED <<rec, rinc, len, wsent, pending, wake, cursor, ledg, deliv,
                 inflight, tornTail, alive, inc, regressed, ooo>>

Respawn(n) ==
  /\ step < MaxStep
  /\ ~alive[n]
  /\ inc[n] < 2
  /\ inc' = [inc EXCEPT ![n] = inc[n] + 1]
  /\ alive' = [alive EXCEPT ![n] = TRUE]
  /\ deathSeen' = [deathSeen EXCEPT ![n] = FALSE]
  /\ stat' = [stat EXCEPT ![n] = "working"]
  /\ ledg' = [ledg EXCEPT ![n] = "empty"]
  /\ deliv' = [deliv EXCEPT ![n] = "none"]
  /\ cursor' = [cursor EXCEPT ![n] = 0]
  /\ tornTail' = [tornTail EXCEPT ![n] = FALSE]
  /\ inflight' = [inflight EXCEPT ![n] = FALSE]
  /\ len' = IF WALKEY = "name+inc" THEN [len EXCEPT ![n] = 0] ELSE len
  (* A new incarnation is a NEW WRITER: its own segment starts at seq 0. If
     only `len` reset, the new writer would keep numbering in the dead one's
     address space and the reader would pair index 1 with the old record. *)
  /\ wsent' = IF WALKEY = "name+inc" THEN [wsent EXCEPT ![n] = 0] ELSE wsent
  /\ step' = step + 1
  /\ UNCHANGED <<rec, rinc, pending, wake, regressed, ooo>>

ZombieReplay(n) ==
  /\ READERS = "dual"
  /\ CHANNEL /= "ipc"
  /\ step < MaxStep
  /\ \E e \in 0..ReadableLen(n) :
       /\ e < cursor[n]
       /\ cursor' = [cursor EXCEPT ![n] = e]
       /\ ledg' = [ledg EXCEPT ![n] = ReadableRec(n, e)]
       /\ regressed' = [regressed EXCEPT ![n] = TRUE]
  /\ step' = step + 1
  /\ UNCHANGED <<rec, rinc, len, wsent, pending, wake, stat, deliv, inflight,
                 tornTail, alive, deathSeen, inc, ooo>>

MarkOnWorking(n) ==
  /\ MARK = "cleared-on-working"
  /\ step < MaxStep
  /\ inflight[n]
  /\ stat[n] = "working"
  /\ inflight' = [inflight EXCEPT ![n] = FALSE]
  /\ step' = step + 1
  /\ UNCHANGED <<rec, rinc, len, wsent, pending, wake, cursor, stat, ledg,
                 deliv, tornTail, alive, deathSeen, inc, regressed, ooo>>

Next ==
  \/ \E n \in Names : EmitStatus(n)
  \/ \E n \in Names, dv \in {"delivered", "failed"} : EmitTerminal(n, dv)
  \/ \E n \in Names : NotifyTerminal(n)
  \/ \E n \in Names : KillMidAppend(n)
  \/ \E n \in Names : ReplayOnPoll(n)
  \/ \E n \in Names : ReplayOnWake(n)
  \/ \E n \in Names : DeliverReasonIpc(n)
  \/ \E n \in Names : DeliverStatusIdleIpc(n)
  \/ \E n \in Names : DeliverOutOfOrderIpc(n)
  \/ \E n \in Names : Death(n)
  \/ \E n \in Names : ObserveDeath(n)
  \/ \E n \in Names : Respawn(n)
  \/ \E n \in Names : ZombieReplay(n)
  \/ \E n \in Names : MarkOnWorking(n)

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* I1 — IdleNeverWithoutOutcome                                            *)
(*   The parent must never hold "this teammate is idle" while holding no    *)
(*   outcome for the phase that ended. `terminal_idle` exists to make the   *)
(*   pair atomic (ipc-helpers.ts:186-199); the split path refutes it by     *)
(*   landing the status flip first.                                        *)
(***************************************************************************)
IdleNeverWithoutOutcome ==
  \A n \in Names : ~(stat[n] = "idle" /\ ledg[n] /= Terminal)

(***************************************************************************)
(* I2 — MarkIsGoneOnceReplayed                                             *)
(*   terminalReportsInFlight (team.ts:142) is a guess about a window that   *)
(*   replay eliminates: cursor at the readable tail means nothing is in     *)
(*   flight. Today's code clears the mark only on a NEW `working`          *)
(*   (team.ts:404), so a dead or respawned name keeps it and every later    *)
(*   mail wake pays a tick.                                                *)
(***************************************************************************)
MarkIsGoneOnceReplayed ==
  \A n \in Names : (cursor[n] = ReadableLen(n)) => ~inflight[n]

(***************************************************************************)
(* I3 — StatusOnlyFromTheLog                                               *)
(*   No second writer. The exit handler writes a status directly           *)
(*   (team.ts:301-305) without appending a record, so the row can read as   *)
(*   an outcome the log does not contain.                                  *)
(***************************************************************************)
StatusOnlyFromTheLog ==
  \A n \in Names : stat[n] \in {"none", "working", "idle"}

(***************************************************************************)
(* I4 — RowBelongsToCurrentIncarnation                                     *)
(*   A respawned name must not inherit the dead incarnation's terminal.     *)
(*   state-wal.ts:59 keys the file on `name` alone, so the new incarnation  *)
(*   reads the old `d` and reports a phase it never ran as completed.       *)
(***************************************************************************)
RowBelongsToCurrentIncarnation ==
  \A n \in Names :
    (ledg[n] = Terminal /\ ReadableLen(n) > 0)
      => IncOf(n, ReadableLen(n)) = inc[n]

(***************************************************************************)
(* I5 — DeliveryIsTheWritersFact                                           *)
(*   Only the side that attempted the append can observe the transport      *)
(*   outcome, so it must ride WITH the record (ipc-helpers.ts:157-166). A   *)
(*   reader that infers it cannot tell a lost report from a delivered one,  *)
(*   and can report "delivered" for a record it cannot even read.           *)
(***************************************************************************)
DeliveryIsTheWritersFact ==
  \A n \in Names : deliv[n] /= "none" =>
    \E i \in 1..wsent[n] : rec[n][i] = Terminal

(***************************************************************************)
(* I6 — AppliedOrderIsEmitOrder                                            *)
(*   `void this.handleChildMessage(...)` (team.ts:280-282) lets two message  *)
(*   bodies complete out of order, so an older record can be applied over a  *)
(*   newer one — the one ordering hazard IPC keeps even after the WAL fixes  *)
(*   the log.                                                              *)
(***************************************************************************)
AppliedOrderIsEmitOrder ==
  \A n \in Names : ~ooo[n]

(***************************************************************************)
(* I7 — TornTailIsNeverAnOutcome                                           *)
(*   A kill between writes leaves a partial line; shared/mail.ts:284-289     *)
(*   treats it as "not a record". Reading it as the outcome turns a          *)
(*   mid-append death into a completed phase.                              *)
(***************************************************************************)
TornTailIsNeverAnOutcome ==
  CHANNEL /= "ipc" =>
    \A n \in Names :
      (tornTail[n] /\ \A i \in 1..(len[n] - 1) : rec[n][i] /= Terminal)
        => ledg[n] /= Terminal

(***************************************************************************)
(* I8 — DualReaderNeverRegresses                                           *)
(*   An ESC-abandoned wait keeps polling (core.ts:1205-1211 does not cancel  *)
(*   the operation), so two readers advance one cursor and the visible state *)
(*   regresses to a prefix the live reader already left.                    *)
(***************************************************************************)
DualReaderNeverRegresses ==
  \A n \in Names : ~regressed[n]

=============================================================================
