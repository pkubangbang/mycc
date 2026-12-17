# Mindmap Module Redesign

> **Status**: Implemented. Part 1 (compile + patch rebuild), Part 3 (startup load + hash-gated replay) and Part 4 (`/mindmap` commands) describe the code in `src/mindmap/` and `src/slashes/mindmap.ts`. Part 2 describes the maintainer fork that a title-anchor archive fires; the recap tool it was originally designed around was removed in `b24d0957` (see the head of Part 2).

## Overview

Two independent on-disk lines that merge only in memory at load time:

1. **mindmap.json** — compiled from MYCC.md (foreground, synchronous). Contains MYCC.md-sourced nodes with summaries. Never modified by patches.
2. **mindmap-patch.jsonl** — append-only log of patch actions written by the subconscious maintainer (and re-derived by compile/rebuild). Independent line.

At runtime: load mindmap.json → replay patches → in-memory merged model. `recall` uses the merged model.

### Key properties
- **mindmap.json is a superset of MYCC.md** structurally (patches add nodes), but on disk the superset is split: mindmap.json has the MYCC.md base, patches have the additions/modifications.
- **Patch and mindmap never mix on disk** — only in memory.
- **Compile is foreground** (same as current behavior) — no background/async.
- **Hash check at startup only** — same as existing logic, no file watch.
- **Patches update both in-memory and jsonl simultaneously** — append on every patch action.

---

## Core Concept: Two Independent Lines

### Line 1: mindmap.json (MYCC.md-sourced)
- Compiled from MYCC.md via `compile_mindmap()` (foreground, as now)
- All nodes are MYCC.md-sourced (in memory: `is_mycc = true`)
- Nodes have `text` (from MYCC.md) and `summary` (LLM-generated via A-N-C-E)
- Never touched by patches — patches don't write to mindmap.json

### Line 2: mindmap-patch.jsonl (agent-discovered knowledge)
- Append-only JSONL file at `.mycc/mindmap-patch.jsonl`
- Each line is one patch action: `add` / `update` / `delete`
- Rebuilt from the in-memory merged tree by `/mindmap compile` (only when a merged tree is loaded and the output is the default `.mycc/mindmap.json`) and by `/mindmap rebuild-patches` (`rebuildPatches()` + `writePatches()`); `appendPatch()` is the validating append primitive
- Can reference any node in mindmap.json (by path) — add children to existing nodes, update existing node text, delete existing nodes

### Runtime Merge (in-memory only)
At startup (and when reloading):
1. Load mindmap.json → base tree (in memory: all `is_mycc = true`)
2. Read mindmap-patch.jsonl → list of actions
3. Replay actions in order → apply to in-memory tree
4. Result: merged tree with both MYCC.md nodes and patch-added nodes
5. `recall` reads this merged in-memory tree

### In-Memory Flags: `is_mycc` and `is_patch`

Two flags exist **only in memory**, never serialized to mindmap.json:

```typescript
interface Node {
  // ... existing fields (as in mindmap.json) ...
  /** IN-MEMORY ONLY: true if node originates from mindmap.json (= MYCC.md) */
  is_mycc: boolean;
  /** IN-MEMORY ONLY: true if node was created or modified by a patch */
  is_patch: boolean;
}
```

**`is_mycc`** — set to `true` for all nodes loaded from mindmap.json. Since mindmap.json is an isomorphism of MYCC.md, every node in it is by definition MYCC.md-sourced. No need to store this in the JSON file itself — it's implied by "came from mindmap.json". Patch-added nodes get `is_mycc = false`.

**`is_patch`** — set to `true` when a patch touches a node:
- `add` patch → new node created: `is_mycc = false, is_patch = true`
- `update` patch → existing node modified: `is_patch = true` (preserves the `is_mycc` value — an `is_mycc` node that's been patched is still `is_mycc = true` but now also `is_patch = true`)
- `delete` patch → node removed from tree (no flags needed)

**Why `is_patch` matters during recompile:**
When `/mindmap compile` recompiles MYCC.md, it regenerates mindmap.json with fresh text from MYCC.md. An `is_mycc` node whose text was modified by an `update` patch would have its text **overwritten** back to the MYCC.md original. The `is_patch` flag tells the rebuild step: "this node was modified by a patch — preserve the patched text by emitting an `update` action in the rebuilt jsonl."

Without `is_patch`, recompile would silently discard patch modifications to MYCC.md-sourced nodes. With `is_patch`, the rebuild preserves them.

**Summary generation**: only `is_mycc: true` nodes get summaries during compile. `is_mycc: false` (patch-added) nodes have `summary: ''`. When an `update` patch modifies a node, its `summary` is cleared and no summary is regenerated: the patch log records TEXT only, so the node carries an empty summary for as long as that line is in the log. A compile does NOT bake the text into `mindmap.json`: `rebuildPatches` re-emits the `update` line and the reload's replay clears the summary again.

**Flag derivation at load time:**
```
Load mindmap.json → all nodes: is_mycc = true, is_patch = false
Replay patches:
  add → new node: is_mycc = false, is_patch = true
  update → target node: is_patch = true (is_mycc unchanged)
  delete → node removed
```

---

## Part 1: Compile (Foreground) + Patch Rebuild

### 1.1 Compile (unchanged core, two additions)

`compile_mindmap()` stays as a foreground synchronous operation (as it is now). Two additions:

#### Addition 1: In-memory flags (`is_mycc`, `is_patch`)
These flags are NOT in mindmap.json. They are set at load time:
- `load_mindmap` sets `is_mycc = true, is_patch = false` on every node loaded from mindmap.json
- Patch replay sets flags per action (see "Flag derivation at load time" above)
No change to `build_node()` or `compile-utils.ts` — the JSON file doesn't contain these flags.

#### Addition 2: Patch rebuild (new step after compile)

After compiling mindmap.json, the compile action performs a **patch rebuild** — only when a merged tree is loaded AND the output is the default `.mycc/mindmap.json`; otherwise steps 1-6 are skipped and the log is left untouched (a freshly compiled tree carries no `is_mycc`, so a rebuild would emit one `add` per node, and `writePatches([])` would truncate a surviving log):

1. Take the current **in-memory** merged tree (mindmap.json + patches applied)
2. Traverse it **breadth-first** (BFS)
3. For each `is_mycc: false` node (patch-added), emit a clean `add` action
4. For each `is_mycc: true, is_patch: true` node (MYCC.md node modified by patch), emit a clean `update` action with the patched text
5. For each `is_mycc: true` node that is **absent from the fresh base** (deleted from MYCC.md), emit a clean `add` action to **preserve** the content as patch-added knowledge
6. Write the new actions to mindmap-patch.jsonl, **replacing** the old file

**Purpose of patch rebuild**: eliminate duplicate/stale patches. Over time, the jsonl accumulates:
- Multiple `update` patches to the same node (only the latest matters)
- `add` patches for nodes that were later `delete`d (cancel out)
- `update` patches to nodes that no longer exist (stale after MYCC.md restructure)

BFS traversal of the in-memory tree produces a **minimal, consistent** patch set:
- One `add` per surviving patch-added node
- One `update` per surviving text modification
- One `add` per MYCC.md-deleted node (preserved as patch-added knowledge, not discarded)

### 1.2 Patch Rebuild Algorithm (Detailed)

The rebuild traverses the in-memory merged tree (BFS) and uses the `is_mycc` / `is_patch` flags to decide what actions to emit:

| Node state | `is_mycc` | `is_patch` | Rebuild action |
|-----------|-----------|------------|----------------|
| Pure MYCC.md node, unmodified | true | false | None — already in fresh mindmap.json |
| MYCC.md node, modified by patch | true | true (update) | `update` with current (patched) text |
| Patch-added node | false | true (add) | `add` with parent path, title, text |
| MYCC.md-deleted node (is_mycc, absent from fresh base) | true | false | `add` — PRESERVED as patch-added knowledge (is_mycc=false on replay) |

```typescript
function rebuildPatches(
  mergedTree: Node,       // in-memory merged tree (mindmap + patches applied)
  baseTree: Node,         // freshly compiled mindmap.json tree
  mindmapHash: string,    // hash of the freshly compiled mindmap.json
): MindmapPatchAction[] {
  const actions: MindmapPatchAction[] = [];
  const queue: Array<{ node: Node; path: string }> = [{ node: mergedTree, path: '/' }];
  const basePaths = collectPaths(baseTree);  // paths present in fresh compile

  // BFS traversal of the merged tree
  while (queue.length > 0) {
    const { node, path } = queue.shift()!;
    // The path is CARRIED down the tree — parent path + siblingSegments(...)[i], whose base
    // drifted id can never reach a line: replay resolves each segment the same way.
    // A child whose title sanitizes to NOTHING has no name and is skipped together
    // with its subtree; queueing through it would re-parent its children onto the
    // grandparent without a word.
    for (const [i, child] of node.children.entries()) {
      const segments = siblingSegments(node.children.map((c) => c.title));
      if (segment === '') continue;
      queue.push({ node: child, path: path === '/' ? `/${segment}` : `${path}/${segment}` });
    }
    // An empty-title node cannot be named by any line (replay would give it the
    // ROOT's id). The root itself has no line to emit either.
    if (node === mergedTree) continue;
    const segments = path.split('/').filter((s) => s.length > 0);
    // The leaf segment, title-derived — the same form the membership Set is keyed by.
    const canonical = segments.length === 0 ? '/' : `/${segments.join('/')}`;
    const parentPath = segments.length <= 1 ? '/' : `/${segments.slice(0, -1).join('/')}`;

    if (!node.is_mycc) {
      if (segments.length === 0) continue;
      actions.push({ action: 'add', path: parentPath, title: node.title, text: node.text,
        timestamp: new Date().toISOString(), // (the legacy checkpoint_id field was removed)
        reason: 'Rebuilt from in-memory state', mindmap_hash: mindmapHash });
    } else if (!basePaths.has(canonical) && node !== mergedTree) {
      // MYCC.md-deleted node (is_mycc, absent from fresh base) → PRESERVE as 'add'
      // On replay it becomes is_mycc=false, so the content survives.
      actions.push({ action: 'add', path: parentPath, title: node.title, text: node.text,
        timestamp: new Date().toISOString(), // (the legacy checkpoint_id field was removed)
        reason: 'Preserved from MYCC.md deletion', mindmap_hash: mindmapHash });
    } else if (node.is_patch) {
      // MYCC.md node modified by patch → emit 'update', addressed by the SAME
      // canonical path the membership test just used.
      if (segments.length === 0) continue;
      actions.push({ action: 'update', path: canonical, text: node.text,
        timestamp: new Date().toISOString(), // (the legacy checkpoint_id field was removed)
        reason: 'Rebuilt from in-memory state', mindmap_hash: mindmapHash });
    }
    // else: is_mycc=true, is_patch=false, in base → pure MYCC.md node, no action
  }
  
  return actions;
}
```

**Key insights**:
- The `is_patch` flag distinguishes "MYCC.md node that matches the fresh compile" (no action) from "MYCC.md node modified by a patch" (needs `update`).
- The `basePaths` check distinguishes "MYCC.md node still present" (no action or `update`) from "MYCC.md node deleted since last compile" (preserved as `add` — `is_mycc=false` on replay). This ensures MYCC.md deletions do not silently discard agent-known knowledge; the deleted content is converted to patch-added knowledge and survives.
- The BFS visits the entire deleted subtree, so deleted parent + children are all preserved as separate `add` actions.

### 1.3 Full Compile Flow

```
/mindmap compile (or startup hash-check triggers compile):
  1. compile_mindmap(MYCC.md) → new mindmap.json (foreground, synchronous)
     - All nodes get is_mycc=true, is_patch=false at load (in-memory flags)
  2. Load new mindmap.json → baseTree
  3. Load current in-memory merged tree (if any) → mergedTree
  4. If NO merged tree: skip steps 5-6 entirely — a freshly compiled tree carries no
     `is_mycc`, so a rebuild would emit one `add` per node, and `writePatches([])` would
     truncate a surviving log.
  5. Otherwise rebuildPatches(mergedTree, baseTree) → clean action list
  6. Write clean actions to mindmap-patch.jsonl (replace old file) — steps 4-6 only with
     a merged tree loaded AND the output being the default `.mycc/mindmap.json`
  7. Reload: baseTree + replay the log → new in-memory tree (the compiled file is
     installed on the core whether or not the rebuild ran)
  8. ctx.core.setMindmap(new in-memory tree)
```

### 1.4 Startup Hash Check (unchanged logic)

At startup in `agent-repl.ts`, the existing hash-check logic is preserved:
- Load mindmap.json
- Compute hash of MYCC.md
- Replay `.mycc/mindmap-patch.jsonl` — each LINE is gated on its own `mindmap_hash`; a line whose tree it was not written against is skipped
- Validate the merged tree against MYCC.md → install it (no separate fallback)
- If the hash mismatched → warn "[mindmap] Validation failed (outdated). Loading anyway." and install it anyway; the user can run `/mindmap compile` to recompile

No file watch. No automatic compile. Same as current behavior.

### 1.5 Files (as shipped)

| File | Role |
|------|------|
| `src/mindmap/types.ts` | `is_mycc: boolean` and `is_patch: boolean` on `Node` (in-memory only, not serialized). `MindmapPatchAction` interface. |
| `src/mindmap/compile-utils.ts` | No change for flags — `is_mycc`/`is_patch` are set at load time. Provides `parse_markdown`, `build_children` (the sibling-aware entry every compile path uses: `compile.ts` and `diff-mindmap.ts` both build a parent's children through it, so two same-titled headings never share a segment), `build_node` (a single node whose own id is already fixed), `extract_links`, lock management (4h freshness), `ProgressTracker`. |
| `src/mindmap/validate.ts` | No change — `is_mycc`/`is_patch` not in mindmap.json, validation unchanged. |
| `src/mindmap/compile.ts` | Rotation-based compile (`.new`/`.bak`), lock-based resumption, semaphore (max 3 concurrent). `/mindmap compile` calls `rebuildPatches()` and rewrites jsonl — only with a merged tree loaded and the default output. |
| `src/slashes/mindmap.ts` | `/mindmap compile` does compile + patch rebuild under those same two conditions and always installs the tree it compiled; `/mindmap rebuild-patches` standalone. |
| `src/loop/agent-repl.ts` | Mindmap loading with patch replay. Keeps existing hash-check logic. |
| `src/mindmap/load.ts` | Sets `is_mycc = true, is_patch = false` on every node during `load_mindmap`. Strips flags before serialization. |

### 1.6 New File (shipped)

| File | Purpose |
|------|---------|
| `src/mindmap/patch-jsonl.ts` | `validatePatchAction()`, `appendPatch()`, `readAllPatches()`, `writePatches()` (full rewrite for rebuild), `rebuildPatches()`, `clearPatches()`, `getPatchPath()` |
| `src/mindmap/mindmap-patcher.ts` | THE authority for structural writes: `segmentFor()`, `idFor()`, `isDuplicate()` (title equality, narrowed to title + text when `text` is passed — replay passes it, the archiver's pre-write gate does not; see 2.6 step 3), `indexOf()`, `readdress()`, `renumber()`. Shared by `applyPatchAction` (replay + live apply) and the archiver's pre-write gate, so neither writer re-derives the addressing rules. |

---

## Part 2: Archive → Patch Flow (One Maintainer Fork per Chapter)

**History.** This part was written for a recap-driven design in which every recap ran two concurrent `forkChat` calls (recap summary + patch decision). The recap tool was removed in `b24d0957`; the patch producer is now the subconscious maintainer, fired by a title-anchor archive.

### 2.1 Design: One Fork per Archived Chapter

`SegmentArchiver.compactSegment` splices a summary triple in place of the archived chapter, and then — outside the compaction chain, so a slow fork delays nothing the user waits for — calls `maintainMemory`, which runs `generatePatchAction` (`src/loop/mindmap-maintainer.ts`):

1. **Input.** A path/title outline of the live tree plus TWO evidence blocks (`buildChapterEvidence`): the chapter's own messages first (its delta, minus the summary head rows it inherited — the whole triple, or just the surviving prefix row after a torn write), and the cumulative session summary second, labelled BACKGROUND — by a late chapter that summary is mostly earlier work, and putting it first made the fork update an old topic or add a duplicate of it. The fork's message prefix is `[system, ...projectContext, ...compacted]`: the archive's own output is the fork's head, which keeps the request a legal provider sequence and makes the cached system + project-context head reusable (the summary triple that follows is chapter-specific).
2. **Decision.** At most ONE action — `add` (path = parent, needs `title` + `text`), `update` (needs `text`) or `delete` (never the root) — or the first-class answer `none`.
3. **Validation.** Structurally by `validatePatchAction` (non-empty title and text, well-formed paths), then against the live tree: the path must resolve, the root is untouchable, and a BLANK title is refused — any non-blank title has a segment through `nodeSegment` (`✔` → `section-<hash>`), so such an `add` is accepted. An invalid answer is fed back for up to `PATCH_MAX_RETRIES` (2) retries; an empty answer is an error, never a silent "none".
4. **Persistence.** `persistPatch` re-reads the live tree (a `/mindmap compile` or a first `recall` during the fork means the tree was swapped and the patch is dropped), compares the captured `mindmap_hash` with `mindmap.json` on disk (a recompile in another process means the line would never replay), appends the validated action, then applies it to the live tree so the rest of the session recalls the updated memory.

**Why one call, not two.** The archive already produced the chapter record; a second summary fork would pay twice for the same text. The decision fork is separate from summarization because a multi-task prompt ("summarize AND emit JSON") is unreliable.

### 2.2 The Patch Log's Other Writers

`writePatches()` runs during `/mindmap compile` — only with a merged tree loaded and the default output — and during `/mindmap rebuild-patches` (`src/slashes/mindmap.ts`), re-deriving the whole action set from the merged tree via `rebuildPatches()` against the current hash. `appendPatch()` is the validated append primitive: empty title/text on `add`, malformed paths, and root `update`/`delete` are rejected before a line reaches the log. Replay is hash-gated in `src/loop/mindmap-loader.ts`.

### 2.3 The Patch Prompt

`buildPatchPrompt(label, outline, evidence, feedback)` (`src/loop/mindmap-maintainer.ts`) is a CONTRACT, not a hint list: it names the evidence bar, the no-change list, the UPDATE-before-ADD preference, the one-node limit, and what `none` means. It also carries the ONE exception line that lets the fork ignore the project-context rule against writing memory — without it the fork would obey that rule and answer `none` forever. `feedback` appends the previous attempt's parse error on a retry.

### 2.4 The Retry Budget

`generatePatchAction` owns its own loop: the fork is asked once, and an answer that fails either validation gate is re-asked with the parse error appended as feedback, up to `PATCH_MAX_RETRIES` (2) retries. A transport rejection is NOT retried — it is reported once as a warn line and resolved to `null`. An aborted signal resolves to `null` without a warn when it came from a shutdown (a shutdown is not a defect), and WITH a warn naming the maintainer timeout when the maintainer watchdog stamped the reason — a merely slow provider has to stay diagnosable. Exhausting the budget logs one warn naming the attempt count and leaves memory unchanged.

### 2.5 Patch Action Type

```typescript
interface MindmapPatchAction {
  action: 'add' | 'update' | 'delete';
  path: string;           // parent for 'add', target for 'update'/'delete'
  title?: string;         // for 'add'
  text?: string;          // for 'add'/'update'
  timestamp: string;
  // (the legacy checkpoint_id field was removed from MindmapPatchAction)
  reason: string;
  mindmap_hash: string;   // hash of mindmap.json at time of patch
}
```

### 2.6 Patch Application + JSONL Write (sequential, both or neither)

`persistPatch` (`src/loop/triologue/segment-archive.ts`) is the only writer of a maintainer patch:

1. the captured tree must still be the live one (`/mindmap compile` or a first `recall` during the fork ⇒ drop);
2. `.mycc/mindmap.json`, when present, must still carry the captured `mindmap_hash` (another process recompiled ⇒ drop);
3. the path must still resolve on the live tree, and an `add` whose title ALREADY EXISTS as a child of that parent is dropped and reported as "already exists under" — the archiver asks that title-only question, `MindmapPatcher.isDuplicate(parent, title)`, because what it decides is whether this chapter is inventing a *second* heading. Replay's idempotency guard asks a DIFFERENT question — "is this the very line already applied?" — and therefore also passes `text` (`src/mindmap/patch.ts`). The asymmetry is deliberate and cannot make them disagree about a line both see, because the archiver runs before the line is appended. A title-only test at REPLAY time would swallow a rebuilt `add` whose title matches a compiled heading — applied, counted, and gone on the next load. A title that merely shares a segment base (`Dup` / `DUP`) is a different heading and is kept as `dup-2`;
4. `appendPatch()` writes one line — a refusal by the jsonl gate costs the patch;
5. `applyPatchAction()` reflects the line on the live tree, so the rest of the session recalls the updated memory;
6. `rebuildProjectContext()` re-injects the index, because it lists the top-level children an `add` may have just created. This is the ONE sanctioned mid-turn rebuild: it invalidates the prompt cache from the project-context block onward, and that re-prefill is paid once per APPLIED action — a live apply that was refused changed nothing, so it pays nothing. The alternative — a dirty flag deferred to the next boundary — is worse, because until then the index names nodes the tree no longer has while hiding the one it just gained.

The append comes FIRST and the live apply second: if the process dies between them, the next startup replays the log (the jsonl is the source of truth and the in-memory tree is rebuilt from it), so the failure mode is a momentarily stale view, never a change that only exists in memory.

### 2.7 applyPatchAction (pure in-memory, no LLM)

```typescript
function applyPatchAction(mindmap: Mindmap, action: MindmapPatchAction): boolean {
  switch (action.action) {
    case 'add': {
      const parent = get_node(mindmap, action.path);
      if (!parent) return false;
      if (!action.title || !action.text) return false;
      const id = mindmapPatcher.idFor(parent, action.title);
      if (mindmapPatcher.isDuplicate(parent, action.title, action.text)) return true;
      parent.children.push({
        id, title: action.title!, text: action.text!,
        summary: '', level: parent.level + 1,
        children: [], links: [],
        is_mycc: false,   // patch-added, not from MYCC.md
        is_patch: true,   // marked as patch-touched
      });
      return true;
    }
    case 'update': {
      const node = get_node(mindmap, action.path);
      if (!node) return false;
      node.text = action.text!;
      node.summary = '';  // cleared — the log records text only; a compile re-emits this line and replay clears it again
      node.is_patch = true;  // mark as patch-modified
      // is_mycc is preserved — an is_mycc node that's patched is still is_mycc
      return true;
    }
    case 'delete': {
      if (action.path === '/' || action.path === '') return false;
      const segments = action.path.split('/').filter((s) => s.length > 0);
      if (segments.length === 0) return false;
      const parentPath = `/${segments.slice(0, -1).join('/')}`;
      const parent = get_node(mindmap, parentPath);
      if (!parent) return false;
      const index = mindmapPatcher.indexOf(parent, segments[segments.length - 1]);
      if (index === -1) return false;
      parent.children.splice(index, 1);
      // Surviving siblings are positional: the decoration moves down with them.
      mindmapPatcher.renumber(parent);
      return true;
    }
  }
}
```

**Sibling renumbering.** A child's segment is positional, so removing or moving a
child re-addresses the siblings it leaves behind: after `delete /a/dup`, the sibling
that was `/a/dup-2` becomes `/a/dup`. Every splice site does this through the shared
`MindmapPatcher.renumber` (`src/mindmap/mindmap-patcher.ts`), and `move_node` does it
for the OLD parent as well as re-addressing the moved subtree under the new one
(re-addressed against the `newParent` OBJECT, after the renumber, because that
parent may itself have slid and any id string resolved before the splice is stale). The
injected index and `recall` print the stored id verbatim, so a stale decoration
would hand the agent a dead path on every turn.

### 2.8 Tree Outline for Prompt

The shipped `generateTreeOutline(root)` (`src/loop/mindmap-maintainer.ts`) derives each
path from the ANCESTRY, never from `n.id`: an id built by a fixture or by patch replay
can drift from the canonical form `get_node` resolves, and an outline that hands the
model a path the validator cannot resolve guarantees a rejected answer.

```typescript
// path = parent path + siblingSegments(parent.children)[i]  — the sibling-decorated segment
lines.push(`${indent}${marker} ${path} — ${title}`);
```

Titles are included (a path alone makes the ADD/UPDATE choice blind); bodies never
are. Above `OUTLINE_FULL_MAX_NODES` (200) the walk stops at level 3, and the line list
is hard-capped at `OUTLINE_MAX_LINES` (240); whatever is omitted is reported as
"… (N deeper node(s) omitted — recall them before you touch them)".

### 2.9 Files (as shipped)

| File | Role |
|------|------|
| `src/engine/chat-provider.ts` | `forkChat()` — the side-chat primitive the maintainer's patch decision forks from. |
| `src/mindmap/patch.ts` | `applyPatchAction()` (pure in-memory, no LLM). Also has `patch_mindmap()`, `summarize_node()`, `add_child_node()`, `remove_node()`, `move_node()`. |
| `src/mindmap/types.ts` | `MindmapPatchAction` interface |
| `src/slashes/mindmap.ts` | `/mindmap compile` rebuilds the patch log after compiling (`rebuildPatches()` + `writePatches()`) — only with a merged tree loaded and the default output; `/mindmap rebuild-patches` does the same standalone |

---

## Part 3: Startup Load + Patch Replay

### 3.1 Startup Sequence (in agent-repl.ts)

The shipped shape — the loader returns the merged tree (and THROWS when the
`mindmap.json` itself is missing); `loadProjectMindmap` in the same module owns the
absence check and returns a boolean, so the startup code never sees a null tree —
and the injected index comes from a project-context populator:

```typescript
// 1. Load + install: loadProjectMindmap owns the absence check. When mindmap.json
//    is missing it prints "[mindmap] No mindmap found. LLM will read MYCC.md
//    directly." and returns false — there is no null tree to branch on here. The
//    loader replays the patch log through a REQUIRED sink.
loadProjectMindmap(workDir, ctx.core);

// 2. The index (or the no-mindmap steering) is a POPULATOR: it reads the live
//    tree at build time, so /clear, /compact and a mid-turn rebuild all agree
//    with `recall` without any instruction being set explicitly.
registerProjectContextPopulator(() => buildMindmapIndexMessages(ctx.core.getMindmap()));
```

### 3.2 loadMindmapWithPatches

The shipped function returns the tree or THROWS — it does no absence check of its
own (`load.ts` raises when `mindmap.json` is missing). Absence is decided one level
up, by `loadProjectMindmap` in the same module, which returns a boolean:

```typescript
function loadMindmapWithPatches(mindmapPath: string, workDir: string, log: MindmapLog): Mindmap {
  // throws when mindmap.json is absent — loadProjectMindmap (:98) does the
  // existsSync check and returns boolean instead
  let mindmap: Mindmap;
  mindmap = load_mindmap(mindmapPath);
  
  // Replay patches from jsonl
  const patchPath = getPatchPath(workDir);
  if (fs.existsSync(patchPath)) {
    const patches = readAllPatches(patchPath);
    let applied = 0;
    let skipped = 0;
    for (const patch of patches) {
      // Skip patches created against a different mindmap.json version
      if (patch.mindmap_hash !== mindmap.hash) {
        skipped++;
        continue;
      }
      if (applyPatchAction(mindmap, patch)) {
        applied++;
      } else {
        skipped++;
      }
    }
    if (applied > 0 || skipped > 0) {
      console.log(chalk.gray(`[mindmap] Replayed ${applied} patches (${skipped} skipped)`));
    }
  }
  
  return mindmap;
}
```

### 3.3 Patch Lifecycle

```
STARTUP:
  Load mindmap.json → base tree (in memory: is_mycc=true, is_patch=false)
  Replay mindmap-patch.jsonl (hash-matched) → merged in-memory tree
  Hash-check (existing logic — warn if mismatch, no auto-compile)

DURING SESSION:
  /mindmap compile → rebuildPatches → clean action set
    → writePatches (jsonl) → reload/replay → setMindmap
    (the rebuild runs only with a merged tree loaded AND the default output)

NEXT STARTUP:
  Same as above — patches replayed from jsonl

/mindmap compile:
  1. compile_mindmap(MYCC.md) → new mindmap.json (foreground)
  2. Patch rebuild: BFS in-memory tree → clean jsonl (one line per surviving node, stale actions dropped; skipped entirely when no merged tree is loaded or the output is not the default `.mycc/mindmap.json`)
  3. Reload: new mindmap.json + what the log holds → new in-memory tree
```

### 3.4 Why patches are hash-gated

Each patch records `mindmap_hash` = the hash of mindmap.json at the time the patch was created. At replay:
- If `patch.mindmap_hash === mindmap.hash` → patch is valid, apply it
- If `patch.mindmap_hash !== mindmap.hash` → patch was created against an older version of mindmap.json, skip it (paths may no longer exist)

After `/mindmap compile`, mindmap.json gets a new hash. The patch rebuild step generates new patches with the new hash, so they're valid for the new version.

### 3.5 Files (as shipped)

| File | Role |
|------|------|
| `src/loop/agent-repl.ts` | Mindmap loading with patch replay (`loadMindmapWithPatches`). Keeps existing hash-check. |
| `src/mindmap/patch-jsonl.ts` | `appendPatch()`, `readAllPatches()`, `writePatches()` (full rewrite), `rebuildPatches()`, `getPatchPath()` |

---

## Part 4: `/mindmap` Slash Command Updates

### 4.1 `/mindmap compile` (updated)

Now does compile + patch rebuild:

```typescript
async function handleCompile(context, remaining) {
  // Derive the operands exactly as the command does: a positional is the user's
  // verbatim token, and an omitted output falls back to the default file.
  const sourceFile = positional[0] || 'MYCC.md';
  const outPath = outputFile || '.mycc/mindmap.json';

  // 1. Compile MYCC.md → mindmap.json (foreground, as now)
  const mindmap = await compile_mindmap(sourceFile, workDir, outputFile, force);

  // 2. Patch rebuild — ONLY with a merged tree loaded, from THIS document, AND the default
  //    output: a freshly compiled tree carries no `is_mycc`, one project has one log stamped
  //    with the tree it was built against, and another document's tree must never be folded
  //    into it. `source_file` holds the caller's verbatim token, so both operands are
  //    compared as RESOLVED paths.
  const currentMerged = context.ctx.core.getMindmap();
  const sameDocument =
    currentMerged !== null &&
    isSamePath(path.resolve(workDir, currentMerged.source_file), path.resolve(workDir, mindmap.source_file));
  const rebuilding = sameDocument && isSamePath(path.resolve(workDir, outPath), get_default_mindmap_path(workDir));
  const patchPath = getPatchPath(workDir);
  const cleanPatches = rebuilding ? rebuildPatches(currentMerged.root, mindmap.root, mindmap.hash) : [];
  if (rebuilding) writePatches(cleanPatches, patchPath);  // never truncate a surviving log

  // 3. Reload in-memory — the tree the command just COMPILED (the explicit
  //    output path when one was given), never the default file: replaying these
  //    patches against a different tree hash-gates every one of them away.
  const reloaded = loadMindmapWithPatches(path.resolve(workDir, outPath), workDir, consoleMindmapLog);
  context.ctx.core.setMindmap(reloaded);

  const patchSummary = rebuilding
    ? `${cleanPatches.length} patches rebuilt`
    : 'patch rebuild skipped: no merged tree loaded, a different source document, or a non-default output file';
  console.log(chalk.green(`✓ Compiled: ${countNodes(mindmap.root)} nodes, ${patchSummary}`));
}
```

### 4.2 New: `/mindmap rebuild-patches`

Standalone patch rebuild without recompiling:
```
/mindmap rebuild-patches
```
Takes current in-memory tree, does BFS, rewrites jsonl. Useful if jsonl has grown large or suspect — but only when the core's tree is the default `mindmap.json`'s (same-hash check, both hashes printed on refusal), since one project has one log and a custom-installed tree would be stamped with the default hash.

---

## Architecture Summary

```
┌──────────────────────────────────────────────────────┐
│                      DISK                             │
│                                                       │
│  ┌─────────────────┐    ┌──────────────────────┐    │
│  │  mindmap.json    │    │  mindmap-patch.jsonl  │    │
│  │  (from MYCC.md)  │    │  (from patch log)     │    │
│  │  (MYCC.md source) │    │  append-only log      │    │
│  │  has summaries   │    │  add/update/delete    │    │
│  └────────┬─────────┘    └──────────┬────────────┘   │
│           │                         │                  │
│        Line 1                   Line 2                │
│           │                         │                  │
└───────────┼─────────────────────────┼──────────────────┘
            │                         │
            ▼                         ▼
┌──────────────────────────────────────────────────────┐
│                   STARTUP (in memory)                 │
│  1. Load mindmap.json                                │
│  2. Replay mindmap-patch.jsonl (hash-matched)        │
│  3. Merged in-memory tree → ctx.core.setMindmap()    │
│  4. Hash-check (existing — warn if mismatch)         │
└──────────────────────────────────────────────────────┘
            │
            ▼
┌──────────────────────────────────────────────────────┐
│                   DURING SESSION                      │
│                                                       │
│  ┌──────────────────┐   ┌───────────────────────┐   │
│  │  recall tool      │   │  /mindmap patch        │   │
│  │  (reads in-mem    │   │  updates node text +   │   │
│  │   merged tree)    │   │  cascades summaries    │   │
│  └──────────────────┘   └───────────────────────┘   │
└──────────────────────────────────────────────────────┘
            │
            ▼
┌──────────────────────────────────────────────────────┐
│              /mindmap compile                         │
│  1. compile_mindmap(MYCC.md) → new mindmap.json     │
│     (foreground, synchronous — same as now)          │
│  2. Patch rebuild:                                    │
│     BFS in-memory tree → clean jsonl                 │
│     (one line per surviving node; stale dropped)     │
│     only with a merged tree + the default output     │
│  3. Reload: new mindmap.json + what the log holds    │
│     → new in-memory tree                             │
└──────────────────────────────────────────────────────┘
```

---

## Implementation (shipped)

The implementation was completed in this order, all files now exist in `src/`:

1. **`src/mindmap/types.ts`** — `is_mycc: boolean` and `is_patch: boolean` on `Node` (in-memory only); `MindmapPatchAction` interface
2. **`src/mindmap/load.ts`** — Sets `is_mycc = true, is_patch = false` on every node during `load_mindmap` / `load_mindmap_from_json`; strips flags before serialization
3. **`src/mindmap/patch-jsonl.ts`** — `validatePatchAction()`, `appendPatch()`, `readAllPatches()`, `writePatches()`, `rebuildPatches()`, `clearPatches()`, `getPatchPath()`
4. **`src/mindmap/patch.ts`** — `applyPatchAction()` (pure in-memory, no LLM, sets `is_mycc`/`is_patch` flags)
5. **`src/engine/chat-provider.ts`** — `forkChat()`, the side-chat primitive the maintainer fork builds on.
6. **`src/slashes/mindmap.ts`** — `/mindmap compile` rebuilds the patch log after compiling (only with a merged tree loaded and the default output); `/mindmap rebuild-patches` does it standalone
7. **`src/loop/agent-repl.ts`** — Mindmap loading with patch replay. Keeps existing hash-check.
8. **`src/tools/recall.ts`** — Shows `[M]`/`[P]` marker in output, hoisted term collection at root
9. **`src/slashes/mindmap.ts`** — `/mindmap compile` does the patch rebuild under the same two conditions (merged tree loaded, default output); `/mindmap rebuild-patches` standalone
10. **`src/mindmap/index.ts`** — Exports all functions
11. **`src/context/teammate-worker.ts`** — Teammates publish the project mindmap index as project context (`loadMindmapWithPatches` + `buildMindmapIndexMessages`)

---

## Key Design Decisions

1. **Two independent lines on disk** — mindmap.json and mindmap-patch.jsonl never mix on disk. Merge happens only in memory at load time. Clean separation of concerns.

2. **Foreground compile** — no background/async complexity. Compile is synchronous, same as current behavior. User runs `/mindmap compile` when needed.

3. **Patch rebuild during compile** — BFS traversal of in-memory tree generates a clean, minimal jsonl. Eliminates duplicates, stale patches, and cancelled-out operations. This is garbage collection for the patch line.

4. **Hash-gated patch replay** — each patch records the mindmap.json hash it was created against. At replay, only hash-matching patches are applied. After recompile (new hash), old patches are naturally invalid — the rebuild step creates new patches with the new hash.

5. **One objective for the one fork** — the maintainer fork does only the patch decision, on a self-contained head (`[system, ...projectContext, ...compacted]`), so its answer is one JSON action or `none`: easy to validate and to retry, and the archive never waits on it.

6. **Patch log regenerated from the merged tree** — the in-memory tree is the working copy; `rebuildPatches()` derives a minimal action set from it at compile/rebuild time and `writePatches()` rewrites the jsonl. `appendPatch()` rejects an orphan-creating action before it can enter the log.

7. **No file watch** — startup hash-check only, same as existing logic. Simple and predictable.

8. **`is_mycc` and `is_patch` are in-memory only** — never serialized to mindmap.json. `is_mycc` is implied by "came from mindmap.json" (set to `true` at load time). `is_patch` marks nodes touched by patches (set during patch replay). These flags drive the rebuild logic: `is_patch: true` on an `is_mycc` node means recompile must preserve the patched text via an `update` action.

9. **No LLM during patch application** — patches are pure data operations. No cascading summary regeneration. Summaries are only generated during `/mindmap compile`.

---

## Backward Compatibility

- **Existing mindmap.json**: no change needed — `is_mycc`/`is_patch` are in-memory only, never in the JSON. `load_mindmap` sets them as defaults.
- **No mindmap-patch.jsonl**: first startup = just load mindmap.json normally (no patches to replay)
- **`/mindmap compile`**: still works, now also does patch rebuild (with a merged tree loaded, to the default output)
- **`/mindmap patch`**: still works for manual patching
- **Existing tests**: no `is_mycc`/`is_patch` in JSON serialization. `compile_mindmap_from_content` unchanged (JSON output has no flags).
- **Hash check at startup**: unchanged — if MYCC.md hash ≠ stored hash, shows warning (user can `/mindmap compile`)

