BLOCK 1

已读磁盘当前版本（`.tla` 343 行、两份 cfg、8 份 cell-*.log、rerun-*.log、DESIGN.md），并独立重跑 4 次 TLC（含去掉 `VIEW` 的对照）。

②问题清单

[P0] `TeammateLiveness.tla:284-285`（`View == tstate`）— `.tla:279-283` 称「`VIEW tstate` 只商掉没有断言提到的计数器」，**不成立**：`nudges` 与 `budgetSent` 被一起商掉，而 `CapClosesTheTurn` 的守卫用 `nudges = MaxNudges`、`FinishFirst` 用 `budgetSent`。后果是 cap 路径在商图里被剪掉：Bounded 侧 `reminded(nudges=2)` 不可达，`CapClosesTheTurn` 前提恒假、**两侧都空真**；而 §2.2:145 只标 Unbounded 侧空真，§2.4:188 还写「在 cap 处求值 6 次而成立」——该 cell 日志无 coverage 块，此句无锚点。— 修法：`View == <<tstate, nudges>>`，或在 §2.2 承认两侧皆空真。— 证据：去掉 `VIEW` 重跑 → `14/13/depth 6`、`FinishAtCap 1:1`；带 `VIEW` → `6/3/depth 2`、`FinishAtCap 0:0`；探针 `INVARIANT CapReached == nudges < MaxNudges` 在 Bounded+VIEW 下 exit=0（cap 态根本不存在）。日志 `.mycc/scratch/r4-noview.log`、`r4-cap.log`。

[P2] `DESIGN.md:148-150` — 「两侧判对、同一公式」对 `DoneUnreachable` 成立（我逐格核对 `cell-DoneUnreachable-*.log`），但未声明「穷举无错」依赖商图可靠，而 P0 已实测商图会丢边。— 修法：§2.5 补一句「商掉 `nudges` 后可启用性类断言在本图不可判」。

[P2] `DESIGN.md:187-189` — 「P2 只有可启用性证据」诚实，紧接着的「在 cap 处求值 6 次而成立」却把空真当成立（见 P0），自相矛盾。删后一句即自洽。

(a) **`DoneUnreachable` 两侧翻转成立**：谓词无守卫、判决相反，Bounded 反例落在 `FinishFirst→done`（真实分支，`:633`）。
(b) **`VIEW tstate` 掩盖了东西**：见 P0——它商掉了 `CapClosesTheTurn` 唯一依赖的 `nudges`。
(c) **§2.4 不给 `FinishAtCap` 覆盖证据是诚实的**（`0:0` 照抄），但「只有可启用性证据」这一让步被 P0 掏空：那条断言在本图里是空真。
(d) **§3 锚点抽查 PASS**：`:628-643`、`:703-705`、`:358`、`:723`、`:90`、`tm_await.ts:140`、`child/team.ts:105`、`prompts/teammate.ts:34` 与 HEAD 一致；`git diff -- src` 为空。

④未决存疑

- UNVERIFIED：`cell-CapClosesTheTurn-Bounded.log` 未带 `-coverage 1`，故「求值 6 次」无法从该日志证实（我按前提恒假推定为空真）。
- UNVERIFIED：`VIEW` 下 TLC 丢边的一般化行为未逐版本查证，此处只给同一 jar 的实测对照。
