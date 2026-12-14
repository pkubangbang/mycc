# Peer Topology — declarative peer groups (`mycc-compose`)

> Status: **implemented** (§1–§5). The `mycc-compose` CLI, the `--name
> <group>:<peer>` durable-identity + args-publishing enabling changes, and the
> `mycc-compose` / `mediator` skills are landed. This document remains the
> single source of truth for the design. §9 (GUI) is deferred.

## 1. Problem

Bringing up a group of peer mycc instances today is an imperative, manual
procedure: launch each instance, read its session-id out of
`~/.mycc-store/discovery/identity.json`, wait for heartbeats to go fresh, then
hand-author a **pair** of channel files (`<sidA>-<channelId>.json` and
`<sidB>-<channelId>.json`) whose `firstQuery` carries the mail-`to` reply
contract. `src/peer/channel.ts` states channel-file authoring is explicitly
**out of scope** — "a mediator (script, mycc instance, or human operator)" owns
it. Nothing in the codebase writes a channel file.

Consequences:

- **Not reproducible.** The group lives only in a transcript.
- **Not resumable.** Session ids are ephemeral `randomUUID()` per session
  (`writeFreshSessionFiles()` hardcodes `randomUUID()`; `createSessionFile`
  accepts an id but no caller passes one). Channel files are keyed on
  `<sessionId>-<channelId>.json` and `listChannels()` only sweeps files
  prefixed with the *current* session id, so a restarted instance can never
  re-join a prior channel. `--from <id>` branches a **new** session; it does
  not reopen the old one.

## 2. Goal

A **declarative spec** (JSON) describes a peer group — members, how to launch
them, and which channels connect them — and a **deterministic CLI**
(`mycc-compose`) materializes it: launch/renew members (each minting its own
fresh session id), resolve which live sid each durable name currently holds,
write both channel files per link, and report status. Re-running
the tool is the resume path (cron / `--daemon <skill>` + `service_cron`). No
LLM is in the loop; the script is the entire mechanism.

## 3. Spec schema (v2)

```json
{
  "group": "pr26",
  "peers": [
    { "name": "leader",   "workdir": "C:/Proj/mycc",
      "args": "--auto --skip-healthcheck --ollama-model glm-5:cloud",
      "renew": "onMismatch" },
    { "name": "reviewer", "workdir": "C:/Proj/mycc",
      "args": "--auto --skip-healthcheck --ollama-model deepseek-v4.1-flash:cloud",
      "renew": "onMismatch" }
  ],
  "channels": [
    { "from": "leader", "to": "reviewer", "label": "review",
      "prompt": "Peer is {{to}}. Reply via mail_to(name=\"{{to}}/lead\", title=\"{{label}}:<subject>\"). No prose replies." }
  ]
}
```

### Fields

| Field | Type | Notes |
|---|---|---|
| `group` | string | Channel-title prefix, and the first half of each peer's durable identity (`<group>:<peer>`). **Never** part of a session id. |
| `peers[].name` | string | **The durable identity.** The launcher injects it as `--name <group>:<peer>`; it is the key `channels[].from` / `.to` reference and what `identity.json` and the channel files record (`ownerName` / `peerName`). Never part of a session id. |
| `peers[].workdir` | string | Absolute path; the peer is launched with this as cwd. |
| `peers[].args` | string | **Single whitespace-split string** of CLI flags (model rides here; there is no `model` field). Must include `--auto` or `--daemon` (see §6.3). |
| `peers[].sessionId` | — | **Not a field.** Identity is `--name <group>:<peer>` (launcher-injected from `name`); any authored `sessionId`, even `null`, is a hard validation error in `scripts/mycc-compose/lib/spec.ts`. |
| `peers[].renew` | `"always"` \| `"onMismatch"` | Default `onMismatch`. See §6.2. |
| `channels[].from` / `.to` | string | `peers[].name` values. Directed; the tool completes the mirror pair. |
| `channels[].label` | string | Becomes the channel **`channelId`** and the filename suffix. Must be safe as a filename *component*: the tool rejects `/`, `\`, `..`, control characters, and the Windows-reserved set `: * ? " < > |` (a label like `x/../../identity` would otherwise escape the channels directory and overwrite `identity.json`). |
| `channels[].prompt` | string | `firstQuery` template. Supports `{{from}}`, `{{to}}`, `{{peer}}`, `{{label}}`. |

### Derived naming

- channel **title** = `<group>-<label>`
- channel **filename** = `<ownerSid>-<label>.json` — the live session id of
  the channel's owner side, resolved from `identity.json` by its durable name at
  `up` time (the `<sessionId>-<channelId>` shape `channel.ts` reads)
- `channelId` = `label` alone

### Invariants

- Session ids are **pure UUIDs** (`mail_to`'s `UUID_RE` is untouched — no
  protocol change). Labels never enter a sid.
- The spec file is **byte-identical after every `up`**: no minted ids, no
  rewritten fields.
- `match` (§6.2) = the durable name resolves to a live entry with the same
  `workdir` **and** canonical `args` equal **and** the process alive.

## 4. `mycc-compose` CLI

`scripts/mycc-compose/mycc-compose.js` — the thin CLI entry. It registers the
tsx loader (`import { register } from 'tsx/esm/api'; register();`) and
dynamically imports a single `.ts` umbrella, then dispatches subcommands. All
logic lives in `scripts/mycc-compose/lib/` (`.ts` modules: `discovery.ts` =
readers + liveness predicates, `spec.ts` = load/validate, `channels.ts` =
materialization, `peers.ts` = launch/stop/match/repair, `cli.ts` = arg
parsing, plus per-subcommand `cmd-check.ts` / `cmd-up.ts` / `cmd-down.ts` /
`cmd-status.ts` re-exported from `index.ts`). The entry stays `.js` only
because npm/Windows `.cmd` wrappers need a `.js` target; `register()` lets it
load the `.ts` lib in-process. Registered as a `bin` entry in `package.json`
next to `mycc`, `mdcalc`, `mycc-mail`, `mycc-pretty-print`.

| Command | Behavior |
|---|---|
| `check <file>` | Validate the whole spec; report `match` / `mismatch` / `stale`. **No mutation.** |
| `up <file>` | Full pipeline (§5). |
| `sync <file>` | Idempotent reconcile — `up` minus destructive stops. **This is the cron target.** |
| `down <file> [--stop]` | Remove the channel pairs; with `--stop`, terminate the peers (verify the heartbeat `pid` is alive *and* is a mycc process before killing). |
| `status <file> [--json]` | Deterministic report: per peer `{name, sessionId, live, matching, lastBrief}`, per channel `{label, bothFilesPresent}`. Note `live` and `matching` are **distinct**: `live` = alive pid; `matching` = the name resolved to an instance agreeing on `workdir` + canonical `args`; `sessionId` is the live instance's current sid (`null` when the name resolves to nothing). CLI, GUI and cron all read the same JSON. |

### Live-peer resolution in `check`/`status` — the durable name is the discovery key

`check` and `status` resolve a live peer ONLY through its durable NAME:
`resolveLivePeer` scans `identity.json` for the entry whose `name` is
`<group>:<peer>` and whose `workdir` matches, and the sid it returns is that
live instance's CURRENT sid (minted by the peer itself at boot, never authored
by the spec). `workDir` + canonical `args` equality is ADDITIONAL CONFIRMATION
applied after the name resolves — it is not an independent discovery channel.
A name that resolves to nothing reports `live: false` with `sid=(none)`, even
when a similarly-argued instance runs under a different name. A peer whose
recorded pid comes from a pre-name launcher build carries no `--name` in its
argv: `down --stop`
REFUSES it (`refused-cmdline-unidentified` when the argv carries no `--name`,
`refused-unnamed-identity` when the identity entry records no durable name)
instead of killing on suspicion — the peer keeps running (and its channels
survive) until it is restarted once by the current launcher; refuse-not-kill is
intended. Every refusal names its own cause — see the verdict table in
`scripts/mycc-compose/lib/peers-stop.ts`.

## 5. The `up` pipeline

**Validate everything before mutating anything.**

0. Validate the spec; validate that each peer's `args` contain `--auto` or
   `--daemon`; reject duplicate `name`s; reject `channels[]` endpoints that do
   not name a declared peer. **Abort before any mutation.**
1. Resolve each peer's current live sid **by name** (`resolveLivePeer` scans
   `identity.json` for the entry whose `name` is `<group>:<peer>` and whose
   `workdir` matches). Nothing is written back into the spec: the file is
   byte-identical after `up` (§6.3).
2. Walk `peers[]` **in array order**. Per `renew` (§6.2) decide
   *skip* / *stop→start* / *start*. Start = detached
   `mycc --name <group>:<peer> <args…>` with cwd = `workdir`; the peer mints
   its own session id on boot. Then poll `identity.json` **and** the heartbeat
   file until fresh — and the recorded `pid` is alive. A fresh heartbeat alone
   is not liveness evidence: the heartbeat file can outlive its process, so
   both conditions are required. Launch happens in staged waves
   (`WAVE_SIZE` peers, then `WAVE_DELAY_MS`).
   Stop = heartbeat `pid`, verified alive **and** a mycc process first.
3. **Repair pass** (see §6.4): if a fresh heartbeat exists but the identity
   entry is missing, read-merge-write the entry.
4. Materialize channels: write `<ownerSid>-<label>.json` + `<peerSid>-<label>.json`
   (each side's live sid, resolved by name)
   with `channelId: label`, `title: <group>-<label>`, cross-filled
   `peerSessionId`, `joined: false` / `firstQuerySent: false`, templates
   substituted, the reciprocal reply contract appended, atomic write +
   read-back. The peers' 5s channel poll auto-joins and delivers `firstQuery`;
   **never hand-edit the booleans** (the poll re-persists in-memory state and
   clobbers edits).
5. Report.

**Launch in staged waves.** Starting ~20 instances at once loses entries from
`identity.json` (see §6.4).

## 6. Design constraints (each traced to a verified fact)

### 6.1 Args matching goes through one shared, table-driven util

Live instances publish their own redacted launch args in `identity.json`, and
the spec's `args` string is parsed with the **same util** — so the two sides
cannot drift. The util lives at `src/utils/arg-canonical.ts` and is loaded by
**both** `src/config.ts` (via tsx/TS) and the `mycc-compose` bin (whose `.js`
entry calls `tsx/esm/api`'s `register()` so plain `node` can import the `.ts`
module in-process). It is authored as `.ts` because tsx consumes `.ts`
directly and the bin's `register()` shim closes the gap from the `.js` side.

| Export | Consumer | Purpose |
|---|---|---|
| `BOOLEAN_FLAGS`, `STRING_FLAGS`, `DEFAULTS` | `config.ts` | the single canonical flag table, spread into `minimist()` |
| `formatLaunchArgs(parsed)` | `config.ts`, compose | **order-preserving** display string; `***` redaction; unset omitted |
| `parseArgString(raw)` | compose | table-driven `--k v` / `--k=v` / bare-flag scanner (no dependency) |
| `canonicalArgs(parsed)` | compose | **key-sorted** form, for equality only |
| `argsMatch(published, spec)` | compose | `canonicalArgs` compare with `***` as a wildcard |

Two distinct canonical forms, deliberately:

- `formatLaunchArgs` is **order-preserving** → the published identity string
  stays faithful to how the instance was actually launched (so the LLM's
  self-identity is unchanged).
- `canonicalArgs` is **key-sorted** → `--auto --skip-healthcheck` and
  `--skip-healthcheck --auto` compare equal. Using the display string for
  matching would false-mismatch on order alone and needlessly restart healthy
  peers.

Because both sides are parsed table-driven, the classic "Number vs String"
trap (`--token-threshold 80000`) cannot occur. A parity unit test asserts
`parseArgString(launchString)` agrees with
`minimist(launchString.split(/\s+/), {boolean, string})` across a fixture set.

### 6.2 `renew` has exactly two policies

| Value | Behavior during `up` / `sync` |
|---|---|
| `always` | Always stop (if running) and start fresh. |
| `onMismatch` *(default)* | Start only when no live peer matches the record; otherwise leave it running. |

`match` = the durable name resolves to a live entry whose `workdir` is the
same **and** whose canonical `args` are equal **and** whose process is alive
(fresh heartbeat). The sid plays no part: it changes on every restart.

### 6.3 Identity is the durable NAME, not the session id

> **Why not a pinned session id.** Pinning a peer's sid conflates its *durable
> identity* with its *per-run session id* and produces silent re-join /
> mis-attribution / flag-loss paths. `mycc` therefore does not accept a
> session-id pin: the flag was removed entirely and a stale occurrence in argv
> is inert (nothing reads it). `mycc-stop` is a different binary and does have
> its own `--session-id` TARGET selector — a different meaning.

- A peer is launched with `--name <group>:<peer>` (launcher-injected from
  `peers[].name`). **That name is the durable identity**, written into
  `identity.json` and into the channel files' `ownerName`/`peerName`.
  `match`, live-peer resolution and channel re-materialization all key on it.
- Each peer mints its **own** fresh session id on every boot
  (`writeFreshSessionFiles()` → `randomUUID()`). The spec **never** authors a
  sid (`peers[].sessionId` is rejected at validation); the spec file is
  byte-identical after every `up`.
- Resolving a live peer to its current sid is done **by name** (scan
  `identity.json` for an entry whose `name` matches AND whose `workdir`
  matches), then requiring it to be RUNNING (fresh heartbeat AND a live
  recorded pid). This is what lets a restarted peer re-join its channels even
  though its sid changed.
- **Constraint (unchanged):** re-pinning/restart must not let
  `cleanupEmptySessions()` GC the session dir, so `up` launches peers with
  `--auto` or `--daemon`. Enforced at §5 step 0.

### 6.7 Stop is a dedicated primitive; a tombstone lets the peer terminate itself

Stopping a peer is a five-step chain with **no daemon behind it** (unlike
docker, nothing holds the live peer set; the launcher's only kill primitive is
a signal to a **PID**): `address → sid → pid → signal → CONFIRM`. That chain
lives in ONE module, `scripts/mycc-compose/lib/peers-stop.ts`, and every
caller (`mycc-compose up`/`down`, the `mycc-stop` bin) goes through it — no
caller touches a PID, a heartbeat, or a liveness predicate directly.

**Best-effort terminate + tombstone.** `mycc-stop` (and `down`) write a
**tombstone** into the peer's heartbeat file *before* signaling (after the peer's
identity is PROVEN), then signal best-effort — so a peer the signal did *not*
reach will still retire itself:

```
X = ~/.mycc-store/discovery/heartbeat/<sid>.json   (NOT identity.json)
field:  { heartbeats: [...], briefs: [...], pid, tombstone?: <epochMs> }
```

**Why the heartbeat file, not `identity.json`:**

1. **Keyed by the sid the stopper already has.** Step 1 of the chain resolves
   `address → sid`; the heartbeat file is `<sid>.json`. Writing the tombstone
   is one `atomicWrite(getHeartbeatFile(sid), …)` with no second lookup.
   `identity.json` is a session-keyed *map* requiring a lock-guarded
   read-merge-write — the very lock that can time out.
2. **The self-terminating peer is already touching this file every 30 s.** The
   peer's `beat()` (`IdentityManager.beat()`) reads-and-rewrites its OWN
   heartbeat file on a timer. Checking for a tombstone there is free. The peer
   never reads `identity.json` on the beat path, so a tombstone there would
   require a *new* periodic read of the shared map just to notice it is doomed.
3. **Scoped to one sid — no cross-peer damage.** A heartbeat-file tombstone
   names exactly the peer being stopped. A tombstone in the shared
   `identity.json` could be clobbered by a concurrent `register()`, reordered
   by `pruneStaleEntries()`, or mismatched onto another peer.

**Protocol:**

- **Stopper (`mycc-stop` / `down`).** AFTER identity is PROVEN but BEFORE the
  signal, write `tombstone: Date.now()` into the peer's heartbeat file
  (read-modify-write, preserving `heartbeats`/`briefs`/`pid`). Writing it first
  means even a signal that fails to land, or a `still-up` confirm timeout, still
  leaves the marker for the peer to observe. If the signal reached the peer, it
  is already gone and the tombstone is inert (it ages out with the file).
- **Peer (`IdentityManager.beat()`).** Before rewriting its own heartbeat, if
  `tombstone` is set → **self-terminate** (the same graceful path a signal
  triggers). The peer is the authority on its own process; it does not wait to
  be killed, and it works even when the OS signal path failed.
- **Pending until a handler exists.** A `beat()` that runs *before* the
  tombstone reaction is registered (a startup beat) MUST NOT consume the
  request — the marker stays on disk, and `setOnTombstone()` itself checks the
  file and dispatches as soon as a callback becomes available. Without this, a
  stop requested during a peer's startup window would be silently dropped.
- **Tombstone PRESERVATION (load-bearing).** `beat()` rewrites the heartbeat
  file every 30 s; `writeHeartbeats()` therefore MUST **carry the existing
  `tombstone` forward** on every rewrite (exactly as it already preserves
  `briefs`). If a rewrite dropped the field, the tombstone would survive at
  most one beat — a silent no-op. `writeBrief()` and any other
  writeHeartbeatData round-trip must preserve it too.

**Interaction with pruning (§6.4/register).** `pruneStaleEntries()` must NOT
delete an entry merely because its heartbeat is old: age proves the peer is
*unhealthy*, not that its process is *gone*. An entry is removed only when the
recorded PID is provably dead or provably recycled (`isOriginalHolderAlive`);
missing/conflicting PID evidence is kept. This is what keeps a stalled-but-live
peer discoverable long enough to receive a stop tombstone — the tombstone lives
in the heartbeat file, so a prematurely-pruned identity entry would make the
peer unreachable and its tombstone undeliverable.

The tombstone is an **epoch-ms timestamp** (not a boolean): it records *when*
the stop was requested, so a reader can reason about staleness and the field
stays self-describing.

### 6.4 Identity-repair pass

`register()` retries at most 5 times; ~20 concurrent registrations contend and
some session ids end up **missing** from `identity.json` even though their
heartbeat files are fresh. `isFresh()` short-circuits on the missing entry
(`if (!(sessionId in map)) return false;`) *before* consulting the heartbeat,
so a live peer reads as offline. After launch, `up`/`sync` therefore
read-merge-write any entry that has a fresh heartbeat but no identity record.
Without this, `renew: onMismatch` would false-mismatch and needlessly restart
healthy peers.

### 6.5 Freshness is checked through one hoisted predicate

Freshness is currently derived three ways (`IdentityManager.isFresh`,
`pruneStaleEntries`'s heartbeat read, `cleanupEmptySessions`'s
`hasLiveHeartbeat`). One exported pure `isSessionLive(sid)` is added to
`src/peer/identity.ts`; the new bootstrap guard (§6.3) and the repair pass
(§6.4) call it instead of adding a fourth variant.

### 6.6 Launch peers via the `mycc` command — never the Lead entry

`node bin/mycc.js` and `node --import tsx src/lead.ts` both fail: the guard in
`src/loop/agent-repl.ts` requires Coordinator IPC. Always `mycc <args…>`, with
the launcher adding `--name <group>:<peer>` itself.

## 7. Files

| File | Change |
|---|---|
| `src/utils/arg-canonical.ts` | **new** — shared flag table + formatters/parsers (consumed by both `src/` via tsx and the `mycc-compose` bin via `register()`) |
| `src/utils/id-guard.ts` | **new** — `isSafeId` / `sanitizeId`, shared by `config.ts` and `spec.ts` |
| `src/config.ts` | spread shared tables into `minimist()`; `getLaunchArgs()` delegates; `--session-id` is not a declared flag (a stale occurrence in argv is inert) |
| `src/types.ts` | `IdentityEntry.args?: string` |
| `src/peer/identity.ts` | `register()` publishes `args`; export `isSessionLive()`; **heartbeat gains a `tombstone?` field** — `beat()` self-terminates when set (dispatching the reaction once a handler is registered; `setOnTombstone` dispatches a pending marker immediately), `writeHeartbeats()`/`writeBrief()` **preserve** it across rewrites, and `readTombstone()`/`writeTombstone()` are the stopper's read/write half (§6.7); `pruneStaleEntries()` keeps an old entry unless the holder is provably dead (§6.7) |
| `src/session/index.ts` | every launch mints a fresh id in `writeFreshSessionFiles()`; live-holder guard in `initializeSession()` |
| `scripts/mycc-compose/mycc-compose.js` | **new** — the CLI entry (registers tsx, imports the `.ts` umbrella, dispatches) |
| `scripts/mycc-compose/lib/{discovery,spec,channels,peers,cli}.ts` | **new** — the `.ts` lib modules |
| `scripts/mycc-compose/lib/peers-stop.ts` | **new** — the stop primitive (address→sid→pid→signal→CONFIRM), shared by `up`/`down` + `mycc-stop`; writes the tombstone (§6.7) |
| `scripts/mycc-compose/lib/cmd-{check,up,down,status}.ts` | **new** — per-subcommand implementations, re-exported from `index.ts` |
| `scripts/mycc-compose/lib/index.ts` | **new** — the umbrella re-exported by the `.js` entry |
| `scripts/mycc-stop/mycc-stop.js` | **new** — the `mycc-stop` bin: address / `--session-id=<uuid>` / bare-list forms + `--help` |
| `package.json` | `bin` gains `mycc-compose` |
| `skills/mycc-compose/{SKILL.md,schema.md,script.md}` | **new** — progressive-disclosure skill |
| `docs/peers/peer-topology.md` | this document |
| tests | arg parity (`src/tests/arg-canonical.test.ts`); compose has no committed suite of its own — its behaviour is exercised by the manual course in `docs/testing/mycc-compose-live-test-course.md` |

## 8. Verification

- `npm run typecheck` (+ `typecheck:test`) and `npm run lint` — note: the
  `mycc-compose.js` entry is a `.js` shim under `scripts/` (not `src/`), so
  `eslint.config.mjs`'s `parserOptions.project` block (scoped to `**/*.ts`)
  does not type-lint it; the `.ts` lib it imports is type-checked normally.
- `vitest run` — the full suite, including the arg-parity cases above.
- **Manual smoke (not an automated test):** `mycc-compose check` → `up` →
  `status --json` shows both peers live+matching and both channel files present
  → kill one peer → `sync` restarts it (a fresh sid, same durable name, channel
  still joined by name) → `down --stop`. This sequence was exercised by hand
  during development; it is *not* committed as an automated test, so it does not
  run in CI. Treat it as a documented manual procedure, not a guaranteed gate.

## 9. Out of scope (deferred)

- GUI: topology WebSocket protocol and `TopologyPanel.vue` (a thin view over
  `mycc-compose status --json`).
