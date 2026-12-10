# Stop-Guard Mental Model

> Starting-point write-up. Goal: agree on ONE mental model of the stop-guard
> before touching code. Code references are the current implementation as of
> this writing; the "Status" section below states what the code does today.

## Status: the tree owns the STOP gate

`handleStop` decides mechanically, in this order, before any LLM call:

1. **`#requestContinuation` short-circuit.** If the message CLOSES with the
   keyword, it is stripped on the DISPLAY face only (journal and model context
   keep it verbatim), the turn returns COLLECT, and the tree is neither read nor
   written. Pinned guards are untouched: both this path and a pinned guard mean
   "keep working", so the keyword only saves a fork. This path is fully
   independent of pinned guards.
2. **No pinned `preventStop` guard.** The turn ends. No tree file is created,
   no estimator runs.
3. **The tree decides.** With a pinned guard present, the tree is the ONLY
   judge:

   | `crowdDistance(tree)` | behavior |
   |---|---|
   | `=== 0` | release — the turn may end |
   | `> 0` | hold — COLLECT with the argmin-`ed` pick in a SYSTEM note |

   A pinned guard is released only by `todo_pinning(pinned=false)`; the gate
   never mutates the todo.

Each STOP on step 3 runs, in this fixed order:

1. **estimate** — one `forkChat` (the DISTANCE ESTIMATOR, `estimateTree`): it
   writes each node's `distance`, stamps `updatedRound = tree.round`, may
   attach one child direction, and never decides the stop;
2. **repulsion** — every node the estimator did NOT touch drifts `+REPEL`;
3. **evaluate** — `crowdDistance === 0` releases, otherwise the argmin-`ed`
   pick is named;
4. **persist** — atomic write-back to the same file, after a pre-write
   structural validation (a tree that would fail the next read is never
   written).

### The escape valve (option 丙)

`crowdDistance > 0` is the hold, but a tree nobody grows must not hold forever.
`DecisionTree.idleRounds` counts consecutive STOPs on which the estimator
touched NO node; at `SATURATION_ROUNDS` (3) the turn is released and the
release is briefed. The valve is bound to "is the estimator doing any work",
never to a distance ceiling, so distances stay unbounded and a working
estimator may hold for as many rounds as it needs.

### Reliability (A7)

- **Pre-write validation**: `writeTreeFile` runs
  `validateStructure` + `validateDistances` before touching the disk; a
  malformed tree throws instead of replacing the last good file.
- **Salvage before fail-open**: a reply that is not usable JSON is retried once
  inside the same abort scope; thrown errors are retried by the tight budget
  (10s first token / 30s response / 1 retry). Only then does the round count as
  "no touches".

### Wording contract

Code, commit messages and PR bodies describe the tree as the gate. Do not
describe it as advisory, as a hint, or as a second opinion — it is the only
judge once a pinned guard exists.

## The analogy: buoyancy

The stop-guard is to mycc what buoyancy is to a plane:

- It keeps a long-horizon task from **stalling** (the plane sinking) while
  avoiding **dead loops** (the plane circling forever at the same altitude).
- Its **no-op** is to let mycc park at PROMPT — the guard does nothing when
  the goal is already reached.
- Once it **fires**, it redirects mycc from STOP to COLLECT so a new chat
  round happens — the guard never ends a turn by itself, it only keeps the
  turn alive.

## The decision: effective distance over per-node (distance, uncertainty)

The guard's two decisions are computed by pure script over the decision tree,
where **EVERY node carries its own `distance`**, and its `uncertainty` `u` is
derived from the node's subtree (script-computed, never stored):

1. **stop?** — yes iff the distance has hit **0 on ANY branch** (some node's
   `d === 0`);
2. **if not, which direction next?** — the script deterministically picks the
   node with the smallest **effective distance** `ed = d·(1−u) + 100·u`.

- **distance** — how far THIS node's sub-goal is from the root goal (the
  pinned todo's `preventStop`, or the user request in the zero-guard case).
  **Estimated by the guard's LLM per node and stored on the node as data**.
  The script NEVER derives it from `status` and NEVER substitutes a sentinel
  (no CAP): a missing/non-finite/negative distance is a malformed tree (a
  bug), not a default. `status` is kept purely for **self-checking** — the
  script compares the LLM's estimate against what the status implies and
  surfaces mismatches in the hold note, but never overrides the estimate.
- **uncertainty** — how much the script doubts that node's estimate, derived
  from evidence quality (open leaves without artifacts, conflicting tool
  results, stale checks). Script-computed and bounded — never an LLM judgment.

Analogically, the nodes **gradually surround and approach the goal**: as the
LLM attaches new direction nodes and their attempts produce artifacts, each
node's distance shrinks and its uncertainty drops, so the most promising
node's effective distance closes in on 0.

- **Goal** — root node = the declared required end-state (`preventStop` text;
  zero-guard case: the request itself, armed by the trailing
  `#requestContinuation` keyword).
- **Status-quo** — the whole tree (every node's `distance` + `uncertainty` +
  status) plus the engine's turn-var (`TurnVars`: `preventStopHolds`,
  `preventStopStalls`, `verifiedEndingHolds`, `verifiedEndingLastReason`).
- **Effective distance** — per node, `ed(n) = d(n)·(1−u(n)) + 100·u(n)`:
  uncertainty dominates (a fully uncertain node costs 100 no matter how small
  its d), while a confident node's ed approaches its raw d. The script uses
  ed ONLY to pick the next direction deterministically (argmin ed) — it NEVER
  gates the stop on ed. **Formula (locked by user direction)**:

  ```ts
  // Essential evaluation, recomputed from scratch on every load and every
  // STOP — a pure function of the persisted tree. d is STORED data
  // (LLM-estimated per node, validated finite >= 0); u is script-computed.
  interface TreeNode {
    hash: string;
    parentHash?: string;          // root has none
    goal?: string;                // root only
    approach?: string;            // direction nodes
    status?: 'open' | 'blocked' | 'verified';  // self-check only — never mapped to a distance
    distance?: number;            // LLM-estimated, stored per node; required: finite number >= 0
    updatedRound?: number;        // round stamp of the last LLM touch of this node
    artifacts?: string[];         // decisive artifact quotes (tool + line)
  }
  interface DecisionTree { root: TreeNode; nodes: TreeNode[]; round: number } // round = current guard round

  // ROUND REPULSION (aging, queueing-theory sense): at the START of every
  // round, every node the LLM did NOT update in the previous round is pushed
  // away:  d += REPEL  (REPEL = 1, deterministic). u is LEFT UNCHANGED.
  // The goal acts like a repeller: stale branches drift outward, so the
  // argmin-ed pick naturally rotates to freshly-touched directions — this is
  // exactly the aging technique that prevents job starvation in queues.
  // The script still NEVER derives d from status and NEVER defaults it: the
  // only script-side mutation of d is this bounded additive push.
  const REPEL = 1;
  // `updatedRound` is the round the LLM touched the node (the `round` value it
  // read from the file). Compare against the round the tree is IN, then bump —
  // so a node touched in the round now ending is not pushed.
  function applyRoundRepulsion(tree: DecisionTree): void {
    for (const n of [tree.root, ...tree.nodes]) {
      if (n.distance === 0) continue;                       // reached: never aged away
      if ((n.updatedRound ?? 0) === tree.round) continue;    // touched this round
      n.distance = (n.distance ?? 0) + REPEL;
    }
    tree.round += 1;
  }

  // u(n) ∈ [0,1]: artifact-less leaf fraction of the subtree.
  // ORTHOGONAL to d — no coupling, no "d=0 ⇒ u=0" rule.
  function uncertaintyOf(n: TreeNode, childrenOf: (h: string) => TreeNode[]): number {
    const leaves = subtreeLeaves(n, childrenOf);
    if (leaves.length === 0) return 1;
    return leaves.filter((l) => (l.artifacts?.length ?? 0) === 0).length / leaves.length;
  }

  // ed(n) = d·(1−u) + 100·u — uncertainty dominates; used ONLY to pick the
  // next direction (argmin ed), NEVER to gate the stop.
  function effectiveDistance(d: number, u: number): number { return d * (1 - u) + 100 * u; }

  // The two decisions, deterministic over all nodes, AFTER applyRoundRepulsion:
  //   crowdDistance(tree) === 0       → stop (release the guard)
  //     (repulsion NEVER pushes a node that is already at d=0: the goal is
  //      reached, so the release cannot be starved by the aging step)
  //   pick    = argmin_n ed(n)          → most promising direction (hold note);
  //             ed-ties broken by deepest depth, then lowest u
  // Load-time validation (never a fallback): unique hashes, resolvable
  // parentHash, no cycles, and every node carrying a finite distance >= 0 —
  // violations are a MALFORMED TREE (a bug). No default, no sentinel, no CAP.
  // status self-check (never an override): flag mismatches such as
  // verified+artifacts but d≠0, or open/blocked leaf with d=0, in the hold
  // note; never rewrite the estimate.
  ```

  // stop iff crowdDistance === 0; else hold note names the argmin-ed pick (+ties) + selfCheckFlags → COLLECT without markTurnBoundary()

  **Stop rule**: after round repulsion, the guard lets go only when the
  distance has hit **0 on any branch** — `crowdDistance(tree) = Math.min d(n)`, so `=== 0` means ∃n: d(n) = 0. Repulsion
  never pushes a node that is already at 0 (the goal is reached; the aging
  step must not starve the release), so an unreached branch keeps drifting
  outward while a reached one holds the gate open → the turn may stop (STOP →
  PROMPT), the no-op. (d and u are orthogonal: d = 0 does NOT imply u = 0; ed is
  irrelevant to the stop decision.) Otherwise the guard fires: the script **deterministically picks
  the most promising direction** — argmin of `ed(n) = d(n)·(1−u(n)) + 100·u(n)`
  — injects a hold note naming that node (and its ties) plus any self-check
  flags, and returns COLLECT (without `markTurnBoundary()`, so the turn
  genuinely continues).

  **Pick tie-break (deterministic)**: among all nodes achieving the same
  minimum `ed`, prefer the DEEPEST (largest depth — the frontier child over
  its abstract ancestor), then the LOWEST `u(n)` (most trusted among equally
  promising); name the whole tie set in the hold note. In an all-blocked tree
  (no node with d === 0 — documented behavior whose only exits are unpin /
  ESC / fail-open, consistent with no-hard-cap) the note must name the picked
  argmin-ed leaves explicitly.

  **Recompute rule**: `u`/`ed`/pick/crowdDistance are recomputed from scratch
  from the persisted tree on EVERY load and EVERY STOP — pure function, no
  cache, no hidden state outside the tree — so human edits between turns
  take effect immediately and can never desync from the gate. `d` values are
  NOT recomputed or re-derived: they are LLM-estimated data stored on each
  node; the script validates them (`validateDistances`), applies ONLY the
  deterministic round-repulsion increment (`applyRoundRepulsion`, +REPEL to
  nodes not LLM-updated this round, u unchanged), and self-checks them
  against `status` (`statusSelfCheck`) — it never derives d from status,
  never defaults, never caps, and never otherwise rewrites it.

## Queueing-theory view of the pick (why argmin-ed is the right shape)

Mapping: each tree branch = a **job** with remaining work `d`; each STOP =
one **scheduling decision** by the guard (the dispatcher); a hold = the job
stays in the system. Objective: minimize expected time-to-goal.

1. **SPT / SRPT optimality.** Classic queueing result: shortest-(expected)-
   processing-time-first minimizes mean flow time; its preemptive form SRPT
   minimizes mean remaining time when jobs arrive over time. Our tree grows
   between STOPs and we re-pick argmin-`ed` every time — that IS SRPT, so
   re-evaluating the pick from scratch each STOP (never caching) is not just
   a consistency rule, it is the optimal policy shape.
2. **ed as expected cost, not a heuristic.** If a branch fails with
   probability `u` and failure costs rework `R`, its expected cost is
   `E = d + u·R`. Our `ed = d·(1−u) + 100·u = d + u·(100 − d)` is exactly
   this with `R = 100 − d` — so the `100` should be read as **the rework
   cost of a failed fully-uncertain branch**, and the formula is the
   queueing-optimal expected-processing-time, not an ad-hoc blend.
3. **Why penalize u at all — Kingman's formula.** Waiting time grows with
   utilization AND with service-time variance (`W ≈ ρ/(1−ρ)·(c²+1)/2 · E[S]`).
   High-`u` branches are high-variance jobs; they inflate expected completion
   even when their `d` is small — precisely what the `+100·u` term prices in.
4. **Gittins index / bandit view.** For stochastic jobs with unknown
   payoff, the optimal scheduling rule is an **index policy** (Gittins):
   each branch gets an index, always dispatch the highest (here: lowest
   cost) index. `ed` is a one-step approximation of the Gittins index; the
   LLM-estimated `d` plays the role of the branch's unknown processing-time
   distribution. Exploration (grow uncertain branches) is already paid for
   by the `u` penalty — no separate exploration bonus is needed.
5. **Little's law — keep the frontier small.** `L = λ·W`: the number of
   open branches times the hold rate bounds total time. The doc already lets
   the user prune/hold-note argmin branches; queueing-wise, pruning dominated
   branches (parent with smaller ed than all children is never picked) is
   free and shrinks `L`.

Net optimization, already encoded above: **stop iff ∃n d(n)=0; else pick
argmin `ed = d + u·R` (R = 100−d)** — i.e. SRPT/Gittins-style expected-cost
scheduling, recomputed every STOP, with variance priced in via `u`.

## How the distance is measured — and who measures it

The user's proposed split of responsibility:

1. **Distance estimation IS the LLM's job — per node, as stored data.** The
   guard's LLM estimates each node's `distance` (how far that node's
   sub-goal is from the root goal) and the estimate is persisted on the node
   itself. The script NEVER computes, derives, or defaults a distance: it
   only validates that a finite, non-negative number is present, applies
   only the deterministic round-repulsion increment to stale nodes (u
   unchanged), and self-checks against `status` (kept for that purpose
   alone).
   A missing/invalid distance is a malformed tree — a bug, never a fallback,
   and there is no CAP sentinel or any default value, because the one number
   the gate trusts must be a genuine estimate, not a fabricated constant.

   The structured context the LLM reasons over is not raw conversation text
   but a persisted **decision tree (search-tree)**: the root node is the goal
   (the pinned todo's `preventStop` text, or the user request in the
   zero-guard case), each direction node is an approach taken so far, and
   each leaf is one attempt together with its artifacts. The LLM reads the
   tree (with statuses and artifacts) and writes per-node distance estimates
   — never status→distance mappings, never free-text distances.

2. **The LLM's other job is to GROW the tree in the direction the script
   picked.** When no branch has d = 0, the guard uses one LLM call (same
   shape as the hint-round: a `forkChat` with `toolChoice: 'none'`,
   escAware-wrapped, prompt-cache preserving) to work on the picked
   argmin-ed node, basically by:
   - **divide-and-conquer** — split the remaining goal into smaller
     sub-goals, each conquerable in one round;
   - **workarounds** — find alternative paths to the goal without losing the
     strength (i.e. without weakening the guard).
     
   The reduction is expressed AS tree updates: the LLM call attaches new
   direction nodes (sub-goals / workarounds) under an existing node via
   its `parentHash` — it does not emit free-form advice. The updated tree
   is what the next STOP evaluation reads as the status-quo, closing the
   loop: script evaluates (crowdDistance === 0? argmin-ed pick?) from the stored per-node
   estimates → LLM grows the tree and re-estimates distances → repeat.

## Mapping to the current code

| Model concept | Current implementation |
|---|---|
| Goal (declared) | `ctx.todo.getPreventStopTodos()` — pinned todos with `preventStop` (`src/context/shared/todo.ts`); zero-guard case armed by `parseEndKeyword(chat.assistantContent)` |
| Status-quo | `triologue.getMessages()` (full conversation incl. tool evidence) + `TurnVars.preventStopHolds / preventStopStalls / verifiedEndingHolds / verifiedEndingLastReason` (`src/loop/state-machine.ts`) |
| Gate placement | `handleStop()` in `src/loop/states/stop.ts`: after the ESC/neglection block (ESC always wins), before `presentResult()` and the auto-mode early return |
| LLM evaluation | `checkPreventStop()` in `src/loop/states/stop-prevent-stop.ts` — ONE batched `forkChat`, `toolChoice: 'none'`, `escAware`, tight retry budget (`firstToken 10s`, `response 30s`, 1 retry), spinner "Checking stop guards..." |
| Verdict | JSON array `[{id, hash, held, ending, reason, evidence, completeness, delta}]`, tolerant parsing (`parsePreventStopResult`), id+hash match against live guards (staleness detection), `ending: blocked` short-circuits to allow-stop |
| Fire action | `[STOP BLOCKED]` / `[STALL PREVENTED]` / `[PARTIAL RESULT]` SYSTEM note (topic `preventstop`, retention `once`) + `brief` + `return COLLECT` WITHOUT `markTurnBoundary()`; escalation from the 2nd hold names the count and the exits |
| No-op action | `{held: false}` → fall through to `presentResult()` → PROMPT/AWAIT |
| Fail-open | Every evaluator malfunction (throw, non-JSON, ESC) returns NO_HOLD — a broken guard never traps the agent |

## Where the code still deviates from the model

1. **Distance is currently implicit in the LLM verdict, not persisted
   per-node data.** Today `checkPreventStop` asks the LLM directly "is the
   guard still held?" over the raw conversation. The proposed model wants
   each node of the persisted decision tree to carry its OWN LLM-estimated
   `distance` (validated but never computed by script); the script then
   evaluates `crowdDistance === 0` and otherwise picks the argmin-`ed`
   node (`ed = d·(1−u) + 100·u`) deterministically. The LLM call receives the
   tree + pick and proposes distance-reducing actions by attaching new
   direction nodes and re-estimating distances (like the hint round). This
   makes the gate testable on the persisted tree instead of prompt-dependent.
2. **No explicit distance-reduction plan output yet.** The current hold
   note tells the agent what is missing; the model wants the guard's LLM
   call to RETURN a concrete reduction plan (sub-goals / workarounds) that
   is injected alongside the note.
3. **Known defect to keep in view** (from the pitfall domain): on a hold,
   `presentResult()` is skipped, so the assistant's text-only content is not
   displayed in terminal/webui. Any redesign must decide the display
   contract for the hold path deliberately — not as an afterthought.

## Invariants that must survive any redesign

- ESC always wins; the gate sits after the neglection block.
- A hold returns COLLECT without `markTurnBoundary()` (turn continues).
- Fail-open on every evaluator malfunction; no hard cap on holds (visibility
  over silent release).
- The gate never mutates the todo; only `todo_pinning` releases a guard.
- One batched `forkChat` per STOP, escAware-wrapped, cache-preserving.
- `id`+`hash` verdict matching for staleness; `ending: 'blocked'` is a
  legitimate stop.

- The decision tree must be **readable and editable by the human user**:
  persisted in a plain, inspectable form (JSON/text under the session dir)
  so the user can read the current strategy and hand-edit nodes (add or
  prune directions) between turns.
- The decision-making process must **always produce a well-formed decision
  tree**: on evaluator malfunction the gate may fail open (allow the stop),
  but it must still leave a valid tree on disk — a malformed tree is a bug,
  never a fallback.
- **The JSON file is the ONLY source of truth; memory is a read-through
  cache, never the data source.** Every guard evaluation STARTS by reading
  `stop-guard-tree_[ts].json` from disk (so hand edits between turns are
  always seen) and ENDS by writing the resulting tree back to that same file
  (atomic write: temp file + rename). In-memory state is rebuilt from the
  file on every STOP — the file is never a backup of memory; if the file is
  missing/malformed at read time, that is a bug surfaced loudly, not a silent
  in-memory fallback.

### How "human-readable and human-editable" is approached

1. **Plain JSON on disk, one timestamped file per session** (e.g.
   `.mycc/sessions/<id>/stop-guard-tree_[ts].json` — `[ts]` is the write
   timestamp, so successive rewrites of the tree within one session never
   collide; no version tag is needed since the timestamp already orders
   writes): no binary format, no hidden state — the file IS the tree, so
   `read_file`/`edit_file` (or any text editor) can inspect and hand-edit it
   between turns.
2. **Recompute-from-scratch is what makes edits live**: `u`/`ed`/pick/crowdDistance
   are pure functions of the persisted tree (see the TS above), recomputed
   on every load and every STOP with no cache, so a hand edit (add/prune a
   direction node, mark a leaf verified with artifacts) takes effect on the
   very next STOP — the gate never reads stale derived values.
3. **Load-time validation keeps the tree well-formed**: unknown
   `parentHash`, cycles, duplicate hashes, a missing root, or any node
   missing a valid (finite, ≥ 0) LLM-estimated `distance` is a malformed
   tree — a bug, never a silent fallback. There is no CAP and no default
   distance: structural violations fail load loudly (fail-open may allow the
   stop, but the tree is still treated as malformed and surfaced, not
   silently repaired into fabricated distances).
4. **Node hashes are content-addressed and stable**: the host assigns a
   node's `hash` when it is attached; human edits may change `approach` /
   `status` / `artifacts` but must not rename `hash`/`parentHash` blindly —
   the same id+hash staleness rule as pinned-todo guards applies, so a
   verdict referencing a stale node is voided, not honored.
5. **Human edits are first-class input, not a debug backdoor**: the hold
   note names argmin frontier nodes by hash, so the user can prune exactly
   the branches the note points at; a future `/tree` slash command or WebUI
   panel would render this same JSON — the file format is the contract.

## Mock-up: the guard's LLM call as a tool-calling chat

The distance-reduction call is a normal chat with **one tool declared**; the
model answers with **tool calls that mutate the decision tree**. Wire shapes
mirror the provider-neutral contracts in `src/engine/provider-types.ts`
(`ChatRequest.tools` / `ProviderToolCall`).

### 1. System prompt (forkChat appends the conversation prefix before this)

```
You are the STOP-GUARD planner. The script found no branch with distance 0
and has picked the node with the smallest effective distance
ed = d·(1−u) + 100·u as the most promising direction, so the turn cannot
end. Your job
is to grow the decision tree with concrete next directions AND to re-estimate
each node's `distance` (a finite number ≥ 0; 0 only if that sub-goal is
verifiably achieved) — never to claim the goal is met, never to ask the user
a question, and never to leave a node without a valid distance (no default,
no sentinel).

Rules:
- Attach every new direction under an EXISTING node via its parentHash.
- Prefer divide-and-conquer: split the remaining goal into smaller sub-goals.
- If the current branch is dead, propose a workaround that reaches the goal
  without weakening it.
- Reply with tool calls only; no free-form advice.
```

### 2. Formatted input (user content only — the chat body carries just this)

```
any_zero_distance: false   (no node has d === 0, so the guard holds)
picked_direction: "a2"      (argmin of ed = d·(1−u) + 100·u over all nodes;
                             ed values computed by script from the per-node
                             LLM-estimated d below and script-computed u)

DECISION TREE (root = goal; every node carries its LLM-estimated distance,
status for self-check, and script-computed uncertainty):
{
  "root": { "hash": "g0", "goal": "migration rolled back and suite green",
            "distance": 2, "uncertainty": 0.5 },
  "nodes": [
    { "hash": "a1", "parentHash": "g0", "approach": "run rollback script",
      "status": "blocked", "note": "FK constraint on orders table",
      "distance": 3, "uncertainty": 1.0 },
    { "hash": "a2", "parentHash": "g0", "approach": "drop FK constraint first",
      "status": "open",
      "distance": 2, "uncertainty": 0.5 }
  ]
}

Propose the next directions as tree updates (one tree_update call per node),
re-estimating each affected node's distance with each update.
```

### 3. Tool declaration (the only tool in the fork — ONE node per call)

The LLM batches several tool calls in a single response, but each call updates
**one node only** — LLMs are not good at writing arrays of objects, so the
array wrapper is removed and batching happens at the `tool_calls` level:

```json
{
  "type": "function",
  "function": {
    "name": "tree_update",
    "description": "Attach ONE new direction node to the decision tree. The host validates parentHash and assigns the new node hash. Call this tool once per direction.",
    "parameters": {
      "type": "object",
      "properties": {
        "approach": { "type": "string", "description": "the sub-goal or workaround" },
        "parentHash": { "type": "string", "description": "hash of an existing node to attach under" },
        "rationale": { "type": "string" }
      },
      "required": ["approach", "parentHash"]
    }
  }
}
```

### 4. Response (one tree_update call PER NODE, batched in a single response)

```json
{
  "role": "assistant",
  "content": "",
  "tool_calls": [
    {
      "function": {
        "name": "tree_update",
        "arguments": {
          "approach": "ALTER TABLE orders DROP CONSTRAINT fk_orders_user",
          "parentHash": "a2",
          "rationale": "removes the FK blocking the rollback"
        }
      }
    },
    {
      "function": {
        "name": "tree_update",
        "arguments": {
          "approach": "re-run rollback script, then pnpm test (must be green 3x)",
          "parentHash": "a2",
          "rationale": "conquers the remaining goal once the blocker is gone"
        }
      }
    }
  ]
}
```

### 5. Host-side effect (pure script, not LLM)

- Validate each `parentHash` exists and is not blocked; assign new node hashes
  (`a3`, `a4`), append to the persisted tree JSON, write to the session dir.
- Re-evaluate `crowdDistance` and the argmin-`ed` pick from the stored per-node
  distances; if no branch has d === 0, the hold note injected at COLLECT
  names the PICKED node (argmin ed, from the tree — not from free text) plus
  any self-check flags.
- Fail-open unchanged: a malformed tool call → no tree change → allow stop;
  a node left without a valid distance makes the tree malformed (a bug
  surfaced loudly), never silently defaulted.

## Simulation plan — proving the new guard decides better than the current one

> The runnable simulator is attached next to this doc:
> `docs/loop/sim-stop-guard.mjs` (zero-dependency; run with
> `node docs/loop/sim-stop-guard.mjs`). Any comparison that touches real
> `src/loop/states/` behavior still needs a reproduction + pinning test
> first (pitfall `c552ad0b05502a33`).
>
> Measured result (300 paired seeds, final harness after two team reviews —
> observable-only stop signal, non-degenerate u via L=3 sub-leaves, CAP-capped
> repulsion, eps sweep, per-arm identical RNG): new model rounds 6.42
> (sd 4.06, p95 14, max 31), **falseStops = 0, falseHolds = 0** at every seed.
> Baseline falseStops 0.023–0.887 across eps ∈ {0.01…0.5 stress}; on utility
> (rounds + 100·falseStops) the new model (6.42) beats random-pick baseline
> at every eps (16.93–90.71) and beats the oracle-pick baseline at eps ≥ 0.05
> (15.20–74.11), while at eps 0.01 oracle-pick edges it (6.20 vs 6.42) —
> i.e. the win is **zero silent releases** plus better-than-random direction
> picking; at a near-perfect baseline verdict the speed difference is ~0.2
> rounds.

**Harness**: a stochastic environment = a hidden goal with a tree of real
approaches, some blocked, some requiring 1–k rounds with artifact evidence.
Each simulated turn: the "agent" (scripted policy) works on the branch the
guard picks; outcomes drawn from per-branch success distributions; then
STOP runs one guard evaluation.

**Two policies compared head-to-head on identical scenario seeds:**
- **Baseline (current)**: `checkPreventStop` — the LLM verdict over the raw
  conversation decides hold/stop (modeled as a noisy binary classifier with
  fixed error rates ε_hold / ε_stop);
- **New model**: `crowdDistance = min_n d(n) === 0` → stop; else pick `argmin ed`
  (`ed = d·(1−u) + 100·u`) after per-round repulsion (+REPEL to nodes the LLM
  did not update this round, u unchanged), LLM re-estimates `d` of touched
  nodes each round (modeled with estimation noise σ).

**Metrics** (lower = better guard): rounds-to-completion, holds issued,
false stops (stopping while a branch is still open), stalls (rounds with no
progress on the picked branch), variance across seeds.

**Pass criteria**: the new model must beat baseline on rounds-to-completion
and false stops across ≥ 100 seeds at p < 0.05 (paired test), without
increasing holds beyond a bound; if the LLM distance estimate is too noisy
(σ high), ed's `u` penalty must still keep it ahead of baseline — that is the
specific hypothesis this simulation tests.

## References

- `src/loop/states/stop-prevent-stop.ts` — the gate (`checkPreventStop`)
- `src/loop/states/stop.ts` — placement, notes, escalation
- `docs/loop/pinned-todo-prevent-stop.md` — full design doc
- `docs/loop/end-keyword.md` — `#requestContinuation` declaration
- `src/loop/hint-round.ts` — the model the guard's LLM call should mimic
- Pitfall wiki: "stop-guard bug: plan drifted to an unverifiable fix on core
  logic" — capture a reproduction and pin behavior in a test BEFORE editing
  `src/loop/states/`.

## Appendix: reference TS implementation of the evaluation

```ts
// Pure evaluation over the persisted tree — recomputed from scratch on every
// load and every STOP. No cache, no hidden state outside the tree.
interface TreeNode {
  hash: string;
  parentHash?: string;          // root has none
  goal?: string;                // root only
  approach?: string;            // direction nodes
  status?: 'open' | 'blocked' | 'verified';  // self-check only — never mapped to a distance
  distance?: number;            // LLM-estimated, stored per node; required: finite number >= 0
  artifacts?: string[];         // decisive artifact quotes (tool + line)
}
interface DecisionTree { root: TreeNode; nodes: TreeNode[]; }

// Load-time validation — violations are a MALFORMED TREE (a bug), never a
// fallback. Deliberately NO default and NO sentinel (no CAP).
function validateDistances(tree: DecisionTree): void {
  for (const n of [tree.root, ...tree.nodes]) {
    if (typeof n.distance !== 'number' || !Number.isFinite(n.distance) || n.distance < 0)
      throw new Error(`malformed tree: node ${n.hash} has no valid distance estimate`);
  }
}
function validateStructure(tree: DecisionTree): void {
  const seen = new Set<string>();
  for (const n of [tree.root, ...tree.nodes]) {
    if (seen.has(n.hash)) throw new Error(`malformed tree: duplicate hash ${n.hash}`);
    seen.add(n.hash);
  }
  const byHash = new Map([tree.root, ...tree.nodes].map((n) => [n.hash, n]));
  const visit = (n: TreeNode, stack: Set<string>): void => {
    if (stack.has(n.hash)) throw new Error(`malformed tree: cycle at ${n.hash}`);
    if (!n.parentHash) return;
    const p = byHash.get(n.parentHash);
    if (!p) throw new Error(`malformed tree: unknown parentHash ${n.parentHash}`);
    visit(p, new Set(stack).add(n.hash));
  };
  for (const n of [tree.root, ...tree.nodes]) visit(n, new Set());
}

// status self-check (never an override): flag mismatches in the hold note,
// never rewrite the stored estimate.
function statusSelfCheck(n: TreeNode, childrenOf: (h: string) => TreeNode[]): string | null {
  const isLeaf = childrenOf(n.hash).length === 0;
  if (n.status === 'verified' && (n.artifacts?.length ?? 0) > 0 && n.distance !== 0)
    return `status=verified but d=${n.distance}`;
  if (isLeaf && (n.status === 'open' || n.status === 'blocked') && n.distance === 0)
    return `status=${n.status} leaf but d=0`;
  return null;
}

function subtreeLeaves(n: TreeNode, childrenOf: (h: string) => TreeNode[]): TreeNode[] {
  const kids = childrenOf(n.hash);
  if (kids.length === 0) return [n];
  return kids.flatMap((c) => subtreeLeaves(c, childrenOf));
}

// u(n) ∈ [0,1]: artifact-less leaf fraction of the subtree.
// ORTHOGONAL to d — no coupling, no "d=0 ⇒ u=0" rule.
function uncertaintyOf(n: TreeNode, childrenOf: (h: string) => TreeNode[]): number {
  const leaves = subtreeLeaves(n, childrenOf);
  if (leaves.length === 0) return 1;
  return leaves.filter((l) => (l.artifacts?.length ?? 0) === 0).length / leaves.length;
}

// ed(n) = d·(1−u) + 100·u — uncertainty dominates; used ONLY to pick the next
// direction (argmin ed), NEVER to gate the stop.
function effectiveDistance(d: number, u: number): number { return d * (1 - u) + 100 * u; }

interface GuardResult { crowdDistance: number; pick: TreeNode | null; pickTies: TreeNode[]; selfCheckFlags: string[] }
function evaluateGuard(tree: DecisionTree | null): GuardResult {
  if (!tree || !tree.root) return { crowdDistance: Infinity, pick: null, pickTies: [], selfCheckFlags: [] }; // empty tree → guard holds, never NaN
  validateStructure(tree);
  validateDistances(tree); // LLM-estimated d values validated, never defaulted
  const all = [tree.root, ...tree.nodes];
  const byParent = new Map<string, TreeNode[]>();
  for (const n of all) {
    if (!n.parentHash) continue;
    const arr = byParent.get(n.parentHash) ?? [];
    arr.push(n); byParent.set(n.parentHash, arr);
  }
  const childrenOf = (h: string) => byParent.get(h) ?? [];
  const ds = new Map<TreeNode, number>();
  for (const n of all) ds.set(n, n.distance!); // stored estimate + repulsion, used as-is
  const us = new Map<TreeNode, number>();
  for (const n of all) us.set(n, uncertaintyOf(n, childrenOf));
  const selfCheckFlags: string[] = [];
  for (const n of all) {
    const flag = statusSelfCheck(n, childrenOf);
    if (flag) selfCheckFlags.push(`${n.hash}: ${flag}`);
  }
  // decision 1 — stop only when the distance hit 0 on ANY branch
  const crowd = crowdDistance(tree);
  // decision 2 — deterministic pick of the most promising direction: argmin ed
  let best = Infinity; const pickTies: TreeNode[] = [];
  for (const n of all) {
    const ed = effectiveDistance(ds.get(n)!, us.get(n)!);
    if (ed < best - 1e-9) { best = ed; pickTies.length = 0; pickTies.push(n); }
    else if (Math.abs(ed - best) <= 1e-9) pickTies.push(n);
  }
  // deterministic tie-break for the pick: deepest first, then lowest u
  const byHash = new Map(all.map((n) => [n.hash, n]));
  const depth = (n: TreeNode): number => (n.parentHash ? 1 + depth(byHash.get(n.parentHash)!) : 0);
  pickTies.sort((a, b) => (depth(b) - depth(a)) || (us.get(a)! - us.get(b)!));
  return { crowdDistance: crowd, pick: pickTies[0] ?? null, pickTies, selfCheckFlags };
}
// stop iff crowdDistance === 0; else hold note names the argmin-ed
// pick (+ties) + selfCheckFlags → COLLECT without markTurnBoundary()
```
