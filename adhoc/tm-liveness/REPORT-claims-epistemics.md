# REPORT — claims-epistemics: W1–W5 的空洞性与可证伪改法

审计对象：WalSync 模型的五条断言（`adhoc/tm-liveness/WalSync.tla`，待写）。
审计基准：工作区 HEAD `a428582e`。凡标「代码」的行号均已在 HEAD 复核。
判定口径：一条断言只有在**存在一个使其为假的配置**时才是证据；否则是定义或恒真式。

| # | 断言（原写法） | 空洞原因 | 可证伪改法 | 代码行号 |
|---|---|---|---|---|
| W1 | 重放单调幂等 | 「只应用 `seq > cursor` 的记录」使「同 seq 不重复应用」成为定义推论，无可证伪内容 | 让 `seq` **不唯一**：同名重建后两个 incarnation 各自从 0 计 seq，per-name cursor 会整段丢弃新 incarnation 的早期记录 | `parent/team.ts:1079-1082`（名字仅在 removeTeammate 时释放）；`src/tests/context/team-lifecycle-incarnation.test.ts:132`（按名而非 incarnation 识别是已修过的缺陷类） |
| W2 | 账本恒为日志前缀的应用结果 | 若「日志」定义为读者所见则同义反复；且代码的账本**不是**前缀——它按 name 覆盖 | 建模 **torn tail**（半行 append）与**同名单等待内两次收尾**：`waitPhaseEnds` 是 `Map<name,…>`，第二次 `set` 覆盖第一次，前一段结局不可恢复 | `shared/mail.ts:130`（单次 `appendFileSync`，非整行原子）；`mail.ts:276-282`、`:292-294`（bad 分流正是承认半行存在）；`parent/team.ts:96`、`:813` |
| W3 | 唤醒丢失只影响延迟不影响收敛 | **无界即恒真**：对任意有限延迟都成立，等于没说；且收敛依赖固定轮询 | 改为 `WakeLossBoundedLatency`：丢 W 后至迟 `POLL` + 一次完整重放内收敛。`POLL = 5000`（ms） | `teammate-worker.ts:46`（`POLL_INTERVAL = 5000`）、`:1204`、`:1209`（两处 `setTimeout(POLL_INTERVAL)`） |
| W4 | 死亡可判定（无 terminal 记录 ≠ 还在跑） | 循环：弱否定式，只要允许「未知」即恒真；而真实死亡证据来自 **status 而非 WAL**，与「WAL 是唯一权威」互斥。**当前代码下不可成立**：exit/error handler 只写 status，不追加任何日志记录 | 要么放弃 W4，要么先让 exit handler 追加一条 `terminal(failed)` 记录，再断言 `Death ⇒ 日志内有可读结局` | `parent/team.ts:283-306`（exit：仅 `updateTeammateStatus`）、`:325-331`（error：同）；对照 `:412-476`（只有子进程**主动上报**才进账本） |
| W5 | 回执在任意交错下不断言不成立的事实 | 已被现实证伪三次，不是待证命题 | 三条已知 REFUTED 配置（见下表），须与 W5 同批复跑；若 W5 在模型中 HOLDS，只说明模型没收这些终态 | 见下表 |

## 已知 REFUTED 的对照配置（W5 的样板）

| 配置 | 被伪的事实 | 现状 |
|---|---|---|
| C-W5-a | 回执把「未知结局」单方向断言为未完成 | 仍是 `default: 'no terminal reason recorded — treat as unfinished'`；「未知」与「已判定未完成」被压成同一句。`tm_await.ts:293-294`（对照 `:273-281` 的 `deliveryText` 已能区分三态） |
| C-W5-b | 字面量 `N` 印进用户可见回执 | **已在 HEAD 修好**：`tm_await.ts:290` 现为 `` `blocked (no tool call in ${MAX_ALLOWED_NO_TOOL_TURNS_CAP + 1} consecutive turns)` ``。保留为本轮唯一「修好并被复跑证明」的样板 |
| C-W5-c | 完成分支丢弃投递结果、测试主动豁免该分支 | **已在 HEAD 修好**：`teammate-worker.ts:747-754` 已捕获 `delivered` 并在 false 时写 SYSTEM note；`liveness.test.ts` 的 `if (t.decision !== 'finish')` 豁免已消失，改为三条分支统一断言 `markTerminalAndIdle(reason, delivered)`（`:178`、`:191`） |

教训：C-W5-b/c 在上一轮被我判为「现存缺陷」，本轮已消失。**每条断言必须记录复跑它的 commit**，否则「REFUTED/HOLDS」会在下一轮变成无法追溯的断言。

## 前提审计（比五条更根本）

模型的共同前提「共享介质 = 每个 teammate 一个带单调 `seq` 的只追加文件，父进程维护 `cursor[n]`」，在 HEAD 上**不存在**：

- 状态通道是 IPC 消息 `terminal_reason` / `terminal_idle`，写入**进程内 Map**（`memory-store.ts:4-5` 明写「volatile … Data is lost when the process exits」），无文件、无 `seq`、无 cursor。
- 唯一的只追加文件是**邮箱**（`shared/mail.ts:111-130`），它承载「唤醒 + 正文」，不承载可重放的结局；其读取是 rename-then-drain（`mail.ts:223-233`），游标语义是「文件搬走」而非「seq 推进」。
- 因此 W1/W2 若照原写法 HOLDS，证明的是**一个尚未实现的设计**，对 shipped 代码零信息量。要么把前提改为「IPC 为准、日志为备份」，要么明确标注本模型是**目标态设计证明**，并在报告首页写明「不覆盖 HEAD 的 IPC 通道」。

## 最低验收线

1. 至少一条 liveness，带数值上界（`POLL` + 一次重放），不接受「有限延迟」。
2. 终态集含三项：torn tail、name 复用（incarnation 更替）、crash-after-write。
3. 每条断言配一个已知 REFUTED 的对照配置，且注明复跑 commit；无对照者结论记为「不可信」。
