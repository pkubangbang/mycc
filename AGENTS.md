# AGENTS.md

This file holds project-level invariants for the agent, injected **verbatim**
into the project context on every (re)build (resolved case- and
plural-insensitively — `AGENT.md` and `AGENTS.md` are the same document, so do
not create a second file with a different spelling). It keeps ONLY what is
genuinely THIS project's policy. Reference material that grows belongs in
`MYCC.md` instead: it is compiled into the mindmap and retrieved on demand.
Anything already built into the shared system prompt (reply shaping, briefs,
hook discipline) is NOT restated here — a second copy drifts from the first.

## Toolchain

The web toolchain is Vite+ (`vp`), used **exclusively through pnpm scripts** —
this project NEVER runs `vp dev` / `vp build` / a vite dev server; the CLI, its
tests and the type check go through the channels below (all verified working).

### vp must run through pnpm, never bare

The npm-generated shell shims for vite-plus are broken under direct
invocation (POSIX sh script PowerShell cannot parse; some paths request a
nonexistent `bin/vp.js` → MODULE_NOT_FOUND) in every published vite-plus
version through 1.8.0 — upgrading does not fix it. Call vp only via pnpm,
which resolves it reliably:

- scripts: `pnpm lint` (=`vp check`), `pnpm test` (=`vp test run`) — both verified
- ad hoc: `pnpm exec vp <subcommand>`
- after a manual edit dirties formatting, re-run `pnpm exec vp fmt`, never
  `npx oxfmt` (config-less, pollutes) or bare `vp`
- `pnpm lint`/`pnpm test` is the commit gate: run them **deliberately** before
  handing work over — the precommit hook does NOT run them (see below)

### The precommit hook is lint-only (and not installed here)

`.vite-hooks/pre-commit` runs `vp staged`, wired in `vite.config.ts` as
`staged: { '*': 'vp check --fix' }` — it formats and lints **staged files
only** and runs **no tests**. `git_commit` itself invokes neither. Two
consequences:

- never assume a commit proved the suite ran; `pnpm test` is a separate,
  deliberate act
- in this checkout the hook is not installed: `core.hooksPath` points at
  `.git/hooks`, which holds only `*.sample` files, and `.vite-hooks/pre-commit`
  is committed mode `100644` — it must be `chmod +x`-ed before any `vp config`
  wiring can execute it

### Validation

- `pnpm lint` — oxfmt formatting + oxlint rules + TypeScript type check in one pass
- `pnpm test` — vitest suite run by vp test
- `pnpm test:slow` (`RUN_SLOW=1`) — the slow/skip-flagged topical suites
- `vp install` after pulling remote changes; if runtime or package-manager
  behavior looks wrong, run `pnpm exec vp env doctor` and include its output

### Self-editing this repo (agent policy)

This repo is the source code that YOU run — you may modify it to improve
yourself. Changes take effect in the NEW instance, not the running one, so
edits are relatively safe; the exception is the web part (`src/web/**`), which
uses HotModuleReload and reflects changes in real time. mycc is under active
development, so modifying/refactoring existing behavior to unlock new features
is expected — pay attention to observability when you edit. The skill manager
(`lfplater-skill-manager`) should be enabled in this repo; load it for details.

## Working discipline (mandatory)

Two standing corrections applied to how work is done in this repo.

### Completeness over token thrift

Never shrink the scope of a task to save tokens. A partial result is a
disqualified result: when a defect is real, fix it end to end — every call
site, its tests, and its docs — in the same turn, rather than landing half a
change and reporting the rest as "next steps". Cost is a reason to be
efficient in HOW the work is executed (one accurate read instead of five
probes, batched independent calls), never a reason to do LESS of it.

### The architect's eye (架构师之眼)

Every request is decomposed into ATOMIC components before any code is written,
and the atomic layer is finished BEFORE components are combined:

1. **Decompose.** Split the request into the smallest independent components —
   each one a single question with a single, directly checkable answer. A
   component that is still ambiguous is not atomic yet.
2. **Resolve each atom directly.** Every atomic component gets its own concrete
   solution grounded in what the code actually says (read it once, precisely).
   No assumptions, no "probably fine", and no atom silently dropped because it
   looks expensive or uninteresting.
3. **Then compose.** Only after every atom is resolved, combine them into
   larger parts under the decision principles: user experience, architectural
   structure, and the existing contracts. Composition is where the value of
   the existing code is preserved and the new change earns its place.
4. **Verify the composed whole.** The finished change must leave existing
   behavior that is still valid intact — value accrues by making the prior
   code keep working, not by replacing it.
