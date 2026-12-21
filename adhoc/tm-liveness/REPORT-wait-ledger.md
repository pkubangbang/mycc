# TLA+ 复核：`tm_await` 等待账本（WaitLedger）

对象：`adhoc/tm-liveness/WaitLedger.tla`（独立 MODULE，自带 cfg）。
目标代码（工作区未提交）：`src/context/parent/team.ts:75/:77/:688-691/:702-709/:721-723/:674-678` + `src/tools/tm_await.ts:67-90`。
TLC 2 (2026.12.16)，Java 21；全部实跑，0 timeout。

## 1. 抽象边界（明确声明）

**没有时间。「等待区间」= `Reset` 之后、下一次 `Reset` 之前发生的动作序列。**
由变量 `inWait` 承担：`Reset(s)` 置 TRUE 并清账本、缩 scope、取 `preWait` 快照；下一次 `Reset` 才清掉上一轮的条目。

**动作集**（就这四个，加一个 `BeginPhase` 支撑）：

| 动作 | 含义 |
|---|---|
| `Reset(s)` | 等待开始：清账本、`scope := s`、`preWait := store` |
| `PhaseEndInInterval(n, r)` | `inWait` 时的阶段结束：写行 + 账本记录**当刻观测** |
| `PhaseEndOutsideInterval(n, r)` | 非 `inWait` 时的阶段结束：只写行，账本不动 |
| `Read` | `getWaitPhaseEnds()` 连续调用两次，**中间无别的动作** |
| `BeginPhase(n)` | 阶段开始，`working` 清 reason/delivery（`:318-320`）——存在只是为了让反例是真实的圆圈 |

**不建模，且是故意的**：邮件队列、IPC 时序（`terminal_reason`/`terminal_idle` 与 status flip 的先后）、投递延迟与重试、`awaitTeammates` 的轮询切片、首拍即 `all done`、等待自身的 timeout。这些是**原语的边界**，不是账本的性质。`status` 只在「行比较依赖它」的范围内建模。

一个**声明的建模决定**：`PhaseEndOutsideInterval` 不动账本。而代码里 `recordPhaseEndDuringWait` 是无条件调用的（`:371/:399`），真正限定区间的是 `resetWaitLedger` 的作用。所以这条动作建模的是**要求**而非代码当前的守卫——报告里如实标注，不给实现背书。

## 2. 四条 claim 的模式矩阵（实测）

`a` = 行动者，`b` = 旁观者；`MaxEpoch = 5`；`DETECT_MODE ∈ {ledger, state-diff, row-terminal}`、`READ_MODE ∈ {snapshot, take}`。

| cfg | DETECT | READ | claim | exit | states/distinct | 结论 |
|---|---|---|---|---|---|---|
| `wait-ledger` | ledger | snapshot | 四条同时 | 0 | 1871/627 | **全 HOLDS** |
| `wait-c1-ledger` | ledger | snapshot | C1 | 0 | 1871/627 | **HOLDS** |
| `wait-c1-take` | ledger | take | C1 | 12 | 307/149 | **REFUTED** |
| `wait-c2-ledger` | ledger | snapshot | C2 | 0 | 1871/627 | **HOLDS** |
| `wait-c2-statediff` | state-diff | snapshot | C2 | 12 | 130/74 | **REFUTED** |
| `wait-c2-rowterminal` | row-terminal | snapshot | C2 | 12 | 320/174 | REFUTED |
| `wait-c3-ledger` | ledger | snapshot | C3 | 0 | 1871/627 | **HOLDS** |
| `wait-c3-statediff` | state-diff | snapshot | C3 | 12 | 2/2 | REFUTED |
| `wait-c3-rowterminal` | row-terminal | snapshot | C3 | 12 | 初始状态即违反 | REFUTED |
| `wait-c4-ledger` | ledger | snapshot | C4 | 0 | 1871/627 | **HOLDS** |
| `wait-c4-take` | ledger | take | C4 | 12 | 307/149 | **REFUTED** |
| `wait-c4-statediff-take` | state-diff | take | C4 | 0 | 2121/772 | HOLDS（见注） |
| `wait-c5-ledger` | ledger | snapshot | C5（清单外） | 12 | 302/148 | REFUTED（见 §4） |

注：`state-diff` + `take` 下 C4 仍 HOLDS，因为这个投影**从不读账本**。消费式读只伤害消费式来源——这条本身就是证据的一部分。

## 3. 反例状态（实际 TLC 输出）

**C2 在 `state-diff` 下——正是判决 P1 的圆圈 `idle(completed) → working → idle(completed)`：**

```
State 1: <Initial predicate>
  store  = [a |-> [status|->"idle", reason|->"completed", delivery|->"delivered"], b |-> 同]
  preWait = 同 store
State 2: <Reset("a")>            scope="a", inWait=TRUE, preWait 仍 = store
State 3: <BeginPhase("a")>       store[a] = [status|->"working", reason|->"none", ...]
State 4: <PhaseEndInInterval("a","completed")>
  store[a] = [status|->"idle", reason|->"completed", delivery|->"delivered"]   ← 与 State 1 完全相同
  lReason = [a |-> "completed", b |-> "none"]                                  ← 账本记住了
Error: Invariant IdenticalOutcomeStillReported is violated.
```
即：`ends[a] = 1`、`store[a] = preWait[a]`、`Receipt(state-diff) = {}`。行完全复原，只有账本知道期间发生过阶段。**这就是「账本模型必要」的证据。**

**C1 / C4 在 `take` 下：**
```
State 1..4: BeginPhase → Reset("a") → PhaseEndInInterval("a","completed")
State 5: <Read>
  read1 = {"a"}      ← 第一次读到了
  read2 = {}         ← 第二次空了
  lReason = [a |-> "none", b |-> "none"]   ← 读把账本清了，而 ends[a] 仍是 1
Error: Invariant ReadDoesNotConsume is violated.      (C4)
Error: Invariant PhaseEndRecordedDuringWait is violated. (C1，同一条迹)
```

**C3 在 `row-terminal` 下：初始状态即违反**——旁观者 `b` 在等待开始前就带 `reason = "completed"`，投影把它当成本次参与。在 `state-diff` 下则是 `BeginPhase("a")` 一步就让 `store ≠ preWait`，把「刚开始干活」读成「完成了」。

## 4. 清单外发现（C5，已实跑，不是猜测）

`LedgerEntryBelongsToTheInterval`：账本条目会**活过它自己描述的那个阶段**，于是回执可能把「已经重新开始干活」的队友报成该阶段的结果。

```
State 1..4: BeginPhase → Reset("a") → PhaseEndInInterval("a","completed")
State 5: <BeginPhase("a")>
  store[a] = [status|->"working", reason|->"none", delivery|->"none"]
  lReason  = [a |-> "completed", b |-> "none"]   ← 条目仍在
Error: Invariant LedgerEntryBelongsToTheInterval is violated.
```

这不是四条 claim 的失败，而是账本**「条目保留到下一次 reset」这一特性本身的另一面**：同一个性质让读成为非消费式（C4），也让条目能描述一个不再当前的阶段。`tm_await` 的通常情形（没人 working 时等待即返回）不会触发它；但 `waitInSlices` 的切片之间若有队友完成一个阶段又进入下一阶段，回执会这么报。建议在 receipt 里带上「该阶段结束的时刻是否早于该队友最近一次 `working`」，或让 `recordPhaseEndDuringWait` 在 `working` 时清掉该 name 的条目。**未在四条 claim 内，故单列。**

## 5. 诚实标注

- **模型不变式**：C1/C3/C4 在 `ledger`+`snapshot` 下成立，是规格写法 + 账本语义的直接结果，不是对实现运行时的保证。
- **被证明必要的设计选择**：C2 在 `state-diff` 下 REFUTED，是「必须用账本而非行比较」的形式化证据。
- **未覆盖**：账本与邮件的**一致性**（邮件投递失败但账本记 delivered）不在本模块，那属于 `TeammateLiveness.tla` 的 `TerminalReportDelivered`（故意 REFUTED）。
- **`PhaseEndOutsideInterval` 不动账本是建模要求**，代码里 `recordPhaseEndDuringWait` 无 `inWait` 守卫；如果将来有代码路径在没有等待时调用它，账本会收进区间外的条目，本模型不会报警。
- C5 是对**产品行为**的发现，不改代码也不主张它是回归；它只是账本特性的必然推论。

## 6. 复现

```
java -XX:+UseParallelGC -cp D:/dev/mycc/.mycc/temp/tla/tla2tools.jar tlc2.TLC -cleanup `
     -config D:/dev/mycc/adhoc/tm-liveness/wait-ledger.cfg `
     D:/dev/mycc/adhoc/tm-liveness/WaitLedger.tla
```

cfg 一览：`wait-ledger.cfg`（四断言同时）、`wait-c{1..5}-*.cfg`（每条 claim 单跑，避免互相遮蔽）。
