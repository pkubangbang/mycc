# 设计文档一致性审查 — rv-core

①VERDICT —— BLOCK 2

②问题清单

[P0] `TeammateLiveness.tla:111-146` — Bounded 下 `reminded` 无出边：`FinishAtCap`/`ForcedIdle` 要 `nudges=MaxNudges`，而唯一自增者 `BudgetNudge` 只从 `work` 且 `nudges<MaxNudges`，全模型无 `reminded→work` 边 — §1.3 R2「到上限收口」从未执行，证明只覆盖 `work` 经 `FinishFirst` 直达 `done`；缺边不忠实：真实 :628/:650 的 `continue` 回 LLM 阶段 — 证据：`CHECK_DEADLOCK TRUE`（干净副本）→ exit 11，State2 `<BudgetNudge>` nudges=1 tstate="reminded"；`INVARIANT CapReached == nudges < MaxNudges` → exit 0 — 修法：补 `reminded→work` 回合边。

[P0] `TeammateLiveness.tla:119-125,194` — `NoStutter` 在本设计侧按定义成立：`repeats` 仅在 `RepeatReminder`（守卫 `Unbounded`）内自增，其余全 `UNCHANGED` — `TeammateLivenessBounded.cfg:9` 与 §2.3「NoStutter 非空真、本设计的通过主要靠它」不成立；本设计侧唯一实质结论只有 `done` 可达 — 修法：给 Bounded 建重复注入路径，或改判据为「`reminded` 必有出边」。

[P1] `TeammateLivenessBounded.cfg:9-10` — 称 `CapClosesTheTurn` 是「mode-free、oracle 侧被 REFUTED」；实际 `TeammateLivenessUnbounded.cfg:27-29` 只断言 `TypeOK/NoStutter/TeammateFinishes`，该断言从未在基线判过，且其前提不可达 ⇒ 两侧皆空真 — 此条空真未被承认。

[P1] `DESIGN.md:178` — `CHECK_DEADLOCK FALSE` 同时掩盖合法的 `done` 静止与非预期的 `reminded` 死端；建议保留检查并加 `INVARIANT tstate /= "reminded"`。

[P2] `DESIGN.md:271` — P5 锚 `tm_await.ts:125`，实际 `case 'timeout'` 在 :140。

[P2] 模型缺 :590 空回合保护（`MAX_EMPTY_TURN_RETRIES=3`，:358）与 :647-650 有 open todo 的无工具轮——后者正是 P2 要治的缺陷，模型无法证明，§2.4 未点名。

[P2] `DESIGN.md:307` — §5「队友不能完成」以「从不发工具调用」为前提，真实任一工具轮即置 `budgetSent`(:705) 并经 :633 完成；速查表未加此限定。

已核一致：两份 full 日志 exit 12 / exit 0·5 states；`nonvacuous-*` 6 vs 5 状态归因 stutter；`:56/:628/:633/:637-638/:723/:90/:937`、`team.ts:105` 签名、`prompts/teammate.ts:34`、`docs/context/child-context.md` 与 HEAD 吻合；`AUDIT-SUMMARY.md` 已声明回退，文档未把回退项写成已修。

③放行理由

不适用（BLOCK）。

④未决存疑

- UNVERIFIED：其余 `probe-*.log` 未逐份复跑，仅抽验 `probe-DoneOrBelowCap-Unbounded.log` 与两份 full 日志。
