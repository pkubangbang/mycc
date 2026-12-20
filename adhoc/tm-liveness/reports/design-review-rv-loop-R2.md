BLOCK 1

已读当前磁盘版本（.tla / 两份 cfg / DESIGN.md / rerun-* 与 cell-* 日志），并独立重跑 Bounded 与死锁检查。

②问题清单

[P0] `TeammateLiveness.tla:322-323` — `TeammateFinishes` 与 `NoExitFromReminded`（:278-279）是**同一条公式**，但 :65-66 与 :315-316 都称前者是「CLAIM 1 的否定（NEGATION）」，DESIGN:116-117 据此把基线反例计为 4 条。互为否定的两条不可能被同一条 2 状态反例同时推翻——说法自相矛盾，且把 1 条断言重复计数、虚增基线侧证明力。— 修法：删「NEGATION」，§2.2 表与 §2.3 矩阵合并为一行。— 证据：取两处 `^…==` 后 2 行去空白比较 = True；两 cell 同为 `2 states / depth 2`。

[P1] `DESIGN.md:169-170` — 「`FinishAtCap`/`ForcedIdle` 计数非零 ⇒ cap 出口被执行」与日志不符：`ForcedIdle` 首字段为 **0**；两转移守卫与效果相同（`:210-216` vs `:219-225`），模型不能区分。— 修法：证据只留 `FinishAtCap 1:1`。— 证据：`rerun-bounded-full.log` 原文 `<ForcedIdle …>: 0:1`、`<FinishAtCap …>: 1:1`。

[P2] `DESIGN.md:135` — 「40s/400 万状态」任何日志都查不到：该运行 01:27:36 起、01:27:39 止，12,589,271 状态。— 修法：照抄日志数字。— 证据：`cell-CapClosesTheTurn-Unbounded.log` 末行 `Progress(3177) … 3,171 states left on queue`。

[P2] `DESIGN.md:300` — 锚点漂移：`eta > 0` 在 `teammate-worker.ts:703`（:715 是空注释），整数校验在 `child/team.ts:121`（:131 在 `broadcast` 注释里）。— 修法：改 `:703` / `:121`。

A **建模忠实度 PASS**：9 条转移各有真实分支（:628/:633/:625·:643·:650/:937/tm_await.ts:140），抽查行号与 HEAD `7d8e037b` 吻合；缺口在 `.tla:93-98` 与 §2.5.6 双处声明。

B **证明有效性 FAIL**：(1) 无回合预算 PASS（`turns`/`repeats ∈ Nat`、`Next` 无回合守卫）；(2) 未声称「两侧非空真对照」PASS（§2.2:115 自否认，§2.3 两格记「无判决」）；(3) `ENABLED` 论证 PASS（我重跑 Bounded exit=0，TLC 在 INVARIANT 内正常求值）；(4) 判决标注 FAIL，见上 P0/P1。

C **文档针对性 PASS**：P1/P2/P3/P4/P5 锚点（`:628-643`、`:56`、`:937`、`:358`、`:723`、`:90`、`tm_await.ts:140`、`prompts/teammate.ts:34`）与 HEAD 一致；`git diff -- src` 为空，全文按「提案、未实施」表述。

④未决存疑

- UNVERIFIED：两条 Unbounded 无守卫断言只有 Progress 尾行（已确认），除「未终止」外给不出状态总量。
- UNVERIFIED：`docs/context/child-context.md` 是否需补 P6 两句，未逐字比对。
