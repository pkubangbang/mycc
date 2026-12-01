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
- `pnpm lint`/`pnpm test` is the precommit gate: never run them by hand "to
  be sure" right before a `git_commit` — the gate runs them in the same turn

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