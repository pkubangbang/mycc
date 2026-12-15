# Preamble

This file is the `changelog` as well as `todo` for mycc project.

The changelog is recorded on daily basis, with summaries generated from LLM according to the actual code changes.
The todo items are kept without order. We pick the tasks with priority and finish them using mycc.
Once the task is marked done, it will stay in the list for an extra week after appearing in the changelog.

## The workflow

1. The user will add items to the `todo` section without order.
2. During development, an item will be picked up by evaluating the priority.
3. Once the item is done, mark it as done, togethe with a date on finish.
4. The changelog is updated on demand. Once update, todo items order than one week will be removed.

## How to update the changelog

When updating the changelog, use the following procedure:

1. **Brief first** — call `brief` to state what you are about to do. The brief becomes a recap anchor, so write it as a conclusion, not a greeting.
2. **Get git commits** for the target date range using `git log --since="YYYY-MM-DD" --until="YYYY-MM-DD" --pretty=format:"%h %ad %s" --date=short`.
3. **Group commits by date** and summarize each day's changes into meaningful categories (e.g., "New Tools", "Fixes", "Refactoring", "Documentation").
4. **Write category-style summaries** similar to the existing format (e.g., "- **feature name**: description").
5. **Update the changelog file** by adding new date sections or appending to existing ones.
6. **Clean up todo items** that appear in the changelog and are older than one week.
7. **Call `recap`** to collapse the work back to that brief and compress context. There is no checkpoint to close — `recap` alone rewinds to your last `brief`.

# Change Log

> **Archive**: For November 2026, see `changelog-202611.md`. For October 2026, see `changelog-202610.md`. For September 2026 entries, see `changelog-202609.md`. For August 2026 and earlier, see `changelog-202608.md`. For July 2026, see `changelog-202607.md`. For June 2026, see `changelog-202606.md`. For May 2026, see `changelog-202605.md`. For April 2026, see `changelog-202604.md`.

<!-- November 2026 entries rotated to changelog-202611.md on 2026-12-01. -->
<!-- Add new (December 2026 onward) entries below this line. -->

## 2026-12-01
### Fixes
- **Loop**: a mycc daemon Lead's dead parent is never orphan evidence — `isDetachedMyccLaunch()` (`src/utils/process-liveness.ts`) recognizes the by-design launch chain (`lead.ts --daemon` Lead, one-shot `mycc-daemon.exe` wrapper), and `peer_list` labels daemon entries so an LLM sweeping processes does not mis-kill a healthy daemon (regression after the 19064 news-collector mis-kill). Regression tests in `src/tests/utils/process-liveness.test.ts`.
- **WebUI**: focus the composer textarea on page load (`f373d19e`).
- **WebUI**: clear stale AWAIT jump marker; suppress no-file drops (`0c0171dd`).
### Features
- **Session**: skip infrastructure notes when re-reading a backlog (`452aed6e`).
- **Loop**: output-behavior sandwich + zero-retention eviction (`b9774042`).
- **Web**: team panel with retirement face, and a single full-width question dock (`479bc5db`); instance identity dropdown in the status bar (`76dda8dc`).
- **Crossroad**: cooldown changes to the crossroad state machine (`cfe1e4e6`).
- **Ask**: separate blocking asks from teammate questions; kind-aware ask answers surface teammate questions in the dock (`b2b1fc4d`, `d4fb73e3`); settle abandoned cards with a neutral answer + 24h review docs (`0bd059ae`);
- **WebUI round-2 review fixes**: IME guards, retry echo, dock backdrop, boot-token reset, card latch (`1dd611fd`); attachment read races and retry latch (`27b6cb45`); esc coordination, identity timer, dump diagnostics (`0aaa5e7c`); a batch-4 covering the finishTimer race, drop suppression, dock draft pruning, payload-less card fallback (`4a908901`).
- **Docs**: constrain the bash display param to explicit user-requested output (`920f4dc3`); QuestionDock reactive ask projection verified (`6ac8895a`/`3323f907`).

## 2026-12-14
### Maintenance
- **Release**: bump version to `0.11.15` (patch) in `package.json`.

## 2026-12-15
### Refactoring
- **Loop-hint**: `HintRound` is a stateless participant — `run(env)` takes the live `MachineEnv` as an argument and returns a `HintOutcome` (`continue` / `inject` / `stop`, carrying the rendered note and its `focusOn`); the `[HINT]` note is landed by COLLECT, which then records `turn.lastHintFocus` and clears the confusion signal — so the participant never writes the conversation (it does post briefs). The `init(env)` / `reset()` binding pair and the held-`env` field are gone, along with their `HintSignal` string vocabulary.
- **Loop-steering**: the steering queue is owned by the composition root — `MachineEnv.steering`, constructed once by `AgentStateMachine` and exposed to the serve layer through `setSteeringManager()`, which returns the effective owner (a second registrant is refused and adopts the first queue). Before any registration `getSteeringManager()` returns one shared empty manager — never a new writer. Loop states read `env.steering`.
### Tests
- **Loop-tests**: hint-round, collect-esc-hint, steering-manager, the stop/prompt steering suites and the serve history/teardown suites seed a `SteeringManager` per case and hand it to the env (and, where the hub reads it, register it) instead of resetting a process-wide singleton.

# Todo

> Todo - Or never?
> The below todo items have inherit gap with mycc's current implementation.
> With the existing archetecture, these todos may not be easily completed.
> Let's write them down to admit our limitation.

- [ ] add e2e test using tmux, with meaningful test cases, written as a skill.
- [ ] enable "boostrap install" mode via Docker. 
- [ ] make `/save` generate a "rich" session backup in addition to the original "slim" one.
- [ ] enable "remote shell" -- make local mycc able to control remote codebase.
