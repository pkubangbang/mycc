# rev-r6-ipc-lifecycle — IPC 生命周期维度（横向审计线，5x 轮）

对象：**新协议**（append-only 状态日志 + 父进程幂等重放）。断言写成**新协议的义务**，不是对旧代码的诊断。
规格：`adhoc/tm-liveness/IpcLifecycle.tla`（自建；`WalSync.tla` 未改动）。
TLC：`java -cp D:\dev\mycc\.mycc\temp\tla\tla2tools.jar tlc2.TLC -cleanup -workers 4 -config <cfg> IpcLifecycle.tla > <log>`。
常量：`Names={"a"}`、`MaxStep=7`；默认 `CHANNEL="wal", ATOMICITY="atomic", MARK="cleared-on-replay", EXIT_WRITES="none", WALKEY="name+inc", HANDLER="arrival", TORN="skip", READERS="single", DELIV_SOURCE="record"`。
默认基座（八条同时检查）：**4157 generated : 2156 distinct，无违例**。

## 为什么需要这个维度（一句话）

`WalSync.tla` 把记录抽象成**一个** token（`working|idle|done`），而产品里 `terminal_idle` 是**一条 IPC 同时承载**状态翻转与终局原因（`src/context/child/ipc-helpers.ts:186-199` → `src/context/parent/team.ts:448-476`），`status` 只承载状态（`team.ts:383-390`），旧 `terminal_reason` 只承载原因（`team.ts:412-446`）。一个 token 把三者压平后，**「父进程看到 idle 但手里没有结局」这一形状在模型里不存在**，于是关于它的所有断言恒真——正是本轮要审的缺陷类。所以本模块把事实拆成 `stat / ledg / deliv` 三份，并补上四条真实生命周期事件：`NotifyTerminal`（信号先于入账）、`ObserveDeath`（exit 直接写状态）、`DeliverOutOfOrder`（`void handleChildMessage`）、`KillMidAppend`（撕裂尾）、`ZombieReplay`（ESC 不取消，`core.ts:1205-1211`）、`Respawn`。

## 八条断言（四列 + 状态）

| # | 断言 | 一句中文（主语是代码对象） | 新协议落地位置 | 违反时 lead/用户看到什么 | 默认 | 反驳它的变体 | 生成:去重 | 状态 |
|---|---|---|---|---|---|---|---|---|
| I1 | `IdleNeverWithoutOutcome` | `terminal_idle` 到达后，父进程不得在 `waitPhaseEnds` 为空时把队友记为 idle | `src/context/parent/team.ts:448-476`（单条消息同时写 reason 与 status） | 回执写「- w: 无终局原因，按未完成处理（status=idle）」，而队友其实报了 completed | HOLDS | `cell-i1-refute`（`CHANNEL="ipc"` + `ATOMICITY="split"`） | 36 : 30 | 【已实现】 |
| I2 | `MarkIsGoneOnceReplayed` | 重放应用到日志尾部后，`terminalReportsInFlight` 必须已被清空 | 待建：`src/context/parent/team.ts`（apply 步骤清标记；现状只有 `:404` 的 `working` 分支清） | 每次 `tm_await` 的 mail 唤醒都多等 1 秒，且同名新队友继承旧标记 | HOLDS | `cell-i2-refute`（`MARK="cleared-on-working"`） | 152 : 132 | 【待建】 |
| I3 | `StatusOnlyFromTheLog` | `child.on('exit')` 不得写入日志里没有对应记录的状态 | 待建：`src/context/parent/team.ts:283-306`（exit 只能追加记录，不能直接 `statuses.set('shutdown')`） | WebUI 状态卡显示 `shutdown`，而 `tm_await` 回执显示该阶段 completed——同一队友两个结论 | HOLDS | `cell-i3-refute`（`EXIT_WRITES="direct"`） | 93 : 84 | 【待建】 |
| I4 | `RowBelongsToCurrentIncarnation` | 同名重生后 `waitPhaseEnds` 不得展示上一个化身的结局 | 待建：`src/context/shared/state-wal.ts:59`（文件名只有 `name`；需 `(name, incarnation)` 分段） | `tm_remove` 后 `tm_create` 同名，`tm_await` 立刻报「w: completed」——新队友一条活都没干 | HOLDS | `cell-i4-refute`（`WALKEY="name"`） | 508 : 368 | 【待建】 |
| I5 | `DeliveryIsTheWritersFact` | `terminalDelivery` 只能来自写者写下的记录，读方不得自行推断 | `src/context/child/ipc-helpers.ts:157-166`（`delivery` 随记录一起上送） | 回执写「report was DELIVERED」，而邮箱里根本没有那封 report | HOLDS（**构造性**） | `cell-i5-refute`（`CHANNEL="ipc"` + `DELIV_SOURCE="inferred"`） | 283 : 200 | 【已实现】 |
| I6 | `AppliedOrderIsEmitOrder` | 父进程的应用顺序必须等于日志的写入顺序，与消息到达顺序无关 | `src/context/parent/team.ts:280-282`（`void handleChildMessage` 是并发的；WAL 使顺序无关） | 队友先 completed 后 working 被反着应用，状态卡回退成 working | HOLDS | `cell-i6-refute`（`CHANNEL="ipc"` + `HANDLER="async"`） | 137 : 107 | 【已实现】 |
| I7 | `TornTailIsNeverAnOutcome` | 撕裂尾不是记录，读方不得把它当成终局结局 | `src/context/shared/state-wal.ts:88-96`（解析失败即跳过） | 队友写到一半被 kill，回执却报「completed」——用户以为活干完了 | HOLDS | `cell-i7-refute`（`TORN="trusted"`） | 214 : 181 | 【已实现】 |
| I8 | `DualReaderNeverRegresses` | 同一队友的可见结局不得回退到更早的前缀（ESC 遗留的第二个读者不得写游标） | 待建：`src/context/parent/core.ts:1205-1211`（`escAware` 不取消 operation，需要 reader generation） | 用户按 ESC 后再 `tm_await`，回执里的终局原因偶尔变成上一阶段的那条 | HOLDS | `cell-i8-refute`（`READERS="dual"`） | 116 : 102 | 【待建】 |

四列格式对应：第 3 列 = 「新协议落地位置」，第 4 列 = 「违反时 lead/用户看到什么」。

## 认识论自评（避免把重述当约束）

- **I3、I5 是构造性成立**：它们的后件能在动作定义里逐字找到（`WriteRec` 只写 `deliv`，`ReplayCore` 只写 `stat ∈ {working,idle}`）。它们的价值不是「被证明」，而是**把替代设计钉死**：`cell-i3-refute` / `cell-i5-refute` 证明「换成 exit 直写状态」「换成读方推断投递」就会违反。因此这两条应按**前提**记账，不计入结论数。
- **I1、I2、I4、I6、I7、I8 是真约束**：六条各有一个非默认配置使之为假，且每个配置都对应一个**真实可选的设计**（split 通道是旧实现、`MARK` 是现状代码、`name` 键是 `state-wal.ts:59` 的现状、async 是 `team.ts:280` 的现状、trusted 是 `mail.ts:288` 明确拒绝的做法、dual 是 `escAware` 的现状）。
- **I4 曾被我自己的模型漏洞掩盖**：`Respawn` 早期只重置 `len` 不重置 `wsent`，新化身沿用旧化身的写者序号，于是 `WALKEY="name"` 与 `"name+inc"` 给出完全相同的 2156 状态（假通过）。补 `wsent` 归零后两键才分化（440 vs 2156）。这条教训写在这里：**重生必须同时重置「读者游标 + 写者序号」，只重置一个会让化身边界不可观测。**

## 必须新增的维度清单（回答「模型里哪个变量承担 `terminal_idle`」）

`terminal_idle` 不能由单个变量承担，它至少需要三个并存变量 + 一个事件：

1. `stat`（状态翻转）与 `ledg`（终局原因）**必须分离**——否则 I1 不可表达。落地：`team.ts:448-476`。
2. `deliv`（投递事实）必须**写在写者侧、随记录传递**，不能由读者推断。落地：`ipc-helpers.ts:157-166`。
3. `inflight`（在途窗口）必须是**独立布尔**，不得由 `stat` 或 `ledg` 派生——第 5 轮曾用 `status === 'idle'` 代替它，实测恒假（窗口两侧都错）。
4. `NotifyTerminal`（信号事件）必须**先于** `Replay` 可发生，否则「先看到 mail、后到 IPC」的窗口在模型里不存在。
5. `ObserveDeath` 必须能写 `stat` 而不写 `log`——这是 I3 的全部内容；若模型规定「只有写者能改状态」，I3 恒真。
6. `KillMidAppend` 必须与 `EmitTerminal` 分开，且要求 `cursor < wsent`（父进程还没应用），否则「写完才死」会被误当成「死时正在写」。

## 复现

```
cd D:/dev/mycc/adhoc/tm-liveness
for i in 1..8: java -cp ...\tla2tools.jar tlc2.TLC -cleanup -workers 4 -config cell-i$i-default.cfg IpcLifecycle.tla
              java -cp ...\tla2tools.jar tlc2.TLC -cleanup -workers 4 -config cell-i$i-refute.cfg  IpcLifecycle.tla
```
默认八格全部 `No error has been found`（4157:2156）；八格反驳全部命中各自断言，状态数见上表。
