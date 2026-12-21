# RingSync × IPC 生命周期 — 代码判定（rev-r6-ipc-lifecycle）

对象：工作区 HEAD（`e8feea5b`）的 `src/tools/tm_await.ts`、`src/context/parent/team.ts`、`src/context/shared/state-wal.ts`、`src/context/child/ipc-helpers.ts`。
判据：只读代码，不参考 lead 的模型结论。四个问题逐条给「成立 / 不成立 / 需取证」。

## 结论摘要

| # | 问题 | 判词 | 一句话 |
|---|---|---|---|
| 1 | 回执是否可能在区间关闭**之前**算定 | **不成立** | `getWaitPhaseEnds()`（`tm_await.ts:102`）与 `endWaitInterval()`（`:107`）之间没有任何 `await`，读的是区间存活期的最终快照。 |
| 2 | 回执说 "ended" 时账本是否可能被后续记录覆盖而无从察觉（S6 路径 A） | **不成立**（对账本），**成立**（对 `listTeammates` 的覆盖路径，见 §2.2） | 账本是**快照副本**，不是活引用；但 `terminal_idle` 这条 IPC 不带 `state`，绕过了环。 |
| 3 | 区间仍开着时是否可能返回 "nothing"（S7） | **不成立** | "nothing" 只在 `terminalReceipt` 里由「账本为空」产生，而账本为空 + 区间开着 ⇒ 没有任何结束事件，这与 "nothing" 语义一致；区间开着本身不产生 "nothing"。 |
| 4 | 父侧 `RingStateLog` 游标是否可能落后于已投影的状态（S11） | **成立，且比 S11 更糟** | 环的 `readSince`/`hasLostHistory` **在生产代码里没有调用者**，父侧只有 `acceptBatch`（`team.ts:453`）；因此不存在「游标落后」，而是**没有重放**这回事。 |

---

## 1. 回执是否可能在区间关闭之前算定 —— 不成立

调用顺序（`src/tools/tm_await.ts`）：

```
74   waitToken = ctx.team.beginWaitLedger(name);
75   const reason = await waitInSlices(ctx, name, explicitTimeout);   ← 唯一的 await
102  const phaseEnds = ctx.team.getWaitPhaseEnds();
107  ctx.team.endWaitInterval(waitToken);
110  return ... terminalReceipt(ctx, phaseEnds)
122  finally { ctx.team.endWaitInterval(waitToken); }
```

- 区间由 `beginWaitLedger`（`team.ts:834-843`）打开，`waitRecording = true`（`:842`）。
- `getWaitPhaseEnds`（`team.ts:938-940`）返回 `Array.from(this.waitPhaseEnds, ...)` —— **复制**一份，不是活引用。
- `:102` 与 `:107` 之间没有 `await`，也没有回调：Node 单线程里这两行之间不可能插入任何 `handleChildMessage` 的执行。所以「回执算定 → 区间关闭」是**原子**的（同步两行）。
- 反过来看「区间内的事件是否一定已记录」：`recordPhaseEndDuringWait`（`team.ts:873-883`）在 `waitRecording` 为假时直接 `return`（`:880`）。区间从 `:842` 到 `:107` 一直为真，`handleChildMessage` 的 `terminal_reason`（`:512`）与 `terminal_idle`（`:542`）都在这个窗口内调用它。

`waitInSlices`（`:142-190`）返回的那一刻到 `:102` 之间没有 `await`，`handleChildMessage` 只能跑在宏任务里，所以**不存在「已到达但尚未记录」的窗口**。判**不成立**。

（注意：这里「不成立」只覆盖**本进程内**的到达顺序。跨进程的 `process.send` 何时被父进程收下，与本问无关——那是「事件还没到」，不是「事件到了没记」。）

**唯一的例外路径（已核实，非本问核心）**：`waitInSlices` 内的 `ctx.team.awaitTeammates` 是唯一 `await`，其内部靠 `sleep(TICK_MS)` 推进（`team.ts` 的 `TICK_MS = 1000`）。被 ESC 中断的 wait 不会停止（`core.ts:1205-1211` 只 `unsubscribe`，不取消 operation），它的 `endWaitInterval` 会在自己的 timeout 后才执行。token 守卫（`team.ts:860-861`）让它无法关闭**后一个** wait 的区间——所以本问在**僵尸场景下也不成立**，靠的是 token 而不是时序。

## 2. 回执说 "ended" 时账本是否可能被覆盖 —— 分两半

### 2.1 对 `getWaitPhaseEnds()` 返回值：不成立

`terminalReceipt`（`tm_await.ts:226-282`）只读 `phaseEnds`（`:102` 的快照）。此后任何 `waitPhaseEnds.set`（`team.ts:882`）都改不到这份数组。
`forgetPhaseEndOnNewPhase`（`:924-926`）删的是**活 Map**，不影响快照。

⇒ 回执说 "ended" 之后，同一化身再写一条 `working` + 再结束，**不会**改已经返回的回执。S6 的路径 A（`done → AssertAll → working → ReturnWait`）在**这份代码**里不成立：`AssertAll`（模型动作）对应的是 `terminalReceipt`，它在 `:110` 才执行，而 `:107` 已关区间，`:107` 之后的 `working` 被 `:880` 拒绝。

### 2.2 但存在一条真正的「覆盖」路径：`terminal_idle` 不带 `state`

- 子侧 `sendStatus` 带 `state: record`（`ipc-helpers.ts:170`）；
- `sendTerminalReason` 带 `state: record`（`:199`）；
- **`sendTerminalIdle` 不带 `state`**（`:228`：`process.send({ type: 'terminal_idle', reason, delivery }, ...)`）。

父侧 `handleChildMessage` 只有在 `msg.state` 是合法记录时才 `acceptBatch`（`team.ts:451-455`），**否则直接进 `if (msg.type === 'terminal_idle')` 分支（`:518-547`），照样写 `MemoryStore` 与账本**。

后果：**终局结局这条记录永远不进环**。环的 `lastSeq` 停在最后一条 `status`，而终局已经在 `statuses`/`MemoryStore`/`waitPhaseEnds` 里投影了。这正是 S11 的形状（游标落后于已投影状态），但成因不是「游标没推进」，而是**这条路径根本不经过环**。

⇒ 判**成立**（针对环），且最小修法是**删掉这条旁路**，而不是补游标。

## 3. 区间仍开着时返回 "nothing" —— 不成立

"nothing" 在代码里只有一个来源：`terminalReceipt` 收到空数组时**整段省略**（`tm_await.ts:227`：`if (waitPhaseEnds.length === 0) return '';`）。

- 区间开着（`waitRecording = true`）且账本为空 ⇒ 这个窗口里没有任何 `terminal_reason`/`terminal_idle` 到达。
- `awaitTeammates` 的 `'all done'`（`team.ts` 的 `!live.some(t => t.status === 'working')`）可以在**队友从未结束过**的情况下成立（例如队友一直 `idle`），此时回执为空是**正确**的：没有任何 phase 在本次等待里结束。
- 模型里的 S7（`inInterval=TRUE` 却报 nothing）对应的是「区间里有结束但被丢了」。代码里这个形状不存在，因为记录与投影是同一个分支（`team.ts:512`/`:542` 各自紧跟 `MemoryStore` 写入），没有「先标区间、后丢记录」的路径。
- **真正的缺陷不在 nothing，而在相反方向**：`DieSilent` 那种「队友死了但没有任何终局记录」的情形，代码给出的是**空账本**（= 无结束），而 `awaitTeammates` 会报 `'failed'`（`team.ts` 的 `statuses` 为 `failed`）。回执与唤醒理由会**互相矛盾**（`'failed'` + 空 terminal 段），这是 S5/S7 的代码级真相，但它是**矛盾**而不是「nothing」。

⇒ 判**不成立**（"nothing" 本身不错报），**但同一处有一个 S5 型的矛盾**，见下。

**S5 型的代码事实**：`child.on('exit')`（`team.ts:296-330`）把 status 置 `failed`/`shutdown`（`:318`），**不调用 `recordPhaseEndDuringWait`**。于是等待被 `'failed'` 唤醒时，`getWaitPhaseEnds()` 里没有这个队友 ⇒ `terminalReceipt` 的 `waitPhaseEnds.length === 0` 直接返回 `''` ⇒ 回执**完全没有** terminal 段。这与你给的 S5「`asserted="nothing"` 却在区间内有结束」在**观测面**上等价：lead 看到 `'A teammate crashed'` + 没有任何 terminal 行。

## 4. 父侧游标是否落后于已投影状态（S11）—— 成立，且比 S11 更糟

`RingStateLog` 在父侧只有三处使用：

- `team.ts:135` 声明 `stateLogs: Map<string, RingStateLog>`
- `team.ts:402-410` `stateLogFor` 惰性创建
- `team.ts:451-455` `acceptBatch([incoming])` —— **唯一的写入**
- `team.ts:1183` `stateLogs.delete(name)`（`tm_remove`）

而 `readSince`（`state-wal.ts:197-199`）与 `hasLostHistory`（`:206-208`）在 `src/` 里**没有任何生产调用者**（`rg` 只命中 `src/tests/`）。
`clear()`（`:211-213`）同样无生产调用者。

⇒ 父侧从来没有「按游标重放」这一步。所谓同步就是「每条消息到一条，投影一条」，环退化成一个**去重集合**：

1. **S11 的具体形状**：`terminal_idle` 不经环（见 §2.2），所以 `lastSeq` 落后于已投影的终局；若将来有人用 `readSince(lastSeq)` 回填，**第一条回填的会是已过期的 `status`**，把 `MemoryStore` 的终局原因清掉（`applyIncomingState` 的 `status === 'working'` 分支，`team.ts:429-433`），回执与行状态分叉。
2. **更糟的一点**：`hasLostHistory`（`:206-208`）的判据是 `cursor < firstSeq - 1`。父侧**从来没有 cursor**，所以「丢了历史」这件事在父侧永远不会被检测到。环容量 `DEFAULT_RING_CAPACITY = 64`（`:39`）是**唯一的保留策略**，超过 64 条后 `admit` 静默 `splice`（`:183-190`），父侧既不知道也不需要知道——因为没有重放，环的存在意义只剩去重。
3. **去重本身也有前提缺口**：`accept`（`:161-167`）拒绝 `record.seq <= this.lastSeq`。若一条记录**先于**它的前驱到达（`sendTerminalIdle` 走的是独立 `process.send`，与 `sendStatus` 无顺序保证），`lastSeq` 会被这条新记录直接推到高处，**前驱从此被拒**（`record.seq <= lastSeq`）——即使前驱随后到达。这不是「游标落后」，是**游标越过**，方向与 S11 相反，但同样是「父侧看到的状态不是子侧真实历史」。

⇒ 判**成立**。

---

## 最小修法（只描述改哪一步，不改代码）

**修 1（针对 §2.2 / §4，优先级最高）：让终局也进环。**
`src/context/child/ipc-helpers.ts:222-234` 的 `sendTerminalIdle` 里补 `state: nextStateRecord({ kind: 'terminal', reason, delivery })`，与 `sendTerminalReason`（`:197-200`）完全一致。
**为什么这是最小修法**：父侧 `handleChildMessage`（`team.ts:451-455`）已经在 `msg.state` 合法时先 `acceptBatch` 再投影，补上后终局自动走上与 `status` 同一条路，`lastSeq` 不再落后。**一处改动，父侧零改动。**

**修 2（针对 §2.2 的重复投影）：`terminal_idle` 分支只保留「环外的兜底」。**
补上 `state` 之后，`team.ts:518-547` 的 `terminal_idle` 分支会在 `:451-455` 已投影的前提下**再投影一次**。`recordPhaseEndDuringWait` 是幂等的（`Map.set`），`MemoryStore` 也是覆盖写，所以**行为正确但重复**；若将来 `applyIncomingState` 加了非幂等副作用，这里就会双触发。建议在 `:517` 之前判 `if (isStateWalRecord(msg.state)) return;`——即「带记录的终局已在上面处理完」。

**修 3（针对 §3 的 S5 型矛盾）：`exit` 处理器补一条终局记录。**
`src/context/parent/team.ts:296-330` 的 `child.on('exit')` 里，在 `:318` 设置 status 之后追加 `this.recordPhaseEndDuringWait(name, 'gave_up' /* 或新增 'died' */, 'failed')`。
**为什么不是修 `terminalReceipt`**：回执要回答的是「这个区间发生了什么」，而死是区间内最该被报告的事件之一；在**记录端**补一条比在**呈现端**猜一条更可靠（呈现端没有 `delivery` 事实可用）。
若不想扩大 `TeammateTerminalReason` 的取值域，最小版本是 `reason: 'gave_up'` + `delivery: 'failed'`，并在 `terminalReceipt` 的措辞里区分「gave up」与「died」——那需要 `terminalReasonText`（`tm_await.ts:288-300`）加一支，属于第二步。

**修 4（针对 §4 的点 3，可选）：`accept` 不要因高 seq 提前推进 `lastSeq`。**
`state-wal.ts:157-167` 的 `accept` 若收到 `seq > lastSeq + 1`，当前实现直接把 `nextSeq` 推过去。最小改法是**保留 gap 记录**（`admit` 时允许空洞，`lastSeq` 取 `max`，但 `hasLostHistory` 用「最小缺失 seq」而不是 `firstSeq` 判断）；这属于设计选择，不影响前三条的结论。

---

## 附：四处「模型有、代码没有」的对应物（供 RingSync 对齐）

| 模型对象 | 代码事实 | 证据 |
|---|---|---|
| `ledger`（活值，会被后续记录覆盖） | `waitPhaseEnds` 是 **Map**，但回执读的是**快照副本** | `tm_await.ts:102` + `team.ts:938` |
| `inInterval`（区间开着） | `waitRecording` + `waitRoster` + `namedWaitTarget` 三重条件 | `team.ts:874-881` |
| `cur`（读者游标） | **不存在**；`RingStateLog` 有 `lastSeq` 但没有 per-reader cursor | `state-wal.ts:117-131`、`rg readSince` 无生产调用者 |
| `closed`（证据固化为结论） | **不存在**；`terminalReceipt` 单步读快照并生成文本 | `tm_await.ts:110` → `:226` |
