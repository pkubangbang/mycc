# TLA+ 复核：`tm_await` 等待账本（WaitLedger）

对象：`adhoc/tm-liveness/WaitLedger.tla`（独立 MODULE，自带 cfg）。
目标代码（工作区未提交）：`src/context/parent/team.ts:75/:77/:84/:109/:371-377/:734-753/:764-774/:789-792/:799-801/:813-815/:940-948` + `src/tools/tm_await.ts:67-112`。
TLC 2 (2026.12.16)，Java 21；24 个 cfg 全部实跑，0 timeout。

## 1. 抽象边界（明确声明）

**没有时间。「等待区间」= `Reset`（`beginWaitLedger`）之后、`EndInterval`（`endWaitInterval`）之前。**
由变量 `inWait` 承担；`EndInterval` 只关闭**接受**，不丢弃已记录条目（这正是 C7）。

**十个动作**：

| 动作 | 代码对应 |
|---|---|
| `Reset(s)` | `beginWaitLedger`：清账本、`scope := s`、`preWait := store`、开区间（`:734-739`） |
| `EndInterval` | `endWaitInterval`：`inWait := FALSE`；`CLOSE_MODE="drain"` 时清空（`:751-753`） |
| `PhaseEndInInterval(n,r)` | 区间内的阶段结束：写行 + 账本记当刻观测 |
| `PhaseEndOutsideInterval(n,r)` | 区间结束后才结束的阶段：**必须不入账本**（C6） |
| `Read` | `getWaitPhaseEnds()` 连续两次，中间无动作 |
| `BeginPhase(n)` | `working` 清 reason/delivery，并 `forgetPhaseEndOnNewPhase`（`:371-377`） |
| `ReturnWait` | 正常返回：**先投影账本再闭合**（`tm_await.ts:95-101`），投影落 `aux.rRec` |
| `WaitAbortsFinally` / `WaitAbortsOpen` | `waitInSlices` 抛异常：`EXIT_MODE=finally` 时 `finally { endWaitInterval() }` 仍闭合（`:104-112`），`success-only` 时不闭合（975d6c68） |
| `Deferral` | 邮件唤醒被延后一 tick：`DEFER_MODE=outcome` 读「已 idle 且账本无条目」，`working` 读「有人在 working」（975d6c68） |
| `Wake` | 用**同一份账本快照**同时构造 `timeout` 回执（`aux.tRec`）与 `all done` 回执（`aux.aRec`）；`RECEIPT_MODE=exclusive` 时 `tRec={}` |

**不建模，且是故意的**：邮件队列、IPC 时序、投递延迟与重试、`awaitTeammates` 轮询切片、首拍即 `all done`、等待自身 timeout。
**mail 让位（`terminalInFlight` + `mailWakeDeferred <= 1`，`:940-948`）只建模其判定谓词**——两个通道的可见性顺序（同步 mailbox 文件 vs 异步 IPC）不在本模块，见 §5.3。模型里 `Deferral` 读的正是 `terminalInFlight` 那一个布尔条件，不引入通道变量；该 deferral 有界一次 tick，且**不改变账本语义**：无论让位与否，回执都只是"等待返回时账本里有什么"的投影，而 C1–C7 约束的正是这个投影。

**声明的建模简化**：`waitRoster`（`beginWaitLedger` 时取的名册快照，`:737/:769`）只以 `InScope` 的形式出现；等待开始后才 spawn 的队友天然不在 scope 内，未单独建模。

## 2. 十条 claim × 常量矩阵（实测，每格一份 cfg）

默认取值（**= 修后代码**）：`DETECT_MODE=ledger`、`READ_MODE=snapshot`、`INTERVAL_GUARD=on`、`CLOSE_MODE=keep`、`FORGET_MODE=forget`、`EXIT_MODE=finally`、`DEFER_MODE=outcome`、`RECEIPT_MODE=merged`、`MaxEpoch=5`、`Names={a,b}`。
变体常量各自钉在一个历史版本上：`INTERVAL_GUARD=off` ≙ 3cb82aab；`EXIT_MODE=success-only` / `DEFER_MODE=working` / `RECEIPT_MODE=exclusive` ≙ **975d6c68**。

| claim | 默认取值（修后） | 反例变体 | 变体结论 |
|---|---|---|---|
| **C1** `PhaseEndRecordedDuringWait` | **HOLDS** 10178/4232 | `READ_MODE=take` | **REFUTED** 649/347 |
| **C2** `IdenticalOutcomeStillReported` | **HOLDS** 10178/4232 | `DETECT_MODE=state-diff` | **REFUTED** 240/156 |
| **C3** `BystanderExcluded` | **HOLDS** 10178/4232 | `state-diff` / `row-terminal` | **REFUTED** 2/2 · **初始状态即违反** |
| **C4** `ReadDoesNotConsume` | **HOLDS** 10178/4232 | `READ_MODE=take` | **REFUTED** 649/347 |
| **C5** `LedgerEntryBelongsToTheInterval` | **HOLDS** 10178/4232 | `FORGET_MODE=keep` | **REFUTED** 640/342 |
| **C6** `PhaseEndAfterCloseIsNotRecorded` | **HOLDS** 10178/4232 | `INTERVAL_GUARD=off`（3cb82aab） | **REFUTED** 14/14 |
| **C7** `ReadAfterCloseStillSeesRecorded` | **HOLDS** 10178/4232 | `CLOSE_MODE=drain` | **REFUTED** 3408/1585 |
| **C8** `IntervalClosedOnEveryExit` | **HOLDS** 10178/4232 | `EXIT_MODE=success-only`（975d6c68） | **REFUTED** 34/30 · 3 步 |
| **C9** `DeferralOnlyWhenOutcomeInFlight` | **HOLDS** 10178/4232 | `DEFER_MODE=working`（975d6c68） | **REFUTED** 499/275 · 5 步 |
| **C10** `ReceiptIsMonotoneOverWakeKind` | **HOLDS** 10178/4232 | `RECEIPT_MODE=exclusive`（975d6c68） | **REFUTED** 3407/1584 |

十断言同跑的 `wait-ledger.cfg`：`Model checking completed. No error has been found. 10178 states generated, 4232 distinct states found, depth 6`。

三处**诚实的非对称**：
- `wait-c2-rowterminal` 对 C2 **HOLDS**（16767/7799）。这不是证据反了：`row-terminal` 把"任何带 reason 的行"都报进回执，所以"行 == 快照 ⇒ 在回执里"自然成立；它的缺陷由 **C3** 捕获（初始状态即把旁观者报成参与）。两条投影各自死在自己的 claim 上，这正是"一条 claim 一个 cfg"的目的。
- `wait-c4-statediff-take` 对 C4 **HOLDS**（12577/5667）：`state-diff` 投影从不读账本，所以消费式读伤不到它。
- `wait-c8-finally` / `wait-c9-outcome` / `wait-c10-merged` 与 C1–C7 的默认 cfg 状态数完全相同（10178/4232）不奇怪：三条新断言在当前常量下不新增可达状态，它们只是把既有状态图上的一个事实写成不变量。

## 3b. C8 / C9 / C10 的反例（本轮新增，全部对应 975d6c68）

**C8 / `EXIT_MODE=success-only` —— 抛异常路径把区间留在开着的状态（3 步，BFS 最短）：**
```
State 2: <Reset("a")>          inWait=TRUE, scope="a"
State 3: <WaitAbortsOpen>      aux.returned=TRUE, inWait=TRUE, closedAt=0
Error: Invariant IntervalClosedOnEveryExit is violated.
```
这就是 `tm_await.ts:104-112` 之前没有 `finally` 的形状：`waitInSlices` 抛了，`aux.returned` 已经是 `TRUE`（函数已经退出），而 `inWait` 仍是 `TRUE`，`closedAt` 仍是 0。后果不是抽象洁癖——`Accept` 只看 `inWait`，所以此后任意队友的阶段结束都会被记进一个**已经返回的等待**的账本里（这正是 C6 在另一侧禁止的事）。默认 `finally` 下同一 cfg HOLDS 10178/4232。

**C9 / `DEFER_MODE=working` —— 任意 working 队友触发延后（5 步）：**
```
State 2: <BeginPhase("a")>     store[a]=working
State 3: <BeginPhase("b")>     store[b]=working
State 5: <Deferral>            aux.deferred=TRUE, aux.dOutcome=FALSE
Error: Invariant DeferralOnlyWhenOutcomeInFlight is violated.
```
两个队友都在 `working`、账本空、也没有任何终局在飞，延后却发生了。这就是 975d6c68 的 `rows.some(t => t.status === 'working' && this.waitRecording)`：它读的是"有人在干活"，而"干完活的报告正在路上"是另一件事。默认 `outcome` 下 HOLDS 10178/4232。

**C10 / `RECEIPT_MODE=exclusive` —— timeout 回执丢掉了终局投影（6 步）：**
```
State 6: <Wake>    aux.aRec={"a"}    aux.tRec={}    lReason[a]="completed", ends[a]=1
Error: Invariant ReceiptIsMonotoneOverWakeKind is violated.
```
`a` 在区间内结束并被记进账本，`all done` 回执里有 `a`；同一份快照上，`timeout` 回执是空集。默认 `merged` 下 HOLDS 10178/4232。

## 3. 反例状态（实际 TLC 输出）

**C6 / `INTERVAL_GUARD=off` —— 区间外的事件进了账本：**
```
State 1: <Initial predicate>
State 2: <BeginPhase("a")>              store[a] = [working, none, none]
State 3: <PhaseEndOutsideInterval("a","completed")>
  inWait   = FALSE            ← 没有任何等待在进行
  ends     = [a |-> 0, b |-> 0]
  lReason  = [a |-> "completed", b |-> "none"]   ← 账本却收了
Error: Invariant PhaseEndAfterCloseIsNotRecorded is violated.
```
这是"没有区间"的最短形状（BFS 在 3 步命中）。请求中的 `Reset → EndInterval → PhaseEnd` 形状同样违反：`EndInterval` 之后 `inWait=FALSE`，而 `Accepts` 在 `guard=off` 下恒真，记录照收。两条迹都指向同一行——`parent/team.ts:772` 的 `if (!this.waitRecording) return;`。

**C7 / `CLOSE_MODE=drain` —— 闭合把已观测的事实一起扔了：**
```
State 2: <BeginPhase("a")>
State 3: <Reset("a")>                   scope="a", inWait=TRUE
State 4: <PhaseEndInInterval("a","completed")>   lReason[a]="completed", ends[a]=1
State 5: <EndInterval>                  closedAt=4, inWait=FALSE
State 6: <Read>                         readAt=5 > closedAt=4
  lReason = [a |-> "none", b |-> "none"]     ← drain 清掉了
  read1   = {}                                ← 闭合后的读什么也看不到
Error: Invariant ReadAfterCloseStillSeesRecorded is violated.
```

**C2 / `state-diff` —— 判决 P1 的圆圈：**
```
State 2: <Reset("a")>   preWait = store = 两队友 [idle, completed, delivered]
State 3: <BeginPhase("a")>              store[a] = [working, none, none]
State 4: <PhaseEndInInterval("a","completed")>
  store[a] = [idle, completed, delivered]   ← 与 State 1 逐字段相同
  lReason  = [a |-> "completed", ...]        ← 只有账本记得
Error: Invariant IdenticalOutcomeStillReported is violated.
```

**C1/C4 / `take`：** `State 5 <Read>` → `read1 = {"a"}`、`read2 = {}`、`lReason[a] = "none"`，而 `ends[a]` 仍为 1。

## 4. C1/C2 的表述在本轮被收紧（重要）

加上 `FORGET_MODE="forget"`（`forgetPhaseEndOnNewPhase`，`:376/:799`，即 C5 的修法）之后，C1/C2 的原表述**在默认取值下就会 REFUTED**：一个队友结束时被记录，随后开始**新阶段**，条目被作废——此时"结束过就该在账本里"不再成立，而这恰恰是**期望行为**。

因此两条 claim 各加了一个限定 `store[n].status /= "working"`，即把它们真正的主张写出来：

- C1：区间内结束、且**没有被后续阶段取代**的队友，账本必有其 name 与当刻 reason/delivery。
- C2：同上条件下，即使行与快照完全相同，也必须在回执里。

这是本轮唯一一处**断言表述变更**，不是放宽到空真：C5 仍然独立地约束"条目不得描述不再当前的阶段"，两条 claim 合起来才是完整语义。

## 5. 建模决定（本轮更新）

1. **`PhaseEndOutsideInterval` 现在对齐代码的守卫**。上一版声明"建模的是要求而非守卫"；本轮代码加了 `if (!this.waitRecording) return;`（`:772`），所以现在的守卫就是代码的守卫。`INTERVAL_GUARD="off"` 精确复现 3cb82aab（删掉那一行），C6 在该取值下 REFUTED —— 这就是"守卫不是摆设"的证据。
2. **`EndInterval` 的 `keep`/`drain`**：`keep` 对应 `endWaitInterval` 只置 `waitRecording=false`（`:751-753`）。`drain` 是诱人的"随手清理"，它同时会破坏 C1、C4、C7（因为 `listTeammates` 仍要 overlay 账本，第二次读仍要工作）。
3. **mail 让位（本轮已建模，形态是谓词不是通道）**。C9 只断言**决策所读的那个谓词**：`aux.deferred ⇒ aux.dOutcome`，其中 `dOutcome` 在 `Deferral` 那一步快照 `∃n: status="idle" ∧ lReason[n]="none"`（正是 `terminalInFlight` 的实现条件）。不引入邮箱文件 / IPC socket / 可见性顺序变量：那些东西无法影响"这个布尔值读的是不是终局在飞"，只会放大状态空间。**已知残余**：`status="idle" ∧ 账本无条目` 对"等待开始前就已 idle 且本区间没结束任何阶段"的队友同样成立，所以修后的谓词在那一种形状下仍会多延后一 tick（不影响账本，只多花 `TICK_MS`）。C9 认证的是**谓词**，不是"永不多延后"。要认证后者需要 pre-wait 的逐人状态，超出本模块。
4. **`Read` 是单步**：两次 `getWaitPhaseEnds()` 之间不许有其他动作，否则"连续调用"这个前提就不成立。
5. **`ReturnWait` 不写 `read1`**：返回路径的投影落在 `aux.rRec`。之前把返回投影写进 `read1` 而留下过期的 `read2`，会让 C4 在**默认取值下**被驳回（实测 646/344，depth 5）——那和 `getWaitPhaseEnds()` 是否消费毫无关系，纯属建模串台。
6. **`IF EXIT_MODE = ... THEN <action> ELSE UNCHANGED ...` 不能写在合取位**：TLC 把它当单个布尔合取式，THEN 分支不会赋值，后继状态出现 `inWait = null`（实测 exit 75）。拆成 `WaitAbortsFinally` / `WaitAbortsOpen` 两个动作后才成立。
7. **`AuxType` 用 `:` 不用 `|->`**：`[f : S]` 是记录**集合**，`[f |-> S]` 是单个记录值。写成 `|->` 后 `aux \in AuxType` 在任何状态都为假（实测 exit 75，1 个状态即死）。

## 6. 诚实标注

- **C1–C10 在默认取值下 HOLDS 是规格写法 + 账本语义的直接结果**，不是运行时保证。它们的价值在**反例变体**：每一条都能被某个具体的历史实现（`take` / `state-diff` / `row-terminal` / `keep` / `guard=off` / `drain` / `success-only` / `working` / `exclusive`）驳倒，这才是"证明账本必要"的形式化证据。`success-only`、`working`、`exclusive` 三个变体精确对应 **975d6c68**，也就是说 C8/C9/C10 的 REFUTED 是对该 commit 的判定，默认值 HOLDS 是对**工作区修后代码**的判定。
- **未覆盖**：账本与邮件的一致性（投递失败但账本记 `delivered`）不在本模块，属 `TeammateLiveness.tla` 的 `TerminalReportDelivered`（故意 REFUTED）。
- **未覆盖**：mail/IPC 可见性顺序（见 §1）；`waitRoster` 与 spawn 时序（简化为 `InScope`）。
- **C9 的残余**（见 §5.3）：`outcome` 谓词对"等待前就 idle 且本区间未结束"的队友仍会多延后一 tick；C9 认证谓词，不认证"永不多延后"。
- **C8 不覆盖"抛异常时账本已部分投影"**：`WaitAborts*` 不构造 `aux.rRec`，因为代码的异常路径根本不构造回执（`tm_await.ts` 的 `finally` 只闭合区间）。若将来要在异常时也返回部分回执，那是新断言，不是 C8 的加强。
- **C5 是上一轮的清单外发现**，本轮代码已修（`forgetPhaseEndOnNewPhase`），模型加了 `FORGET_MODE` 让它保持可反驳。

## 7. 复现

```
java -XX:+UseParallelGC -cp D:/dev/mycc/.mycc/temp/tla/tla2tools.jar tlc2.TLC -cleanup `
     -config D:/dev/mycc/adhoc/tm-liveness/wait-ledger.cfg `
     D:/dev/mycc/adhoc/tm-liveness/WaitLedger.tla
```

cfg：`wait-ledger.cfg`（十断言同跑）+ `wait-c{1..10}-*.cfg`（每条 claim 单跑，避免互相遮蔽；共 24 个）。
`retired/` 内是上一代「多断言叠加」的组合 cfg，后缀 `.retired`，TLC 不会匹配。

本轮全部 cfg 的实跑结果已内联在 §2 的表格里，原始 TLC 输出留在 `C:/Users/admin/AppData/Local/Temp/wl3/*.log`（临时目录，不入库）。
