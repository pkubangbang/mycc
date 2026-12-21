# tla-formalist — 新协议义务断言（方向纠正后的交付）

断言写的是**新协议的义务**，不是旧代码的诊断。四列格式，第 2 列为「新协议在这一处的落地位置」。
实测全部来自 `WalCore.tla`（我维护的独立模块，未改 lead 持有的 `WalSync.tla`）。

## 断言表

| 断言 | 一句中文 | 落地位置 | 违反时可见症状 | 状态 |
|---|---|---|---|---|
| `ReceiptIsMaterialisedBeforeReturn` | `tm_await` 返回前必须已算完回执，不得带着未定型条目返回 | 待建：`src/tools/tm_await.ts:104-110`（返回前先装配 `terminalReceipt`） | 回执正文只有 `New mail arrived.` 或 `All teammates finished their work.`，后面没有任何 `Terminal outcomes:` 段，lead 无从知道谁结束了 | 【待建】 |
| `NoSilentDropInsideInterval` | 区间内发生的结束，回执必须写成 `ended` 或 `unobserved`，不得写成沉默 | 待建：`src/tools/tm_await.ts:226-227`（空投影目前 `return ''`，需改为输出 unobserved 行） | 队友在等待期间结束了并且写了邮件，回执却完全不提这个队友；lead 以为他没有参与本次等待 | 【待建】 |
| `ReceiptSoundUnderAnyInterleaving` | `terminalReceipt` 每句「已结束」背后都要有一条持久记录 | `src/tools/tm_await.ts:226-282`（`terminalReceipt`） | 回执说「A 已完成」，但 A 的终局消息从未到达父进程，重查时找不到依据 | 部分 |
| `LedgerIsPrefixOfLog` | `waitPhaseEnds` 里每条结局都必须来自持久记录的前缀，不得凭空出现 | `src/context/parent/team.ts:96`（`waitPhaseEnds`） | 回执列出一个队友的结局，但会话日志/持久记录里没有任何对应行，事后无法复核 | 【待建】 |
| `ReplayIsMonotone` | 已应用位置只前进，不被更旧记录覆盖 | 待建：`src/context/parent/team.ts`（per-teammate 已应用位置） | 回执先报「A 完成」，同一区间内又改口「A 进行中」；WebUI 状态卡从 `idle` 倒回 `working` | 【待建】 |
| `WakeLossBoundedLatency` | 唤醒丢失只影响延迟，不影响结论 | `src/context/parent/team.ts:404`（唤醒被消费处） | 同一份代码，有时回执含结局、有时不含，取决于那封邮件早到还是晚到一 tick | 部分 |
| `DeathIsObservable` | `child.on('exit')` 之后先重放再下结论，无终局记录必须报「死时无结局」 | `src/context/parent/team.ts:283-306`（`child.on('exit')`） | 回执写「All teammates finished their work.」，而那个队友是崩溃退出的 | 【待建】 |
| `RecordLossNeedsAReplay` | 读者必须读持久记录，否则丢失的终局消息永久丢失 | 待建：`src/context/parent/team.ts`（周期重放） | 队友确实结束了，`tm_await` 仍超时返回 `Timeout waiting for teammates to finish.` | 【待建】 |
| `WalNeedsItsOwnFile` | 持久通道必须是独立文件；复用 `unread-lead.jsonl` 会被截断/改名破坏 | `src/context/shared/mail.ts:130`（`appendFileSync`）；同文件另有 rename `:101`/`:251`、truncate `:355-365` | 回执里刚报过的结局，几秒后再查已经消失；`clearUnread` 后账本回退 | 【待建】 |
| `SingleReaderIsAPremise` | 同一已应用位置只能有一个推进者，ESC 遗弃的等待不得再推进 | `src/context/parent/team.ts:758-792`（`waitToken`/`waitIntervalOwner`） | ESC 后立刻再等：回执先给出正确结局，随后又退回「无法观测」 | 部分 |

## 实测矩阵（`WalCore.tla`，默认 `CHANNEL=wal LOSS=drop SEQ=on DEATH_MODE=replay-visible TRIGGER=poll-and-wake FILE_ID=dedicated READERS=single RETURN_GATE=materialized CONFLATE=protocol`）

默认列除两条 N2 外均为 36657:13515（加入区间关闭后 N2 为 99023:35089）。

| 断言 | 默认 | 反驳配置 | 状态数 |
|---|---|---|---|
| `ReceiptIsMaterialisedBeforeReturn` | HOLDS 99023:35089 | `RETURN_GATE=direct` | **15:14** |
| `NoSilentDropInsideInterval` | HOLDS 99023:35089 | **未能反驳**（见下） | — |
| `ReceiptSoundUnderAnyInterleaving` | HOLDS | `CHANNEL=ipc SEQ=off` / `FILE_ID=shared` | 7049:3330 / 55691:20793 |
| `LedgerIsPrefixOfLog` | HOLDS | `CHANNEL=ipc SEQ=off` | **21:21** |
| `ReplayIsMonotone` | HOLDS | `CHANNEL=ipc SEQ=off` | 1344:759 |
| `WakeLossBoundedLatency` | HOLDS | `FILE_ID=shared` | 320:207 |
| `DeathIsObservable` | HOLDS | `DEATH_MODE=status-only` | 1224:615 |
| `RecordLossNeedsAReplay` | HOLDS | `CHANNEL=ipc-log` | **2:2** |
| `WalNeedsItsOwnFile` | HOLDS | `FILE_ID=shared` | **25:24** |
| `SingleReaderIsAPremise` | HOLDS | `READERS=dual` | 288:189 |

## 两条必须如实报告的结论

**1. `NoSilentDropInsideInterval` 目前不可反驳，按判据属于不合格。**
我做过三件事：(a) 给它加了真正的沉默分支（`CONFLATE` 常量：`protocol` 下 `inInterval ⇒ ended/unobserved`，
`conflate` 下两种情形都读成 `none`）；(b) 加 `CloseInterval` 动作，让物化只发生在区间关闭之后；
(c) 加 `MaterialiseReceipt` 的一次性前置。结果：`conflate` 与 `protocol` 给出**完全相同**的状态数
（99023:35089），即该变体没有被探索成不同的行为。我用探针确认过前件可达
（`PROBE == \A n : ~(inInterval[n] /\ HasTerminalInLog(n) /\ led[n] # Terminal)` 在 6 个状态即违反），
所以它不是空真，而是**当前动作集里没有一条路径能让「区间内结束 + 未观测」与「物化」共存**。
正确做法是把物化与区间关闭拆成可交错的独立动作（`Resolve(n)` 逐队友消解，而不是整表一次算完），
这正是 doc-contract 给 lead 的那条建议；在此之前这条断言不该计入「可反驳」。

**2. `ReceiptIsMaterialisedBeforeReturn` 的反例只有 15:14 个状态，但它是真结论。**
`RETURN_GATE=direct` 允许 `ret=TRUE` 而 `asserted` 仍是 `pending`，3 步内即违反。这条是新协议
「返回即可信」的最小义务，也是 W5/W6/W9 在 `WalSync.tla` 里恒真的根因。

## 边界

未改 `WalSync.tla`；未改 `src/`。50 条断言的最终汇总待五组落盘后另行提交。
