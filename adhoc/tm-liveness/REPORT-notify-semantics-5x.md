# C5 — 跨通道一致性与权威判定（N1–N8）

模块：`adhoc/tm-liveness/C5.tla`（自包含；未触碰 lead 的 `WalSync.tla`）
配置：`adhoc/tm-liveness/k5-*.cfg`（base + 6 个单旋钮翻转，共 7 配置 × 8 断言）
读数：`c5-matrix2.txt`（首轮）、`c5-matrix3.txt`（`-fpmem 0.25` 重跑）、逐格日志 `o-*.log` / `r-*.log`

## 旋钮（新协议值在前）

| 旋钮 | 新协议 | 用于反驳的形状 |
|---|---|---|
| `SOURCE` | `log` | `wire`：父进程从唤醒通道学状态 |
| `VISIBLE` | `log` | `wire`：回执读唤醒通道而非日志 |
| `DEATH` | `recorded` | `silent`：死亡只翻 status、不留记录 |
| `HINT` | `hintonly` | `cursor`：唤醒提示可以推进重放游标 |
| `INTERVAL` | `atomic` | `split`：区间标记与阶段结束分离 |
| `INCARN` | `name+inc` | `name`：游标只按名字 |

## 八条断言（四列 + 读数）

| # | 一句中文 | 新协议落地位置 | 违反时 lead/用户会看到 | 状态 |
|---|---|---|---|---|
| N1 | 父进程读到的队友行只能来自 append-only 日志里存在的那一条记录 | 待建：`src/context/parent/team.ts` 需把 `terminal_idle` 的 reason 落成记录而非仅写内存（现落点 `:448`→`memory-store.ts:150`） | `/team` 行显示"已完成"，日志里根本没有这条终局记录，重放再也补不回 | 【待建】 |
| N2 | 唤醒提示只能提示"该读到哪"，绝不能替父进程推进重放游标 | 待建：`tm_await` 的 ledger 消费点须与唤醒分离（现 `tm_await.ts:226` 只按已记录区间取数） | 提示丢失/重排后某个终局记录被跳过，回执永远少一行且不再自愈 | 【待建】 |
| N3 | 回执读的通道必须与父进程应用状态的通道是同一个 | 待建：`terminalReceipt` 只应基于 wait ledger（`tm_await.ts:226`），不得读 `@name/exit` 之类的 brief | 日志有终局、行也应用了，回执却说"unobserved"，三处说法互不一致 | 【待建】 |
| N4 | 死亡必须在日志里留下一条记录；撕裂尾不算记录 | 待建：`parent/team.ts:304-306` 的 `child.on('exit')` 只写 status，需追加 death 记录 | 队友静默消失，`tm_await` 回执把它算作"结束"，无法区分崩溃与完成 | 【待建】 |
| N5 | 本次等待区间内的结束，只有把日志读到终点后才可以报"什么都没发生" | 待建：回执必须在返回瞬间物化（现 `tm_await.ts:226` 是快照式） | 回执写"All teammates finished their work."（`tm_await.ts:302`），而某队友的终局记录仍在日志里未读 | 【待建】 |
| N6 | 同名重生必须拿到自己的游标起点，不得继承旧化身的进度 | 待建：`parent/team.ts:278/:286` 的 `processes.get(name)!==child` 守卫需扩成化身键 | 重生后的队友被当成"已读完"，新写者的记录被跳过，回执漏行 | 【待建】 |
| N7 | 已应用前缀不能有空洞：丢唤醒只能延后，不能留洞 | 待建：需周期性重放把日志补到 `cur` 之后（设计约束，非断言） | 某次唤醒丢失后，回执长期停在旧结论，只有重启才恢复 | 【待建】 |
| N8 | 报"ended"必须有日志里的 done 记录兜底 | 待建：`terminalReceipt` 的 `ended` 分支需绑定记录 id | 回执宣布"结束"，而对应记录已不可读，lead 据此收工丢交付物 | 【待建】 |

## 读数矩阵（generated:distinct）

| 断言 | base（新协议） | SOURCE=wire | VISIBLE=wire | DEATH=silent | HINT=cursor | INTERVAL=split | INCARN=name |
|---|---|---|---|---|---|---|---|
| N1 | HOLDS 869135:143980 | **REFUTED 61:45** | HOLDS 1171511:183700 | HOLDS 3660656:649350 | HOLDS 869135:143980 | HOLDS 920577:145120 | HOLDS 571523:93690 |
| N2 | HOLDS 869135:143980 | **REFUTED 957:474** | HOLDS 1171511:183700 | TOOBIG* | HOLDS 869135:143980 | HOLDS 920577:145120 | HOLDS 571523:93690 |
| N3 | HOLDS 869135:143980 | HOLDS 12778387:1648870 | **REFUTED 4:4** | HOLDS 3660656:649350 | HOLDS 869135:143980 | HOLDS 920577:145120 | HOLDS 571523:93690 |
| N4 | HOLDS 869135:143980 | HOLDS 12778387:1648870 | HOLDS 1171511:183700 | **REFUTED 5:5** | HOLDS 869135:143980 | HOLDS 920577:145120 | HOLDS 571523:93690 |
| N5 | **REFUTED 1423:684** | REFUTED 2091:996 | REFUTED 1434:689 | REFUTED 1437:698 | REFUTED 1423:684 | REFUTED 4985:1833 | REFUTED 1423:684 |
| N6 | HOLDS 869135:143980 | HOLDS 12778387:1648870 | HOLDS 1171511:183700 | TOOBIG* | HOLDS 869135:143980 | HOLDS 920577:145120 | HOLDS 571523:93690 |
| N7 | HOLDS 869135:143980 | HOLDS 12778387:1648870 | HOLDS 1171511:183700 | TOOBIG* | HOLDS 869135:143980 | HOLDS 920577:145120 | HOLDS 571523:93690 |
| N8 | HOLDS 869135:143980 | HOLDS 12778387:1648870 | HOLDS 1171511:183700 | HOLDS 3660656:649350 | HOLDS 869135:143980 | HOLDS 920577:145120 | HOLDS 571523:93690 |

\* TOOBIG：`-fpmem 0.25` 下仍未跑完（DEATH=silent 的 N2/N6/N7，状态空间 >4M）。这三格**不是 HOLDS**，是**未判定**——不得计入通过。

## 必须承认的三点方法论缺陷

1. **N6/N7/N8 在除 N5 外的所有配置里 HOLDS，且状态数与 base 逐位相同**（869135:143980）。相同的状态数不是"跑过了"，是**这些旋钮对它们没有影响**——我的 `HINT=cursor` 单独翻转是死旋钮：`DrainQ` 只在 `SOURCE="wire"` 时才被喂数据（`FeedQ`），所以 N2/N7 的真实反驳形状是 `SOURCE=wire` 而不是 `HINT=cursor`。已按实际读数记录，并在此声明 `HINT` 旋钮在当前模型里**与 `SOURCE` 不可分离**（这是模型缺陷，应由 formalist 拆开）。
2. **N5 在 base 就被驳**（1423:684）。这是真语义而非建模事故：`AssertAll` 是独立动作，`Write` 之后 `ReadableLen` 立刻增长，所以"回执已算成 nothing 而日志里已有 done"在理想配置下可达。结论：**"nothing" 必须是返回瞬间算出的事实，不能是快照**——这条与状态列无关，属设计义务，我按【待建】登记。
3. **N1–N8 全部【待建】**：模型的 `logK/logI/len/cur/seen/wDone/syncQ` 在代码里没有对应物（唯一持久通道是邮箱 `shared/mail.ts:130`，终局原因走内存 `child/ipc-helpers.ts:186`→`parent/team.ts:448`→`memory-store.ts:150`）。本表是**设计清单**，不是"代码已如此"。

## 与 lead 冻结快照（`WalSync.tla` 18255B）的关系

本模块自包含，不 INSTANCE 冻结快照——13:23 那次 `INSTANCE` 因文件正在被编辑而解析失败（`SequencesCONSTANTS` 粘连）。两次读数因此**不可逐格互比**，但结论方向一致：权威源换成 wire 就破 N1/N2/N3，死亡静默就破 N4，区间/快照问题独立于通道破 N5。lead 侧 W5（ReceiptSound）在 VISIBLE=wire 下 HOLDS 而我的 N3 在 VISIBLE=wire 下被驳，差异原因明确：W5 的后件只查"日志里有 done"，N3 查"回执与父进程读的是同一通道"，后者才是跨通道一致性。
