# Session File Reorganization

> **状态：已实施。** 会话文件重组已落地。保留为设计文档。
> **关键偏差：** 文件名的时间戳是 epoch 秒（`Math.floor(Date.now()/1000)`），不是 `yyyyMMddTHHmmssZ`；邮箱文件名则完全不带时间戳——实际为 `unread-{owner}.jsonl` / `readmail-{owner}.jsonl`（另有 `badmail-{owner}.jsonl` 隔离无法解析的片段），靠会话子目录做隔离，简化了文件管理。

## Current State

```
.mycc/
  sessions/{uuid}.json                          ← session metadata (flat files)
  mail/{owner}.jsonl                            ← mailbox files (single file per owner)
  transcripts/{name}-{timestamp}-triologue.jsonl ← triologue files
  transcripts/transcript_{timestamp}.jsonl       ← auto-compact transcripts
  transcripts/explorer_{timestamp}.jsonl         ← explorer agent transcripts
```

## Two Problems

1. **Scattered files**: All files belonging to one session are in different folders, making it hard to find/backup/restore a complete session.
2. **Mailbox not concurrent-safe**: Single `{owner}.jsonl` file with read-then-truncate pattern. Two mycc instances in the same project directory will collide.

## Target State

```
.mycc/sessions/{session-id}/
  session-{sessionid}.json                          ← session metadata
  unread-lead.jsonl                                 ← lead's inbox
  readmail-lead.jsonl                               ← lead's backlog
  badmail-lead.jsonl                                ← lead's unparseable fragments
  triologue-lead-{epoch}.jsonl                      ← lead's triologue
  transcript-lead-{epoch}.jsonl                     ← lead's auto-compact transcripts
  unread-dev.jsonl                                  ← teammate dev's inbox
  readmail-dev.jsonl                                ← teammate dev's backlog
  triologue-dev-{epoch}.jsonl                       ← teammate dev's triologue
  transcript-explorer-{node-slug}-{epoch}.jsonl     ← explorer agent transcripts
```

### User-Level Storage (`~/.mycc-store/sessions/`)

```
~/.mycc-store/sessions/{session-id}/
  session-{sessionid}.json                          ← copy of session metadata
  readmail-lead.jsonl                               ← copy of lead's backlog
  unread-lead.jsonl                                 ← copy of lead's inbox
  triologue-lead-{epoch}.jsonl                      ← copy of lead's triologue
  triologue-dev-{epoch}.jsonl                       ← copy of teammate triologues
  transcript-lead-{epoch}.jsonl                     ← copy of transcripts
```

The `/save` command copies the entire session directory (not just the JSON file) to `~/.mycc-store/sessions/`. The `/load` command reads from this directory structure.

### Timestamp Format

Every `{epoch}` in a filename is a **unix timestamp in seconds**, `Math.floor(Date.now() / 1000)` (e.g. `triologue-lead-1797217294.jsonl`). It is:
- Sortable numerically
- Short — no separators at all
- Timezone-agnostic (epoch is UTC by definition)
- Free of colons or special chars that cause issues on Windows

Mailbox files carry **no** timestamp: `unread-{owner}.jsonl` / `readmail-{owner}.jsonl`. The session subdirectory already isolates instances, so a per-file timestamp would only fragment one owner's mailbox.

## Change 1: Mailbox → Unread + Readmail Backlog

Split the mailbox into "unread" and "readmail". For an agent called "dev", there will be `2 * spawn_time` mailbox files:
- `unread-dev.jsonl`: the inbox. `collectMails()` reads from this file.
- `readmail-dev.jsonl`: the backlog. Append-only, never truncated (capped: past 2000 lines the next collect rewrites it to the newest 1000).

The transition on collect-mail:
1. Rename `unread-dev.jsonl` aside to an in-flight temp (`unread-dev.jsonl.collect.<…>`)
2. Append the renamed content to `readmail-dev.jsonl`
3. Remove the in-flight file and return the content (same as original behavior)

This solves the concurrency problem: the collected batch is a TRANSFER, never a delete — once renamed away it is the only copy, so any failure below the rename puts it back or writes it somewhere durable. The readmail backlog preserves history.

## Change 2: All Files Inside Session Directory

Instead of `mail/` + `sessions/` + `transcripts/` folders, now we only have `sessions/` at the top level. Each session gets its own subdirectory named by its UUID.

## Affected Features & Scenarios

### 1. Session Creation (`src/session/index.ts`)
- `createSessionFile()` — writes to `sessions/{id}/session-{id}.json` instead of flat file
- `createNewSession()` — creates triologue in session dir instead of `transcripts/`
- `getSessionsDir()` — returns `.mycc/sessions/` (the root)
- New: `getSessionDir(sessionId)` — returns `.mycc/sessions/{sessionId}/`
- `loadSessionById()` — loads `{id}/session-{id}.json` from the project or user dir
- `findSessionPaths()` — same pattern, partial ID matching
- `listSessions()` — reads `.mycc/sessions/*/session-*.json`
- `cleanupEmptySessions()` — same pattern
- `getSessionId()` — extracts UUID from `session-{uuid}.json` filename or from directory name

### 2. Session Restoration (`src/session/restoration.ts`)
- `extractTeammateFromPath()` — extracts the teammate name from `triologue-{name}-{epoch}.jsonl`, anchored on the trailing `-{digits}.jsonl` so a name with internal hyphens/digits is preserved whole
- `prepareRestoration()` — reads triologue files by path stored in session JSON (paths change but logic stays same)

### 3. `/load` Command (`src/slashes/load.ts`)
- Depends on session/index.ts and restoration.ts changes
- No direct path changes

### 4. `/save` Command (`src/slashes/save.ts`)
- `saveToUserDir()` — copies entire session directory to `~/.mycc-store/sessions/{id}/`
- Previously copied a single JSON file

### 5. `/fork` Command (`src/slashes/fork.ts`)
- `getSessionId()` needs to handle new filename format `session-{uuid}.json`

### 6. MailBox (`src/context/shared/mail.ts`)
- **New path**: `sessions/{sessionId}/unread-{owner}.jsonl`, `readmail-{owner}.jsonl`, `badmail-{owner}.jsonl`
- **Read/unread split**: `collectMails()` appends to readmail before releasing the unread file
- **Session ID**: uses `getSessionContext()` from config.ts (global, no constructor change needed)
- `getMailPath()` — removed, replaced by session-dir-based path
- `appendMail()` — writes to `unread-{owner}.jsonl`
- `collectMails()` — renames unread aside to an in-flight temp, parses it (quarantining malformed fragments to `badmail-{owner}.jsonl`), appends to readmail, returns content
- `listMails()` — reads from unread (peek, non-destructive)
- `hasNewMails()` — checks unread file

### 7. Mail Collection (`src/loop/states/collect.ts`)
- Calls `ctx.mail.collectMails()` — no direct change, depends on MailBox

### 8. `/mail` Display (`src/slashes/mail.ts`)
- Calls `ctx.mail.listMails()` — no direct change, depends on MailBox

### 9. Lead Triologue (`src/loop/agent-repl.ts`)
- Path from session init — no direct change, but path format changes
- `onMessage` callback appends to triologue path

  **UPDATE (2026-09-29, onMessage piece fix):** `onMessage` is no longer a
  full-snapshot appendix. Its contract is now
  `(msg: Message, getTriologue: () => Message[]) => void`: the triologue
  facade invokes it ONCE per producer call with a single "piece", and the
  writer (`triologue/transcript.ts` `JsonlTranscriptWriter`) appends exactly
  ONE flat JSONL line per APPENDED message:

      { ...messageFields, kind: 'new'|'merge', user_origin?: true,
        timestamp: number }
      { ...messageFields, kind: 'user'|'steer', user_origin: true,
        timestamp: number }
      { kind: 'clear'|'compact'|'segment-archive'|'rollback', timestamp: number }

  - `kind:'new'`  — an appended livelog message (tool result, assistant,
    TP-bridge, hook note, post-wrap-up assistant, post-compact summary
    round-trip).
  - `kind:'merge'` — the note() COMBINE branch: the host message in the
    livelog is mutated in place (content + `\n` + fragment kept in memory
    for the LLM view), but the transcript records ONLY the fragment — the
    old writer re-emitted the MUTATED FULL message (the `{A}` + `{AB}`
    backlog-duplication regression), which this design removes.
  - `kind:'user'|'steer'` — the USER JOURNAL: genuine user input. `'user'`
    is a query fragment (the user() COMBINE branch — folded onto its host at
    read time for livelog parity); `'steer'` is a typed steering note
    journaled by `submitUser()` at submission time (serve-hub `pushSteer`).
    Both stamp `user_origin:true`. These records are the SINGLE source of
    truth for WebUI right-side user bubbles — the serve-only `user.jsonl`
    side file was DELETED.
  - `kind:'clear'|'compact'|'segment-archive'|'rollback'` — a journaled
    truncation / boundary marker with NO message fields (role is absent; the
    event name IS the kind — conflated, no `event` field). `clear` resets the
    read-time RESTORATION view (honors /clear); `compact`/`segment-archive`/
    `rollback` are boundary markers that do NOT cut either projection (the
    durable history stays the documented superset of the live LLM context).
  - `user_origin: true` — present only on genuine user-input pieces
    (`'new'` on a real submit, `'user'`, `'steer'`). Read-time
    `readTranscript` SHAPE-VALIDATES user journal records
    (`role==='user' && user_origin===true`), so a malformed line can never
    smuggle an injected note into rendered user bubbles.
  - The TWO read projections deliberately diverge:
    - `collateMessages` (RESTORATION): folds `'merge'` AND `'user'` into the
      NEAREST PRECEDING user host (positional lastUserIndex cursor — no turn
      identifiers); the folded entry keeps the HOST's timestamp. `'steer'`
      is SKIPPED (already recorded as the `[REMINDER]` note in the livelog,
      so folding it would duplicate the note).
    - `collateEntries` (SERVE / `/history`): a CLEAN SCAN — no folding.
      Each journal record (`'user'`/`'steer'`) becomes its OWN entry;
      `'merge'` fragments and marker-less `'new'` user records (injected
      `[REMINDER]`/`[HINT]`/`[WRAP_UP]` notes) are SKIPPED so they never
      render as user bubbles. Control events are archival — they never cut
      this projection.
  - The read side (`restoration.ts` + `serve-history.ts`) replays the appends
    through `triologue/transcript.ts` (`readTranscript` + `collateMessages` /
    `collateEntries`); legacy lines without `kind` replay as plain 'new'
    records (zero migration, already-baked {A,AB} duplicates preserved).
  - `readHistory` normalises untimestamped legacy lines by EMISSION ORDER
    (each `ts===0` entry inherits the previous positive timestamp) rather
    than sorting them to the head (closes pitfall `8547e85b`).

### 10. Lead Auto-Compact (`src/loop/triologue/compact.ts`)
- `saveTranscript()` — writes transcript to `sessions/{sessionId}/transcript-lead-{epoch}.jsonl`
- Previously wrote to `transcripts/transcript_{timestamp}.jsonl`

### 11. Teammate Triologue (`src/context/teammate-worker.ts`)
- `createPersistentTriologue()` — creates triologue at `sessions/{sessionId}/triologue-{name}-{epoch}.jsonl`
- Previously created at `transcripts/{name}-{timestamp}-triologue.jsonl`

### 12. Teammate Spawning (`src/context/parent/team.ts`)
- `createTeammate()` — generates triologue path in session dir
- Updates session file's `child_triologues` with new path format

### 13. Explorer Agent Transcripts (`src/mindmap/explorer-agent.ts`)
- `createExplorerTriologue()` — writes transcript to `sessions/{sessionId}/transcript-explorer-{node-slug}-{epoch}.jsonl`
- Previously wrote to `transcripts/explorer_{timestamp}.jsonl`

### 14. Config Helpers (`src/config.ts`)
- Remove `getMailDir()` — mail goes into session dir
- Add `getSessionDir(sessionId)` — returns `.mycc/sessions/{sessionId}/`
- Update `ensureDirs()` — no longer creates `.mycc/mail/`, creates session subdirectory structure

### 15. User Session Storage (`src/session/index.ts`)
- `saveToUserDir()` — copies entire session directory
- `getUserSessionsDir()` — returns `~/.mycc-store/sessions/` (unchanged)
- `listSessions()` — reads `sessions/*/session-*.json` from both project and user dirs
- `findSessionPaths()` — same pattern

### 16. Session Validation (`src/session/index.ts`)
- `readSession()` / `restoreSession()` — the path checks stay the same, just against the different paths

### 17. Session Types (`src/session/types.ts`)
- Bump `version` to `'2.0'`

### 18. clear-sessions Skill (`skills/clear-sessions/`)
- Update all bash commands:
  - `sessions/*/session-*.json` instead of `sessions/*.json`
  - `sessions/*/triologue-*.jsonl` instead of `transcripts/*.jsonl`
  - No more `transcripts/` or `mail/` directories
  - User sessions: `~/.mycc-store/sessions/*/session-*.json`

### 19. session-introspect Skill
- Update all bash commands and path references
- Same pattern changes as clear-sessions

### 20. Tests (`src/tests/tp-violation/tp-fix.test.ts`)
- Update the mocked `getSessionDir`/`getSessionsDir` values

### 21. Worktree System (`src/context/worktree-store.ts`)
- **No change** — uses `.worktrees/` directory (queried live from git), not session/mail/transcript paths. No `parent/wt.ts` exists.

### 22. In-Memory Store (`src/context/memory-store.ts`)
- **No change** — in-memory only, no file paths

## Implementation Order

### Phase 1: Core Infrastructure
1. **`src/config.ts`** — Remove `getMailDir()`, add `getSessionDir(sessionId)`, update `ensureDirs()`
2. **`src/session/types.ts`** — Bump version to `'2.0'`
3. **`src/session/index.ts`** — Update all path helpers, session creation, listing, search

### Phase 2: Mail System
4. **`src/context/shared/mail.ts`** — Read/unread split, new paths, use `getSessionContext()` for session ID

### Phase 3: Triologue & Transcript Paths
5. **`src/loop/triologue.ts`** — Auto-compact writes to session dir
6. **`src/context/teammate-worker.ts`** — Triologue in session dir
7. **`src/context/parent/team.ts`** — Teammate triologue path in session dir
8. **`src/mindmap/explorer-agent.ts`** — Explorer transcripts in session dir

### Phase 4: Slash Commands
9. **`src/slashes/save.ts`** — Copy entire session directory
10. **`src/slashes/load.ts`** — Depends on session/index.ts changes
11. **`src/slashes/fork.ts`** — `getSessionId()` handles new format

### Phase 5: Restoration & Validation
12. **`src/session/restoration.ts`** — Update the teammate-name extraction to the new triologue filename format

### Phase 6: Skills & Tests
13. **`.mycc/skills/clear-sessions.md`** — Update all paths
14. **`.mycc/skills/session-introspect.md`** — Update all paths
15. **`src/tests/tp-violation/tp-auto-fixer.test.ts`** — Update mock values

## Key Design Decisions

1. **MailBox gets session ID from global context**: Use `getSessionContext()` from `config.ts` (already available globally). `MailBox` constructor no longer needs session ID — it reads from the global context. This avoids threading session ID through all the context constructors.

2. **Two functions for sessions dir**: `getSessionsDir()` returns `.mycc/sessions/` (the root, for listing/searching). `getSessionDir(sessionId)` returns `.mycc/sessions/{sessionId}/` (for file operations within a session).

3. **Explorer agent transcripts go to current session dir**: Explorer runs during mindmap compilation, which happens during a session. Write to `sessions/{currentSessionId}/transcript-explorer-{node-slug}-{epoch}.jsonl`. If no session context (e.g., during setup), fall back to `.mycc/transcripts`.

4. **User session mirrors project structure**: `~/.mycc-store/sessions/{id}/session-{id}.json` + triologue copies. `/save` copies the entire session directory. `/load` reads from this directory structure.

5. **No migration from old format**: Design for the future. Old sessions in the flat format are left as-is. New sessions use the new directory structure.
