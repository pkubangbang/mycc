# tm-wal-sync — 新协议正确性证明总表

**模型快照**：`adhoc/tm-liveness/WalSync.tla` · 19695 字节 · SHA256 前16位 `FDA24480C6254933` · mtime 2026-12-21 13:30:01
**基线**：`m01-WriteOnlyByLiveWriter-log-name+inc-recorded-log.cfg` → 37747 generated / 7740 distinct，19 层，`No error has been found`（在 19695 快照上复跑确认）
**参数（实测自该 cfg，非推测）**：`Names={a}`（**单名字**）· `MaxLen=2` · `MaxInc=2` · `MaxQ=1` · `MaxStep=5` · `SOURCE=log` · `KEY=name+inc` · `DEATH=recorded` · `VISIBLE=log`

> ⚠️ **R2 发现的口径错误**：此前表头写 `Names={a,b}`，但全部 `m01`–`m20`、`ws-*`、`wc-*` cfg 实际都是 `Names={a}`。`37747:7740` 是**单名字**读数。凡引用该基线的地方都应按 `{a}` 理解；要 `{a,b}` 需另建 cfg 并重跑（状态数会变）。

**方向**：断言写的是**新协议的义务**（WAL + 幂等重放），不用于论证旧代码违规。状态列只有 `【已实现】` / `【待建】` / `部分`。

**计数口径（可对账）**：本表计入 **51 条**（WalSync 11 条 + C1–C5 40 条）；另 2 条恒真单列（W7/W8，不计入）；未取读数的条目见 §5，**不计入**任何计数。

---

## 0. 读法（三条铁律 + 三条坑位）

1. **后件能在动作定义里逐字找到 ⇒ 不合格。** 证据与结论必须分处两个动作，中间允许 `TearTail` / `LoseWire` / `CloseInterval` 抢先。
2. **HOLDS 不等于被证明。** 恒真式在任何配置下都 HOLDS；TLC 只在被驳时提前停，所以**状态数只是 (Spec, 常量) 的函数**，不可用来区分「有内容」与「恒真」。判断是否有内容只能看**反驳配置**那一栏是否非空。
3. **读数必须可归因到快照哈希 + cfg 全名。** 归不到的一律标 `作废（旧快照）`，不保留原数字。

**坑位（本轮实际踩过的）**
- **状态池未隔离**：并发或残留 `states\` 会让 TLC 报 `Error: when reading pool file N (StatePoolReader.run)` 并留下 0 字节日志。所有冷跑统一 `-cleanup -metadir <独立目录>`，例：`-cleanup -metadir D:\dev\mycc\.mycc\temp\audit\<组>\<cfg名>`。
- **`MaxStep` 必须 ≥5**：小于 5 时 `Respawn` + 重放路径走不到，W3/W4 会假 HOLDS。
- **变体副本的 `MODULE` 名必须与文件名一致**，例 `WalSyncA.tla` 首行必须是 `MODULE WalSyncA`，否则 TLC 拒绝。

---

## 1. WalSync 本模型断言（11 条计入 + 2 条恒真）

| 断言 | 一句中文 | 反驳配置（被驳读数） | 强制配置（非空真证据） | 状态 |
|---|---|---|---|---|
| W0 `WriteOnlyByLiveWriter` | 记录只能由写时活着的写者产生 | `m02-WriteOnlyByLiveWriter-wire-name-silent-wire.cfg` **作废（旧快照）** | `m01-WriteOnlyByLiveWriter-log-name+inc-recorded-log.cfg` HOLDS 37747:7740 | 结论 |
| W1 `LedgerFromLog` | 账本条目必须带它被应用时的化身戳 | `m03-LedgerFromLog-log-name+inc-recorded-log.cfg` **作废（旧快照）** | 未证（无反驳路径以外的强制证据） | **待修**（见 §6.1） |
| W2 `CursorWithinReadable` | 读/应用都不越过可解析前缀 | `m05-CursorWithinReadable-log-name+inc-recorded-log.cfg` **作废（旧快照）** | `m01` HOLDS 37747:7740 | 结论（弱） |
| W3 `RespawnGetsOwnCursor` | 新生化身不继承死亡写者的结局 | `m07-RespawnGetsOwnCursor-log-name+inc-recorded-log.cfg` / `m08-RespawnGetsOwnCursor-log-name-recorded-log.cfg` **作废（旧快照）** | `base` HOLDS | 结论 |
| W4 `DeathIsInTheLog` | 死亡必须在日志里留一条记录 | `m10-DeathIsInTheLog-log-name+inc-silent-log.cfg` **作废（旧快照）** | `base` HOLDS | 结论 |
| W5 `ReceiptSound` | 回执说 ended 必须有 done 记录撑着 | **未证（无反驳路径：动作集缺 RollbackLog）** | `base` HOLDS | 结论（弱） |
| W6 `NoSilentDrop` | 区间内的结束不得被静默丢弃 | `m13-NoSilentDrop-log-name+inc-recorded-log.cfg` **作废（旧快照）** | 未证（读数系 `AssertAll` 动作粒度伪影，见 §6.2） | **待拆** |
| W7 `SyncQLossIsLatencyOnly` | 队列条目总在权威日志同位置有对应记录 | **恒真**（`FeedQ` 构造性质） | — | 不计入 |
| W8 `RowBelongsToIncarnation` | 行属于写下它的那一代 | **恒真**（`<=` 而非 `=`） | — | 不计入 |
| W9 `UnsafeIsFault` | 有故障必须报 unobserved | `m19-UnsafeIsFault-log-name+inc-recorded-log.cfg` **作废（旧快照）** | 未证（同 §6.2） | **待拆** |
| W11 `UnsafeIsFaultConverse` | 无故障时「什么都没发生」才合法 | **未测（全仓 0 个 cfg 引用）** → §5.1 | — | 结论（未证） |
| W12 `AppendOnlyPositions` | 写位置单调，已占用槽永不回填 | **未测（全仓 0 个 cfg 引用）** → §5.1 | — | 结论（未证） |
| `Fault(n)` | （谓词）区间内有已持久但未观测的结束 | 定义，非断言（`WalSync.tla:118`） | — | 定义 |

> **本节所有 `作废（旧快照）` 行**：读数产自 18255 字节快照（13:26:49），与当前 19695 快照不可混用。重跑命令见 §7。

---

## 2. 五组扩展断言（40 条）

各组读数产自**本组自己的快照**，与 WalSync 19695 不是同一份文件——组内 `MODULE` 独立（`C1.tla` / `C2Reader.tla` / `C3receipt.tla` / `C4concurrency.tla` / `C5.tla`）。凡未在冻结快照上重跑的，一律标 `作废（旧快照）`。

### C1 写入端与持久化（8 条 · cf-tracer · `C1.tla` · 默认 25123:9072 全 HOLDS）
| 断言 | 一句中文 | 反驳配置（读数） | 状态 |
|---|---|---|---|
| P1 `WriteOnlyWhenLive` | 终局记录须在写者存活期落盘 | 单维翻转 cell（72 格矩阵） | 待建 |
| P2 `NoSlotOnFailure` | 追加失败不占槽位与序号 | 同上 | 已实现 |
| P3 `CursorNotPastLen` | 游标不得越过日志长度 | 同上 | 待建 |
| P4 `SeqStrictlyIncreasing` | 同名日志序号严格递增 | 同上 | 部分 |
| P5 `BeliefWithinLog` | 写者信念 ⊆ 日志事实 | 同上 | 待建 |
| P6 `TransitionLeavesRecord` | 状态转换须留独立记录 | 同上 | 待建 |
| P7 `FailureKeepsPrefix` | 失败不破坏已落盘前缀 | 同上 | 已实现 |
| P8 `NoRecordAfterHole` | 撕裂尾之后无可读记录 | 同上 | 待建 |

> **编号变更**：C1 组原用 W10–W17，与 §1 的 W11/W12 冲突（R1 doc-contract F1）。自此统一改为 P1–P8。

### C2 读者端与游标重放（8 条 · scenario-op · `C2Reader.tla`）
反驳侧 8/8 已实测；**基线 HOLDS 未取证**（原因见 §5.3）。

| 断言 | 一句中文 | 反驳配置（读数） | 强制配置 | 状态 |
|---|---|---|---|---|
| R1 `AuthorityIsSingleSource` | 父进程的认识必须能在只追加日志里找到 | 77:62 | 未证（§5.3） | 待建 |
| R2 `CursorImpliesApplied` | 读位置前推必须意味着记录已应用 | 22:20 | 未证（§5.3） | 待建 |
| R3 `LedgerAgreesWithCursor` | 结论必须等于位置所指的那条记录 | 1329:682 | 未证（§5.3） | 待建 |
| R4 `IntervalGapIsAFault` | 区间内结束必须报 ended 或 unobserved | 206:150 | 未证（§5.3） | 部分 |
| R5 `EndedIsAppliedInsideInterval` | 说 ended 须同时已应用且在区间内 | 1292:489 | 未证（§5.3） | 部分 |
| R6 `BeliefBelongsToCurrentIncarnation` | 重生后只能凭自己首位之后的 done 说完结 | 836:389 | 未证（§5.3） | 部分 |
| R7 `DeathLeavesRecord` | 死亡必须留下可读记录 | 5:5 | 未证（§5.3） | 待建 |
| R8 `ReplayClosesTheGap` | 落后时必须有不靠唤醒的推进手段 | 23:21 | 未证（§5.3） | 待建 |

### C3 回执语义与等待区间（8 条 · doc-contract · `C3receipt.tla`）
证据列已在 **19695 快照**上重测（A 变体 = `SOURCE=log / KEY=name+inc / DEATH=recorded / VISIBLE=log`，cfg 名 `f-A-S<n>.cfg`）。

| 断言 | 一句中文 | 反驳配置（被驳读数） | 强制配置 | 状态 |
|---|---|---|---|---|
| S1 `OnlyThisInterval` | 回执只答本区间内的结束 | `f-A-S1.cfg` **VIOLATED 82627:23731** | 未证（无 HOLDS 侧读数） | 部分 |
| S2 `EndNotSilenced` | 区间内记录到的结束必须出现在回执 | `f-A-S2.cfg` **VIOLATED 30976:9948** | 未证 | 部分 |
| S3 `NothingTrueForLog` | 「无结束」须对日志为真，非仅对内存 Map | `f-A-S3.cfg` **VIOLATED 1387:635** | 未证 | 待建 |
| S4 `OutcomeOfCurrentIncarnation` | 报告结束必须属当前化身 | `f-A-S4.cfg` **作废（18255 快照，230651:59944）** | 未证 | 待建 |
| S5 `MaterialisedBeforeReturn` | 回执必须在返回前物化 | `f-A-S5.cfg` **作废（18255 快照，1389:635）** | 未证 | 部分 |
| S6 `IntervalNotOutliveWriter` | 区间不得比写者活得久 | `f-A-S6.cfg` **VIOLATED 82:66** | 未证 | 待建 |
| S7 `TornTailIsNotRecord` | 撕裂尾不是记录 | **未取得**（§5.2） | — | 待建 |
| S8 `NoReadPastParsable` | 读位置不得越过可解析前缀 | **未取得**（§5.2） | — | 待建 |

### C4 并发、化身边界与双写者（8 条 · rev-r5-concurrency · `C4concurrency.tla` · 默认 149439:35952 全 HOLDS）
| 断言 | 一句中文 | 反驳配置（读数） | 状态 |
|---|---|---|---|
| K1 `IdentityMonotone` | 记录所属化身号不随位置下降 | 931:514 | 待建 |
| K2 `CursorBounded` | 重放游标不得越过日志末尾 | 536:296 | 待建 |
| K3 `EmptyLogIsOrigin` | 日志为空时游标必须回到原点 | 536:296 | 部分 |
| K4 `LedgerHasReadSupport` | 账本里的结局必须有一次读把它读上来 | 52:44 | 待建 |
| K5 `ReceiptMaterialised` | 返回的回执不得是 pending | 10:8 | 已实现 |
| K6 `ReadableIsRealRecord` | 可读区间内每个位置都是真记录 | 53:37 | 部分 |
| K7 `OutcomeOfCurrentIncarnation` | 结局必须由当前化身的记录产生 | 982:535 | 待建 |
| K8 `RecordCarriesIdentity` | 每条可读记录都带写者身份 | 7:7 | 待建 |

### C5 跨通道一致性与权威判定（8 条 · notify-semantics · `C5.tla` · 56 个 cfg）
| 断言 | 一句中文 | 反驳配置（读数） | 强制配置 | 状态 |
|---|---|---|---|---|
| N1 `AuthorityIsUnique` | 状态在只追加日志里只有一份真相 | 61:45 | 未证 | 待建 |
| N2 `WakeDoesNotConsumeAuthority` | 唤醒不消费权威 | 957:474 | 未证 | 待建 |
| N3 `ReceiptSameChannelAsAuthority` | 回执与父进程读同一通道 | 4:4 | 未证 | 待建 |
| N4 `DeathIsDecidable` | 死亡可判定 | 5:5 | 未证 | 待建 |
| N5 `EndInIntervalNotNothing` | 区间内结束不得报「什么都没发生」 | **base 即 REFUTED 1423:684** | 未证 | 待建 |
| N6 `IncarnationBoundary` | 化身边界 | **未证（7 配置全 HOLDS，旋钮无效）** | 7 配置全 HOLDS | 待建 |
| N7 `ConvergenceWithoutHole` | 无洞收敛 | **未证（旋钮无效）** | 同上 | 待建 |
| N8 `EndedHasGround` | ended 有据 | **未证（旋钮无效）** | 同上 | 待建 |

---

## 3. 横向审计（4 条线，非断言，不计入 51）

- **test-mutant**：删动作 → 断言翻转矩阵。结论：删 `ApplyNext` 后 W1 仍 HOLDS（前件恒假）；删 `TearTail` / `Write` / 去掉 `CanAppend` 的 alive 守卫，9 条断言**无一翻转** ⇒ 当时死亡留痕与「只有活着的写者能写」零断言承载。质量闸：新增断言必须让矩阵中至少一个「无翻转」格变翻转。
- **claims-epistemics**：认识论身份审计。旧 10 条里只有 2 条真结论（恒真 4、表述错误 2、模型伪影 2）。**R1 新增判决：状态数逐位相同不能证明恒真**（TLC 被驳即停），已据此改本表证据列。
- **readability-auditor**：32 条四列对照表 + 术语纪律。关键一条：`logK/logI/len` 在代码里没有对应物；现存唯一持久通道是邮箱文件（`shared/mail.ts:130`），终局原因走内存（`ipc-helpers.ts:186` → `team.ts:448` → `memory-store.ts:150`）⇒ 每条断言必须标状态，否则会被读成「代码已如此」。
- **rev-r6-ipc-lifecycle**：`terminal_idle` 不能由单个变量承担，须拆成 `stat` / `ledg` / `deliv` + `inflight` + `NotifyTerminal`。8 条断言 I1–I8 默认 4157:2156 全 HOLDS —— **未取反驳读数，见 §5.4**。

---

## 4. 新协议的五个核心义务与承载状态

| 义务 | 说明 | 承载状态 |
|---|---|---|
| N1 权威唯一 | 状态只在 append-only 日志里有一份真相，唤醒/队列可丢 | 待建（无日志文件） |
| N2 区间精确 | 回执只覆盖本次等待期间，不漏（unobserved）也不错报（ended） | 部分（三档措辞已有，接受条件只有两档） |
| N3 化身边界 | 重生 = 新写者 + 新游标 + **清空已应用结论** | 部分（缺化身编号字段） |
| N4 死亡可判 | 死亡必须留下记录（弱形式：撕裂尾不是记录） | 待建（`child.on('exit')` 只改内存 status） |
| N5 收敛 | 丢唤醒只影响延迟，丢记录必须由重放补回 | 待建（无周期重放，无「已应用位置」） |

---

## 5. 未取读数（**不计入任何计数**）

### 5.1 W11 / W12：全仓 0 个 cfg 引用
`rg -c "UnsafeIsFaultConverse|AppendOnlyPositions" --glob "*.cfg"` → **0**。「待测」不得与已证条目并列。

### 5.2 C3 的 S7 / S8
两次失败均为 `StatePoolReader` + 0 字节日志（状态池未隔离），改用独立 `-metadir` 后可复跑；尚未取得读数。

### 5.3 C2 六条基线 HOLDS
两次尝试失败，原因已定位为**状态池未隔离**（同 §5.2），非配置错误。补法（下一轮）：`-cleanup -metadir` 隔离；另需给 `SendWire` 加 `w = logK[n][len[n]]` 约束以把状态空间降一个数量级。

### 5.4 I1–I8（rev-r6-ipc-lifecycle 侧线）
默认 4157:2156 全 HOLDS，无反驳配置。算侧线，不算 51 条。

---

## 6. 未解决项（如实登记，不计入通过）

1. **W1 在权威源下被驳（作废读数，待重跑）**：`Respawn`（`WalSync.tla:196-208`）只清 `ledgerI` 而保留 `ledger`，产生「有账本条目但无戳」。**R1 新增第二条成因**：`WalSync.tla:374-375` 的 `ledger[n]="nothing" \/ ledgerI[n]>0` 使 `nothing` 格短路，绝大多数状态无条件通过。修法是两者一起清/一起留，并写成合取式 `ledger ≠ nothing ⇒ ledgerI > 0`。**未修**。
2. **W6/W9 读数系动作粒度伪影**：`AssertAll` 单步既取证据又写结论，反例在动作集里没有合格路径。必须拆成 `CloseInterval` + `MaterialiseReceipt`，并逐队友 `Resolve(n)` 消解。**未拆**。
3. **C3 的 S4/S5 待在新哈希上重跑**（本节读数仍为 18255）。
4. **C2 的 R1–R8 基线 HOLDS 未取证**（见 §5.3）。
5. **N5 在理想配置即被驳（1423:684）**：设计义务，不是缺陷。
6. **W7/W8 恒真**：不计入配额。
7. **C5 的 HINT 是死旋钮**：`DrainQ` 只吃 `FeedQ` 数据，而 `FeedQ` 仅在 `SOURCE="wire"` 入队 ⇒「提示可推进游标」与 `SOURCE` 不可分离，需拆开建模。

---

## 6.5 R3 修复验证（`WalSyncR.tla`，冻结模型未动）

`WalSyncR.tla` = 20001 字节，SHA256 前16位 `C0A9A884D19E34F1`。它是**修复模型**，与冻结的 `WalSync.tla`（`FDA24480C6254933`）并存；第 1 节的读数全部仍归因于冻结快照，本节读数全部归因于 `WalSyncR.tla`。

配置：`Names={a} · MaxLen=3 · MaxInc=2 · MaxQ=2 · MaxStep=6 · SOURCE=log · KEY=name+inc · DEATH=recorded · VISIBLE=log`（`MaxLen≥3` 是必须的，`MaxLen=2` 结构上装不下「一个洞 + 之后两次写」）。

| 断言 | 修复前 | 修复后 |
|---|---|---|
| `FreshIncarnationHasNoInheritedOutcome` | **VIOLATED 5764:2124**（七步 `Write→DieRecorded→Respawn→Write→ReadNext→ApplyNext`） | **HOLDS 592424:95900** |
| `EndedByCurrentIncarnation` | VIOLATED（rev-r5 14330:3288；rev-r6 135550116:30375835） | **HOLDS 592424:95900** |
| `DeathDuringWaitIsNotNothing` | VIOLATED（rev-r6 195524:71106） | **HOLDS 592424:95900** |
| `LedgerCarriesAStamp`（改写版） | 旧形式被 `nothing` 短路 | **HOLDS 592424:95900** |

**四处真修**（每处都对应一条实测反例）：
1. `Respawn` 同时清 wire 投影（`wire'="idle"`、`wDone'=FALSE`）、`ledger'="nothing"`、`closed'="nothing"`、`asserted'="pending"` —— 一条「重生必须让所有未固化的东西失效」。
2. `DieRecorded` / `DieSilent` 补 `inInterval' = (ret = FALSE)` —— 死亡是区间结束，不是沉默。
3. `ApplyNext` 的账本戳改记**账本归属的化身**（`inc[n]`），而非源记录的化身（`logI[n][i]`）。这两个是不同的量，混用会让新化身「合法地」认领旧化身的结论。
4. 断言 `FreshIncarnationHasNoInheritedOutcome` 由 `ledgerI >= firstIdx` 改为 `ledgerI = inc[n]` —— 原式拿**世代号**跟**日志位置**比大小，是类别错误（tla-formalist、test-mutant 各自独立指出）。

**两条读数纪律（本轮实测所得）**：
- **TLC 会从 `-metadir` 里恢复旧反例**。同一份修好的模型在复用旧元目录时连续三次报同一读数 5764:2124；换随机元目录名后立刻是 592424:95900。所有验证必须用不重复的元目录名。
- **同一配置下多条断言全部 HOLDS 且状态数逐位相同，不构成非空真证据**（第 0 节铁律的推论）。上表每行都配了「修复前被驳」的对照，才是有效证据。

**仍未闭合**：`CLOSE="liar"`（允许回执说谎）四版配置全部报「无错误」——「回执说谎会被驳」这条**没有非空真证据**，登记为未证。原因已定位到动作顺序而非断言本身：`MaterialiseReceipt` 要求「全员先关区间」，而撒谎模式下关区间不留下可辨别痕迹，撒谎路径被自己的前置堵死。`Probe.tla`（`EXTENDS WalSync` 的独立探针）尚未跑通。

---

## 7. 重跑一组读数（含快照守卫）

```
cd D:\dev\mycc\adhoc\tm-liveness
# 0) 先确认快照没变（变了则全表读数作废）
(Get-FileHash WalSync.tla -Algorithm SHA256).Hash.Substring(0,16)   # 期望 FDA24480C6254933
# 1) 权威源基线
java -cp D:\dev\mycc\.mycc\temp\tla\tla2tools.jar tlc2.TLC -cleanup -metadir D:\dev\mycc\.mycc\temp\audit\m01 -config m01-WriteOnlyByLiveWriter-log-name+inc-recorded-log.cfg WalSync.tla > rv-m01.log
# 2) 任一反驳配置（示例：W4 silent）
java -cp D:\dev\mycc\.mycc\temp\tla\tla2tools.jar tlc2.TLC -cleanup -metadir D:\dev\mycc\.mycc\temp\audit\w4 -config m10-DeathIsInTheLog-log-name+inc-silent-log.cfg WalSync.tla > w4-silent.log
```

**禁止 `2>&1`**；结果只读日志文件。
