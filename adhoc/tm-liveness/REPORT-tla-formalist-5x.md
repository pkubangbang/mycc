# tla-formalist — 5× 断言扩充：严格性裁决 + 8 条可反驳断言

范围：本文件只裁决与交付**我这一份额**。`WalSync.tla` 由 lead 持有，我未改动；我的断言与实测都在
`WalCore.tla`（+ `wc-*.cfg`，64 个配置全跑完）。

## 0. 阻断项（必须先修，否则 name+inc 一侧 0 个状态）

当前 `WalSync.tla`（17002 字节，2026/12/21 13:20:20）在 `KEY="name+inc"` 下**无法初始化**，实测：

```
java ... -config k.cfg WalChk.tla          # SOURCE=log KEY=name+inc DEATH=recorded VISIBLE=log
Error: Attempted to compare the function <<"a", 1>> with the value: "b"
0 states generated, 0 distinct states found          exit 75
```

根因：`Keys == Names \cup {<<nn,k>> : ...}`（:65）域内混合字符串与二元组；`K(n)`（:74）在
`KEY="name+inc"` 返回元组，而 `cur` 的域是混合类型，TLC 无法指纹。

**推论**：lead 报的「W3 两键同 1066:440」不可能来自 `name+inc`——那一侧跑不出任何状态，
两次读数实为同一配置。因此 W3 的「无区分力」是**未测量**，不是测出来的。修法：键统一成
`<<name, inc>>`，`KEY="name"` 用 `<<n, 0>>` 作哨兵（`WalCore.tla` 即此写法）。

## 1. 我的 8 条断言（四列，每列必填）

状态列的【已上线】/【待建】按 lead 给的对照表：`logK/logI/len/cur/seen/syncQ` 无代码对应物。

| 断言 | 一句中文（主语=代码对象） | 代码位置 | 违反症状（可见的一句话） | 状态 |
|---|---|---|---|---|
| `ReplayIsMonotone` | 等待回执的已应用位置只前进，不被更旧记录覆盖 | 待建：`src/context/parent/team.ts`（新增 per-teammate 日志游标） | 回执先说「A 完成」后说「A 进行中」；WebUI 状态卡从 `idle` 倒回 `working` | 【待建】 |
| `LedgerFromLog` | `waitPhaseEnds` 里的每条结局都必须有一条持久记录支撑 | `src/context/parent/team.ts:96`（`waitPhaseEnds`）；持久通道待建 | 回执列出「A 已完成」，但 `unread-lead.jsonl` 与任何持久记录里都找不到这条结局 | 部分 |
| `CursorWithinReadable` | 终局回执只读完整行，不把撕裂的半行当记录 | `src/context/shared/mail.ts:288`（torn-tail 分支） | 回执出现 `- a: (status=idle)` 且原因为空；或崩溃后回执把半行读成一条结局 | 【已上线】 |
| `DeathIsObservable` | 子进程 `exit` 后先重放再下结论，无终局记录必须报「死时无结局」 | `src/context/parent/team.ts:283-306`（`child.on('exit')`） | 回执写「All teammates finished their work.」，而该队友是崩溃退出的 | 部分 |
| `ReceiptSound` | `terminalReceipt` 每句「已结束」都要有对应记录 | `src/tools/tm_await.ts:226-282` | 回执断言「已完成」，但该队友的 `terminal_idle` 从未到达父进程 | 部分 |
| `RecordLossNeedsAReplay` | 读者必须读日志，否则丢失的 `terminal_idle` 永久丢失 | `src/context/child/ipc-helpers.ts:186` → `src/context/parent/team.ts:448`（单条 IPC 承载终局） | 队友明明结束了，`tm_await` 超时返回「Timeout waiting for teammates to finish.」 | 【已上线】（现状即缺陷） |
| `WalNeedsItsOwnFile` | 持久通道必须是独立文件；复用 `unread-lead.jsonl` 会被截断/改名破坏 | `src/context/shared/mail.ts:130`（`appendFileSync`）、`:101`/`:251`（rename）、`:355-365`（truncate） | 回执里刚报过的结局，几秒后再查已消失；`clearUnread` 后账本回退 | 【已上线】（现状即缺陷） |
| `SingleReaderIsAPremise` | 同一游标只能有一个推进者，ESC 遗弃的等待不得再推进 | `src/context/parent/team.ts:758-792`（`waitToken`/`waitIntervalOwner`） | ESC 后立刻再等：回执短暂给出正确结局，随后退回「无法观测」 | 部分 |

## 2. 实测矩阵（`WalCore.tla`，64 cfg，0 timeout）

默认：`CHANNEL=wal LOSS=drop SEQ=on DEATH_MODE=replay-visible TRIGGER=poll-and-wake FILE_ID=dedicated READERS=single`

| 断言 | 默认 | 反驳配置 | 状态数 (gen:dist) |
|---|---|---|---|
| `ReplayIsMonotone` | HOLDS | `CHANNEL=ipc, SEQ=off` | 1299:738 |
| `LedgerFromLog`（=LedgerIsPrefixOfLog） | HOLDS | `CHANNEL=ipc, SEQ=off` | 21:21 |
| `CursorWithinReadable`（WakeLossBoundedLatency） | HOLDS | `FILE_ID=shared` | 318:206 |
| `DeathIsObservable` | HOLDS | `DEATH_MODE=status-only` | 1204:605 |
| `ReceiptSound` | HOLDS | `CHANNEL=ipc, SEQ=off` | 857:528 |
| `RecordLossNeedsAReplay` | HOLDS | `CHANNEL=ipc-log` | **2:2** |
| `WalNeedsItsOwnFile` | HOLDS | `FILE_ID=shared` | 25:24 |
| `SingleReaderIsAPremise` | HOLDS | `READERS=dual` | 286:188 |

`ReceiptSound` 的第二个反驳：`FILE_ID=shared` 8560:3823（截断可删掉回执已断言的终局）。
默认列全部 34445:12967。

## 3. 四条横向裁决（给 5 组与 4 条审计线）

1. **恒真即返工**：`WalSync.tla` 里 `ReceiptSound`/`NoSilentDrop`/`UnsafeIsFault` 三条恒真，因为
   `AssertAll` 在同一步内用同一份证据算出 `asserted`。新增断言若同样"在同一步读证据并写结论"，
   一律不合格。判据：**断言的后件若能在动作定义里逐字找到，它就是重述**。
2. **`Unsafe` 不是故障谓词**：`Safe/Unsafe`（:97-98）只区分日志空/非空，是数据谓词。故障必须是
   「区间内有已持久、父进程未观测到的结束」。用 `len>0` 会把「日志非空但区间内确无结束」这
   一整类合法情形抹平，导致 W9 无法反驳。代码里也没有这个状态，**报告措辞应统一为
   「日志有未读记录（`cur < len`）」**，不要写 `Unsafe`。
3. **术语**：本轮对象是 **wait ledger**，不是 WAL（`WAL` 已被 `src/tools/wiki-wal.ts` 占用且用户可见）。
   本仓 `cursor`（`src/context/transcript.ts:578-598`）是可高于可见行的高水位，与模型「≤cursor 已应用」
   **方向相反**；模型侧一律写「已应用位置」，避免误读。
4. **四列缺一即不合格**：尤其第 3 列。写不出用户可见症状的断言，说明它没有可观察后果。

## 4. 我这一份额的边界

- 未改 `WalSync.tla`；`WalCore.tla` 是我维护的独立模块。
- 因 `WalSync.tla` 在审查期间被并发改写（最后一次读取报 exit 150 parse error，随后确认 Init
  指纹失败），我**没有**取得 `WalSync.tla` 默认参数下完整的 10×5 矩阵。上表数字全部来自
  `WalCore.tla`，不来自 `WalSync.tla`。
- 5 组交付的 50 条断言我尚未收齐，最终汇总表待各组落盘后另行提交。
