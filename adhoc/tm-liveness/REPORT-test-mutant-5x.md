# REPORT-test-mutant-5x — 变异杀死矩阵（WalSync 现有断言）

方法：取 `adhoc/tm-liveness/WalSync.tla` 的**只读副本**（`\r\n`→`\n` 归一），逐条删除 `Next` 中的一个动作，再问「哪条断言翻转」。翻转＝该断言约束该动作；不翻转＝该断言对该动作**无约束**。全部产物在 `.mycc/tmp/wal-mut2/`，未改 `WalSync.tla`。

配置：`Names={a}, MaxLen=2, MaxInc=2, MaxQ=1, MaxStep=5, KEY="name+inc", DEATH="recorded"`；LOG 通道 `SOURCE=VISIBLE=log`（51517:10548），WIRE 通道 `SOURCE=VISIBLE=wire`（500029:64368）。

## 0. 快照一致性

我的矩阵跑在 `13:26` 前后的 `WalSync.tla` 副本上；它的基线状态数是 **51517 生成 / 10548 去重**，与你冻结快照的 W0 读数**逐字相同**，因此下表的状态数可与你的 20 配置表直接对照。注意：你的表用 2 个名字，我的矩阵用 `Names={a}`，所以绝对值不同——**只比 HOLDS/VIOLATED 的方向，不比数字**。冻结后（18255 字节）我没能完成全量重跑（`RespawnGetsOwnCursor` 单配置重验超时），下述关于 W3 的结论是**结构性论证**，不依赖具体状态数。

## 1. 杀死矩阵（LOG 通道）

| 删除的动作 | 有断言翻转 | 无翻转 ⇒ 该动作零约束的断言 |
|---|---|---|
| `ApplyNext` | 无 | **全部 7 条 HOLDS 断言**（W1 LedgerFromLog 仍 HOLDS） |
| `ReadNext` | 无 | 同上 |
| `DrainQ` | W3 `RespawnGetsOwnCursor` HOLDS→VIOLATED | 其余 |
| `AssertAll` | W6 `NoSilentDrop` VIOLATED→**HOLDS** | 其余 |
| `ReturnWait` | W6 `NoSilentDrop` VIOLATED→**HOLDS** | 其余 |
| `TearTail` | 无 | 9 条全无 |
| `Write` | 无 | 9 条全无 |
| `CanAppend` 去掉 `alive[n]` 守卫 | 无 | 9 条全无 |

基线（LOG）：`WriteOnlyByLiveWriter/LedgerFromLog/CursorWithinReadable/DeathIsInTheLog/ReceiptSound/SyncQLossIsLatencyOnly/RowBelongsToIncarnation` = HOLDS；`RespawnGetsOwnCursor`、`NoSilentDrop` = VIOLATED。

## 2. 三条结论

**M-a `ApplyNext` 是空洞被约束的。** 删掉「应用下一条记录」这个动作，`LedgerFromLog` 依然 HOLDS。原因：`ledger` 初值是 `"nothing"`，而 W1 的前件是 `ledger[n] # "nothing"`；一旦没有任何动作写 `ledger`，前件恒假 ⇒ **W1 靠空前提成立**，不约束读者是否真的读了日志。这直接否掉了「W1 证明权威唯一」。

**M-b W1 的唯一力量来自 `ApplyWire`。** WIRE 通道删 `ApplyWire` 后 `LedgerFromLog` 由 VIOLATED 变 HOLDS（164152:24534）。也就是说 W1 抓的是「状态从线上直接写入 ledger」，不是「状态必须来自日志」——两者在只有一个写入者时无法区分。

**M-c W6/W9 的失败是动作存在的产物。** 删 `AssertAll` 或删 `ReturnWait` 都让 `NoSilentDrop` 从 VIOLATED 变 **HOLDS**（7175:2244 / 23100:5550）。断言只在「回执被物化且等待真的返回」时才可能假；它约束的是回执措辞，不是数据通路的完整性。同理 `TearTail`、`Write`、`CanAppend` 的存活守卫对 9 条断言**全部零约束**——「撕裂尾不是记录」「只有活着的写者能写」这两条新协议义务目前**没有被任何断言承载**（W0 只在 LOG 下测过，且删 `TearTail` 不翻转）。

## 2bis. 回答 W3 为何在两种键下都被驳（不是模型缺守卫，是断言太强）

`RespawnGetsOwnCursor == inc[n] = 1 \/ cur[K(n)] < len[n] \/ cur[K(n)] = 0` **完全不提 `firstIdx`**，所以它根本测不到「继承」这件事。它能被驳的唯一路径是 `cur[K(n)] = len[n]`（读者追平日志）——而追平是健康状态。

矩阵证据（LOG 通道）：删 `ApplyNext` → W3 `VIOLATED→HOLDS`（12344:2586）；删 `ReadNext` → 同样 `HOLDS`（4238:966）。即**没有「应用记录」这个动作，W3 就为真**。所以它的反驳者不是「重生继承了旧游标」，而是「新化身的读者把日志读完了」：`Respawn`(inc→2, cur[<<n,2>>]=0) → `Write` → `ApplyNext` 到 `i = len` → `cur = len` 使 `cur < len` 与 `cur = 0` 同时为假。

建议：改成 `cur[K(n)] <= len[n] /\ (inc[n] = 1 \/ cur[K(n)] >= firstIdx[n] \/ cur[K(n)] = 0)`——「新化身的游标不得停在旧化身的记录区间内」。现在的形式把「追平」当成违规，所以 `KEY` 怎么换都驳。

## 2ter. 我的 LOG 矩阵里有两格是 no-op（自证）

`del_DrainQ` 与 `del_ApplyWire` 在 LOG 配置下状态数与基线**完全相同**（51517:10548），因为这两个动作的前件含 `SOURCE = "wire"`，在 `SOURCE="log"` 下本就不可达。删除它们不构成变异。真正有效的删除行是：`ApplyNext`(12344:2586)、`ReadNext`(4238:966)、`AssertAll`(7175:2244)、`ReturnWait`(23100:5550)、`TearTail`(41698:8514)、`Write`(26419:5400)、`weaken_CanAppend`(69832:14274)。

## 3. 新协议义务断言（四列，围绕 N1–N5）

| # | 一句中文 | 新协议落地点 | 违反时 lead/用户看到什么 | 状态 |
|---|---|---|---|---|
| M1 | 读者不读日志时，wait ledger 必须仍等于空——而不是靠空前提恒真 | 待建：`src/context/shared/state-wal.ts` 的 `readStateRecords` 之上加 `replayToEnd()` 并导出可测 | 回执恒为「nothing」，teammate 明明结束了 lead 却看到「没有变化」 | 【待建】 |
| M2 | 每一条进入 wait ledger 的状态都能在日志同一 `seq` 找到同值记录 | 新协议锚点：`team.ts:804-814` 接受条件扩成三档 + 读日志 | 状态卡显示 `done`，而 `state-<name>.wal.jsonl` 里没有 terminal 行 | 部分 |
| M3 | 丢弃队列消息后，重放必须把同一条记录补回 | 待建：周期性 replay tick（不是 wake 触发） | ETA 到点仍未收敛，lead 的 `tm_await` 靠超时返回 | 【待建】 |
| M4 | 撕裂尾（`seq` 有槽无记录）不得被当作记录读出 | 待建：`state-wal.ts` 的 `catch { continue }` 改为「截断到此为止」并记录 | 回执把队友判成 `gave_up`，而它其实写完了 | 【待建】 |
| M5 | 重生必须拿到自己的游标起点，旧化身的记录不得被跳过 | 新协议锚点：`processes.get(name)!==child` 守卫（`team.ts:278/286/326`） | 同名重建后 status 卡停在上一化身的 `blocked` | 部分 |
| M6 | 只有活着的写者能产生记录 | 待建：退出路径写一条 `dead` 记录（现在只发 `sendStatus('shutdown')`，`teammate-worker.ts:1309-1313`） | 队友被 SIGTERM 后状态卡一直显示 `working` | 【待建】 |
| M7 | 回执只说本次等待区间内的事；区间内无法观测的必须写 `unobserved` | 新协议锚点：`tm_await.ts:226-282` 三段措辞扩成四值 | 回执写「没有变化」，而实际上有一个 teammate 在该区间结束 | 部分 |
| M8 | 等待在回执物化前不得返回 | 待建：`ReturnWait` 前置（`waitToken` 释放前校验 `terminalReceipt`） | 回执是空白，lead 看到「(no delivery recorded)」 | 【待建】 |

## 4. 对扩充到 50 条的建议

新增断言必须至少杀掉本表中的一个「无翻转」格，否则只是把恒真再写一遍。优先级：先补 M4/M6（`TearTail`/`CanAppend` 目前零约束），再补 M1（`ApplyNext` 的读者义务），最后才是回执措辞类（M7/M8）——后者已有两个断言在管。
