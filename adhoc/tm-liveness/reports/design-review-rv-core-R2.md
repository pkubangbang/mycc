BLOCK 2

①VERDICT —— BLOCK 2（A PASS / B FAIL / C PASS）

②问题清单

[P0] `tla:279`=`tla:323` — 两条断言体逐字相同；`tla:66` 却称后者是前者的「negation」（实为恒等），§2.3 把同一判决记成两格（2/2 与 2/2），独立断言 6→5 — 证据：`sed -n '279p;323p'` 完全相同 — 修法：删其一，或把 TeammateFinishes 改为 `done` 可达。

[P0] `tla:278-279` — 基线主证据是禁状态谓词，禁掉 `:628` 每轮必然出现的合法瞬态 `reminded`；2 状态反例（`rerun-unbounded-full.log` State2=`BudgetNudge`→`reminded`）只证明「提醒出现过」，未证明「无出口」。§2.2 已论证禁状态会禁掉合法瞬态，基线却用同一形式；真正的「reminded 无出边」无判据覆盖 — 修法：基线改判 `done` 不可达。

[P1] `tla:310-312` — `CapClosesTheTurn` 合法（`verify-bnd.log` exit 0，该行求值 13 次、FinishAtCap 分支 1 次），但为存在量词，不表达「到上限必然收口」；scratch 副本加 `CapPark`（cap 处停在 reminded）后仍不报违反，发散至 2.18M 状态（`mut-park.log`）。

[P1] `tla:70` 称 NoStutter 是 ONLY mode-free，`tla:78` 又称 LeadNotStarved mode-free；`DESIGN.md:105/108` 同样矛盾。实为两条均无守卫。

[P2] `DESIGN.md:63`（及 `tla:34`/`:61`）称基线 reminded 唯一后继是同一条提醒，但 `tla:189-191` 的 `RemindedToWork` 守卫在基线恒真 ⇒ 另有 →work 边（构成环）。不影响判决，描述与模型不符。

A 其余 PASS：FinishFirst↔:633、BudgetNudge↔:628、RemindedToWork↔:625/:643/:650、done↔:637-638 均吻合；`tla:93` 与 §2.5.6 的五项缺口（工具轮 `:705`、空回合 `:590-613`/`:358`、open-todo 无工具轮 `:647-650`、心跳 `:723`、提示词）齐全。矩阵各格与 `cell-*.log` 一致（`NoStutter` 的「6/3」= 生成数/depth，与日志 6 generated/depth 3 相符）；Unbounded 侧两条无守卫断言如实记「无判决」而非 HOLDS；`rerun-bounded-full.log` 14/13、depth 6、队列清空。
C PASS：P1 `:628-643`、P2 `:56`/`:937`/`:647-650`、P3 `:723`/`:90`、P4 `prompts/teammate.ts:34`、P5 `tm_await.ts:140`/`:96`、`team.ts:105`、`child-context.md` 锚点全部吻合；§4 明写 HEAD 未修，与 `AUDIT-SUMMARY.md` 回退记录一致。

③放行理由

不适用（BLOCK）。

④未决存疑

UNVERIFIED：`mut-park` 因 `turns` 无界发散被 60s 截断，仅观测 436551 步无 violation，非完整图。
