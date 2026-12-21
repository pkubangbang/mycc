BLOCK 2

①VERDICT —— BLOCK 2

②问题清单

[P0] `tla:297-298` — `NoExitFromReminded == ~ ENABLED RepeatReminder` 仍是 R2 那条 P0：`RepeatReminder` 在 `Unbounded` 下恰在 `reminded ∧ ¬budgetSent` 处 enable（`tla:203-205`），而 `reminded` 是**合法瞬态**（`RemindedToWork` 可回 `work`）。反例仍是 2 状态 `work→reminded`（`cell-NoExitFromReminded-Unbounded.log`：VIOLATED，2 / 2，含 `tstate = "reminded"`），与 R2 版**同一前缀**。它说的是「提醒动作永不 enable」，既不是「`done` 不可达」也不是「该态无出口」— 修法见下条。

[P1] 「`done` 不可达」可表达也可判定，建议直接换：`INVARIANT tstate /= "done"` + `VIEW tstate`（`VIEW` 把无界的 `turns/repeats` 商掉，图才有限）。实测（scratch 副本，未改冻结文件）：Unbounded **exit 0**，`6 states generated, 2 distinct states found`；Bounded **exit 12**，`Invariant DoneUnreachable is violated`，2 states — 证据 `.mycc/scratch/du-u.log` / `du-b.log`。

[P1] 删掉 `TeammateFinishes` 后**本设计侧无任何断言声明 `done` 会到达**：只剩 §2.4 的 `FinishAtCap 1:1` 与 §2.2 的文字论证。`CapClosesTheTurn` 仍只是存在量词 —— 注入 `CapPark`（cap 处停在 `reminded`）后它**不报违反**，run 发散至 2,131,577 状态（`.mycc/scratch/park-cap3.log`）：存在性成立、必然性不成立。上条那个在 Bounded 侧 exit 12 的 `tstate /= "done"` 正好补这一格。

[P2] `DESIGN.md:113-114` 称目标「改由 CLAIM 1 与 §2.4 可达图共同承担」，但 CLAIM 1 证明的是「stutter 动作永不 enable」（且仍禁合法瞬态），不等价于目标；建议明写「本设计侧目标 = `tstate /= "done"` 在 Bounded 被推翻」。

锚点抽查全部吻合：`:628`、`:633`、`:703-705`（`budgetSent = true` 在 :705）、`:358`、`:647-650`、`:723`、`:937`、`child/team.ts:120-121`、`tm_await.ts:140`/`:96`、`prompts/teammate.ts:34`。

③放行理由

不适用（BLOCK）。

④未决存疑

UNVERIFIED：`CapPark` 变异体在 Bounded 下发散（`turns` 无界），仅观测 2,131,577 步无 violation，未跑到完整图。
