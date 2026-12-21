# 新协议义务对照表（可读性线 · 方向纠正后版本）

对象变了：**不再诊断旧代码，只陈述新协议的义务**。每条断言 = 新协议欠 lead 的一个承诺。
四列固定：**断言名 / 一句中文（≤40 字，主语是代码里的对象）/ 新协议在这一处落地位置 / 违反时 lead 看到什么**，外加 **状态**（`【已实现】`=新协议已有代码承载；`【待建】`=本轮要交付的设计清单；`部分`）。

术语纪律：本轮对象叫 **wait ledger**（不叫 WAL，`WAL` 已被 `wiki-wal.ts:2` 的知识库日志占用且用户可见）；`cursor` 在本仓指「可高于可见行的高水位」（`transcript.ts:578-598`），与本协议方向相反，表中一律写「已应用位置」；模型谓词 `Unsafe` 一律展开为「日志有未读记录（已应用位置 < 可读末尾）」。

## 0. 本轮最容易被读错的一件事（先读这段）

**模型里的 `logK/logI/len`（每队友一个只追加日志）在代码里还不存在。**
现存唯一持久通道是邮箱文件（`shared/mail.ts:130` `appendFileSync`），终局原因走内存：`child/ipc-helpers.ts:186` `sendTerminalIdle` → `parent/team.ts:448` handler → `memory-store.ts:150`。
所以 32 条断言里 **`【待建】` 占多数**——这不是缺陷清单，而是新协议的交付清单。任何一条标 `【已实现】` 都必须能在 `file:line` 找到承载代码，否则应降为 `【待建】`。

## 1. C1 写入端与持久化（W10–W17）

> **编号撞车警告（冻结快照后新增）**：`WalSync.tla:408` 也有一条 `W10`，但它是 `UnsafeIsFaultConverse`（回执的逆命题），与本节 `W10_WriteOnlyWhenLive`（写入端）**毫无关系**。引用 `W10` 时必须带前缀：写入端写 `C1:W10`，模型侧写 `WalSync:UnsafeIsFaultConverse`。

| 断言 | 一句中文 | 新协议落地位置 | 违反时 lead 看到什么 | 状态 |
|---|---|---|---|---|
| `W10_WriteOnlyWhenLive` | 日志里的每行只能由当时活着的写者追加 | 待建：`teammate-worker.ts` 需在 exit 前停止追加（今 `:237` 每次 spawn 截断、`:261` 追加） | 已退出的队友仍往日志里写「working」，进度倒流 | 【待建】 |
| `W11_FailureClaimsNoSlot` | 追加失败不能占用日志位置 | `transcript.ts:793`（失败 `return false` 且 `nextSeq` 不递增） | 日志中间空一格，后续所有位置错位 | 部分 |
| `W12_CursorWithinJournal` | 父进程的已应用位置永不越过日志末尾 | 待建：`team.ts` 需持有已应用位置（今无此变量） | 父进程应用了一条不存在的记录 | 【待建】 |
| `W13_SeqIncreasingPerName` | 同一队友名下的 seq 严格递增 | `transcript.ts:720-728`（`nextSeq` 接文件最高 seq 之后） | 重放时新旧记录无法排序，旧状态盖新状态 | 部分 |
| `W14_WriterBeliefIsDurable` | 写者认为已写入的，日志里必须有 | `teammate-worker.ts:261`（今不检查 `append` 返回值） | 队友以为报告已发出，lead 永远收不到 | 【待建】 |
| `W15_JournalCoversStateChange` | 任何状态变更都必须留下一行日志 | 待建：今 `:478` `sendStatus('working')`、`:1094` 熔断 idle、`:1137` 关闭均只走 IPC | 熔断/关闭没有任何持久痕迹，事后无法复盘 | 【待建】 |
| `W16_FailureKeepsDurablePrefix` | 一次写失败不得损坏已写入的前缀 | 待建：写路径需「追加」而非重写（今 `:237` 用 `writeFileSync` 清空整文件） | 一次失败让整段历史消失 | 【待建】 |
| `W17_NoRecordAfterHole` | 撕裂的尾行之后不得出现可读记录 | `transcript.ts:649` + `:786`（每行一次 `appendFileSync`，带结尾换行） | 一条记录被粘进损坏行，静默丢失 | 【已实现】 |

## 2. C2 读者端与已应用位置（R1–R8）

| 断言 | 一句中文 | 新协议落地位置 | 违反时 lead 看到什么 | 状态 |
|---|---|---|---|---|
| `R1_LedgerRequiresAPosition` | 账本里有「结束」就必须有一个已读到的位置 | 待建：`team.ts:96` `waitPhaseEnds` 无位置字段 | 回执说完成，但没有任何读取证据 | 【待建】 |
| `R2_LedgerAgreesWithCursor` | 账本内容必须等于该位置上的那行记录 | 待建：同上，需给账本条目加位置 | 账本说 A，日志该位置写 B | 【待建】 |
| `R3_ReceiptProjectsTheAppliedLedger` | 回执只能投影已应用的账本 | `tm_await.ts:226` `terminalReceipt` 只读 `getWaitPhaseEnds()`（`team.ts:865-871`） | 回执凭空多出一个「ended」 | 【已实现】 |
| `R4_UnobservedIsNotAnAppliedDone` | 「未观测到」与「已应用完成」不能同时说 | 待建：今回执只有三段措辞（`tm_await.ts:273-295`），无「未观测」档 | 同一队友既被标完成又被标未知 | 部分 |
| `R5_CurBelowHasNoHoles` | 已应用位置之前不得有空位 | 待建：需在应用时校验前缀连续 | 父进程跳过一条记录却声称读到该位置 | 【待建】 |
| `R6_CursorWithinParsable` | 已应用位置不得越过可解析末尾 | 待建：同上 | 半行 JSON 被当成一条记录应用 | 【待建】 |
| `R7_LedgerBelongsToIncarnation` | 账本条目属于写下它的那一代进程 | `team.ts:846-857` `forgetPhaseEndOnNewPhase`（新阶段开始即丢弃旧条目） | 重生后的新队友继承上一代的「完成」 | 【已实现】 |
| `R8_CursorImpliesApplied` | 位置前进就意味着内容已被应用 | 待建：需把「取走通知」与「应用记录」分成两步 | 通知被消费掉，状态却永远停在未知 | 【待建】 |

## 3. C3 回执语义与等待区间（S1–S8）

| 断言 | 一句中文 | 新协议落地位置 | 违反时 lead 看到什么 | 状态 |
|---|---|---|---|---|
| `S1`（ended 有账本依据） | 说「结束」必须有账本里的条目 | `tm_await.ts:226-245` + `team.ts:865-871` | 收到「Teammate phase completed」，其实没有任何阶段结束 | 【已实现】 |
| `S2`（ended 有读取依据） | 说「结束」必须已读到日志里的那一行 | 待建：需引入已应用位置 | 完成结论背后没有一次真实读取 | 【待建】 |
| `S3`（nothing 需权威无结束） | 只有日志确实没有结束记录才可说「没有」 | 待建：需 durable `applied` 标记，让「读到末尾」与「下结论」成两个动作（今仅 `team.ts:812` 区间过滤） | 区间内发生过结束，回执写「没有」（冻结快照 `285:156` 已证此形状可达） | 【待建】 |
| `S4`（死写者不留未清区间） | 写者死后不得留下无法清账的义务 | `team.ts:399` + `:856`（结束/新阶段即清条目） | 死亡队友永远挂在「未知」 | 【已实现】 |
| `S5`（ended 属于本次等待） | 报出的结束必须发生在本区间内 | `team.ts:758-792` 区间令牌 + `:812` 接受条件 | 上一次等待的完成被当成本次的 | 【已实现】 |
| `S6`（unobserved 仅对活写者） | 只有写者还活着才能说「未观测到」 | 待建：回执还需接 `alive` 判定 | 已死的队友被无限期标为「未知」，lead 无从决策 | 部分 |
| `S7`（撕裂尾不算结束） | 撕裂尾行不得被当成一条结束记录 | `transcript.ts:649`（每行带换行，撕裂只损一行） | 半行记录被读成完成 | 部分 |
| `S8`（丢唤醒不损判定） | 丢唤醒只影响延迟，不影响能否判定 | 待建：需周期重放（设计约束，非断言） | 丢一次唤醒后回执永久停在未知 | 【待建】 |

## 4. C5 跨通道一致性与权威判定（N1–N8）

| 断言 | 一句中文 | 新协议落地位置 | 违反时 lead 看到什么 | 状态 |
|---|---|---|---|---|
| `N1`（ended 有账本依据） | 说「结束」时账本不得为空 | `tm_await.ts:226` + `team.ts:865-871` | 回执与 WebUI 状态卡说法相反 | 【已实现】 |
| `N2`（提示不删权威记录） | 唤醒只能告知位置，不能替父进程跳过记录 | 待建：今无通知队列（`mailWakeDeferred` `team.ts:130` 只是推迟计数） | 一条记录被提示「消费」掉，永不再读 | 【待建】 |
| `N3`（区间与回执同通道） | 开区间的通道必须就是回执读的通道 | `team.ts:412-475`（`terminal_reason`/`terminal_idle` 同一 handler 写账本+翻状态） | 权威说结束，回执说「没发生」 | 【已实现】 |
| `N4`（已应用不得报未观测） | 日志已应用到的结束不得报「未观测」 | `team.ts:865-871`（`getWaitPhaseEnds` 非消费式读取） | lead 被告知「未知」，其实数据已在手 | 部分 |
| `N5`（nothing 需读到末尾） | 只有读到日志末尾才能说「什么都没发生」 | 待建：需已应用位置（与 `S3` 同一根因，**建议合并为一条**） | 回执说「没有」，日志里其实有 | 【待建】 |
| `N6`（durable 结束不失声） | 日志里已落盘的结束不得报成「没有」 | `tm_await.ts:226-245` | 交付物其实到了，lead 却被告知没人完成 | 【已实现】 |
| `N7`（wire 内容不超权威） | IPC 通知的结束必须对应日志里真实一行 | 待建：今 IPC 自报 reason（`child/ipc-helpers.ts:186`），无日志校验 | 完成通知背后没有可查记录 | 【待建】 |
| `N8`（announced 需已应用） | 已宣告的结束必须已反映到 `/team` 行 | 待建：需 durable `applied` 标记 | WebUI 状态卡与回执不一致 | 【待建】 |

## 5. C4（K1–K8）尚未落盘，本表暂缺

`rev-r5-concurrency` 的 `C4.tla` 还未出现在 `adhoc/tm-liveness/`。**在他交付前，本表不覆盖化身边界与双写者**，请勿把 32 条当成 50 条。

## 6. 一个必须修的取证问题：C1 的代码锚点是旧提交的

C1 头部引用的 `worker.ts` 行号取自 PR head `1b0e7a83`，当前 HEAD 是 `a428582e`，偏移**按区域不同**（不是统一 +21）：

| C1 引用 | `1b0e7a83` 上的内容 | 当前 HEAD 上的真实位置 |
|---|---|---|
| `worker.ts:216` | `fs.writeFileSync(triologuePath, '', 'utf-8')` | `:237`（+21） |
| `worker.ts:240` | `transcriptWriter.append(asAppendablePiece(msg))` | `:261`（+21） |
| `worker.ts:457` | `sendStatus('working')` | `:478`（+21） |
| `worker.ts:1095` | `sendStatus('shutdown')` | `:1137`（+42） |
| `worker.ts:1265` | `sendStatus('shutdown')` | `:1307`（+42） |

（`transcript.ts:783-795` 的引用在当前 HEAD **仍然正确**，只有 `worker.ts` 漂了。）
→ 请 C1 用当前 HEAD 重取行号，或改引符号名（`sendStatus('shutdown')` / `fs.writeFileSync(triologuePath,…)`）。行号漂移会让「新协议落地位置」这一列整列失真，而这正是方向纠正后唯一允许的代码引用用途。

## 7. 给 C1–C5 的四列填写判据（一句话版）

- 第 1 列：主语必须是 `waitPhaseEnds` / `terminal_idle` / `unread-lead.jsonl` / `child.on('exit')` 这类**代码里存在的对象**，不许是 `Unsafe`、`SOURCE`、`wDone` 这类模型名。
- 第 2 列：【待建】就写「待建：<文件>」，**禁止**用 TLA 行号冒充；引用代码必须先 `git rev-parse --short HEAD` 对齐。
- 第 3 列：必须是 lead 或用户**能逐字读到的一句话**（回执措辞 / WebUI 状态卡 / 日志行）。写不出 ⇒ 无观察后果 ⇒ 恒真 ⇒ 返工。
