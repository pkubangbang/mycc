# C3 — 回执语义与等待区间（S1–S8）· doc-contract

方向：新协议义务，不是现状诊断。四列格式。

**TLC 读数来源**：`WalSync.tla` 冻结快照 **19695 字节 / SHA256 前16位 `FDA24480C6254933` / mtime 13:30:01**（基线 37747:7740）。
配置：`Names={a,b} MaxLen=2 MaxInc=2 MaxQ=1 MaxStep=5`；A 变体 = `SOURCE=log / KEY=name+inc / DEATH=recorded / VISIBLE=log`。
上表 A 列 S1/S2/S3/S6 已在 19695 快照上重测（此前数字产自 18255 快照，已作废）；S4/S5 仍为 18255 读数，需在新哈希上重跑。
冷跑必须带 `-cleanup -metadir <独立目录>`；否则并发/残留 `states\` 会让 TLC 报 `when reading pool file N (StatePoolReader.run)` 并留下 0 字节日志（S7/S8 正因此两次未取得读数）。

| 断言 | 一句中文（主语=代码对象） | 新协议落地位置 | 违反时 lead/用户看到 | 状态 | A 变体 | C 变体 |
|---|---|---|---|---|---|---|
| S1 | `waitPhaseEnds` 只回答本次等待区间内发生的结束，不重报上一区间 | `team.ts:765-773`（开口即 `clear()`）；`:784` 明写 entries are PRESERVED，需分会话项/本轮项 | 第二次 `tm_await` 复用第一轮结果，回执说「completed」而这一轮队友还没结束 | 部分 | **VIOLATED 82627:23731** | 83839 级（旧快照） |
| S2 | 区间内记录到的结束必须出现在回执里，不得沉默 | `team.ts:804-813` 接受条件 → `tm_await.ts:226` `terminalReceipt` | 回执整段 Terminal outcomes 缺失，或只写「(no delivery recorded)」；lead 无法判断完成还是卡住 | 部分 | **VIOLATED 30976:9948** | 31300 级（旧快照） |
| S3 | 回执说「无结束」必须对日志为真，而非只对父进程的 Map 为真 | `tm_await.ts:241-262` 三段措辞；权威侧 append-only 日志【待建】 | 回执写「Every waited-for teammate completed」，而该次结束从未落盘，进程重启后整段历史消失 | 待建 | **VIOLATED 1387:635** | 1389 级（旧快照） |
| S4 | 回执报告的结束必须属于当前化身的写者，不跨化身继承 | `team.ts:278/286/326` `processes.get(name)!==child` 守卫；`:813` 的 key 仍只有 name | 同名重建后旧化身结果被报成新化身的，lead 据此提交了没有发生过的工作 | 待建 | **VIOLATED 230651:59944** | **VIOLATED 228655:58729** |
| S5 | 回执必须在返回前物化：返回时刻不许还有未裁决的区间成员 | `tm_await.ts:100-108`（先 `endWaitInterval` 再 `terminalReceipt`） | 回执同时含「unobserved」与「nothing」，或同一队友出现两行；lead 读到自相矛盾的结论 | 部分 | **VIOLATED 1389:635** | **VIOLATED 1389:635** |
| S6 | 区间不能比它的写者活得久：写者已死必须裁决，不许继续挂着等 | `team.ts:283` `child.on('exit')` 只改 status，不清 `waitPhaseEnds` | `tm_await` 等到超时，回执只说「Timeout waiting for teammates」，不说队友已退出 | 待建 | **VIOLATED 82:66** | **VIOLATED 82:66** |
| S7 | 撕裂尾不是记录，不得把崩在半条 append 上的位置报成结束 | 无（append 原子性未写成契约） | 回执报「completed」而邮箱无此信，报告永久丢失且无痕迹 | 待建 | 未取得（见下） | 未取得 |
| S8 | 回执读位置不得越过可解析前缀 | `tm_await.ts:241`；日志侧无「可解析长度」概念【待建】 | 回执引用半条 JSON，reason 渲染为空，显示「no terminal reason recorded」 | 待建 | 未取得（见下） | 未取得 |

## 读数解读（这是本组真正的内容）
1. **六条全部被驳，且 A/C 两种键的状态数几乎相同**（19695 快照上 S1 82627 vs 旧 83674、S2 30976 vs 31270、S4 230651 vs 228655）——说明这些回执义务的失效**与游标键无关**，`KEY` 不是原因，回执本身的口径才是。
2. **S3 与 S5 状态数完全相同（均 635 distinct，generated 差 2）**：两条在当前模型上是**同一个谓词**。「回执说 nothing 但日志有结束」与「返回时还有未裁决成员」在 `AssertAll` 同步取证据+写结论的写法下不可区分。lead 已采纳「`pending` 消解拆成 `Resolve(n)`」，拆完后 S5 才获得独立反驳力。
3. **S6 只有 82:66** —— 反例极浅（4 步内），说明「写者死亡后区间仍武装」在模型里是一步可达的，不是深路径巧合。
4. **S4 已带 `logI[n][i] = inc[n]` 条件仍被驳 230651:59944**：`Respawn`（`WalSync.tla:196-208`）只把 `ledgerI` 清零、保留 `ledger`，并把 `cur[<<n,inc+1>>]` 设为 `len[n]`；`ledgerI[n]=0` 与 `ledger[n]="done"` 并存，正是 W1 在总表 §5.1 登记的成因。S4 与 W3 是同一缺陷的两个表述。

## S7/S8 未取得读数（根因已定位）
两次失败形态相同：TLC 报 `Error: when reading pool file N (StatePoolReader.run)` 且日志为 0 字节。原因不是 cfg，而是**状态池未隔离**——并发或残留的 `states\` 目录被复用了。改用 `-cleanup -metadir <独立目录>` 后可正常跑（S3/S6 即以此复现）。S7/S8 需在新哈希上补跑。

复现一条（冻结快照）：

```
cd adhoc/tm-liveness
java -cp D:\dev\mycc\.mycc\temp\tla\tla2tools.jar tlc2.TLC -cleanup -metadir D:\dev\mycc\.mycc\temp\audit\dc\m-S3 -config f-A-S3.cfg C3receipt.tla > rv-S3.log
```

cfg 模板：`CONSTANT Names={a,b} MaxLen=2 MaxInc=2 MaxQ=1 MaxStep=5 SOURCE="log" KEY="name+inc" DEATH="recorded" VISIBLE="log"`。

## 状态分布
部分 3（S1/S2/S5）/ 待建 5（S3/S4/S6/S7/S8）/ 已实现 0。
结论：C3 组没有任何一条由现有代码完整承载；凡需 append-only 权威日志的一律【待建】，与 lead 给的映射一致（`logK/logI/len/cur/seen` 无对应物）。
