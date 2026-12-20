APPROVE

①VERDICT —— APPROVE

②问题清单

[P2] `DESIGN.md:98-99` — §2.1 表把 `LeadNotStarved` 写成两份正式 cfg 的断言，实际 `TeammateLivenessUnbounded.cfg:36-37` 只有 `TypeOK`/`DoneUnreachable`，`TeammateLivenessBounded.cfg:39-41` 为 `TypeOK`/`DoneUnreachable`/`CapClosesTheTurn`，两份均无 `INVARIANT LeadNotStarved`（它只在 `cell-LeadNotStarved-*.cfg`）— 修法：表内注明「仅 cell 配置断言」。

（a）`VIEW` 已修正：`tla:290-291` = `<<tstate, nudges, budgetSent, awaiting, lastTimeout>>`，只商掉 `turns`/`repeats`。重跑 `r5-bnd.log` 与 `cell-CapClosesTheTurn-Bounded.log` 一致：`14 generated / 13 distinct`、`BudgetNudge 2:2`、`FinishAtCap 1:1`、`ForcedIdle 0:1` — cap 态真实存在，R4 的空真已消除，`CapClosesTheTurn` 在本侧非空真。
（b）`DoneUnreachable` 翻转有含义：Unbounded `exit 0` / `6 generated · 2 distinct`、`FinishFirst 0:0`；Bounded `exit 12` / `2 states`，State 2 = `<FinishFirst>` → `done`。
（c）§2.4 诚实：`:190-193` 明写只给存在量词、「每条路径离开 cap」由图保证；`:206-208` 还把自己先前的 `VIEW tstate` 反例（`6/3`、`FinishAtCap 0:0`）记为教训；`FinishFirst 1:3`、`ForcedIdle 0:1` 与日志逐字一致。
（d）锚点全部吻合：`teammate-worker.ts:358`、`:628`、`:633`、`:705`、`:723`、`tm_await.ts:96`/`:140`、`prompts/teammate.ts:34`。
残留清理确认：`NoStutter`/`NoExitFromReminded`/`TeammateFinishes`/`StuckIfCapped`/`FwdBound` 在 `.tla`、两份 cfg、6 份 cell cfg 中零命中（`tla:80` 仅一句解释为何不再设 `NoStutter`）。

③放行理由

R4 的阻断项已按精确修法消除：VIEW 保留 `nudges` 后 cap 态真实可达、`CapClosesTheTurn` 在本侧非空真，`DoneUnreachable` 形成同公式两侧翻转，限定与教训均如实写明；余下仅一处表格与 cfg 不符。

④未决存疑

UNVERIFIED：`CapPark` 变异本轮未重跑，沿用 R4 的 `park-cap-only.log`（exit 0 不报违反）结论。
