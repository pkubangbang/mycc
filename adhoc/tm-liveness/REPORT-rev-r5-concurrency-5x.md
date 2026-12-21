# C4 — 并发、化身边界与双写者（K1–K8）

模块：`C4concurrency.tla`（自包含，不 EXTENDS `WalSync.tla`，因为该文件正被 lead 编辑）
配置：`c4-base.cfg`（默认 = 新协议）+ `c4-<claim>-<override>.cfg`（反驳变体）
运行：`java -cp .mycc/temp/tla/tla2tools.jar tlc2.TLC -config <cfg> -metadir .mycc-tlc3 -deadlock C4concurrency.tla`

## 默认参数读数（全部 HOLDS，同一状态空间）

`Names={"a"}, MaxLen=3, MaxInc=2, MaxQ=2, MaxStep=5, SOURCE="log", KEY="name+inc",
DEATH="recorded", VISIBLE="log", STALE="absent", SHAREDFILE="shared", READERS="single",
TEAR="on", TORN_FIX="repair", RESPAWN_CLEARS="yes", STAMP="on",
REPLAY_SCOPE="incarnation", RETURN_GUARD="armed", RESPAWN_TEAR="drop"`

K1–K8 全部 HOLDS，**149439 generated : 35952 distinct**（同一搜索空间，逐条单独跑）。

## 八条断言（四列）

| # | 一句中文 | 新协议在这一处的落地位置 | 违反时 lead/用户会看到什么 | 状态 |
|---|---|---|---|---|
| K1 | 一条日志里，记录所属的化身号不随位置下降 | 待建：每次 append 带 incarnation；现有最近似物是 `team.ts:278/286/326` 的 `processes.get(name) !== child` 守卫，它只挡父进程侧投递 | `tm_await` 回执把「上一化身 completed」当成本次等待的结局，而日志里最后一条是旧号写的 | 部分：守卫已有，记录的化身号【待建】 |
| K2 | 重放游标不得停在日志末尾之外 | 待建：游标本身不存在（模型 `cur`，代码无对应物）。现有唯一账本是 `waitPhaseEnds`（`team.ts:96`） | 回执恒为「nothing / 什么都没发生」，因为每条新记录都被判为「已应用」 | 待建 |
| K3 | 日志为空时游标必须回到原点 | 已实现的一部分：`beginWaitLedger` 用 `waitPhaseEnds.clear()`（`team.ts:766`）在每次等待开始时归零；但**日志/游标一侧无对应动作** | 同一份「已应用」记录跨等待残留：第二次等待报第一次的结局 | 部分 |
| K4 | 账本里的每个结局都必须有一次读把它读上来 | 待建：`recordPhaseEndDuringWait` 直接把 IPC 内容写进账本（`team.ts:442` / `:473`），中间没有可重放的日志可读 | 回执说「completed / delivered」，而磁盘上没有任何一条记录支撑它（重启后无法复现） | 待建 |
| K5 | 返回的回执必须已物化，不得是 pending | 已实现：`beginWaitLedger` 铸造 token（`team.ts:765-776`），`endWaitInterval(token)` 只接受持有者（`:790-793`），`tm_await.ts:107/122` 传 token；僵尸等待不能再关闭新区间 | 一次被 ESC 打断的等待在后台跑完，把新等待的回执清空 ⇒ 用户看到「New mail arrived.」后面没有任何终局行 | 已实现（token 方案） |
| K6 | 可读区间里的每个位置都必须是一条真记录 | 部分：`mail.ts:276-311` 已把撕裂尾分到 `badmail-*.jsonl` 并从 unread 移走；但「撕裂尾之后再追加」会让洞落在**中间**，而 `ReadableLen = len-1` 只把最后一位当洞 | 回执少一条结局，且没有任何日志行说明它丢了（记录被静默越过） | 部分 |
| K7 | 账本里的结局必须由当前化身的记录产生 | 待建：`Respawn`/`tm_create` 不清 `waitPhaseEnds`，只有 `beginWaitLedger` 清（`team.ts:766`） | 同名重建后第一次 `tm_await` 立刻报「completed」，而新队友一个字都还没写 | 待建 |
| K8 | 每条可读记录都必须带写者身份 | 待建：`terminal_idle` 只带 `reason`+`delivery`，无化身号（`child/ipc-helpers.ts:186`） | 同 K1 的现场：无法区分「哪个 incarnation 说的」，回执只能按名字归并 | 待建 |

## 每条的反驳变体（全部实测）

| 断言 | 反驳它的变体 | 读数 | 状态数 |
|---|---|---|---|
| K1 | `STALE="present"`（旧化身在被判死后又 append 一条） | REFUTED | 931:514 |
| K2 | `SHAREDFILE="reset"`（teardown 截断日志、游标不动） | REFUTED | 536:296 |
| K3 | `SHAREDFILE="reset"` | REFUTED | 536:296 |
| K4 | `SOURCE="wire"`（从唤醒通道取结局） | REFUTED | 52:44 |
| K5 | `READERS="dual"` + `RETURN_GUARD="raw"` | REFUTED | 10:8 |
| K6 | `TORN_FIX="overwrite"`（撕裂位被后来的 append 写过去） | REFUTED | 53:37 |
| K7 | `REPLAY_SCOPE="log"` + `RESPAWN_CLEARS="no"` | REFUTED | 982:535 |
| K8 | `STAMP="off"`（不带身份的记录） | REFUTED | 7:7 |

**K7 在 `STALE="present"` 下仍 HOLDS（161005:38952）**，这是有信息量的：僵尸写者只会让日志里的号下降（K1 死），不会让**已应用的**结局错属于当前化身——要杀死 K7 必须同时去掉重放的化身过滤，这正是它的真实义务。

## 认识论自查（避免恒真）

- **K1 / K6 / K8** 的力来自写者侧三条独立动作（`StaleAppend` / `TornTail`+`TornTail` 后追加 / `UnstampedAppend`），不是从 `Write` 的定义里读出来的。
- **K2 / K3** 只有在「日志可被复位」这个维度存在时才不是空话；我把它做成常量 `SHAREDFILE`，默认 `shared`（不重置）时两条都 HOLDS，`reset` 时都被驳。**代码里这个复位是真实存在的**（`mail.ts:96` `fs.truncateSync`，由 `tm_remove` 调用），所以这不是假想维度。
- **K4** 在 `SOURCE="log"` 下接近构造性成立（`ApplyNext` 要求 `i > cur`），它的实际内容就是「读者不得从唤醒通道取结局」；`SOURCE="wire"` 把它驳掉，这是它唯一有意义的反驳方向。
- **K5** 的力来自 `Reader2ClearsReceipt` 这个独立动作，不是 `ReturnWait` 的定义。

## 未证实项（单列，不下结论）

- `StaleAppend` 是否真的会发生：我给出的形状是「`tm_remove` 软停不 kill（`team.ts:1094-1099`）→ 子进程仍在 `enterIdleState` 的 5s 轮询（`teammate-worker.ts:1144-1210`，`POLL_INTERVAL=5000`）→ `tm_create` 因行已删而立刻成功」。我没有实际跑一次进程来确认那条在途 append 会落到同一文件；只能确认**代码路径上没有互斥**。
- 「撕裂尾之后再追加」的洞：`mail.ts` 的注释（`:276-278`）说明分类是为「不把残行粘到下批」；若 append 落在残行之后，残行留在中间，`ReadableLen=len-1` 仍只遮最后一位。我没有构造出真实文件来复现。
