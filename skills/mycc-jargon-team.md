---
name: mycc-jargon-team
description: >
  Plain-language definitions of mycc's collaboration vocabulary — teammate,
  lead, goal, peer, filesync and hand-over — together with the surrounding
  machinery (AgentContext / ParentContext / ChildContext, IPC, mail vs
  broadcast, issue vs todo, steering notes) that decides how agents talk to
  each other. Use when one of these words appears in a user message, a mail, a
  log line or a source file and you need to know what it means in THIS project
  before wiring agents together.
keywords: [teammate, lead, team, child, ipc, mail, broadcast, issue, todo, pinned, steering, question, peer, wire, remote, filesync, share, sync, hand-over, hand_over, tty, tm_create, tm_await, context, teammate*, lead*, goal*, peer*, filesync*, hand-over*]
---

# mycc Jargon — Team, Peers and Terminals

## Agents

**`lead`** — the single top-level agent of an instance. It owns the session,
can spawn and wire others, and holds the main-only tools.

**`teammate`** — a **child process** spawned by the lead with `tm_create`. It has
its own context and process, shares the lead's session directory, and is driven
by `mail_to`, `broadcast` and `issue_*`. Teammates cannot spawn or wire other
agents. Lifetime: `tm_await` blocks on one, `tm_remove` ends it.

**`goal`** — a **pinned todo carrying a `preventStop` guard**. The guard states
the condition the work must reach; while it holds, the turn cannot end and every
STOP sends the agent back to work. Use pinned todos for lasting reminders
(schema invariants, refresh rules) and add a guard when the state must actually
be achieved, not merely remembered.

## Context and transport

`AgentContext` is the state container every tool receives; it has two
implementations — `ParentContext` (lead, direct) and `ChildContext` (teammate,
IPC wrappers). **IPC** is the lead↔child channel (`child_process.fork`,
`IpcRegistry` dispatch, request/response for anything needing a result).

**mail** is push-based: `mail_to` appends one line to the recipient's mailbox
and returns immediately. The recipient's next COLLECT drains it and injects a
`[MAIL]` note. Never poll for it. **`broadcast`** sends one message to every
teammate at once (lead-only).

Task tracking: **`issue`** is shared and visible to all agents, created in
`draft`, opened with `issue_publish`, claimed with `issue_claim`, and supports
`blockedBy` dependencies. A **todo** is private to one agent; a pinned todo
survives completion.

## Cross-instance

**`peer`** — a separate mycc instance on the same machine (own session id,
process and context), addressed as `mail_to("<session-id>/lead")`. Distinct
from a **remote** (another machine, over the peer wire) and from **compose**
(a declarative topology file that launches a whole group).

**`filesync`** — a shared folder (`.mycc/filesync/<id>/`) kept in sync with every
wired peer that announces the same id (`--share <id>`). All members are
read-write; frames are logged to `.mycc/filesync/.sync/<id>/` under
`--debug-filesync`.

**`hand-over`** — the `hand_over` tool: opens a popup terminal and blocks until
the human finishes, then captures the output. Use it ONLY when the task needs a
real TTY (password, sudo, SSH passphrase, 2FA, interactive TUI). It is not a
general command runner and it is unavailable while a web client owns the
session.
