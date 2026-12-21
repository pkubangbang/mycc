# 审查循环 · 第 R1 轮 — WalSync 证明的漏洞封堵

## 规则（每轮相同）

1. **只找你负责的那一类漏洞**，不要泛泛赞美，也不要重复别人的发现。
2. 每条弱点必须给出**可直接检查的证据**：文件:行号 + 为什么这是漏洞。禁止「可能有问题」。
3. 弱点分三档，必须标明：
   - **致命（F）**：会让某条断言的读数失去意义（恒真、后件被短路、动作集里没有反驳路径）。
   - **重要（S）**：断言成立但没覆盖本该覆盖的情形；或缺读数、缺配置文件、缺交叉验证。
   - **次要（M）**：表述、可读性、命名。
4. **不许改 `adhoc/tm-liveness/WalSync.tla`**（我独占）。需要变体就复制到自己的目录，在副本上改。
5. 回信格式固定，一行一条：
   `档位 | 断言名或位置 | 一句话说清漏洞 | 反驳/修补建议`
6. 结束时说明「本轮我找到 N 条新弱点」，若本轮找不到新的，明确写 **「本轮无新弱点」**——这是收敛信号，不要为了凑数硬造。

## 当前状态（你们评审的基准）

- 模型：`adhoc/tm-liveness/WalSync.tla`，19695 字节，SHA256 前16位 `FDA24480C6254933`，mtime 13:30:01。
- 基线读数：**37747 generated : 7740 distinct**，19 层，无错误。
- 断言清单（14 条）：W0 `WriteOnlyByLiveWriter`、W1 `LedgerFromLog`、W2 `CursorWithinReadable`、W3 `RespawnGetsOwnCursor`、W4 `DeathIsInTheLog`、W5 `ReceiptSound`、W6 `NoSilentDrop`、W7 `SyncQLossIsLatencyOnly`、W8 `RowBelongsToIncarnation`、W9 `UnsafeIsFault`、W11 `UnsafeIsFaultConverse`、W12 `AppendOnlyPositions`；另 `Safe`/`Unsafe`/`Fault` 三个定义。
- 动作集：写者 5 个（`Write`/`WritePhaseEnd`/`DieRecorded`/`DieSilent`/`TearTail`）、`Respawn`、线上 3 个（`SendWire`/`LoseWire`/`ObserveWireEnd`）、读者 4 个（`ResetSeen`/`ReadNext`/`ApplyNext`/`ApplyWire`）、队列 2 个（`DrainQ`/`DropQ`）、回执 3 个（`StartInterval`/`AssertAll`/`ReturnWait`）、`Tick`。

## 我已自己认定的弱点（你们可以挑战这些判断本身）

1. **W12 恒真**：后件含 `\/ logK[n][i] # "empty"` 与 `\/ torn[n]`，`TearTail` 只污染最后一格，所以任何状态都成立。
2. **W1 被短路**：`ledger[n] = "nothing" \/ ledgerI[n] > 0`，`nothing` 这一格让绝大多数状态无条件通过；`ApplyWire` 又能不经日志填 ledger。
3. **W7 恒真**：`FeedQ` 只在 `ev[3] = len[n]` 且 `ev[2] = inc[n]` 时入队，入队后 `len` 只增，故后件不可驳。
4. **W8 恒真**：`<=` 而非 `=`。
5. **W6/W9 测不到**：`AssertAll` 单步既读证据又写结论，反例在动作集里没有路径。
6. **W5 无牙**：没有「日志回滚/重开」动作，`ReceiptSound` 无法被反驳。

## 分工

见你收到的邮件标题。每轮我汇总后进下一轮，直到全队写「本轮无新弱点」。
