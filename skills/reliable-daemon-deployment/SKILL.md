---
name: reliable-daemon-deployment
description: >
  Deploy a mycc daemon so it stays UP for months, not just at launch: systemd
  owns a stable MONITOR process, the monitor owns a PID-drifting detached Lead
  by heartbeat, and every watchdog is able to kill itself and hand control back
  to systemd. Use when you must run mycc unattended (a WebUI server, a cron
  skill, a peer hub), when `mycc --daemon` looks fine but keeps dying / goes
  silent, when a unit says `active` yet nothing serves, or when you need the
  restart, self-check and idempotency discipline that survives restarts.
  Covers: the systemd unit template (Type=simple + Restart=always, ExecStart =
  monitor script, NOT mycc), the monitor's four essentials (self-heartbeat,
  `timeout`-wrapped probes, spawn quota/cooldown, give-up exit 1), why 90s is
  mycc's own FRESHNESS_WINDOW_MS (30s heartbeat x 3), `service_cron` self-nudge
  mail as the only reliable scheduler, SKILL.md as the cross-restart source of
  truth, cursor-file idempotency, the six-item post-restart checklist, a
  four-signal health table, the failure-isolation layers with their backoff
  parameters, the three cadences (15s liveness / daily update-drift check /
  weekly full health sweep) with their delivery and escalation rules, and a
  catalogue of thirteen approaches that LOOK right but are unreliable.
keywords: [daemon, deployment, systemd, monitor, watchdog, heartbeat, stale, respawn, self-healing, restart, cgroup, KillMode, setsid, detached, service_cron, cron, self-nudge, idempotent, cursor, observability, liveness, --daemon, --skip-healthcheck, supervision, reliability, crossroad.lock]
---

# Reliable daemon deployment (systemd → monitor → detached Lead)

> Field notes from a production mycc deployment (mycc 0.11.15) that serves a
> WebUI over a private WireGuard address. Worth reading in that deployment:
> the monitor shell script, the service skill's `SKILL.md`, its
> `RESTART-GUIDE.md`, and the systemd unit file.

## The one-sentence rule
Reliability does **not** come from `mycc --daemon`. It comes from **systemd
owning a stable monitor process**, the **monitor owning the Lead by heartbeat**,
and **every watchdog being able to give up and exit non-zero** so its parent
takes over.

```
systemd (Type=simple, Restart=always)  →  owns: the monitor process only
   monitor.sh (15s loop, self-heartbeat)  →  owns: the Lead's liveness only
      setsid mycc --daemon … --skip-healthcheck  →  PID drifts, PPID=1
```

## 1. The unit: ExecStart is the MONITOR, never `mycc`

```ini
[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/mycc-server
ExecStart=/home/ubuntu/mycc-server/mycc-webui-monitor.sh
Restart=always
RestartSec=10
StandardInput=null
# KillMode=control-group is the default — see pitfall A before relying on it
```

Why not `ExecStart=mycc --daemon …`: `--daemon` forks a detached Lead and
**exits 0 immediately**, so `Type=simple` reads the service as dead on arrival
and `Type=forking` has no `PIDFile` to follow. A tiny monitor becomes the stable
MainPID and spawns the Lead itself:

```bash
setsid env MYCC_SHARES="$SHARE" \
  mycc --daemon "$SKILL" --serve "$PORT" --host "$HOST" --skip-healthcheck
```

- Both processes end up reparented to init, each in its own session. Verify:
  `ps -o pid,ppid,pgid,sid,cmd -p <monitor>,<lead>` → monitor PPID=1 in its own
  SID; lead PPID=1 in a different SID.
- Pass capability secrets (`share id`) through the ENVIRONMENT
  (`MYCC_SHARES`), never `--share`, so they never appear in `ps` or
  `identity.json.args`.
- `--skip-healthcheck` belongs ONLY on the monitor's spawn line: the liveness
  model is "monitor judges the heartbeat"; re-running a health check on every
  respawn is slower and can hang. Keep the health check when a human launches.

## 2. The monitor loop and its four essentials

Every `MYCC_CHECK_INTERVAL=15s`:
1. find the session in `~/.mycc-store/discovery/identity.json` matching
   workDir + daemon + role;
2. read the last frame of
   `~/.mycc-store/discovery/heartbeat/<sid>.json`;
3. `age > 90000ms` ⇒ stale ⇒ SIGTERM, then SIGKILL, log the pid, respawn;
4. allow a 60s boot grace before judging the new process.

The four essentials — without them the watchdog itself goes blind:
- **(a) the monitor writes its OWN heartbeat**
  (`.mycc/webui-monitor.heartbeat`, `<epoch> <pid>`, ≈6s cadence). This is the
  only signal that catches "unit is active, loop is wedged" — which once went
  unnoticed for 11.5 hours.
- **(b) every `node -e`/probe subprocess is wrapped in `timeout 5`** so a
  malformed `identity.json` cannot freeze the whole iteration.
- **(c) spawn throttling**: `DAILY_SPAWN_MAX=3` per hour window plus
  `MYCC_SPAWN_COOLDOWN=10s`. A wrong staleness rule without a quota spawns one
  Lead every 15s and bloats `identity.json` while the log shows only the first
  spawn.
- **(d) give-up exit**: after `LEAD_FAIL_MAX=8` consecutive spawns that never
  produce a fresh heartbeat, print `GIVING UP` and `exit 1` — hand control back
  to systemd. A watchdog that cannot die is a watchdog that cannot recover.

The judgement-to-kill window is normal: `kill_lead: pid … already dead` followed
by a respawn is the expected sequence, not an error.

### Where 90s comes from, and why the thresholds form a strict ladder
- mycc's Lead writes a heartbeat every `HEARTBEAT_INTERVAL_MS = 30_000` and the
  file keeps `MAX_HEARTBEATS = 3` rolling frames (`src/peer/identity.ts`).
- `FRESHNESS_WINDOW_MS = 90_000` is mycc's own absolute-freshness window (the
  reason given in the source: otherwise a dead instance that beat hours ago
  shows as fresh forever). The monitor's staleness line MUST be this same
  number — tuning one side only produces "monitor says alive, `peers` says
  dead".
- Ladder: **judgement 90s > boot grace 60s > heartbeat 30s > check 15s**. The
  grace equals 2 heartbeat periods, so a new Lead can register and land its
  first frame before being judged, yet a Lead that dies inside the grace is
  still caught on the very next round after it expires. Change any rung and the
  inequality must survive.
- Identity pruning uses `IDENTITY_PRUNE_CUTOFF_MS = 1h` and additionally
  requires the recorded holder to be proven dead
  (`isOriginalHolderAlive`, `src/utils/process-liveness.ts`), consistent with
  the 1h window in which the `peers` tool hides dead peers.

## 3. Trigger model: events first, `service_cron` for time

- Event-driven by default: WebUI input, `mail_to` (local or peer), issues and
  todos advance the loop through AWAIT/COLLECT. While idle the Lead blocks in
  AWAIT — no polling, no token burn.
- Time-based work goes in the skill frontmatter, never in the model's memory:

```yaml
service: true
service_cron: "0 8 * * 6"     # Saturdays 08:00
```

  The daemon's croner drops a **self-nudge mail** into the Lead's mailbox;
  AWAIT's poll wakes it, COLLECT runs the skill. Deterministic infrastructure,
  not the LLM "remembering". A second service (`mycc-daily-check`,
  `"0 2 * * *"`) runs the same way.
- Principle: express every time semantic as cron; the model only executes one
  turn per delivered mail.

## 4. State that survives a restart (and stays idempotent)

- **The session id changes on every restart.** Nothing that must survive lives
  in the session: durable facts go into the skill's own
  `Pending / carried-over items` section — the FILE is the only truth. A pinned
  todo is session-visible only (it lives in the daemon's memory and dies with
  it).
- `~/.mycc-store/discovery/identity.json` is a session-keyed registry and keeps
  entries for dead sessions that still look "fresh". Trust only the entry whose
  **pid matches a live `ps` row** — never mtime.
- Queue directories: `.mycc/sessions/<sid>/` (archives — report, never delete),
  `.mycc/lfplater/` (learn-from-past pointers — the consuming daemon MOVES them
  out, so a restart cannot process the same note twice),
  `~/.mycc-store/crossroad.lock` (single-instance mutex).
- **Idempotency by cursor file, not by memory**: a tracking task keeps its own
  `.mycc/<topic>-track` holding the last tick and the last target id/date. Read
  it before acting, write it after. A replayed tick overwrites the same dated
  report instead of producing a second record.
- **Leftover locks are cleared only by a human.** `crossroad.lock` is JSON
  `{"pid","port","startedAt","token"}`, 0600, and carries **no heartbeat and no
  TTL** — time alone never proves it stale. Prove it with: read the pid and
  `startedAt`, then `ps -o pid,lstart,cmd -p <pid>`; the lock is residue when
  the process is gone, its command is not mycc, or its real start time is well
  after `startedAt` (pid reuse). The monitor deliberately never touches this
  file: deleting it while a Lead is alive lets two Leads write one session,
  whereas a refusing new Lead is caught by a human.
- **Post-restart checklist (same six items before and after every restart)**:
  `systemctl is-active` → `NRestarts` → listener bound ONLY to the intended
  address (`ss -lntp | grep <port>`) → Lead heartbeat age ≤ 90s → monitor
  heartbeat age ≤ 45s → `git rev-parse HEAD` equals the expected sha.

## 5. Failure isolation in three layers

| Layer | Owner | What a failure costs |
|---|---|---|
| Task | one turn | model timeout / provider error ends that turn; the Lead lives, the next event continues |
| Process | monitor | heartbeat stops ⇒ judge stale, kill, respawn — independent of task success |
| Service | systemd | monitor exits non-zero ⇒ `Restart=always`, `RestartSec=10`, `StartLimit` as the outer backstop |

- **Only "no fresh heartbeat within the 60s grace" counts as a spawn failure.**
  Provider 5xx, model timeouts and ENOSPC do NOT increment `LEAD_FAIL`: the
  heartbeat is a sub-kilobyte overwrite write whose failures are caught, so a
  busy provider or a full disk does not make the monitor kill a healthy Lead.
  There is deliberately **no internal retry counter** — the trigger for a retry
  is the NEXT event (mail/WebUI) or the skill's own cursor not having advanced,
  which keeps a provider outage from amplifying itself.
- Disk-full is a巡检 (patrol) duty: warn at >85%, act at >95%, and the daemon
  deletes nothing itself. If ENOSPC gets bad enough that heartbeats cannot be
  written, judge-and-respawn is the right answer — the 3/hour quota and the
  8-times give-up bound it into a single `exit 1`.
- Backoff parameters: spawn cooldown 10s + 3/hour quota + give up after 8
  consecutive failures. Long network retries run through `bg_create` (a single
  `fetch` outlives the 60s bash timeout): `curl api.github.com` for the
  authoritative sha (sub-second), then a background `git fetch --no-tags origin
  main`; compare the ref afterwards. Attempts are spaced ~150–180s (bg_create
  caps at 240s), 3–4 rounds max; on failure the VERIFIED upstream sha goes into
  the persistent record so the next tick continues instead of blocking.
  `git fetch --all` and `git ls-remote` are forbidden here (the latter once hung
  134s); a fetch exiting 0 can be a no-op — only the sha proves anything.

## 6. Observability: four signals plus the log set

| Signal | File / command | green | yellow | red |
|---|---|---|---|---|
| monitor loop | `.mycc/webui-monitor.heartbeat` (`<epoch> <pid>`) | ≤ 45s (3×15s) | 45–90s | > 90s (loop wedged) |
| Lead | `~/.mycc-store/discovery/heartbeat/<sid>.json` last frame | ≤ 90s (3×30s) | 90–120s | > 120s |
| listener | `ss -lntp \| grep <port>` | only the intended address | — | `0.0.0.0`/public NIC (security red line) or missing |
| restart count | `systemctl show -p NRestarts` | 0–1, stable | increments per tick | continuously incrementing (crash loop) |

`.mycc/webui-monitor.log` records every staleness decision, kill, spawn and
`GIVING UP`, with an ISO timestamp per line and built-in 1MB rotation
(`.log.old`). Other state: `identity.json` (registry), `.mycc/sessions/<sid>/`
(per-session journal — currently ~80, report never delete),
`.mycc/verbose-lead-*.log` / `.mycc/verbose-coordinator-*.log` (`--verbose`
runs), `/health` (version/pid/agentRunning/clients).

Diagnose in THIS order, never skip a step:
1. monitor heartbeat age — if red, the watchdog itself is dead and the Lead's
   state is unknown;
2. tail `webui-monitor.log` for `stale … respawning` / `GIVING UP` /
   `No daemon session found`;
3. reconcile `identity.json`'s entry against `ps` — trust only the pid that
   matches a live process;
4. `/health`'s version/pid/agentRunning;
5. `journalctl -u mycc-webui -n 50`;
6. everything green yet behaviour odd ⇒ only now read the session journal and
   the skill's `Pending` section.

**`systemctl is-active` alone is the classic misdiagnosis** (active +
`NRestarts=0` + zero serving Lead is a reachable state).

## 7. Anti-patterns that look right (each one bit in production)

**A. `setsid`/`nohup` does not escape the cgroup.** With `KillMode=control-group`
the default, `systemctl stop` kills the detached Lead too — and running
`systemctl restart` from inside the session kills the very process issuing it.
Restart from outside: `sudo systemd-run --unit=mycc-restart-<ts> --collect
/bin/systemctl restart mycc-webui.service`.
**B. Trusting `systemctl is-active`.** Active, `NRestarts=0`, nothing serving.
**C. Letting systemd run `mycc --daemon` directly.** It exits 0 instantly;
`Type=simple` reads a crash and `Type=forking` has no PID to follow.
**D. Letting the LLM "remember" a schedule.** It skips runs and is not
reproducible — use `service_cron` self-nudge mail.
**E. Using `identity.json` mtime as freshness.** Residue entries look fresh
forever; reconcile pid ↔ `ps` (the prune line is 1h AND the holder proven dead).
**F. An unthrottled spawn loop.** One Lead per 15s, `identity.json` grows without
bound, and the log keeps only the first line.
**G. A watchdog with no self-heartbeat.** When its loop wedges, systemd never
sees it and `active` stays true forever.
**H. Cross-restart facts in a pinned todo or process memory.** Gone on restart —
write them to the skill file.
**I. Treating the session id as a stable key.** It changes on every restart, so
channel files keyed on it expire at the next boot and must be rewritten.
**J. Reading `git fetch`'s exit code as "up to date".** Compare the sha.
**K. Treating 90s as a tunable constant.** It IS `FRESHNESS_WINDOW_MS`; change
one side only and monitor and `peers` disagree about liveness.
**L. Judging staleness by time alone.** The log legitimately prints
`kill_lead: pid … already dead`: verify with `kill(pid,0)`/`ps` first and do not
count a natural exit as a spawn failure.
**M. `--auto` for business decisions.** Nobody is there: questions settle on
their default and conclusions go unreviewed. Auto belongs to narrow service
skills, never to judgement work.

## 8. Three cadences, three granularities (daily update check ≠ health sweep)

"Check the server every day" decomposes into THREE rhythms with distinct
judgement criteria. Do not merge them — each has its own cost/reachability
argument.

| Cadence | Owner | Question | Cost per round |
|---|---|---|---|
| 15s | monitor.sh | "is the process alive?" | machine-only, zero LLM |
| daily 02:00 | `mycc-daily-check` daemon | "did the code drift from upstream?" | network + git, needs a human decision |
| weekly Sat 08:00 | the service skill (e.g. `remote-server`) | "is the WHOLE machine healthy, and what is the storage/business state?" | LLM judgement + a human-readable report |

Rule: **machine-decidable with second-level reaction → monitor; needs the
network and a human verdict → daily; needs synthesis and a text artifact →
weekly.** All three write through the same protocol (file = truth, todo =
reminder), so if one layer dies the other two can still describe its state.

### 8a. The daily daemon (`service_cron: "0 2 * * *"`) — update drift only
- Launched by the SAME monitor script (`ensure_daily_daemon()`), a second
  detached start with NO `--serve`. It survives because daemon-init dedupes on
  `(role, workDir)`: same workDir, different role ⇒ coexists with the serving
  Lead.
- Does exactly: `git -C <repo> rev-parse HEAD` + `git status --porcelain`;
  upstream sha from **api.github.com** (`curl --max-time 20 …/commits/main`),
  with a local `git fetch --no-tags origin main` as corroboration only — a
  fetch that exits 0 may be a no-op, the only evidence is that the `origin/main`
  ref sha changed.
- Behind ⇒ append an `UPDATE-AVAILABLE <date> — <local> -> <upstream>` block to
  the skill's durable section, create and pin ONE todo, `brief` for a human
  decision. Current ⇒ a single brief line `already current at <sha>`.
- **Never** pull, install or restart — an operation decision made after a real
  incident, not timidity.

### 8b. The weekly health sweep (the "six items" and beyond)
1. disk: `df -h / /home` — >85% yellow, >95% red
2. memory: `free -m` available < 256 MB red; `dmesg` for OOM when sudo allows,
   otherwise report "not checked" honestly
3. ollama: `systemctl is-active ollama` + `curl 127.0.0.1:11434/api/tags` — a
   dead embedding endpoint silently breaks both the wiki and skill matching
4. mycc-webui cross-check: `is-active` + `NRestarts` + listener bound ONLY to
   the WG address + Lead heartbeat ≤ 90s + monitor heartbeat ≤ 45s (compare all
   five; believing `is-active` alone is the 11.5-hour outage)
5. journal: `journalctl -u mycc-webui -u ollama --since "30 min ago" -p err`
6. CouchDB: `systemctl is-active couchdb` + `couch-auth check` (welcome, `_up`
   ok, bound to the WG address only — a non-WG bind is a security red alert)
7. storage hygiene: wiki size + oldest file mtime; sessions older than 7 days
   (count and oldest) — **report only, never delete**
8. filesync: share dir + `.sync/<share>/index.json` entry/piece counts and
   mtime — the only evidence that a peer really pushed files
9. chained tracking tasks: each cursor file → a new dated report → update the
   cursor
- Thresholds map onto `brief` confidence: all green 8–10; yellow (disk 85–95%,
  stale sessions, `dmesg` unavailable) 5–7; red (service down, >95%, <256 MB,
  non-WG bind, journal errors) 1–4.
- A human's inbound question ranks WITH the sweep: answer WebUI/peer requests
  first, the sweep can slip.

### 8c. Delivery, silence policy, escalation
- Deliver to: `brief()` (the human-visible conclusion), the skill's durable
  section (the only cross-restart truth), a pinned todo (session-visible ONLY —
  never a record), and `mail_to` when a human decision is needed.
- There is **no "all green ⇒ stay silent"**: a green sweep still emits one
  brief line (`Sweep ok: disk 35%, mem avail 1.5G, ollama up, couchdb up
  (wg-bound), 0 journal errs, 66 stale sessions`) because the brief is also the
  proof that the round actually ran. Only the daily check compresses its
  "no drift" output to a single line.
- Write boundary: a sweep writes only to its own knowledge/report surfaces — it
  never edits the task list it reports on; wiki and sessions are read-only.
- Escalation has exactly two layers:
  - machine self-heal — ONLY "the process died", handled by the monitor
    (judge → restart, 10s cooldown / 3 per hour / give up after 8);
  - human decision — disk, memory, bind address, service down, update
    available: report only. **No automatic restart, no automatic pull** — a
    restart ends the session, and `setsid` cannot escape the cgroup, so a
    script restarting its own unit kills itself. Use
    `sudo systemd-run --unit=mycc-restart-<ts> --collect /bin/systemctl restart mycc-webui.service`.
- Debounce exists only where something ACTS: the monitor's consecutive-failure
  count and spawn quota. The sweep never acts, so it has no "two strikes" rule;
  the human-side debounce is "refresh the existing pinned todo for the same
  target instead of creating a second one".

## Verification checklist
- [ ] ExecStart points at the monitor script; `mycc --daemon` never runs under systemd
- [ ] Monitor writes its own heartbeat; probes wrapped in `timeout 5`
- [ ] Spawn quota, cooldown and give-up `exit 1` present
- [ ] 90s staleness equals `FRESHNESS_WINDOW_MS`; ladder 90 > 60 > 30 > 15 holds
- [ ] Time-based work declared in `service_cron`, not in prose
- [ ] Durable facts live in the skill file; cursors make replays idempotent
- [ ] Six-item self-check run before and after every restart
- [ ] Four-signal health table judged in order, never `is-active` alone
- [ ] `crossroad.lock` residue proven by pid+start-time, deleted only by a human

## Related skills
- `lfplater-skill-manager` — an example daemon (`service_cron: */10 * * * *`)
  whose queue discipline (consume = move out) is the idempotency pattern above.
- `mycc-compose` — when the group must be relaunchable from a topology file
  rather than supervised by hand.
- `mycc-self-awareness` — glossary of daemon / service_cron / headless terms.
