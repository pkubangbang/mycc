# TLA+ 复核：让证明反映 664b602 的代码

对象：`adhoc/tm-liveness/TeammateLiveness.tla` + 18 个 cfg，对 `fix/tm-liveness @ 664b602`。
TLC 2 (2026.12.16), Java 21；全部用**绝对路径**跑（classpath 与 cfg 都是），日志 0 timeout。

## 1. 旧 spec 与代码不符的五处（已修）

| # | 旧 spec 的做法 | 664b602 的事实 | 处理 |
|---|---|---|---|
| 1 | 单一 `notified` 布尔；五条终局边硬编码 `notified' = TRUE` | 记录拆成 `terminalReason` × `terminalDelivery` 两维（`src/types.ts:503`、`:515-519`） | 变量拆为 `outcome` / `delivery`，各自 `"none"` 表示“未记录” |
| 2 | `TerminalIsNotified`（`terminal => notified`）——**重言式**，任何变异都驳不倒 | 报告是一次 ACK 原子写 `sendTerminalIdle(reason, delivery)`（`child/ipc-helpers.ts:186`，`teammate-worker.ts:204-206`） | 换成 `TerminalOutcomeRecorded`，由 `IPC_MODE` 常量**可反驳** |
| 3 | `LeadTimesOut` 守卫 `tstate \in Terminal`，据此“证明” `LeadNotStarved` | 代码的阀是 `tstate \notin Terminal`（“while a teammate is still working”，`parent/team.ts:709-711`） | 守卫改为代码口径；`LeadNotStarved` 更名 `LeadNeverWakesEarly` 并**两侧皆 REFUTED** |
| 4 | 终局态是**吸收态**，模型只能描述单个 phase | 父进程在 `working` 时清空两字段并从 idle 恢复（`parent/team.ts:318-320`、`teammate-worker.ts:747-755`） | 新增 `PhaseResume` 边，`outcome'/delivery' = "none"` |
| 5 | `cell-OpenTodo-{B,U}` exit=75（`UNCHANGED` 漏 `notified`）、`cell-CapClosesTheTurn-{B,U}` exit=151（引用已删断言） | — | 前者随变量重构消失；后者连同 `cell-TerminalIsNotified-*` 移入 `retired/*.cfg.retired` |

另：全部 cfg 的 `MaxNudges` 从 2 改为 **3**，对齐代码 `MAX_BUDGET_NUDGES = 3`（`teammate-worker.ts:77`）。

## 2. 断言分类（报告的核心）

**A. 可翻转的对照（唯一真正的“设计证据”）**
- `DoneUnreachable == tstate \notin Terminal`：基线 HOLDS，修复侧 REFUTED（2 步 `FinishFirst`）。两侧同一个公式。

**B. 在修复侧可证、且能被驳倒的断言**
- `TerminalOutcomeRecorded == terminal => (outcome /= "none" /\ delivery /= "none")`
  - `IPC_MODE = "atomic"`：HOLDS（345/141）。
  - `IPC_MODE = "split"`（664b602 之前的两段式形状）：**REFUTED，2 步 `TerminalStatusOnly("completed")`**。
  - 这是全文件唯一一条“靠机制而非靠写法”成立的记录类断言。注意 `delivery = failed` **满足**它 —— “报告没到”是可行动的事实，“不知道有没有到”才是缺陷。
- `CapLeadsToTerminal`、`StuckReminded`：修复侧 HOLDS（345/141），基线侧前件不可达 ⇒ 空真。

**C. 两侧都 REFUTED、故意如此（“代码不保证”的正式记录，不是缺陷）**
- `TerminalReportDelivered == terminal => delivery = "delivered"`：修复侧 REFUTED，2 步 `FinishFirst`。`mailTo` 是同步 append，**可以抛**（`shared/mail.ts:130`），worker 记 `failed` 后照样进 idle。一个“证明送达”的 spec 会描述代码里不存在的机制。
- `LeadNeverWakesEarly == lastTimeout => tstate \in Terminal`：**两侧都 REFUTED，2 步 `LeadTimesOut`**（从 Init 出发，`awaiting=TRUE` 且 `tstate="work"`）。这就是事故的症状本身：lead 可以在队友还在干活时被自己的阀唤醒。

## 3. 实测矩阵

| cfg | exit | states/distinct | verdict |
|---|---|---|---|
| `TeammateLivenessBounded` | 12 | 2/2 | REFUTED `DoneUnreachable`（预期：证明修复侧会到终局） |
| `TeammateLivenessUnbounded` | 0 | 37/10 | HOLDS |
| `cell-DoneUnreachable-Bounded` | 12 | 2/2 | REFUTED，depth 2，`FinishFirst:219` |
| `cell-DoneUnreachable-Unbounded` | 0 | 37/10 | **HOLDS**（非空真：终局不可达） |
| `cell-OpenTodo-Bounded` | 12 | 20/12 | REFUTED，depth 7，起点 `OpenTodoNudge:314` |
| `cell-OpenTodo-Unbounded` | 0 | 9/4 | HOLDS（第二饥饿路径） |
| `cell-StuckReminded-Bounded` | 0 | 345/141 | HOLDS |
| `cell-StuckReminded-Unbounded` | 0 | 37/10 | HOLDS（基线无信息） |
| `cell-CapLeadsToTerminal-Bounded` | 0 | 345/141 | HOLDS |
| `cell-CapLeadsToTerminal-Unbounded` | 0 | 37/10 | HOLDS（空真：前件不可达） |
| `cell-LeadNeverWakesEarly-Bounded` | 12 | 6/6 | REFUTED `LeadTimesOut:407`（预期） |
| `cell-LeadNeverWakesEarly-Unbounded` | 12 | 5/4 | REFUTED `LeadTimesOut:407`（预期） |
| `cell-TerminalOutcomeRecorded-Bounded` | 0 | 345/141 | **HOLDS** |
| `cell-TerminalOutcomeRecorded-Unbounded` | 0 | 37/10 | HOLDS（空真：无终局） |
| `cell-TerminalOutcomeRecorded-OpenTodo-Bounded` | 0 | 48/24 | **HOLDS**（第二路径也覆盖） |
| `cell-TerminalOutcomeRecorded-IpcSplit-Bounded` | 12 | 6/6 | **REFUTED**（可反驳性证据） |
| `cell-TerminalReportDelivered-Bounded` | 12 | 3/3 | REFUTED（预期：代码不保证送达） |
| `cell-TerminalReportDelivered-Unbounded` | 0 | 37/10 | HOLDS（空真） |

覆盖（`cell-TerminalOutcomeRecorded-Bounded`，`-coverage 1`）：`FinishFirst 48:72`、`EmptyTurnGivesUp 12:18`、`FinishAtCap 4:6`、`PhaseResume 1:96`、`LeadReadsReport 32:32`、`LeadTimesOut 15:15`、`outcome` 取过 4 个值、`delivery` 取过 3 个值。三类终局（`completed` / `blocked` / `gave_up`）均可达：另用 `NoGaveUp == tstate /= "gave_up"` 探针实测 REFUTED（61/37），确认 `gave_up` 不是死代码。

## 3b. 修这一版时我自己引入并修掉的缺陷

`Terminalize` 的 `UNCHANGED` 初版包含 `emptyRetries`，与 `EmptyTurnGivesUp` 的 `emptyRetries' = 0` 冲突 ⇒ **`gave_up` 变成不可达**，而 `TerminalOutcomeRecorded` 依然 HOLDS（空真）。探针 `NoGaveUp` 一开始 HOLDS，就是这个缺陷的信号。已删掉那行 `emptyRetries' = 0`，探针随即 REFUTED。
→ 教训：`terminal => …` 这类断言在终局类不可达时**自动成立**，所以每个终局类都必须有自己的可达性探针。

## 4. 仍然只是“模型不变式”的部分（不给实现背书）

1. `LeadWait` 在 `Init` 设 `awaiting = LeadWaits = TRUE` 后永不被启用（`awaiting=TRUE` 时 `~awaiting` 假），所以 lead 侧的“等待”只有一条路径。这是**简化**，不是证明。
2. `CapLeadsToTerminal` 的 `ENABLED` 是存在量词：让 worker 停在 cap 的变异仍通过。全称那一半在 `StuckReminded`。
3. `FinishFirst` 无 `hasContent` 守卫 = **声明的过近似**。它只增加行为，所以只会让 REFUTED 更易、HOLDS 更难；`DoneUnreachable` 在修复侧的 REFUTED 因此对真实代码 a fortiori 成立。
4. IPC 的帧格式、ack 时序、`process.send` 失败、mailbox 文件解析都未建模。`IPC_MODE` 只建模“是否同一条消息”，不建模传输层。
5. `TerminalOutcomeRecorded` 证明的是**父进程记录**里两维齐全，不是“lead 读到了”。后者由 `TerminalReportDelivered`（故意 REFUTED）界定。
6. 探针 `NoGaveUp` / `NoBlocked` 之类是本地工作文件，不入库；`retired/` 下是已退役 cfg，不参与判决。

## 5. 复现

```
java -XX:+UseParallelGC -cp <abs>/tla2tools.jar tlc2.TLC -cleanup \
     -config <abs>/adhoc/tm-liveness/<cfg> <abs>/adhoc/tm-liveness/TeammateLiveness.tla
```

`retired/` 内文件后缀 `.retired`，TLC 不会匹配 `*.cfg`；不要把它们复制回来——它们引用的断言已不存在。
