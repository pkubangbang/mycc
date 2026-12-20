# Plan: Protect the Liveness of `mail_to` in the Teammate Loop

> **状态：已实施。** P1–P6 全部落在工作区（`fix/tm-liveness` 分支，未提交），
> `pnpm lint` 与全量 `vp test run src/tests` 均为绿。本文档的 `文件:行` 锚点指向**实施后**的代码；
> 「HEAD `7d8e037b`」行号只出现在 §Problem / §Root Cause 的历史描述里。
> TLA+ 规格与判决见 `adhoc/tm-liveness/`（DESIGN.md 是规格的说明文档，本文件是改动清单）。

## Problem

1 个 lead + 1 个 teammate 的常规配置下，队友可以永远不进入 `idle`，
lead 只能靠 `tm_await` 自己的超时（默认 5 分钟；显式 `timeout` 时按传入值）
拿回控制权。实测现场（`D:\proj\left-to-solve`，session
`1d71b53e-5a2c-4f36-aeff-60c3fa311a3f`）：verifier-01 的转录 2078 行里，
`Request a time budget from lead via mail_to(...)` 出现 1359 次、
`#requestConclusion` 出现 771 次，从第 77 行开始；同一时刻 lead 转录的
seq 750 是一次 `tm_await(verifier-01, timeout=600000)`。

## Root Cause

`src/context/teammate-worker.ts` 的「无工具调用」分支把**预算提醒**排在
**完成出口**之前（HEAD `7d8e037b`）：

- `:626` `if (!budgetSent) { note('REMINDER', 'Request a time budget …'); continue; }`
- `:634` `else if (!ctx.todo.hasOpenTodo()) { mailTo('lead', 'Teammate phase completed', …); enterIdleState(…) }`

`budgetSent` 只在 `:704` 由 `mail_to(eta>0)` 置真。任何让队友无法（或被明令
禁止）调用 `mail_to` 的情形——例如任务书里写了「不调用 `mail_to`」——都会
把 `budgetSent` 永久钉在假值，完成出口永远不可达。模型每轮输出的
「我不执行该提醒」+ `#requestConclusion` 被循环原样再喂回去，构成纯文本
自我激励：没有工具调用、没有 `idle`、没有任何事件能唤醒 lead 的等待。

同源的第二个无界分支：`:645` 有 open todo 且无工具调用时只注入提醒、无上限。

## Invariants

- **INV-1 活性不依赖遥测**：从回合结束到 `enterIdleState()` 之间，不存在
  「必须成功发出某条非必要消息」才能通过的条件。
- **INV-2 提醒不得自我上锁**：模型无法满足的 REMINDER 必须在有限轮内失效，
  并把队友落到终态（完成 / idle）。
- **INV-3 ETA 仍是强制输入**：lead 靠 `eta` 协调，`mail_to` 的 eta 校验
  （缺 / 非整数 / 超 86400 秒）保持原样。
- **INV-4 指令不得互相矛盾**：系统层不得既要求又禁止 `mail_to`→lead。
- **INV-5 等待到期必须可诊断**：`tm_await` 超时回执携带队友存活证据。

## Constraints

- **核心循环逻辑不得搬出 `src/context/teammate-worker.ts`**：loop 自包含。
  保护点都是该文件内部的分支顺序与有界计数。
- **ETA 不可降级**：`src/tools/mail_to.ts` 的 `isTeammateToLead` 三段校验不动。

## Key Fact That Makes This Work

完成信走的是 `ctx.team.mailTo('lead', 'Teammate phase completed', content)`，
不是 `mail_to` 工具：`src/context/child/team.ts` 的签名是
`mailTo(name, title, content, from?, eta?)`，`eta` 可选，只有 `eta>0` 才额外发
`eta_update` IPC。因此**完成信与 `idle` 都不依赖 eta**，修正顺序即可让
「ETA 必须」与「队友永不卡死」同时成立。

## Safeguard Points（已实施）

| 点 | 文件 / 位置（实施后） | 改动 |
|---|---|---|
| P1 | `src/context/teammate-worker.ts:665` | 顺序固定：完成出口（`ctx.team.mailTo('lead', 'Teammate phase completed', …)` → `enterIdleState`）**先于**预算提醒，且不再受 `budgetSent` 门控；完成后重置两个有界计数器 |
| P2 | 同文件 `:74-75`、`:377`、`:683`、`:710` | `MAX_BUDGET_NUDGES = 3`、`MAX_NO_TOOL_STREAK = 4`；`noToolStreak > MAX_NO_TOOL_STREAK` 时先 `mailTo('lead', 'Teammate phase blocked', …)` 再 `enterIdleState()`（模型的 `OpenTodoAtCap`：终态必须可被 lead 观察到，只翻 status 不算）；预算提醒至多注入 3 次，之后改为一句 SYSTEM 说明而不再 `continue` 成自环 |
| P3 | 同文件 `:415`、`:812` | 心跳由 `workStarted` 门控（`:411` 的主循环入口置真），不再依赖 `budgetSent`；未报预算时文案为 `budget not declared` |
| P4 | `src/loop/prompts/teammate.ts`、`src/loop/prompts/lead.ts:208` | 保留 `MUST be a mail_to … with an eta`，补「`mail_to` 不可用时以回复正文交付，完成信不需要 eta」；lead 派活禁止写「不调用 `mail_to`」 |
| P5 | `src/tools/tm_await.ts` | 超时回执附队员 `status` 与 `getTeammateEtaDeadline`（`teammateEvidence`） |
| P6 | `docs/context/child-context.md` | 补「完成信不依赖 eta」「提醒有上限」两句，并注明心跳由 `workStarted` 门控 |

## Model Checking

规格：`adhoc/tm-liveness/TeammateLiveness.tla`，一份规格、多个配置。常量区分两侧：

- `REMINDER_MODE` —— `"Unbounded"` = 旧机制（`budgetSent` 门控 + 每轮重发提醒 + cap 处无出口），
  `"Bounded"` = 新机制（完成出口先于提醒且不受门控 + 提醒饱和于 `MaxNudges` + cap 收口到 `done`）。
- `TodoOpenAtStart` —— `FALSE` = 事故形态（从未开 todo，空回合守卫先触发），
  `TRUE` = 第二饥饿路径（todo 未关，完成出口被 `hasOpenTodo` 挡住）。**两条路径各有自己的对照**，
  否则后者的 cap 断言只是空真。
- `MaxNudges = 2`（模型界，对应实现 `MAX_BUDGET_NUDGES = 3`）、`MaxEmptyRetries = 3`
  （对应 `MAX_EMPTY_TURN_RETRIES = 3`）、`LeadWaits = TRUE`。

运行（在 `adhoc/tm-liveness/` 下执行，控制台流重定向到文件）：

```
java -XX:+UseParallelGC -cp ../../.mycc/temp/tla/tla2tools.jar tlc2.TLC `
  -cleanup -coverage 1 -config <cfg> TeammateLiveness.tla > <log>
```

### 断言与判决

判据是**安全性断言**，不是 leads-to（原因见 `DESIGN.md` §2.5.5）。判决矩阵（全部实测，队列均清空）：

| 配置 | 起始 todo | 退出码 | 判决 | 状态 |
|---|---|---|---|---|
| `TeammateLivenessUnbounded` | 无 | 0 | `DoneUnreachable` 成立：完成信永不发出 | 14 generated / 5 distinct |
| `TeammateLivenessBounded` | 无 | 12 | `DoneUnreachable` 被推翻：`FinishFirst` 2 步到 `done` | 2 / 2 |
| `cell-CapClosesTheTurn-Bounded` | 无 | 0 | `CapClosesTheTurn` 成立 | 46 / 37 |
| `cell-StuckReminded-Bounded` | 无 | 0 | `StuckReminded` 成立：没有卡在 `reminded` 的状态 | 46 / 37 |
| `cell-StuckReminded-Unbounded` | 无 | 0 | 空真（旧机制到不了 cap） | 14 / 5 |
| `cell-OpenTodo-Unbounded` | **有** | 0 | `DoneUnreachable` 成立：永远在 open-todo 提醒里打转 | 3 / 2 |
| `cell-OpenTodo-Bounded` | **有** | 12 | 被推翻：cap 收口到 `done` | 5 / 5 |

三条断言的证明力：

| 断言 | 形式 | 它证什么 |
|---|---|---|
| `DoneUnreachable` | `tstate /= "done"`，无模式守卫 | 唯一的两面对照：同一公式，旧机制成立、新机制被推翻 |
| `CapClosesTheTurn` | `nudges = MaxNudges => (ENABLED FinishAtCap ∨ ENABLED OpenTodoAtCap)` | 两条饱和路径的出口都开启（存在量词） |
| `StuckReminded` | `tstate = "reminded" => 至少一条离开它的转移被启用` | CAP 的全称那一半：不许停在 cap。修复侧全图成立；旧机制侧**空真**，如实标注而非当证据 |
| `LeadNotStarved` | `lastTimeout => tstate = "done"` | INV-5 的表述；两侧按构造成立，不作证据 |

**一处已修的建模错误（实测发现）**：把空回合守卫的「放弃即终态」无差别放在两侧时，旧机制
也能到达 `done`（13 generated / 6 distinct）。实测表明旧代码（`:590-613`）耗尽
`MAX_EMPTY_TURN_RETRIES` 后只是继续再提示、并不进 idle——该出口属于修复侧。
现在 `EmptyTurnGivesUp` 带 `REMINDER_MODE = "Bounded"` 守卫，旧机制回到「`done` 不可达」。

`CapClosesTheTurn` 与 `StuckReminded` 只在只断言它们自己的 cell 配置里能看到 cap 态，
因为正式 Bounded 配置在 2 个状态处就被 `DoneUnreachable` 打断。

实际输出（2026-12-20 复跑，`tlc-unbounded-full.log` / `tlc-bounded-full.log`）：

```
# Unbounded（EXIT=0）
Model checking completed. No error has been found.
<FinishFirst>: 0:0   <EmptyTurnRetry>: 3:9   <EmptyTurnGivesUp>: 1:3
<BudgetNudge>: 1:6   <RemindedToWork>: 0:1   <RepeatReminder>: 0:1
14 states generated, 5 distinct states found, 0 states left on queue.

# Bounded（EXIT=12）
Error: Invariant DoneUnreachable is violated.
State 2: <FinishFirst>   → tstate = "done"
2 states generated, 2 distinct states found, 0 states left on queue.
```

### 为什么这构成证明

1. **基线非空。** 旧机制的可达图是 `FinishFirst 0:0`（完成出口一次都没执行）加
   `work ⇄ reminded` 的环（`BudgetNudge 1:6`、`RemindedToWork 0:1`、`RepeatReminder 0:1`），
   与现场症状一致；队列清空，说明这是整图判定而不是截断。空回合守卫在旧机制里也跑到过
   （`EmptyTurnRetry 3:9`），但它**没有退出边**（`EmptyTurnGivesUp` 只在新机制启用），
   所以它不构成「旧机制已修好」的反证。
2. **修复侧到达完成态。** 新机制在 2 个状态内由 `FinishFirst` 到达 `done`，
   `DoneUnreachable` 因此被推翻——这就是「完成信真的发出」。
3. **cap 收口不是空跑。** 在只断言 `CapClosesTheTurn` 的 cell 配置里 cap 态可达（46/37），
   且 `StuckReminded` 在同一图上成立——存在量词与全称量词各有一条实证。
4. **第二饥饿路径有自己的两面对照。** 起始就有 open todo 时，旧机制 3/2 到不了 `done`，
   新机制 5/5 到达。这条路径原先只是「模型缺口」，现在是判决。
5. **两配置共用同一转移关系。** 差别只在常量（`REMINDER_MODE` / `TodoOpenAtStart`），所以
   「旧成立、新被推翻」只能归因于机制，而不是判据被改写。
6. **`done` 是完成而非死锁。** `CHECK_DEADLOCK FALSE` 是有意的：`done` = 已 `idle` + 完成信已入队，
   静止即完成。非完成的缺陷由 `DoneUnreachable` 在旧机制一侧穷举确认。

### 判据的性质（为什么不写成 leads-to）

断言是**安全性**（状态集合的包含关系），不是 `~>`。缺陷的形状决定了这样更严格：

- 缺陷是「`done` 在旧机制下**不可达**」，这是可达性问题，被 `DoneUnreachable` 精确表达。
- 若写成 `awaiting ~> tstate = "done"`，就必须引入公平性；而旧机制的 stutter 会**无限**生成新状态
  （提醒计数无界），公平性下的反证要么不终止，要么得靠人为 `CONSTRAINT` 截断——
  截断本身会把 bug 删掉。
- 有限性由 `VIEW` 商掉 `turns` / `repeats` 得到；`nudges` 必须保留在 `VIEW` 里，
  否则 cap 态与低于 cap 的状态被合并，`CapClosesTheTurn` 会在两侧都空真。

### 边界（不夸大）

- 模型覆盖「无工具调用」这一个分支的**全部四条出口**（空回合守卫、完成出口、open-todo 分支、
  预算提醒）与 `tm_await` 的等待/醒来。**工具轮、IPC 传输、心跳、提示词文本不在模型内**。
- 工具轮出模型是有理由的：一次成功的工具调用会 latch `budgetSent`，之后本次事故的机制无法触发。
  但它意味着「工具轮本身会不会自旋」没有模型证明，只有源码形状测试与 `tm_await` 的证据约束。
- `MaxNudges = 2` / `MaxEmptyRetries = 3` 是模型的有限界，与实现里的 `MAX_BUDGET_NUDGES = 3` /
  `MAX_EMPTY_TURN_RETRIES = 3` 是同一机制的不同取值；`MAX_NO_TOOL_STREAK = 4` 由
  `MaxNudges = 2` 代表同一饱和形态。
- `CapClosesTheTurn` 是存在量词（「存在一条后继是出口」）；所有量词那一半由 `StuckReminded` 提供，
  它约束「`reminded` 状态必须有离开它的转移」。两者都成立才等于「cap 不会把队友钉死」。

## Regression Tests

- `src/tests/context/teammate-worker-liveness.test.ts`（源码形状断言，6 例）：完成分支早于
  预算提醒；预算提醒受 `MAX_BUDGET_NUDGES` 守卫且不再 `continue`；`noToolStreak` 达限后
  `enterIdleState`；心跳不含 `budgetSent &&`；被拒绝的 `mail_to` 不 latch `budgetSent`。
- `src/tests/loop/prompt-teammate.test.ts`（3 例）：`MUST be a mail_to` 与 `with an eta` 仍在，
  且含「`mail_to` 不可用则以回复正文交付、完成信不需要 eta」的兜底句。
- `src/tests/loop/prompt-lead.test.ts`（3 例）：lead prompt 含「不调用 `mail_to`」禁令，
  并仍记录 `mail_to` + `tm_await` 的同步模式。
- `src/tests/tools/tm_await.test.ts`（10 例，含 2 例新增）：超时回执含队员状态与 deadline；
  非超时回执不含。

## 验证记录

- `pnpm lint`：408 文件格式正确，331 文件无告警/规则/类型错误。
- `pnpm exec vp test run src/tests`：1324 套件，4765 通过，0 失败，55 跳过（含本计划新增的
  `teammate-worker-liveness`、`prompt-teammate`、`prompt-lead` 三个文件）。
- TLA+：`tla2tools.jar`（`.mycc/temp/tla/`，TLC 缓存；不属于交付工件），
  `TLC2 Version 2026.12.16.022133`，OpenJDK 21；规格、配置与全部日志在 `adhoc/tm-liveness/`。
  复跑必须带 `-cleanup`（或先删 `states/` 与 `*_TTrace_*`），否则 TLC 复用旧指纹状态，结果不可信。
