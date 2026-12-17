# Mindmap Usage Guide

This guide explains how to use the mindmap feature from a user's perspective.

## Overview

The mindmap is the agent's **permanent memory** for the project: a navigable knowledge structure compiled from your project's `MYCC.md` file and kept current as work happens here. It is the memory that survives the agent's context window, so the agent does not have to reload the entire MYCC.md — or re-discover the project from scratch — on every session.

See [Tool Usage: recall (read-only)](#tool-usage-recall-read-only) below for how to query the memory with `recall`.

The contract has two halves, and only the first is the agent's own job:

1. **Before anything that touches the project, the agent searches the memory.** The top-level index is injected into project context; the agent opens the node(s) the task touches with `recall(path="/<id>")` before it explores code, answers about the project, plans a change, or debugs something the memory may already record.
2. **The memory keeps itself current.** It is refreshed for the agent between chapters, without its involvement, and the agent must not try to maintain it: it has no tool that writes the memory, and its only duty is that what it leaves behind is accurate and specific.

### Why Use Mindmap?

- **Permanent memory**: survives sessions and context compaction
- **Efficient Context**: only the node the task needs is fetched, on demand
- **Structured Navigation**: knowledge is traversed hierarchically via paths
- **Self-maintaining**: each archived chapter folds itself back in without the agent spending a turn on upkeep

## Slash Commands

The mindmap feature provides several slash commands for management.

### `/mindmap compile [--force] [file] [output]`

Compile a markdown file into a mindmap.

**Usage:**
```
/mindmap compile              # Compile ./MYCC.md
/mindmap compile ./docs/api.md   # another file → the DEFAULT output: REPLACES the project's mindmap.json
/mindmap compile PLAN.md plan.json   # PLAN.md → plan.json (custom output: no patch-log rebuild)
```

Compiling a different source to the default output replaces `.mycc/mindmap.json` with that document's tree; the patch log still carries this project's lines, so the next startup drops them by hash and the `[P]` memory is gone. Give a different source its own output file, and re-run `/mindmap compile` with no arguments to put MYCC.md's tree back.

**What it does:**
1. Parses the markdown file into a tree structure
2. Generates summaries for each node using A-N-C-E algorithm
3. Writes the compiled tree to `.mycc/mindmap.json`, or to the named output file
4. Stores hash of source file for validation
5. Rebuilds `.mycc/mindmap-patch.jsonl` from the merged tree against the new hash (`rebuildPatches` + `writePatches`) — only when a merged tree is loaded, that merged tree came from the SAME source document, AND the output is the default `.mycc/mindmap.json`; otherwise the log is left untouched. The provenance condition matters because a custom-output compile installs its own document's tree on the core: without it a later default compile would stamp another document's nodes as this project's `[P]` memory
6. Reloads the compiled file plus whatever the log holds and installs that tree as the live memory — which is why an edit made by `/mindmap patch` survives a compile. The compiled tree is installed for a custom output too, so the lead's context indexes that tree while a teammate — which re-reads `.mycc/mindmap.json` and the log at each boundary — still sees the default memory

**Output:**
- the output file — `.mycc/mindmap.json` by default, or the path given as the second positional
- `.mycc/mindmap-patch.jsonl` — the rebuilt patch set (unchanged when the rebuild is skipped)

**Example:**
```
> /mindmap compile
Compiling MYCC.md...
[mindmap] Processing 15 nodes
[mindmap] Completed 15 nodes
✓ Compiled: 15 nodes, patch rebuild skipped: no merged tree loaded, a different source document, or a non-default output file
Source: ./MYCC.md
Output: .mycc/mindmap.json
Hash: 3f9c…
```

### `/mindmap get <path>`

Query a node's information by path.

**Usage:**
```
/mindmap get /                     # Get root node
/mindmap get /skill               # Get skill section
/mindmap get /skill/example       # Get nested section
```

**Output:**
- Title (as the `=== Title ===` header)
- Path
- Level (heading depth; the root is 0)
- Summary (empty for a patched or patch-added node — see `/mindmap patch`)
- Text (the node's own section body, as authored or patched. BOTH surfaces truncate: `/mindmap get` at 500 characters, `recall` at 4000, each appending a `... (N more characters)` marker — read the underlying file when a node's body matters in full)
- Children (bare titles, not paths)
- Links (printed only when non-empty; typed references, e.g. the `term` links behind the key-terms glossary)

**Example:**
```
> /mindmap get /skill
=== Skills ===
Path: /skill
Level: 1
Summary:

Text:
Dynamic skill loading system for specialist knowledge...
Children:
  - Example
  - Anti-Pattern
  - Loading
```

### `/mindmap patch <path> <text>`

Update a node's text. The node's own summary is cleared and the node is marked
`is_patch`; no summary is regenerated — the patch log records text only, so a
patched node stays without a summary for as long as its `update` line is in the
log. A `/mindmap compile` does not change that: `rebuildPatches` re-emits the line
and the reload clears the summary again.

**Usage:**
```
/mindmap patch /skill/example "New content here"
```

**What it does:**
1. Updates the node's text (one layer of wrapping double quotes is stripped: `"New content here"` stores `New content here`; write `""quoted""` for text that really starts and ends with a quote)
2. Clears the node's own summary and marks it `is_patch` — the patch log records text only, so a patched node holds no summary for as long as its `update` line is in the log (a compile re-emits the line, and the reload clears the summary again)
3. Appends an `update` action to `.mycc/mindmap-patch.jsonl` and applies it to the live tree; `mindmap.json` is left untouched

The reachability check runs BEFORE any mutation: a node whose path replay could not resolve is refused, and nothing is changed — not the text, not a summary, not the log.

**Paths and duplicate titles.** A node's path is built from its title, and a sibling whose title normalizes to the same segment as an earlier sibling is addressed with a `-2`, `-3`, … suffix — `/dup` for the first `Dup`, `/dup-2` for a second `DUP`. The suffix lives in the ID only; the title reported by `recall` (and shown in the injected index) is always the authored one. When a sibling is deleted or moved away, the survivors slide down one place and are re-addressed, so a node that was `/dup-2` becomes `/dup`: a path you saved earlier can name a different node after an edit, so read the path out of `recall`/`/mindmap get` rather than caching it.

**Note:** This changes the mindmap only, not the source MYCC.md file. The edit is persisted in the patch log and replayed at the next startup; the source document is untouched.

### `/mindmap rebuild-patches`

Re-derive `.mycc/mindmap-patch.jsonl` from the in-memory merged tree against the current `mindmap.json` hash (`rebuildPatches()` + `writePatches()`): exact duplicate adds are already collapsed at replay (the guard compares title + text), so the rebuilt log carries one line per surviving node, and two same-title siblings with different text survive as `dup` / `dup-2`; actions whose node no longer resolves are dropped, and an MYCC.md-sourced node that the fresh compile no longer contains is re-emitted as an `add` so its content survives as patch-added knowledge. Every path is the canonical segment chain — each segment is `nodeSegment` of the node's title, decorated `-2`, `-3`, … when two siblings share a base segment — which is exactly what replay's `findChild` rebuilds. It refuses when the tree on the core is not the default `.mycc/mindmap.json`'s (both hashes are printed): one project has one log, and rebuilding a custom-installed tree would stamp its nodes with the default hash and truncate every genuine line. `/mindmap compile` runs the same rebuild against the freshly compiled tree, but only when a merged tree is loaded, that merged tree came from the SAME source document, AND the output is the default `.mycc/mindmap.json`: with no tree in memory there is nothing to preserve, a custom output would stamp the one shared log with the other file's hash, and another document's tree would stamp its nodes as this project's `[P]` memory — in every case the log is left untouched rather than rewritten empty. It writes the patches before reloading and installing the new tree.

### `/mindmap validate`

Check if the mindmap is in sync with the source file.

**Usage:**
```
/mindmap validate
```

**Output:**
- Valid/Invalid status
- If invalid: suggestion to recompile

**Example:**
```
> /mindmap validate
✓ Mindmap is valid and in sync with MYCC.md
```

## Tool Usage: recall (read-only)

The agent has exactly ONE mindmap-facing tool: `recall` (registered in `src/tools/recall.ts`). It reads a node by path and nothing else — no tool the agent can call writes the memory. `get_node(mindmap, id)` is an **internal** helper (`src/mindmap/get-node.ts`) used by `recall` and the `/mindmap get` slash command — it is never registered as a tool.

### Tool Definition

```
Tool: recall
Description: Search the mindmap — this project's permanent memory of structure, conventions, decisions and known pitfalls. The project context already lists the top-level nodes when this project has them, so drill straight into the node(s) the task touches with recall(path="/<id>"); call recall(path="/") when the index there is capped or you need the key-terms glossary.
Parameters:
  - path (required): Slash-separated path to the node (e.g., "/skill/example"); "/" for the root
Returns:
  - Node information including title, summary, text and children
```

### How Agents Use It

When an agent starts a task:

1. **Read the injected index**: the top-level titles (and the memory contract) are already in its project context (a project-context populator, rebuilt at every compact/clear boundary)
2. **Search the memory**: drill straight into `recall(path="/<id>")` for the branches the task touches; call `recall(path="/")` only when the injected index is capped or you need the key-terms glossary
3. **Act**: the retrieved context informs the work — the node's findings replace re-discovering them

**Example Agent Workflow:**
```
Agent receives query about skills →
Its project context lists the top-level node "skill" and says to search first →
Agent calls recall(path="/skill") →
Sees "loading" in children →
Agent calls recall(path="/skill/loading") →
Gets summary about skill loading → does the work from that knowledge
```

### Context Injection

At startup (and at every compact/clear boundary) the agent receives:
- One line per top-level node: provenance marker (`[M]` = from the project's source document, possibly corrected by earlier work; `[P]` = added by earlier work on this project), title, and its `recall` path
- The memory contract: search this memory before anything that touches the project

The index is **capped at 32 entries** (`MAX_INDEX_NODES` in `src/loop/populators/mindmap-index.ts`) so a wide tree cannot flood the prompt prefix; a longer title is clipped at 72 characters and an over-long id is dropped from the index entirely. Beyond the cap the last line reads `… (+N more — the index is capped; call recall(path="/") to list every top-level node)`. That is one case where `recall(path="/")` is the right first call; the other is needing the key-terms glossary — the `term` links are hoisted only for the root node, so `/` is the only path that carries them.

Summaries, node text and deeper children are never injected — they stay behind `recall`, so a large MYCC.md costs a bounded index rather than a full load.

## How the Memory is Maintained

Nothing the agent does writes the mindmap. It is refreshed between chapters
without its involvement, a failure is never fatal (the work's summary is already
installed), and an action that no longer matches the tree is dropped rather than
replayed onto it. Run `/mindmap compile` to recompile from `MYCC.md` and
`/mindmap rebuild-patches` to re-derive the log that records the agent-added
nodes against the current tree.

The mechanics are documented for maintainers in
[`mindmap-redesign.md`](mindmap-redesign.md) Part 2.


## Startup Behavior

### Mindmap Loading

When mycc starts:

```
┌────────────────────────────────────────────────────────────────┐
│                       Startup Sequence                          │
├────────────────────────────────────────────────────────────────┤
│  1. Check for .mycc/mindmap.json                               │
│     ├─ Missing → console: "[mindmap] No mindmap found. LLM will read MYCC.md directly." │
│     └─ Exists  → Load mindmap.json, then the log of added updates │
│                  (each LINE skipped when its own mindmap_hash differs) │
│                  └─ Validate against MYCC.md — WARN ONLY:      │
│                     "[mindmap] Validation failed (outdated). Loading anyway." │
│                     or "[mindmap] Loaded: N nodes"            │
│                                                                │
│  2. Prepare agent context                                      │
│     ├─ Inject the top-level index: at most 32 entries          │
│     │  (title + recall path), plus "… (+N more)" beyond that   │
│     └─ State the duty: search the memory before starting       │
│                                                                │
│  3. Agent ready: system prompt + project context (index included) │
│     └─ Agent uses recall for on-demand knowledge                │
└────────────────────────────────────────────────────────────────┘
```

Replay is the step validation does not gate: the merged tree is installed first,
and the check afterwards only prints a warning. When `MYCC.md` is absent nothing
is validated at all — the load just reports `Loaded: N nodes`.

### Validation Check

The startup validation compares:
- Stored hash in `mindmap.json`
- Current hash of `MYCC.md`

If they differ, the mindmap is stale and a warning is shown. The tree is installed
either way — the warning never blocks the load.

### Fallback Behavior

There is no separate fallback: a missing mindmap makes the console say the agent
will read MYCC.md directly, and an invalid one is loaded anyway with the warning
above. Agent still starts normally; when the index is absent the project context
steers it to read MYCC.md instead. Nothing is repaired automatically — run
`/mindmap compile` to create the memory.

## Process Isolation

### Shared Across Processes

The compiled tree and the log of what earlier work added are per PROJECT, not per process:

| Process | What it reads | Isolation |
|---------|---------------|-----------|
| Lead (main) | `.mycc/mindmap.json` + `.mycc/mindmap-patch.jsonl` | Loads once, applies new lines live |
| Teammate | the same two files | Holds no mindmap on its core; re-reads from disk at each compact/clear boundary |

A teammate therefore sees the same memory the lead loaded from disk, including
the `[P]` nodes added by earlier work (a compile to a custom output installs
only in the lead, so the lead's context can name that other file's nodes).

### Why Not Per-Process Copies?

1. **One memory, not many**: a teammate that read only `mindmap.json` would miss
   every node earlier work added, so the project would have several divergent
   memories of itself.
2. **No IPC overhead**: each process reads the files directly; nothing is
   synchronised over the wire.
3. **Clean isolation**: a process failure never corrupts another process's view,
   because no process owns the files exclusively.
4. **Worktree independence**: teammates in different worktrees still resolve
   their own project directory, so each worktree reads its own memory.

### Cross-Process Knowledge Sharing

If knowledge must be shared between agents:

| Method | Use Case |
|--------|----------|
| Wiki (wiki_put/wiki_get) | Shared persistent knowledge |
| mail_to | Point-to-point communication |
| Issue system | Shared task tracking |

**Mindmap is NOT for inter-process communication.**

### One Memory Per Project

Only the lead compiles the memory. A teammate never holds or writes a mindmap: it re-reads `.mycc/mindmap.json` and `.mycc/mindmap-patch.jsonl` at each compact/clear boundary, so both processes see the same tree — the `[P]` nodes included — as long as the lead compiled to the default output.

```
Lead:
  MYCC.md → compile_mindmap → .mycc/mindmap.json
  chapter archived → one new line in .mycc/mindmap-patch.jsonl

Teammate (same project dir):
  reads both files at each boundary — no compile, no write
```

## Wiki vs Mindmap

These are **separate concerns** with different purposes:

| Aspect | Wiki | Mindmap |
|--------|------|---------|
| **Purpose** | General knowledge storage | MYCC.md navigation |
| **Content** | User-curated facts/rules | Compiled from markdown |
| **Storage** | LanceDB (vector database) | JSON file + JSONL patches |
| **Query** | Semantic search (similarity) | Path traversal |
| **Scope** | Project-level, shared | Project-level, shared (one writer: the lead) |
| **Tools** | wiki_put, wiki_get, wiki_prepare | recall |
| **Commands** | /wiki | /mindmap |

### When to Use Which?

**Use Wiki when:**
- Storing facts, rules, or references for semantic retrieval
- Knowledge should be shared across all agents
- Content doesn't belong in MYCC.md

**Use Mindmap when:**
- Navigating structured project documentation
- Agent needs hierarchical context from MYCC.md
- Querying specific sections by path

## Best Practices

### MYCC.md Structure

Organize your MYCC.md for effective mindmap navigation:

```markdown
# Project Overview
Brief description of the project...

## Architecture
High-level architecture decisions...

### Components
Details about components...

## Development
How to develop...

### Setup
Development environment setup...
```

This creates a navigable tree:
- `/` (root)
- `/architecture`
- `/architecture/components`
- `/development`
- `/development/setup`

### Code Block Handling

The compiler properly handles headings inside code blocks - they are NOT parsed as sections:

**Example:**
```markdown
# Main Section

Regular content here.

```markdown
## This is NOT a separate section
It stays as code block content.
```

## Real Section

This becomes a child section.
```

**Compilation result:**
- Main Section (H1) - contains the code block in its text
- Real Section (H2) - child of Main Section
- The `## This is NOT a separate section` inside the code block is **ignored**

**How it works:**
- Code blocks (\`\`\`...\`\`\`) are detected during parsing
- Any headings inside code blocks are treated as literal text
- This prevents unintended sections from code examples
- Both standard (\`\`\`) and language-specific (\`\`\`markdown, \`\`\`bash, etc.) blocks are supported

### When to Recompile

Recompile when:
- MYCC.md is modified
- Starting a new session after MYCC.md changes
- Validation fails at startup

### Performance Tips

- Keep MYCC.md reasonably sized (mindmap is for navigation, not storing everything)
- Use clear section headings for predictable paths
- Let the agent navigate rather than loading everything upfront
