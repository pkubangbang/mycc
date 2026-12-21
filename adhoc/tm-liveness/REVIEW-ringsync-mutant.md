# RingSync S1–S11 内容审查（test-mutant 视角）

受审：`adhoc/tm-liveness/RingSync.tla`（13574 B / 292 行，mtime 14:51:33）。

**方法说明（含一次失败）**：我的第一版自动化用 `MaxStep=3`，被 `ASSUME MaxStep >= 5` 直接拒（22 次全是 `Parsing or semantic analysis failed`，无读数）；改成 `MaxStep=5` 后单条义务单名字仍超 60 秒，未取得完整读数。因此下表**主要判据是「后件能否在动作定义里逐字读到」**，读数一列只写实际拿到的。

## 结论表

| 义务 | 后件的来源 | 判定 | 实测读数 |
|---|---|---|---|
| S1 LedgerGrounded | `ledger` 只在 `Poll` 写为 `LastKind(rring'[n])`（即 rring' 的末项），`Respawn` 写 `"nothing"`；`UnusedApply` 不在 `Next` | **恒真/restatement** | 未取（见上） |
| S2 CursorWithinRing | `cur` 的唯一写入点是 `Poll` 的 `cur' = Last(rring'[n])`，**逐字相等**；`<=` 只是把等式写弱 | **恒真/restatement** | 未取 |
| S3 ReaderRingSound | `rring` 只由 `Admitted` 从 `wring` 复制，`wring` 的 seq 都 `= wseq` 后才自增 ⇒ 恒 `< wseq` | **恒真/restatement** | 未取 |
| S4 BeliefMonotone | `cur = Last(rring)` 恒成立，环内 seq 递增 ⇒ `Last >= Head` 恒成立 | **恒真/restatement** | 未取 |
| S5 NoSilentDrop | 回执冻结、`inInterval` 却可在回执之后被 `Write("done")` 置真 | **有内容** | VIOLATED（你给的 `iso4-S5.txt`） |
| S6 ReceiptSound | `"ended"` 时 `ledger="done"`，但 `ledger` 之后可被 `Poll` 改写 | **有内容** | 未取（静态可证：`AssertAll` 后再 `Poll` 即反例） |
| S7 NothingIsHonest | `"nothing"` 时 `inInterval=FALSE`，之后 `Write("done")` 可把 `inInterval` 置真 | **有内容** | 未取（与 S5 同一条迹） |
| S8 LossIsRecorded | `assertedSeq=cur` 冻结在 `AssertAll`，`Last(wring)` 之后继续增长 | **有内容** | 未取（静态可证） |
| S9 FreshIncarnationHasNoInheritedOutcome | **正文与 S6 逐字相同**：`\A n : ret => (asserted[n] = "ended" => ledger[n] = "done")` | **名实不符：S6 的副本，化身边界零覆盖** | — |
| S10 ConvergesUnderPoll | `cur = Last(rring) <= Last(wring)` 由 `Admitted` 的复制关系直接给出 | **恒真/restatement** | 未取 |
| S11 ReceiptWithinAdmitted | `assertedSeq` 的唯一写入点是 `AssertAll` 的 `assertedSeq' = cur`，**逐字相等**；`<=` 同样只是写弱 | **恒真/restatement** | 未取 |

统计：**有内容 4 条（S5/S6/S7/S8），恒真 6 条（S1/S2/S3/S4/S10/S11），名实不符 1 条（S9）**。

## 对你三个怀疑点的明确判词

- **S2 CursorWithinRing — 是 restatement。** `cur` 只有一个写入者 `Poll`，且写的是 `Last(rring'[n])`。全动作集内 `cur = Last(rring)` 是恒等式，`<=` 没有增加任何约束。要让 S2 变假，必须改写 `Poll` 那一行本身——那是改协议，不是探索它。
- **S4 BeliefMonotone — 是 restatement。** 与 S2 同源（`cur = Last(rring)`），再叠加「环内 seq 递增」，`Last >= Head` 不可能假。
- **S11 ReceiptWithinAdmitted — 是 restatement。** `assertedSeq` 只有一个写入者 `AssertAll`，写的正是 `cur`。`Respawn`/`StartInterval` 都把它放进 `UNCHANGED`。

## 需要点出的三条设计问题（不是断言问题）

1. **S9 是 S6 的逐字副本。** 注释说「respawned name starts from an empty history」，但正文没有 `inc`、没有 `firstIdx`、没有 `rring`，只有 `asserted`/`ledger`。化身边界在当前模型里**完全没有被建模**，S9 提供的是零信息。要么删掉，要么改成 `REUSE="fresh" => ...` 的形式。
2. **S6/S7/S8 的失败根源是同一条**：回执是**冻结快照**（`asserted`/`assertedSeq` 只在 `AssertAll` 写一次），而 `inInterval`、`ledger`、`Last(wring)` 在回执之后仍会变。这不是三条独立义务，是一条「回执必须相对某个前缀封闭」的义务被拆成三次表述。
3. **S2/S4/S10/S11 四条同源**：都依赖 `cur = Last(rring)`、`assertedSeq = cur` 这两个「唯一写入点即恒等」的事实。四条合起来只有一条内容。

## 建议

- 删或改写 S2、S4、S10、S11（它们证的是 `Poll` 与 `AssertAll` 的赋值语句本身）。
- S9 必须重写，否则「化身边界」这条契约在模型里没有承载。
- 真正值得保留并加固的是 S5/S6/S7/S8，但它们应当合并成一条「回执封闭性」义务 + 三条**能各自被独立变异驳倒**的加强版。
- 若要把 S2/S4/S10/S11 救成有内容：给 `cur` 引入一个**不经 `Poll` 也能推进**的路径（例如 `wake-only` 下的乐观推进），这样 `cur <= Last(rring)` 才可能被违反。现在 `Poll` 的原子性把它锁死了。

## 收敛信号

**本轮我找到 7 条新弱点**：S1/S2/S3/S4/S10/S11 恒真（6 条）+ S9 是 S6 的逐字副本（1 条）。S5 有内容（与你的读数一致），S6/S7/S8 判为有内容但**未取读数**，标 `未取`。
