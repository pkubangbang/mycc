---
name: worktree
description: >
  Manage git worktrees for parallel branch work using bash commands. Create,
  list, remove and prune worktrees, commit from one, and clean up stale ones.
  Worktrees are plain git state — mycc assigns no worktree to a teammate.
keywords:
  - worktree
  - git
  - parallel
  - branch
  - prune
---

# Git Worktree Management (out-of-tree skill)

mycc has no `wt_*` tools and no worktree assignment. Worktrees are managed with
plain `bash` + git commands, and a teammate always works in the project
directory alongside the lead and its peers. Use a worktree when you want a
separate checkout on another branch — for yourself, via `git_commit`'s `cwd`.

## Lifecycle

### 1. Create a worktree

```bash
git worktree add .worktrees/<name> -b <branch>
```

This creates `./.worktrees/<name>` checked out onto a new branch `<branch>`.

### 2. List worktrees

```bash
git worktree list
```

### 3. Remove a worktree

```bash
git worktree remove .worktrees/<name>
```

If the directory has untracked/modified files, add `--force`.

### 4. Prune stale metadata

```bash
git worktree prune
```

### 5. Commit inside a worktree

The `git_commit` tool accepts an optional `cwd` parameter, so an agent can
commit inside a worktree without leaving the main repo:

```
git_commit(message="feat: add X", cwd=".worktrees/feat")
```

Commit authority is the same everywhere: the user's answer at the `git_commit`
prompt (or an allow-listed branch). Where the agent works never changes it.

## Stale-worktree nudge

The COLLECT state periodically runs `git worktree list`. If tracked worktrees
exist, it injects a `NUDGE` note listing them and suggesting cleanup. This is
a nudge only — you decide when to remove.

## Notes

- Worktrees live under `./.worktrees/` by convention; only paths containing
  `.worktrees` are tracked by the nudge.
- The main project directory is the "main worktree" and is never tracked.
- There is **no `worktrees.json` persistence** — worktrees are always queried
  live from git, which is the single source of truth.
