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
| P8 `NoRecordAfterHole` | 撕裂尾之后无可读记录 | `adhoc/tm-liveness/p8-keep.cfg`（`ADMIT="keep"`）**VIOLATED 48:34**，反例 `rring=<<4,2,3>>`，7 步 | `p8-min.cfg`（`ADMIT="min"`）HOLDS 1166602:226219 | **结论（RingSync 模型）** |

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

---

## 8. RingSync（IPC + 有界环作为同步原语）— 本轮读数

**模型**：`adhoc/tm-liveness/RingSync.tla`（`EXTENDS Naturals, Sequences, FiniteSets`）
**代码对应物**：`src/context/shared/state-wal.ts` 的 `RingStateLog`（内存环，零 fs）
**cfg**：`p8-min.cfg`（`ADMIT="min"`）· `p8-keep.cfg`（`ADMIT="keep"`）；两者 `Names={a} · CAP=3 · MaxSeq=4 · MaxStep=6 · DRAIN="poll" · REUSE="fresh"`

### 8.1 契约与「接纳规则」的判据

读者只承认**自己不持有的最小 seq**（`NextPending`/`MinPending`/`Admitted`），因此读者环永远是一段与写者序列相接的连续段；`ADMIT="keep"` 是**被驳的候选实现**：它在写者环底已越过读者时，仍把最新一条投递进来的记录存下——环里出现「有后继无前驱」的洞。

### 8.2 P8 `NoRecordAfterHole` —— 首次取得非空真读数

| 配置 | 读数 | 判词 |
|---|---|---|
| `p8-keep.cfg`（`ADMIT="keep"`） | **VIOLATED 48 generated / 34 distinct**，7 步，反例 `rring = <<4,2,3>>` | 反驳成立：越洞存后继 |
| `p8-min.cfg`（`ADMIT="min"`，已实现） | **HOLDS 1166602 generated / 226219 distinct**，0 待办 | 成立 |

**这条对照是本轮唯一有区分力的 P8 证据**。此前十几轮「两边都 HOLDS」的记录（最大跑到 2,709,745:547,806）都是**恒真**：读者 offer 由写者连续环派生，模型里不存在「后继先于前驱到达」的可达状态，`holeStored` 永不置真。第 0 节铁律 2 在此再次生效。

### 8.3 代码侧对应（每一对都已跑绿）

`src/tests/context/state-wal.test.ts`（24 例）与 `src/tests/context/state-sync.test.ts`（9 例）编码的就是上面这套规则：

| 模型义务 | 代码断言 |
|---|---|
| 只接纳 `lastSeq+1`，高于它的**不存** | `a seq above the position is refused, so the prefix a reader holds has no hole` |
| 重复到达不再应用 | `a duplicate of an admitted record is refused and does not double-apply` |
| 一批之内按 seq 排序后接纳 | `the parent orders a batch by seq, not by arrival` |
| 丢通知只丢延迟，replay 补齐 | `a batch that never arrived is recovered by replaying the child ring` |
| 有界：只保留 CAP 条，游标跌破环底必须上报 | `a cursor below the floor is TOLD history is lost, not handed a short list` |
| 同名新生化身从空环开始 | `a reused name does not inherit the previous incarnation outcome` |

### 8.4 仍未闭合（如实登记）

1. **S10 `ConvergesUnderPoll` / S11 `ReceiptWithinAdmitted` / R4 `IntervalGapIsAFault`** 仍无本轮读数，状态保持原表（未证/部分）。
2. 全部读数都是 `Names={a} · CAP=3 · MaxSeq=4` 的**有界检查**，不是对任意 seq / 任意名字数的证明；`MaxSeq` 是使状态空间有限的必要上界（无它 TLC 永不终止）。
3. `RingSync.tla` 的动作完备性本轮修过一轮：`Write` / `Poll` / `Respawn` / `StartInterval` / `AssertAll` / `ReturnWait` / `Tick` 原先漏给 `assertedLog`、`ledgerI`（以及后来的 `holeStored`）赋值，导致 TLC 曾只生成 1 个 distinct state——**任何产自那几轮的读数都作废**。

**重跑**：
```
cd D:\dev\mycc\adhoc\tm-liveness
java -Xmx1024m -XX:+UseParallelGC -cp D:\dev\mycc\.mycc\temp\tla\tla2tools.jar tlc2.TLC -cleanup -metadir .mycc-tmp/p8-min-<rand> -config p8-min.cfg RingSync.tla > p8-min.log
java -Xmx1024m -XX:+UseParallelGC -cp D:\dev\mycc\.mycc\temp\tla\tla2tools.jar tlc2.TLC -cleanup -metadir .mycc-tmp/p8-keep-<rand> -config p8-keep.cfg RingSync.tla > p8-keep.log
```

`-metadir` 必须每轮换名：TLC 会从复用的元目录里恢复旧反例，读数会假性复现。

---

### 8.5 本轮 D1/D3/D5 修复与活性范围登记（2026-12-21，与 peer da6074f1 协作）

**模型快照变更**：`RingSync.tla` 22,407 → 25,572 bytes。本轮在**原地**修改（非另建 copy），因 p8 全部 cfg 指向 `RingSync.tla`；基线读数完整保留作对照。按第 0 节铁律 3，本节读数归因于 25,572 快照，§8.2 旧读数归因于 22,407 快照，两者不可混用。冻结的 `WalSync.tla` 仍 19,695 bytes / `FDA24480C6254933`，本轮未触碰。

**三处实测修复**（每条均配「修复前 vs 修复后」对照，fresh `-metadir -cleanup`）：

| 缺陷 | 修法 | 修复前 | 修复后 |
|---|---|---|---|
| D1 `holeStored` latch 冻结 | `CASE StoresAHole(...)->TRUE [] OTHER->holeStored` 无条件赋值；从 `Poll` UNCHANGED 移除 `holeStored`；补 `ledgerI'` 真实赋值 | latch 冻结在 FALSE（装饰变量）；`AssertAll` 的 `ended` 分支不可达 | p8-min **HOLDS 714,420 distinct / 3,808,890 gen**（3.1× 膨胀 = latch 可变之证） |
| D3 `LossIsRecorded` off-by-one | 保留 S8（`assertedLog = wseq-1`，无写竞争精确形）+ 新增 S8' `LossIsRecordedAtBuild`（快照形） | 位置与 next-seq 混比，恒假 | ls-min **HOLDS 108,164 distinct / 525,740 gen** |
| D5/W1 `Respawn` 清 `ledgerI` 留 `ledger` | 两者一起清/留，不变式改合取 `ledger#"nothing" => ledgerI>0` | 析取在 nothing 格短路，大量空真 | 见 `WalSyncR.tla` §6.5 |

> **D1 评审前提更正**：`UNCHANGED` 与赋值并存 TLC **不报错**（`Tiny3.tla` 最小实验证明）；真病灶是 `StoresAHole` 为假时 `\/` 短路致 `holeStored'` 无绑定。**P8 从不依赖 `holeStored`**，故 `p8-keep` 在 22,407 基线即 **VIOLATED 34 distinct / depth 4**，与 latch 无关——其违例路径是 `ADMIT="keep"` 下 `Polled` 只交 `<<2>>`、`Stored` 用 `MaxWrittenButUnheld` 把 seq 2 存到 seq 1 之前（`Next line 335 = Poll`）。

**活性义务出范围（登记）**：`ReturnWait` 的 guard `cur[n]=Last(wring[n])` 对写者 **live 位置**取值，写竞争下可永不满足——这是 convergence-style 等待的**活性**义务，本模型只证 safety（C4 前缀语义），不证「等待必然返回」。**guard 保持原样不改**（改它会动 P8 证据链）；C4 的回执语义已由 `LossIsRecordedAtBuild` 固定为「对已接纳前缀的陈述」。「返回必然触发」须由另加 `WF_vars` 公平性的 spec 承担，本模型**刻意不加**。详见 `RingSync.tla` 头注释 SCOPE: SAFETY ONLY 段。

**探针文件（保留为有效证据）**：`Tiny3.tla/.cfg`（UNCHANGED 语义实验）、`ls-min.cfg`（`LedgerIsStamped`+`LossIsRecordedAtBuild`，REUSE="inherit"）。

**仍未闭合（本轮不动，各为独立一轮）**：
- **D2 已定夺**：选 (b) 保持不变量 + 按建单时刻采样，**不加 WF**（C4 明文回执只对前缀负责，改 `<>liveness` 会弱化契约）。
- **D5/W6/W9**：`AssertAll` 拆 `CloseInterval + MaterialiseReceipt` —— 会重排被 S6/S7/S8'/S9 引用的语义，独立一轮，拆完逐条复跑这四条。
- **D4**：hint 独立变量单开 cfg，不并入 P8（避免再放大 71 万 distinct）。
- **C2 R1–R8 基线 HOLDS**：最后做，需 `SendWire` 约束 `w=logK[n][len[n]]` 降状态空间一个数量级。

---

### 8.6 (a)–(d) 收口轮全矩阵（2026-12-21，peer da6074f1 实测，我复核）

本轮把 §8.5 遗留的四项全部落地并实测，复核无误。

**(a) ReturnWait 活性登记** —— `RingSync.tla` 头部 SCOPE: SAFETY ONLY 段已就位（line 34-44），guard 未改。

**(b) AssertAll 拆成 CloseInterval + MaterialiseReceipt** —— `CloseInterval`(335) 只取证据（采样 assertedSeq=cur、assertedLog=Last(wring)，asserted 仍 pending，中间态真实存在）；`MaterialiseReceipt`(342) 只从快照写结论，**绝不读活跃 wring/wseq**。拆分暴露并修掉三处真实缺陷：
1. `NothingIsHonest` 违例 → `ReturnWait` 增 honesty 闸门 `asserted[n]="nothing" => ~inInterval[n]`(367)，S7 从事后检查变为返回前闸门。
2. `Respawn` 让新化身继承 `asserted="ended"`（S6 违例）→ `Respawn` 同步清 asserted→pending、assertedSeq/assertedLog→0(312)。
3. S8/S6/S11 口径统一为「按建单快照判定」，不再拿快照与活跃 wseq/cur 比较。

**(c) D4 hint 独立通道** —— `C5.tla`（14,963 bytes，git HEAD 恢复后重落地）hint 是独立变量，`RaiseHint`(89)/`LoseHint`(95)/`ConsumeHint`(101) 三动作，`Next` 里门控于 `HINT="hintonly"`(267-268)，与 SOURCE 无关。`ConsumeHint` 只推进 `seen` 绝不动 `cur`，`ApplyNext` 仍是 hintonly 下唯一游标推进者。旋钮不再 dead 的**证据**：两条配置状态空间差 33 倍（8.7M vs 259k），旧模型下两者行为完全相同。

**(d) C2 R1–R8 基线逐条**（fresh metadir）—— R1/R6 HOLDS；R2/R3/R4/R5 VIOLATED；**R8 VIOLATED**（State3 `Respawn(a)` 后 cur=1 而 ledger 仍 "nothing"，根因是冻结 `WalSync.tla` 的 `Respawn`(205) 只重置 cur/inc/ledgerI、不重置 ledger）。这些读数是修复前的历史证据；其中 R3/R4/R5 在实际默认 log/log 配置下也被反驳，应归为真实缺陷，最终 WalSyncR 修复见 §9.3。

**全矩阵汇总（peer 报告读数；下节另列我方独立复现，二者不得混写）**：

| 配置 | 结果 |
|---|---|
| p8-min (ADMIT=min) | HOLDS 714,420 distinct / 3,808,890 gen |
| p8-keep (ADMIT=keep) | **VIOLATED** 34 distinct / depth 4（基线即如此，与 latch 无关） |
| receipt-min（S6/S7/S8/S8'/S11） | HOLDS 331,398 distinct / 1,632,004 gen |
| ls-min（S12 LedgerIsStamped + S8'） | HOLDS 101,052 distinct / 453,312 gen |
| c5-hint-hintonly | HOLDS 8,700,624 distinct / 64,358,307 gen |
| c5-hint-cursor | HOLDS 259,164 distinct / 1,587,479 gen |
| C2 R1/R6 | HOLDS |
| C2/WalSyncR R2/R3/R4/R5 | 修复前 VIOLATED；真实缺陷，最终修复与回归见 §9.3 |
| C2 R8 | **VIOLATED**（新发现，Respawn 不清 ledger） |

**三个遗留项的裁决（我已回 peer）**：
1. **R8 修法** —— 另建/续用 `WalSyncR.tla` 只修 `Respawn`（补 `ledger'[n]="nothing"`），**不动冻结 WalSync.tla**（动它作废 §1 全表读数）。修完在 R 系重跑 R8 期望 HOLDS + R1-R6 回归。
2. **C5 N7 注释 vs 实测** —— 改注释不硬造反例。N7(328-329) 机制真实存在（`DrainQ`(195-202) 在 cursor 下写 cur' 到 ev[2]，可推过未写槽），但本轮有界参数下 FeedQ 入队的 ev[2] 恰好都已写实故 HOLDS——**有界覆盖局限，非机制不存在**。注释保留机制描述 + 追加「本轮 cursor 有界读数 HOLDS 259,164 distinct 未复现，要非空真证据需更大 MaxLen 或专项反例 cfg」。
3. **PowerShell 批量正则改 .tla 吞续行** —— 已入 pitfall wiki（hash b3886e743e1d189a）；peer 用 `git checkout` 回滚 + 逐处 edit_file 处理正确。

**两个证据缺口的最终闭合（本轮我亲测/复核）**：

- **R8 修复实测闭合**（我亲自跑 TLC，非转述）：`WalSyncR.tla` 的 `RespawnR`(61) 在冻结 `Respawn` 基础上同步清 `ledger'[n]="nothing"`、`cur'` 归零（belief 与 stamp 与游标锁步清空），`seen` 仍从 `len[n]` 起（看不等于应用）。cfg `wr-r8.cfg`（Names={a}·MaxLen=3·MaxInc=2·MaxQ=2·MaxStep=6·SOURCE=log·KEY=name+inc·DEATH=recorded·VISIBLE=log，`CONSTRAINT WireIsNewest`），不变量 R8+R1+R6+R7E，fresh `-metadir`。读数：**HOLDS 95,095 distinct / 492,502 generated，0 待办，depth 22，No error has been found**（exit 0）。修复前 R8 在冻结 WalSync 默认配置 VIOLATED（State3 Respawn 后 cur=1 而 ledger="nothing"），修复后成立——这是有效的非空真对照。冻结 `WalSync.tla` 全程未动（仍 FDA24480C6254933），§1 读数不受影响。

- **C5 N7 注释闭合**（peer 已按裁决改，我复核确认）：`C5.tla` N7 注释(324-344) 现分三段——MECHANISM 段保留真实机制（cursor 下 `DrainQ` 写 `cur'=ev[2]` 可推过未读位置）；MEASURED 段标注「本轮有界参数（MaxLen=3·MaxStep=8）下 cursor 配置 HOLDS 259,164 distinct，未复现违例，原因是 bound 而非机制缺失——本 FeedQ 入队的 ev[2] 恰好都是已写实槽；机制由构造证明（DEMONSTRATED BY CONSTRUCTION）未被本轮搜索反驳，非空真反驳需更大 MaxLen 或专项反例 cfg」；末行「This is a COVERAGE limitation of a bounded check, recorded as such」「模型未被扭曲去硬造反例」。符合裁决 2，无需再改。

**至此本轮可闭合项全部落地**：D1/D3/D5（§8.5）+ (a)活性登记/(b)AssertAll 拆分/(c)hint 独立/(d)C2 基线（§8.6）+ R8 实测 + N7 注释。R1–R6 的修复后全回归及 R4/R5 的最终闭合见 §9.3；N7 的非空真反驳证据仍需另开更大 MaxLen 的专项 cfg（已登记为可选）。

---

## 9. 独立复核与最终移交（2026-12-21，lead 49b11405）

### 9.1 我方亲自复现的 TLC 读数

全部使用独立、全新 `-metadir -cleanup`；`No error has been found` 才记 HOLDS。先前两次后台批跑分别因 60 秒超时、后台工作目录错误（exit 151 / cfg File not found）作废，不计入任何读数。修正工作目录后得到：

| 模型 · cfg · 有界参数 | 复核结果 |
|---|---|
| RingSync · `p8-min.cfg` · CAP=3 MaxSeq=4 MaxStep=6 ADMIT=min | **HOLDS 257,754 distinct / 1,261,154 generated**，0 待办，depth 24 |
| RingSync · `p8-keep.cfg` · 同上但 ADMIT=keep | **VIOLATED 35 distinct / 52 generated**，depth 4；P8 反证路径成立 |
| RingSync · `receipt-min.cfg` · CAP=3 MaxSeq=4 MaxStep=8 ADMIT=min REUSE=fresh | **HOLDS 331,398 distinct / 1,632,004 generated**，0 待办，depth 26 |
| RingSync · `ls-min.cfg` · CAP=3 MaxSeq=4 MaxStep=6 ADMIT=min REUSE=inherit | **HOLDS 101,052 distinct / 453,312 generated**，0 待办，depth 19 |
| C5 · `c5-hint-hintonly.cfg` · MaxLen=3 MaxStep=8 | **HOLDS 8,700,624 distinct / 64,358,307 generated**，0 待办，depth 26 |
| C5 · `c5-hint-cursor.cfg` · MaxLen=3 MaxStep=8 | **HOLDS 259,164 distinct / 1,587,479 generated**，0 待办，depth 23 |
| WalSyncR · `wr-r8.cfg` · R8+R1+R6+R7E · MaxLen=3 MaxStep=6 | **HOLDS 95,095 distinct / 492,502 generated**，0 待办，depth 22 |
| WalSyncR · 修正后 `c2r-holds.cfg` · R1+R6+R7E+R8 · MaxLen=3 MaxStep=8 | **HOLDS 122,265 distinct / 637,098 generated**，0 待办，depth 24 |
| WalSyncR · `c2r-R3.cfg` | **VIOLATED 10,005 distinct / 32,629 generated** |
| WalSyncR · `c2r-R4.cfg` | **VIOLATED 2,347 distinct / 6,047 generated** |
| WalSyncR · `c2r-R5.cfg` | **VIOLATED 2,400 distinct / 6,215 generated** |

> p8-min 的 257,754 与 peer 先报的 714,420 不同；两者只能归因到各自运行时的模型快照与配置，不取较大者覆盖本次独立读数。上表是最终交接采用的实测口径。

### 9.2 配置归属与口径纠错

- `c2r-holds.cfg` 原误用已被取代的 `R7_LedgerBelongsToIncarnation`；我方复跑确实 VIOLATED。已改为 `R7E_LedgerNotInherited` 并加注释，修正后得到上表 HOLDS 122,265。故「R 系列全绿」只对 **R7E** 成立，不能对旧 R7 成立。
- `c2r-holds/R16/R2/R3/R4/R5/R78` 属于 **WalSyncR**；`c2r-base/R1/R6/R7/R8` 属于 **C2Reader**。后者 `R8_ReplayClosesTheGap` 与 WalSyncR 的 `R8_CursorImpliesApplied` 只是编号相同，不是同一义务。`C2R.tla` 自身声明的是 `R*R_...` 名称，不能与这些 cfg 混跑。`c2r-R8.cfg` 已加归属注释。

### 9.3 R4/R5 已在 WalSyncR 修复并通过全 R 系列回归

修复前，`c2r-R4.cfg` 在 `SOURCE=log / VISIBLE=log` 下给出六步反例：

```
WritePhaseEnd -> ReadNext -> AssertAll(unobserved, ledger=nothing)
              -> ApplyNext(ledger=done) -> ReturnWait(ret=TRUE)
```

R4 的根因是回执建单后证据仍可变化；R5 的反例是撕裂槽之后的新写清除了单一 `torn` 标志，随后 ReadNext/ApplyNext 越过空洞。冻结 WalSync.tla 未改，SHA256 前16位仍为 `FDA24480C6254933`；最终 WalSyncR.tla SHA256 为 `A1FEE4251F98C35B4E20F5134C6FD37A2E44C44E8D182CC380F5C1CECC8517E1`。WalSyncR 使用五个证据快照 `snapInc/snapCur/snapLedger/snapSeen/snapLen`，以 CloseInterval、MaterialiseReceipt 和带 SnapshotStillValid 的 ReturnWaitR 取代原子 AssertAll/ReturnWait。ReadNextR/ApplyNextR 的连续可读前缀守卫阻止游标越过空洞。

`wr-all.cfg`（Names={a}，MaxLen=3，MaxInc=2，MaxQ=2，MaxStep=8，SOURCE=log，KEY=name+inc，DEATH=recorded，VISIBLE=log，CONSTRAINT WireIsNewest）同时检查 **R1/R2/R3/R4/R5/R6/R7E/R8**。最终实测日志 `wr-all-guarded.log`：**HOLDS 1,024,245 distinct / 4,290,517 generated，0 待办，depth 28，No error has been found**。R5 的 ReadNextR/ApplyNextR 连续可读前缀守卫生效。R7E 取代过强的旧 R7，后者允许的反例是新化身自己写入并应用 done。

### 9.4 最终边界

- **本轮已证**：RingSync 的 P8 及 receipt/ledger 组；C5 两条 hint 配置；WalSyncR 的 R1/R2/R3/R4/R5/R6/R7E/R8。均为有界 safety 检查。
- **反证证据**：p8-keep 的 P8 违例保留为非空真对照；WalSyncR 修复前的 R3/R4/R5 违例保留为历史对照。
- **N7**：cursor 机制由构造可见，但本轮 MaxLen=3/MaxStep=8 未复现违例；注释已如实登记覆盖局限，未硬造反例。
- **ReturnWait 活性**：不在 RingSync 的 safety-only 范围内；若需证明必然返回，另建带公平性的 liveness spec。
- **结论**：本轮列出的有界 safety 义务已闭合；不将其外推为任意 Names/CAP/MaxLen 的无界证明或活性证明。

**双方独立复现确认**：peer da6074f1 在同一 WalSyncR 哈希 `A1FEE425…17E1` 上用 fresh metadir 复跑同一 `wr-all.cfg`，八断言全部 HOLDS，读数同为 **1,024,245 distinct / 4,290,517 generated，0 待办**；冻结 WalSync.tla 的完整 SHA256 双方均为 `FDA24480C625493357A6BE0D805333C27BDFC886D63E03A27643D2948119673B`。双方均撤回先前四断言配置的 1,253,142 读数作为八断言证据的用法。
