# design-review-rv-loop — Lead⇄Teammate TLA+ 一致性审查

> 已阅读当前磁盘版本（含 §2.3 判决矩阵）。

## ① VERDICT

BLOCK 5

## ② 问题清单

[P0] TeammateLiveness.tla:120-126 — `repeats` 唯一写入点是带 `Unbounded` 守卫的 `RepeatReminder`，故 Bounded 侧 `NoStutter`（与 `TeammateFinishes` 同因）按定义为真；DESIGN.md:4、:126 的「NoStutter 是非空真两侧对照」不成立，本设计侧仅存的非空真证据消失 — Bounded 任何运行 — 改用无模式守卫的重复计数变量 — 证据：`tlc2.TLC -coverage 1`（cfg 落 .mycc/scratch/）→ Bounded `RepeatReminder 0:0 / FinishFirst 1:1`

[P0] TeammateLiveness.tla:110-116,129-144 — Bounded 存在死局态 `tstate="reminded" ∧ nudges=1`：`BudgetNudge` 要求 work、`FinishAtCap`/`ForcedIdle` 要求 `nudges=MaxNudges`、且无 reminded→work 边 ⇒ P2「cap 处收口」从未被执行，"5 states 无错"因此不是设计正确的证据 — 任一次 BudgetNudge 之后 — 补工具轮的 reminded→work 转移 — 证据：去掉 `CHECK_DEADLOCK FALSE` 后两 cfg 均 `exit 11 Deadlock reached`（Bounded `2 states left on queue`）；coverage `FinishAtCap 0:0 / ForcedIdle 0:0`

[P1] TeammateLiveness.tla:101-106 ↔ teammate-worker.ts:625,628,705 — 门控被建模为 `nudges>0`（＝已注入提醒），真实是 `budgetSent`（＝模型自己 `mail_to(eta>0)` 成功）；且缺 reminded→work 边，故基线被推翻的真实原因是「回不到 work」而非「被 budgetSent 挡住」，§0 根因归因未被模型证明 — 补工具轮并让 `budgetSent` 由该转移置真 — 证据：coverage Unbounded `FinishFirst 0:0 / RepeatReminder 4:4`

[P1] TeammateLivenessBounded.cfg:10-11 — 称 `NoStutter, CapClosesTheTurn` 为 "mode-free … REFUTED on the oracle"，但后者带 `REMINDER_MODE="Bounded"` 守卫（tla:201-204），`probe-CapClosesTheTurn-Unbounded.log` 实为 `No error has been found`；亦与 §2.3:128 矛盾

[P1] DESIGN.md:241,247 — 提案的 `noToolStreak` 只有声明与读取、全文无自增，`MAX_NO_TOOL_STREAK` 是死守卫，采用 P2 后该分支不可达 — `rg -n "noToolStreak" DESIGN.md` 仅两处命中

[P2] DESIGN.md:271 及 §0 表 — 锚点漂移：`tm_await.ts:125` 实为 `reasonToMessage` 注释行，`case 'timeout'` 在 :140；`:704` 实为 :705（:704 是 `const firstBudget`）；两 cfg 开死锁检查后的 `exit 11` 未在 §2.3 披露

## ③ 放行理由

（BLOCK，不适用）

## ④ 未决存疑

已核对无误、不计入：A 的 `:628`/`:633`/`:637-638`/`:625`/`:643`/`:650` 锚点，P1/P2(`:56,:937`)/P3(`:723`,`:90`)/P4(`teammate.ts:34`)锚点，`mailTo(name,title,content,from?,eta?)`（child/team.ts:105，整数校验 :121）与 §1.1「完成信不依赖 eta」，AUDIT-SUMMARY.md:18「代码改动已全部回退」与 DESIGN.md:7 一致；§2.3 的 6/5 states 实测我已复现（`exit=0`，6 vs 5）。
