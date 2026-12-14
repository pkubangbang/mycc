---
updated_at: 2026-12-14
changelog:
  - "2026-08-21: Added /reload (restart lead, reuse coordinator, clear context); command count 20 -> 21"
  - "2026-08-13: Updated command count from 15 to 20, version from v0.7.0 to v0.10.1"
  - "2026-08-13: Removed nonexistent /index command"
  - "2026-08-13: Added missing commands: /fork, /mail, /serve, /auto, /channel, /peer"
---

# Slash Commands Reference

Slash commands are special commands that start with `/` and are handled directly by the agent's REPL interface, bypassing the LLM. They provide quick access to system functions like session management, team coordination, issue tracking, and more.

**Current command count**: 25 commands

The authoritative command set is one `.ts` module per command under `src/slashes/`, registered in `src/slashes/index.ts`: `auto-commit`, `auto`, `channel`, `clear`, `compact`, `config`, `domain`, `fork`, `help`, `issues`, `load`, `mail`, `mindmap`, `mode`, `peer`, `plan`, `reload`, `save`, `serve`, `share`, `skills`, `team`, `todos`, `token`, `wiki`.

## How Slash Commands Work

When you type a command starting with `/` at the `agent >>` prompt:

1. The input is intercepted before being sent to the LLM
2. The command name (without `/`) is looked up in the command registry
3. If found, the command handler executes and the result is displayed
4. If not found, an error message shows available commands

```
agent >> /todos
No todos.

agent >> /unknown
Unknown command: /unknown
Available commands: /config, /team, /todos, /skills, /issues, /save, /load, /clear, /wiki, /compact, /domain, /help, /mode, /share, /mindmap, /plan, /fork, /reload, /mail, /serve, /auto, /auto-commit, /channel, /peer, /token
```

## Command Aliases

Many noun-based commands support both singular and plural forms:

| Primary | Alias | Both Work |
|---------|-------|-----------|
| `/todos` | `/todo` | Yes |
| `/skills` | `/skill` | Yes |
| `/issues` | `/issue` | Yes |
| `/token` | `/tokens` | Yes |
| `/peer` | `/peers` | Yes |
| `/channel` | `/channels` | Yes |

---

## Simple Commands

These commands take no arguments.

### /help

**Description**: Show all slash commands and their usage.

**Usage**:
```
/help
```

**Output**:
- Lists all simple commands (no arguments)
- Lists commands with arguments
- Shows bang command syntax
- Shows exit options

---

### /team

**Description**: Print team information - shows all teammates (child agents) and their status.

**Usage**:
```
/team
```

**Output**:
- Lists each teammate's name, role, and status
- Status values: `working`, `idle`, `holding`, `shutdown`

**Example**:
```
agent >> /team
Team Members:
  coder (coder): working
  reviewer (reviewer): idle
```

---

### /todos

**Aliases**: `/todo`

**Description**: Print the current todo list.

**Usage**:
```
/todos
```

**Output**:
- Shows all todo items with status (`[x]` done, `[ ]` pending)
- Shows notes for each item if present
- Shows "No todos." if list is empty

**Example**:
```
agent >> /todos
Todo list:
  [x] 1. Read project structure
  [ ] 2. Implement feature X
  [ ] 3. Write tests
```

---

### /skills

**Aliases**: `/skill`

**Description**: Manage skills - list skills, rebuild wiki index.

**Usage**:
```
/skills           - List all available skills
/skills build     - Rebuild wiki index for semantic skill matching
```

**Output**:
- Lists all built-in, project, and user skills
- Shows skill descriptions and keywords

**Example**:
```
agent >> /skills
=== Skills ===

[User Skills]
  - excel: Guide for working with Excel files
  - open-with: Guide for opening files with specific applications

[Project Skills]
  - clear-sessions: Guide for clearing corrupted sessions
  - session-introspect: Guide for parsing session files

[Built-in Skills]
  - add-tool: REQUIRED when creating new tools
  - coordination: Guide for coordinating teammates
  - create-skill: Guide for creating new skills
```

---

### /save

**Description**: Save current session to `~/.mycc-store/sessions`.

**Usage**:
```
/save
```

**Behavior**:
- Saves conversation history and state
- Creates a timestamped session file
- Can be restored later with `/load`

---

### /clear

**Description**: Clear conversation history and start fresh.

**Usage**:
```
/clear
```

**Behavior**:
- Clears the message history
- Resets context but keeps the agent running
- Useful when conversation gets too long or off-track

---

### /compact

**Description**: Manually trigger conversation compaction.

**Usage**:
```
/compact
```

**Behavior**:
- Compresses conversation history using micro-compact algorithm
- Keeps important context while reducing token count
- Automatic compaction happens when threshold is reached

---

### /token

**Aliases**: `/tokens`

**Description**: Show the full context budget the next LLM call will carry, not just the conversation counter.

**Usage**:
```
/token
```

**Output**:
- Total tokens (system prompt + project context + conversation + tool schema) against the configured threshold
- Per-part breakdown; the color of the total turns yellow at 50% and red at 80% of the threshold
- Reports "Token info unavailable" when the triologue exposes no context-budget stats

---

## Commands with Arguments

These commands accept additional arguments.

### /mindmap

**Description**: Manage mindmap knowledge tree (compile, validate, explore).

**Usage**:
```
/mindmap              - Show mindmap status
/mindmap compile      - Compile mindmap from MYCC.md
/mindmap validate     - Validate mindmap structure
```

**Output**:
- Shows compilation status and node count
- Lists any validation errors

---

### /mode

**Description**: Switch between agent modes (normal, plan).

**Usage**:
```
/mode                 - Show current mode
/mode plan            - Switch to plan mode (no code changes)
/mode normal          - Switch to normal mode
```

**Output**:
- Shows current mode and mode changes

---

### /plan

**Description**: Quick switch to plan mode (alias for `/mode plan`).

**Usage**:
```
/plan                 - Enter plan mode
```

**Behavior**:
- Blocks code changes for planning
- Shows current mode status

---

### /issues

**Aliases**: `/issue`

**Description**: List issues or show specific issue details.

**Usage**:
```
/issues           - List all issues
/issues <id>      - Show specific issue details
```

**Arguments**:
| Argument | Type | Description |
|----------|------|-------------|
| id | number | Issue ID to display (optional) |

**Output**:
- Without ID: Lists all issues with status, owner, and blocking relationships
- With ID: Shows full issue details including comments

**Example**:
```
agent >> /issues
Issues:
  #1 [in_progress] Implement feature X (owner: coder)
  #2 [pending] Write tests (blocked by #1)
  #3 [completed] Design API

agent >> /issues 1
Issue #1: Implement feature X
  Status: in_progress
  Owner: coder
  Blocked by: (none)
  Blocks: #2
  Created: 2024-04-22 10:30
  Comments:
    - [system] Issue claimed by coder
```

---

### /load

**Description**: List or load sessions.

**Usage**:
```
/load             - List available sessions
/load <id>        - Load a specific session
```

**Arguments**:
| Argument | Type | Description |
|----------|------|-------------|
| id | string | Session ID or filename (optional) |

**Output**:
- Without ID: Lists recent sessions with timestamps
- With ID: Restores the session and shows first query

**Example**:
```
agent >> /load
Recent sessions:
  fa0077b - 2024-04-22 14:30 (current)
  a1b2c3d - 2024-04-21 09:15
  e4f5g6h - 2024-04-20 16:45

agent >> /load a1b2c3d
Session loaded from a1b2c3d.json
Restored query: "Read the project structure"
```

---

### /wiki

**Description**: Manage knowledge base WAL files and domains.

**Usage**:
```
/wiki                      - Show today's WAL file
/wiki edit [date]          - Open WAL file for editing (YYYY-MM-DD)
/wiki rebuild              - Rebuild vector store from all WAL files
/wiki delete <hash>        - Delete document from vector store by hash
/wiki domains              - List all domains
/wiki domains add <name> <description>    - Add domain
/wiki domains remove <name>               - Remove domain
```

**Arguments**:
| Argument | Type | Description |
|----------|------|-------------|
| edit | keyword | Edit mode for WAL files |
| date | string | Optional date (YYYY-MM-DD format) |
| rebuild | keyword | Rebuild vector store |
| delete | keyword | Delete mode |
| hash | string | Document hash to delete |
| domains | keyword | Domain management mode |
| add/remove | keyword | Add or remove domain |
| name | string | Domain name |
| description | string | Domain description |

**Output**:
- Shows WAL entries for the date
- Lists domains with descriptions
- Confirms rebuild/delete operations

---

### /domain

**Description**: List wiki domains (shortcut for `/wiki domains`).

**Usage**:
```
/domain
```

**Output**:
- Lists all knowledge base domains
- Shows domain name, description, and creation date

---

### /config

**Description**: Show the effective configuration with provenance — which merge layer supplied each value.

**Usage**:
```
/config                     - Show every known configuration key
/config KEY1 KEY2           - Show only those keys (case-insensitive)
```

**Output**:
- One row per key: value, then its source (`cli`, `default`, or an `.env` layer)
- The layer order: user `.env` → project `.env` → system env → CLI flags
- "No known configuration keys matched." when no key matches

---

### /share

**Description**: Bind and inspect filesync shared folders (synced across wired peers).

**Usage**:
```
/share                  - List bound shares, partners, and conflicts
/share <id>             - Bind a share (creates .mycc/filesync/<id>/)
/share <id> --unbind    - Stop syncing a share (folder and files stay)
```

**Behavior**:
- The share id is a capability secret: every wired peer announcing the same id is a sync partner
- Local operations under `.mycc/filesync/<id>/` (`cp`, `rm`, `edit_file`) sync automatically
- Ids are 1–64 characters of `[A-Za-z0-9_-]`
- The command reports that filesync is unavailable when the wire plane is not initialized

---

### /auto-commit

**Description**: Inspect and edit the auto-commit branch allow-list for the live session.

**Usage**:
```
/auto-commit                    - Show the live list and whether a commit on the
                                  current branch would be auto-approved
/auto-commit on <b1,b2,...>     - Add branches to the allow-list
/auto-commit off <b1,b2,...>    - Remove branches from the allow-list
/auto-commit off --all          - Clear the whole allow-list (seed included)
```

**Behavior**:
- User-only by construction: no tool in the agent's registry can reach `slashRegistry.execute`
- The `--allow-auto-commit` launch flag (or `MYCC_ALLOW_AUTO_COMMIT`) seeds the live list; the flag itself is never mutated, so `/reload` restores the original seed
- A plain `branch` entry authorizes a commit only while auto mode is on; a `branch:autoAdd` entry authorizes regardless of auto mode
- Plan mode always overrides every grant

---

## Peer & Communication Commands

### /fork

**Description**: Run a new mycc instance in parallel from the current session.

**Usage**:
```
/fork                                - Start a new mycc instance
/fork --env KEY=VALUE                - Forward an env var to the instance
/fork --env KEY1=V1 --env KEY2=V2    - Forward multiple env vars
```

**Behavior**:
- Opens a new native terminal window running a fresh mycc instance
- Old instance keeps running; both run in parallel
- Forked instance reads its own config from .env files

---

### /reload

**Description**: Restart mycc with fresh code, reusing the coordinator and clearing the context. Web UI auto-reconnects if active.

**Usage**:
```
/reload   - Restart the lead process only (the coordinator is reused)
```

**Behavior**:
- Kills the current **lead** and respawns a fresh one from the current source;
  the **coordinator** process is reused (not restarted).
- No context pre-population: the new lead starts with a **fresh, empty session**
  (no `--from`), so the conversation is cleared.
- Teammates are child processes of the lead, so they are killed when the old
  lead exits (no explicit dismissal).
- If `/serve` is active, the lead sends its current port/host to the
  coordinator, which respawns the new lead with `--serve <port> --host <host>`.
  The web UI rebinds to the **same port**; the browser auto-reconnects after
  the brief disconnect and resumes with a cleared context.

**Effect boundary (important):**

`/reload` only restarts the **lead** process, so it picks up changes to
**lead-side** code (`src/lead.ts` and everything it imports — the agent loop,
all tools, all slash commands, skills, mindmap, serve/webui, peer discovery,
context, engine providers, sessions). It does **NOT** pick up changes to
**coordinator-process** code, which is loaded once at mycc startup and never
reloaded:

| File | Why it lives in the coordinator |
|---|---|
| `src/index.ts` | The coordinator itself (spawn/IPC/reload logic) |
| `src/config.ts` | Parses CLI args once at module load (frozen for the coordinator's lifetime) |
| `src/loop/agent-io.ts`, `src/utils/key-parser.ts`, `src/utils/tsx-run.ts`, `src/help.ts` | Imported directly by the coordinator |

**Rule of thumb:** editing `src/index.ts` or `src/config.ts` → run a full
`mycc` restart. Any other edit → `/reload` is enough.

Because `src/config.ts` is a coordinator-process module, **CLI flags are frozen
for the coordinator's lifetime.** `/reload` only forwards `--serve`/`--host`
(when serve is active) plus `--skip-healthcheck`; it cannot change
`--token-threshold`, `--ollama-model`, etc. Use a full restart to change those.

> See `docs/session/reload-design.md` for the full design, including the reload
> sequence and the coordinator vs lead effect boundary.

---

### /mail

**Description**: Show unread mails and recent read mails.

**Usage**:
```
/mail
```

**Output**:
- Unread mails: peeked from mailbox (not yet consumed by COLLECT state)
- Read mails: scanned from recent [MAIL] notes in triologue

---

### /serve

**Description**: Start the web chat UI.

**Usage**:
```
/serve            - Start web UI on default port (3173), loopback bind
/serve [port]     - Start web UI on the specified port, loopback bind
/serve [port] --host - Bind to this process's launch --host value
```

`--host` never takes an address: the bind comes from the launch flag
(`mycc --host 0.0.0.0`), so the prompt cannot widen the unauthenticated Web UI
surface. Without a launch `--host`, the flag adds nothing (bind stays
loopback-only).

**Behavior**:
- Runs Express + Vite + WebSocket on a single port
- While active, terminal input is disabled (only ESC and Ctrl+C forwarded)
- Exit via ESC, in-UI exit button, or the parent process ending (closing the browser does not stop the server)

---

### /auto

**Description**: Enter autonomous (auto) mode for the lead process.

**Usage**:
```
/auto
```

**Behavior**:
- Replaces PROMPT stage with AWAIT stage (block for mail/teammate/steering events)
- Every interactive question() auto-replies with its onEsc default
- Plan/normal mode stays active — auto only governs prompting
- Exit auto mode by pressing ESC

---

### /channel

**Description**: Manage peer discovery channels (myccdp).

**Usage**:
```
/channel list                      - List channels owned by this instance
/channel disconnect <channelId>    - Leave a channel (sets joined=false)
```

**Behavior**:
- Channels are file pairs in `~/.mycc-store/discovery/channels/`
- Channels are auto-joined by the peer module's poll sweep
- This command only lists and leaves channels

---

### /peer

**Description**: List recently-registered mycc peers with online status.

**Usage**:
```
/peer                - List peers registered in the last 1 hour
/peer --all          - Include peers registered at any time
/peer --self         - Include the local instance in the list
```

---

## Bang Command (!)

The bang command provides access to an interactive terminal.

**Usage**:
```
!<command>         - Run command in interactive terminal popup
!                  - Open terminal shell
```

**Behavior**:
- Opens a tmux-based terminal popup
- Allows interactive commands (vim, htop, ssh, etc.)
- Press Enter to capture result and return to agent
- Press `Ctrl+B d` to detach tmux session

**Examples**:
```
!pnpm test         - Run tests with interactive prompts
!vim config.json   - Edit a file
!ssh user@host     - SSH to remote server
!                  - Open shell
```

---

## Exit Commands

Exit the agent using one of these methods:

| Command | Description |
|---------|-------------|
| `q` | Exit immediately |
| `exit` | Exit immediately |
| `quit` | Exit immediately |
| `Enter` (empty line) | Exit after confirmation |

---

## Implementation Details

### File Location

Slash commands are implemented in `src/slashes/`:

| File | Command |
|------|---------|
| `help.ts` | `/help` |
| `team.ts` | `/team` |
| `todos.ts` | `/todos` |
| `skills.ts` | `/skills` |
| `issues.ts` | `/issues` |
| `save.ts` | `/save` |
| `load.ts` | `/load` |
| `clear.ts` | `/clear` |
| `wiki.ts` | `/wiki` |
| `compact.ts` | `/compact` |
| `domain.ts` | `/domain` |
| `mindmap.ts` | `/mindmap` |
| `mode.ts` | `/mode` |
| `plan.ts` | `/plan` |
| `fork.ts` | `/fork` |
| `reload.ts` | `/reload` |
| `mail.ts` | `/mail` |
| `serve.ts` | `/serve` |
| `auto.ts` | `/auto` |
| `auto-commit.ts` | `/auto-commit` |
| `channel.ts` | `/channel` |
| `peer.ts` | `/peer` |
| `token.ts` | `/token` |
| `config.ts` | `/config` |
| `share.ts` | `/share` |

### Registry

Commands are registered in `src/slashes/index.ts`:

```typescript
interface SlashCommand {
  name: string;           // Command name without slash
  description: string;    // Short description for help
  aliases?: string[];     // Alternative names (e.g., ['todo'] for 'todos')
  handler: (context: SlashCommandContext) => Promise<void> | void;
}
```

### Adding a New Command

1. Create a new file in `src/slashes/`
2. Export a `SlashCommand` object with `name`, `description`, and `handler`
3. Import and register in `src/slashes/index.ts`

Example:
```typescript
// src/slashes/mycommand.ts
import type { SlashCommand } from '../types.js';

export const myCommand: SlashCommand = {
  name: 'mycommand',
  description: 'My custom command',
  aliases: ['mc'],  // Optional aliases
  handler: (context) => {
    const { args, ctx } = context;
    console.log('My command executed!');
  },
};
```

```typescript
// In src/slashes/index.ts
import { myCommand } from './mycommand.js';
slashRegistry.register(myCommand);
```