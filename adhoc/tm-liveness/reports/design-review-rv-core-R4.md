BLOCK 1

①VERDICT —— BLOCK 1

②问题清单

[P1] `TeammateLivenessBounded.cfg:37` `VIEW View`（`tla:284-285` = `tstate`）**商掉了 `nudges`**，于是 `CapClosesTheTurn`（`tla:337-339`，前提含 `nudges = MaxNudges`）在本设计侧**永远进不了前提**：实测 `cell-CapClosesTheTurn-Bounded.log` / 我重跑 `r4-cap-view.log` → `BudgetNudge 1:1`、`FinishAtCap 0:0`，全图 `nudges` 只到 1、`MaxNudges=2` 的 cap 态从未生成。也就是说该断言在本设计侧是**空真**，不是「唯一对本设计有效的断言」，DESIGN §2.2（:110「本设计的补充义务」）与 §2.4（:188「在 cap 处求值 6 次而成立」）都与实测反了。去掉 VIEW 后同一份 `.tla` 是 `14 states / 13 distinct`、`FinishAtCap 1:1`（`bnd-noview.log`），cap 才真被执行 — 修法：把 VIEW 改成 `<<tstate, nudges, budgetSent, awaiting, lastTimeout>>`（只商掉 `turns`/`repeats`），或去掉 VIEW。

[P2] 同上，`VIEW tstate` 还把 `budgetSent` 商出状态身份；`tla` 里 `budgetSent` 全程恒 FALSE（`rg "budgetSent' =" → 0`），暂时无害，但一旦有人把工具轮建模（置真），商化会让两个语义不同的状态等价。

已核一致：`DoneUnreachable` 两侧翻转成立且有含义（Unbounded exit 0 / 6 generated · 2 distinct；Bounded exit 12 / 2 states，State 2 = `<FinishFirst>` → `done`，`rerun-bounded-full.log`）；§2.4 明写 `FinishAtCap 0:0`、`FinishFirst 1:3` 并声明 P2 只有可启用性证据，**诚实**；`CapPark` 变异在 cell 配置下 exit 0 不报违反（`park-cap-only.log`），与「仅存在性」一致。

锚点抽查全部吻合：`:628-630`、`:633`、`:703-705`、`:358`、`:647-650`、`:723`、`:937`、`child/team.ts:120-121`、`tm_await.ts:140`/`:96`、`prompts/teammate.ts:34`。

③放行理由

不适用（BLOCK）。

④未决存疑

UNVERIFIED：改成 `<<tstate, nudges, …>>` 的更保守 VIEW 在 Unbounded 侧是否会重新发散（我的 scratch 副本解析失败，未取得数据）。
