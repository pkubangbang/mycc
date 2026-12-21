APPROVE

已读磁盘当前版本（`.tla` 352 行、两份正式 cfg、6 份 cell-*.log、rerun-*.log、DESIGN.md），并独立重跑两份正式 cfg。两处 P2 均为日志署名问题，不触及证明结构。

②问题清单

[P2] `DESIGN.md:176` — §2.4 标题写「`rerun-bounded-full.log`，`-coverage 1`」，但引用的 `<FinishFirst> 2:2`、`<BudgetNudge> 2:2`、`<RemindedToWork> 1:1`、`<FinishAtCap> 1:1`、`<ForcedIdle> 0:1` 实际出自 `cell-CapClosesTheTurn-Bounded.log`；真正的 `rerun-bounded-full.log` 是 `DoneUnreachable` 于 2 状态被推翻（`FinishFirst 1:3`、`FinishAtCap 0:0`）。数字可复现，仅日志名指错。— 修法：改引 cap cell。— 证据：两文件 `Select-String -Pattern "^<"` 对照。

[P2] `DESIGN.md:114` — 「本设计侧 cap 态确实可达（见 §2.4）」沿用同一错误引用。`TeammateLivenessBounded.cfg` 同时断言 `DoneUnreachable`，故 `CapClosesTheTurn` 在该 cfg 里从未跑到 cap 态。— 修法：引用改为 cap cell。

(a) **VIEW 修复彻底**：`View == <<tstate, nudges, budgetSent, awaiting, lastTimeout>>`（`.tla:290-291`）只商 `turns`/`repeats`；`rg` 确认无任何守卫或断言引用这两个变量。cap cell 现为 `14/13/depth 6`、`FinishAtCap 1:1`、`ForcedIdle 0:1`，与 R4 的 `6/3`、`0:0` 形成对照，`.tla:287-289` 的反例记录与实测一致。
(b) **`DoneUnreachable` 两侧翻转成立**：Unbounded `6/2` 穷举 exit 0；Bounded `2/2` exit 12，反例 `State 2 <FinishFirst> → done`，对应 `:633`。
(c) **§2.4 强度限定诚实**：`:191-193` 明说只是存在量词、全称那一半由可达图关闭。
(d) **§3 锚点 PASS**：`:554`、`:628-630`、`:633`、`:703-705`、`:723`、`:358`、`:937`、`team.ts:105`、`tm_await.ts:140`、`prompts/teammate.ts:34` 均与 HEAD 一致；`git diff -- src` 为空；cfgs 与 `.tla` 已无旧断言名残留。

③放行理由

三条断言的矩阵逐格与 `cell-*.log` 核对，并用两份正式 cfg 独立重跑复现（Unbounded exit 0、6/2；Bounded exit 12、2/2，反例经 `FinishFirst`）。`VIEW` 只商无断言引用的计数器，cap 态在 cap cell 真实可达，`CapClosesTheTurn` 非空真。§2.4 已写明其存在量词性质。

④未决存疑

- UNVERIFIED：`CapPark` 变异实验的日志不在磁盘，未复跑。
