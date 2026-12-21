# TLA+ 复核：`tm_await` 等待账本（WaitLedger）

对象：`adhoc/tm-liveness/WaitLedger.tla`（独立 MODULE，自带 cfg）。
目标代码（工作区未提交）：`src/context/parent/team.ts:75/:77/:84/:109/:734-753/:764-774/:799-801/:813-815/:674-678` + `src/tools/tm_await.ts:67-94`。
TLC 2 (2026.12.16)，Java 21；全部实跑，0 timeout。

## 1. 抽象边界（明确声明）

**没有时间。「等待区间」= `Reset`（`beginWaitLedger`）之后、`EndInterval`（`endWaitInterval`）之前。**
由变量 `inWait` 承担；`EndInterval` 只关闭**接受**，不丢弃已记录条目（这正是 C7）。

**六个动作**：

| 动作 | 代码对应 |
|---|---|
| `Reset(s)` | `beginWaitLedger`：清账本、`scope := s`、`preWait := store`、开区间（`:734-739`） |
| `EndInterval` | `endWaitInterval`：`inWait := FALSE`；`CLOSE_MODE="drain"` 时清空（`:751-753`） |
| `PhaseEndInInterval(n,r)` | 区间内的阶段结束：写行 + 账本记当刻观测 |
| `PhaseEndOutsideInterval(n,r)` | 区间结束后才结束的阶段：**必须不入账本**（C6） |
| `Read` | `getWaitPhaseEnds()` 连续两次，中间无动作 |
| `BeginPhase(n)` | `working` 清 reason/delivery，并 `forgetPhaseEndOnNewPhase`（`:371-377`） |

**不建模，且是故意的**：邮件队列、IPC 时序、投递延迟与重试、`awaitTeammates` 轮询切片、首拍即 `all done`、等待自身 timeout。
**mail 让位（`terminalInFlight` + `mailWakeDeferred <= 1`，`:940-948`）不建模**——它是**两个通道的可见性顺序**（同步 mailbox 文件 vs 异步 IPC），本模块没有通道。该 deferral 有界一次 tick，且**不改变账本语义**：无论让位与否，回执都只是"等待返回时账本里有什么"的投影，而 C1–C7 约束的正是这个投影。

**声明的建模简化**：`waitRoster`（`beginWaitLedger` 时取的名册快照，`:737/:769`）只以 `InScope` 的形式出现；等待开始后才 spawn 的队友天然不在 scope 内，未单独建模。

## 2. 七条 claim × 常量矩阵（实测，每格一份 cfg）

默认取值：`DETECT_MODE=ledger`、`READ_MODE=snapshot`、`INTERVAL_GUARD=on`、`CLOSE_MODE=keep`、`FORGET_MODE=forget`、`MaxEpoch=5`、`Names={a,b}`。

| claim | 默认取值 | 反例变体 | 变体结论 |
|---|---|---|---|
| **C1** `PhaseEndRecordedDuringWait` | **HOLDS** 5112/2120 | `READ_MODE=take` | **REFUTED** 458/261 |
| **C2** `IdenticalOutcomeStillReported` | **HOLDS** 5112/2120 | `DETECT_MODE=state-diff` | **REFUTED** 171/119 |
| **C3** `BystanderExcluded` | **HOLDS** 5112/2120 | `state-diff` / `row-terminal` | **REFUTED** 2/2 · **初始状态即违反** |
| **C4** `ReadDoesNotConsume` | **HOLDS** 5112/2120 | `READ_MODE=take` | **REFUTED** 458/261 |
| **C5** `LedgerEntryBelongsToTheInterval` | **HOLDS** 5112/2120 | `FORGET_MODE=keep` | **REFUTED** 452/259 |
| **C6** `PhaseEndAfterCloseIsNotRecorded` | **HOLDS** 5112/2120 | `INTERVAL_GUARD=off`（3cb82aab） | **REFUTED** 13/13 |
| **C7** `ReadAfterCloseStillSeesRecorded` | **HOLDS** 5112/2120 | `CLOSE_MODE=drain` | **REFUTED** 2106/992 |

四断言同跑的 `wait-ledger.cfg` 现在是**七断言**同跑：`Model checking completed. No error has been found. 5112 states generated, 2120 distinct states found, depth 6`。

两处**诚实的非对称**：
- `wait-c2-rowterminal` 对 C2 **HOLDS**（6876/3002）。这不是证据反了：`row-terminal` 把"任何带 reason 的行"都报进回执，所以"行 == 快照 ⇒ 在回执里"自然成立；它的缺陷由 **C3** 捕获（初始状态即把旁观者报成参与）。两条投影各自死在自己的 claim 上，这正是"一条 claim 一个 cfg"的目的。
- `wait-c4-statediff-take` 对 C4 **HOLDS**（5868/2570）：`state-diff` 投影从不读账本，所以消费式读伤不到它。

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
3. **mail 让位不进模型**（理由见 §1）。若一定要建模，需要引入第二条通道与可见性顺序变量，状态空间与"能忠实陈述什么"都不划算——我判断**不加**。
4. **`Read` 是单步**：两次 `getWaitPhaseEnds()` 之间不许有其他动作，否则"连续调用"这个前提就不成立。

## 6. 诚实标注

- **C1–C7 在默认取值下 HOLDS 是规格写法 + 账本语义的直接结果**，不是运行时保证。它们的价值在**反例变体**：每一条都能被某个具体的历史实现（`take` / `state-diff` / `row-terminal` / `keep` / `guard=off` / `drain`）驳倒，这才是"证明账本必要"的形式化证据。
- **未覆盖**：账本与邮件的一致性（投递失败但账本记 `delivered`）不在本模块，属 `TeammateLiveness.tla` 的 `TerminalReportDelivered`（故意 REFUTED）。
- **未覆盖**：mail/IPC 可见性顺序（见 §1）；`waitRoster` 与 spawn 时序（简化为 `InScope`）。
- **C5 是上一轮的清单外发现**，本轮代码已修（`forgetPhaseEndOnNewPhase`），模型加了 `FORGET_MODE` 让它保持可反驳。

## 7. 复现

```
java -XX:+UseParallelGC -cp D:/dev/mycc/.mycc/temp/tla/tla2tools.jar tlc2.TLC -cleanup `
     -config D:/dev/mycc/adhoc/tm-liveness/wait-ledger.cfg `
     D:/dev/mycc/adhoc/tm-liveness/WaitLedger.tla
```

cfg：`wait-ledger.cfg`（七断言同跑）+ `wait-c{1..7}-*.cfg`（每条 claim 单跑，避免互相遮蔽）。
`retired/` 内是上一代「多断言叠加」的组合 cfg，后缀 `.retired`，TLC 不会匹配。
