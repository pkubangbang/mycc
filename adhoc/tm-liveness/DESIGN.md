# Lead ⇄ Teammate 通信协议 —— 经 TLA+ 模型检查的设计文档

> **状态**：模型 `TeammateLiveness.tla` 已冻结；本文档每一格判决都来自 `adhoc/tm-liveness/`
> 下的日志文件，可独立重跑。
> §0 / §1.4 / §3 引用的 `文件:行` 锚点是 **HEAD `7d8e037b`（未修复的基线）**，用于描述缺陷；
> §3 的 P1–P6 **已实施**在 `fix/tm-liveness` 的工作区改动中（实施后的锚点见
> `docs/misc/plan-protect-mail-to-liveness.md` 的 Safeguard Points 表）。
>
> 工件：`TeammateLiveness.tla`（唯一规格）、`TeammateLivenessUnbounded.cfg`（基线）、
> `TeammateLivenessBounded.cfg`（本设计）、`rerun-unbounded-full.log` / `rerun-bounded-full.log`
> （两份正式判决，带 `-coverage 1`）、`cell-<claim>-<mode>.cfg|log`（逐断言判决）。

---

## 0. 问题：现象与根因

**现象**（现场 session `1d71b53e…`，队友 `verifier-01`）：队友转录 2078 行里
`Request a time budget from lead via mail_to(...)` 出现 **1359 次**、`#requestConclusion` 出现 **771 次**；
同一时刻 lead 卡在 `tm_await(verifier-01, timeout=600000)` 上。即：队友永不进 `idle`、永不发完成信，
lead 只能靠自己的超时收回控制权。

**根因**（`src/context/teammate-worker.ts`，HEAD `7d8e037b` 行号，已逐条核对）：

| 行 | 现状 | 后果 |
|---|---|---|
| `:56` | `let budgetSent = false;` —— **进程级闩锁** | 一旦置真永不复位 |
| `:703-705` | `if (eta && eta > 0) { budgetSent = true; … }` —— 只有 `mail_to(eta>0)` 成功才置真 | 从不调用工具的队友永远为假 |
| `:628-630` | `if (!budgetSent) { note('REMINDER', 'Request a time budget …') }` | 预算提醒**先于**完成出口 |
| `:633` | `else if (!ctx.todo.hasOpenTodo()) { … mailTo + enterIdleState }` | 完成出口被 `budgetSent` **门控** |
| `:554` / `:625` / `:643` / `:650` | 这些分支末尾 `continue` | 没有任何计数在有限回合内收口 |

这条链就是 §2.3 基线配置推翻的那条**环**：`work → reminded → work → reminded → …`，
三个终态（`completed` / `blocked` / `gaveup`）在基线下**全部不可达**。

---

## 1. 协议规格

角色 **L**（lead）、**T**（一个 teammate）。一个**回合** = T 产生一次 LLM 输出、执行其间所有工具调用、
回到等待下一步。`continue` 结束一个回合，下一次 LLM 调用开始**新回合**——模型里的 `RemindedToWork`
就是这条边。

### 1.1 T → L 的三类消息

| 消息 | 通道 | 必填 | 语义 |
|---|---|---|---|
| **Budget** | `mail_to(name="lead", eta=<整数秒>)` | `eta` ∈ 1..86400 的整数 | 「我还要这么久」；可重复发送续期 |
| **Completion** | `ctx.team.mailTo('lead', 'Teammate phase completed', <正文>)` | **无 eta** | 「这一段交付完了」，不依赖 eta、不依赖任何前置消息 |
| **Progress** | `ctx.core.brief('info','progress', …)` | — | 只观察、不唤醒（走 `type:'log'`，不进邮箱） |

**支点**：完成信走 `ctx.team.mailTo`，签名 `mailTo(name, title, content, from?, eta?)`
（`src/context/child/team.ts:105`，`eta` 可选），**不是** `mail_to` 工具。
所以「派活时要求 ETA」与「队友永不卡死」可以同时成立。

### 1.2 T 的状态机（模型中的 `tstate` + `budgetSent` + `nudges`）

```
                    有内容、无工具调用
   work ───────────────────────────────▶ completed   (FinishFirst：完成信 + idle)
     │  budgetSent = FALSE
     │  且 nudges <= MaxNudges
     ├──────────────▶ reminded ───────────────────────▶ blocked    (Bounded：nudges = MaxNudges)
     │                   │
     │                   ├── Bounded：nudges < MaxNudges ⇒ RemindedToWork（下一回合）
     │                   └── Unbounded：RemindedToWork / RepeatReminder 都可行 ⇒ 永远绕回 work
     └─ 空回合耗尽 ──▶ gaveup   (EmptyTurnGivesUp：空输出 ≠ 完成)
        └─ 工具轮 ──▶ budgetSent 置真（模型外，见 §2.5.6）
```

**注意基线的形状**：它**不是**「卡在一个没有出边的 `reminded` 里」，而是「**绕着一个环永远转**」——
`RemindedToWork` 在基线恒真，所以 `reminded` 有出边，只是这个出边通向下一回合、下一回合又回到提醒。
真正的缺陷是**终态不可达**（无界环），因此证明必须针对可达性。

每个终态 = **T 已 `enterIdleState()`、`terminalReason` 已写、终局通知已入 lead 邮箱**，是系统的**静止态**。
三者分开建模的意义：`'all done'` 唤醒对三条分支一视同仁，lead 只能靠 `terminalReason` 区分
「干完了」与「被放弃了」。

### 1.3 两条硬规则（= §2 证明的命题）

- **R1 完成出口先于提醒，且不受任何前置消息门控。**「有内容、无工具调用、无 open todo」的回合就是完成，
  直接写完成信并进 `idle`。
- **R2 提醒有界，且到上限时回合必须收口**（`FinishAtCap` 当完成 / `ForcedIdle` 强制 idle）。
  形式化方式是可启用性 + 可达图的穷举，见 §2.2 CLAIM 2 与 §2.4。

### 1.4 L 侧（`tm_await`）的等待规则（锚点已核对 HEAD）

1. 显式 `timeout` → 硬上限，只调一次（`src/tools/tm_await.ts:102-105`）。
2. 已声明 `eta` 且未过期 → 绝对 deadline，切片轮询并随新 `eta` 顺延（`:112-119`，`getTeammateEtaDeadline` 在 `:96`）。
3. 无声明 → `DEFAULT_TIMEOUT_MS = 300_000`（`:18`、`:112`）。
4. 超时是**最后手段**：`case 'timeout'` 在 `:140`；正常路径必须是完成信唤醒 L。

---

## 2. TLA+ 模型检查

### 2.1 模型与两份配置

一份规格 `TeammateLiveness.tla`；两份配置只差 `REMINDER_MODE`（`MaxNudges=2`、`LeadWaits=TRUE` 相同）：

| 配置 | `REMINDER_MODE` | 断言 | 建模对象 |
|---|---|---|---|
| `TeammateLivenessUnbounded.cfg` | `"Unbounded"` | `TypeOK`、`DoneUnreachable` | **基线**（HEAD 的 worker） |
| `TeammateLivenessBounded.cfg` | `"Bounded"` | `TypeOK`、`DoneUnreachable`、`StuckReminded`、`LeadNotStarved`、`CapLeadsToTerminal`、`TerminalIsNotified` | **本设计** |
| `cell-<断言>-<mode>.cfg`（6 份） | 每份固定一侧 | `TypeOK` + **恰好一条**断言 | 逐断言判决，避免一条断言掩盖另一条 |

`LeadNotStarved` **不在两份正式 cfg 里**，只由 `cell-LeadNotStarved-*.cfg` 断言（它两侧都按构造成立，
放进正式 cfg 只会稀释信号）。

**模型里没有回合预算**：`turns` / `repeats` 是 `Nat`，`Next` 里没有回合守卫（理由见 §2.5.1）。
**有限性来自 `VIEW` 商掉状态身份**：TLC 按 `VIEW` 商掉状态身份，于是两个无界计数器被商出状态，
两侧的图都变成**有限**的——这是判决能终止、能从「超时」变成「真判决」的原因。

### 2.2 五条断言及其证明力

| 断言 | 形式 | 模式守卫 | 它能说什么 |
|---|---|---|---|
| `DoneUnreachable` | `tstate \notin Terminal` | **无** | **唯一的非空真对照**：同一条谓词，基线侧 HOLDS（三终态都不可达），本设计侧 VIOLATED（到达 `completed`） |
| `CapLeadsToTerminal` | `(Bounded ∧ cap) => ENABLED (FinishAtCap ∨ ForcedIdle ∨ OpenTodoAtCap)` | `Bounded` | 本设计的补充义务：cap 态**存在**且出口落在终态；本设计侧 cap 态确实可达（`cell-CapLeadsToTerminal-Bounded.log`，见 §2.4），基线侧空真 |
| `StuckReminded` | `tstate = "reminded" => 至少一条离开它的转移被启用` | **无** | 全称那一半：没有「卡在 `reminded`」的可达状态（本设计 46/37 图上成立，基线侧空真） |
| `LeadNotStarved` | `lastTimeout => tstate \in Terminal` | **无** | 两侧都按构造成立（`LeadWait` 永不被启用）；只是 INV-5 的表述，**不算证据** |
| `TerminalIsNotified` | `tstate \in Terminal => notified` | **无** | W1 的形式对应物：每个终态都**已通知 lead**，且 lead 能区分 completed / blocked / gaveup；基线侧空真（无终态可达） |

（历史：模型曾有过 `NoExitFromReminded`（禁 `reminded` 这个**合法瞬态**，只证明「提醒出现过」）、
`TeammateFinishes`（与前者**逐字相同**却被称「否定」）、`StuckIfCapped`（同样禁合法瞬态），
以及 `NoStutter`（`repeats` 被 `VIEW` 商出状态身份后两侧都 HOLDS，已不作为断言）。
`CapClosesTheTurn` 也已被删除并换成 `CapLeadsToTerminal`：`ForcedIdle`/`OpenTodoAtCap` 与
`FinishAtCap` 的守卫和效果相同，那条 `ENABLED FinishAtCap` 的蕴含**按形状就成立，信息量为零**。
**当前 5 条断言没有任何一条是另一条的重写**。）

**`DoneUnreachable` 为什么是这次设计的关键**：缺陷不是「某个动作被禁止」也不是「某个瞬态不合法」，
而是**终态不可达**。这个谓词直接命名了出事的那个状态集合，且两侧用**同一个**公式求值：

- 基线：穷举（`6 generated / 2 distinct`，`exit=0`）⇒ 终态不在可达集里 ⇒ 队友永不发终局通知。
- 本设计：`2 states` 就到达 `completed`（`FinishFirst`）⇒ 断言被推翻 ⇒ **终局通知真的发出了**。

**为什么不是单一 `done`**：`completed` / `blocked` / `gaveup` 是 worker 自己的
`TeammateTerminalReason` 三个取值。`enterIdleState()` 在三条终局分支上都会唤醒 lead 的 `tm_await`
（`parent/team.ts` 的 `'all done'`），所以**丢失的从来不是唤醒，而是原因**——被放弃的队友与干完的队友
在 lead 眼里一模一样。把三态压成一个 `done`，`TerminalIsNotified` 这条断言**根本无法书写**；
纯改名不够，必须新增 `notified` 变量。

**CLAIM 2 为什么写成可启用性**：TLC 的 `INVARIANT` 必须是状态谓词（不许 primed、不许时序算子）。
cap 态是**合法且必然出现**的瞬态，若写成「禁止 cap 态」就会把合法瞬态也禁掉，使本设计自证失败。
`ENABLED` 在前状态求值，所以 `(在 cap) => ENABLED …` 是合法 INVARIANT。

**CLAIM 2 不说什么**：`ENABLED` 是**存在**量词（「存在一条后继是终态」）。实测：注入「到 cap 却停在
`reminded`」的变异后，该断言**不报违反**——这正是它不能单独使用的原因。全称的那一半由 `StuckReminded`
与可达图本身保证：本设计在 cap 处 `RemindedToWork` 被禁用（`nudges < MaxNudges` 不成立），
cap 态的后继只有 `FinishAtCap` / `ForcedIdle` / `OpenTodoAtCap`，全部直达终态。

### 2.3 判决矩阵（**实测，每格一份 `cell-*.log`**）

复现（在 `adhoc/tm-liveness/` 下）：

```
java -XX:+UseParallelGC -cp ../../.mycc/temp/tla/tla2tools.jar tlc2.TLC `
     -cleanup -coverage 1 -config <cfg> TeammateLiveness.tla > <log>
```

起始配置是判决的一部分：`TodoOpenAtStart = FALSE` 是事故形态（从未开 todo，空回合守卫先触发），
`TRUE` 是第二饥饿路径（todo 未关，完成出口被 `hasOpenTodo` 挡住）。两条路径各跑一遍，
否则后者的 cap 断言只是空真。

| 配置 | 起始 todo | 判决 | 状态 |
|---|---|---|---|
| `TeammateLivenessUnbounded` | 无 | `DoneUnreachable` **HOLDS**、`TerminalIsNotified` **HOLDS（空真）**（无终态可达 ⇒ 也永不通知） | 14 generated / 5 distinct |
| `TeammateLivenessBounded` | 无 | `DoneUnreachable` **VIOLATED**（`FinishFirst` 2 步到 `completed`，`notified=TRUE`） | 2 / 2 |
| `cell-TerminalIsNotified-Bounded` | 无 | **HOLDS**（每个终态都通知了 lead，`notified` 覆盖 43 次） | 50 / 43 |
| `cell-TerminalIsNotified-Unbounded` | 无 | **HOLDS 空真**（基线到不了任何终态） | 14 / 5 |
| `cell-CapLeadsToTerminal-Bounded` | 无 | **HOLDS**（cap 态可达，出口全是终态） | 50 / 43 |
| `cell-StuckReminded-Bounded` | 无 | HOLDS（无「卡在 `reminded`」的状态） | 50 / 43 |
| `cell-StuckReminded-Unbounded` | 无 | HOLDS **空真**（旧机制到不了 cap） | 14 / 5 |
| `cell-OpenTodo-Bounded` | **有** | `DoneUnreachable` **VIOLATED**（cap 收口到 `blocked`） | 5 / 5 |
| `cell-OpenTodo-Unbounded` | **有** | `DoneUnreachable` **HOLDS**（永远在 open-todo 提醒里打转） | 3 / 2 |
| `cell-LeadNotStarved-{Bounded,Unbounded}` | 无 | HOLDS（按构造，INV-5 的表述，不作证据） | 50 / 43、14 / 5 |

> **`DoneUnreachable` 的「HOLDS / VIOLATED」方向不是笔误**：这条断言说的是「**任何**终态都不可达」。
> 基线**必须** HOLDS（缺陷就在此）；本设计**必须** VIOLATED（证明终态真的被到达）。
> 本表是 2026-12-20 按当前规格（三终态 + `notified`）复跑的实测值；旧的一轮（单一 `done`）的
> 状态数是 46/37 与 2/2，与现在的 50/43 不同，是因为 `Terminal` 集合与 `notified` 新增了状态维度。

**一份已修的建模错误（实测发现）**：把空回合守卫的「放弃即终态」无差别放在两侧时，
**基线也到达了 `done` 时代的终态**（13 generated / 6 distinct，当时的单一终态）。实测表明旧代码（`:590-613`）耗尽
`MAX_EMPTY_TURN_RETRIES` 后只是继续再提示、并不进 idle——该出口属于修复侧。
现在 `EmptyTurnGivesUp` 带 `REMINDER_MODE = "Bounded"` 守卫，基线回到「任何终态都不可达」。

**两份正式配置的全量判决**（2026-12-20 复跑，`tlc-unbounded-full.log` / `tlc-bounded-full.log`，均带 `-coverage 1`）：

```
UNBOUNDED（基线）  exit=0
Model checking completed. No error has been found.
14 states generated, 5 distinct states found, 0 states left on queue.

BOUNDED（本设计）  exit=12
Error: Invariant DoneUnreachable is violated.
2 states generated, 2 distinct states found, 0 states left on queue.
State 2: <FinishFirst>   → tstate = "done"
```

> **指纹提示不是本次的失效模式**：TLC 每次运行都会打印
> `Estimates of the probability that TLC did not check all reachable states because two
> distinct states had the same fingerprint: val = 4.3E-19`。这是碰撞概率上界（指纹位数远大于
> 个位数的状态数），不是发现了碰撞；判定的前提是 `0 states left on queue`——搜索队列被清空，
> 即整图穷举完成。两次运行都用 `-cleanup` 起跑，没有复用旧指纹状态。

**基线侧的可达图（`tlc-unbounded-full.log`，`-coverage 1`）**：

```
<FinishFirst>: 0:0   <EmptyTurnRetry>: 3:9   <EmptyTurnGivesUp>: 1:3
<BudgetNudge>: 1:6   <RemindedToWork>: 0:1   <RepeatReminder>: 0:1
<FinishAtCap>: 0:0   <ForcedIdle>: 0:0
```

`FinishFirst 0:0` ⇒ 完成出口在基线里**一次都没被执行**，这就是事故的直接证据；
`BudgetNudge 1:6` 与 `RemindedToWork 0:1` 一起证明 worker 在 `work ⇄ reminded` 里绕圈。
`EmptyTurnRetry 3:9` 说明空回合守卫在基线里也确实跑过——但它**没有出边**
（`EmptyTurnGivesUp` 仅修复侧启用），所以它不构成「基线已修好」的反证。

### 2.4 本设计的完成路径与 cap 收口（`-coverage 1`）

**主路径 —— 完成出口（`tlc-bounded-full.log`，同时断言 `DoneUnreachable`）**：

```
<FinishFirst>: 1:3   <EmptyTurnRetry>: 0:0   <EmptyTurnGivesUp>: 0:0
<BudgetNudge>: 0:0   <RemindedToWork>: 0:0   <FinishAtCap>: 0:0
```

`FinishFirst 1:3` ⇒ 本设计**由 P1 收口**：完成出现在预算提醒之前，且不被 `budgetSent` 门控；
TLC 在 2 个状态内就撞上 `done`，`DoneUnreachable` 因此被推翻——这就是「完成信真的发出」的证据。
这个 cfg 先被 `DoneUnreachable` 打断，所以它**走不到 cap 态**（`FinishAtCap 0:0`），
它不能用来证明 cap 路径。

**cap 收口路径 —— 由只断言 `CapLeadsToTerminal` / `StuckReminded` 的 cell 配置给出**：

```
<FinishFirst>: 2:2   <BudgetNudge>: 2:2   <RemindedToWork>: 1:1
<RepeatReminder>: 0:0 <FinishAtCap>: 1:1   <ForcedIdle>: 0:1
```

- `BudgetNudge 2:2` / `RemindedToWork 1:1` ⇒ 预算提醒与下一回合都在图里，本设计的
  「提醒有上限」路径**确实可达**，不是空跑。
- `FinishAtCap 1:1` ⇒ **cap 收口路径真的被执行过**：`nudges` 走到 `MaxNudges`，cap 态在可达图里存在
  （`50 generated / 43 distinct`）。这正是 `CapLeadsToTerminal` 在本侧非空真的原因。
- `ForcedIdle 0:1` 与 `FinishAtCap` 守卫与效果相同（P2 的两个结果），模型无需也无法区分，
  因此覆盖证据只引用 `FinishAtCap 1:1`。
- **为什么必须换 cfg**：`TeammateLivenessBounded.cfg` 同时断言 `DoneUnreachable`，它在 2 个状态处
  就终止，永远到不了 cap。cap 义务由专门只断言这一条的 cell 配置承担。
- **全称那一半由 `StuckReminded` 补上**：`CapLeadsToTerminal` 只是存在量词，`StuckReminded`
  （`tstate = "reminded" => 至少一条离开它的转移被启用`）在同一张 50/43 图上成立，
  所以「cap 不会把队友钉死」有存在量与全称两条实证，而不是靠「后继恰好只有两条」的口头论证。

### 2.5 为什么这构成证明，以及边界

1. **没有回合预算，但必须只商掉计数器**：第一版模型给 `turns`/`repeats` 加了 `FwdBound=4`。实测发现
   TLC 把 `TypeOK` 当 INVARIANT 检查，于是状态在回合中途就撞上 `turns <= FwdBound` 而被 `TypeOK` 杀掉，
   断言本身根本没被求值（日志写的是 `Invariant TypeOK is violated`）。删掉预算后计数器无界，
   必须靠 `VIEW` 把计数器商出状态身份，否则基线图无限、任何判决都退化成超时。
   **`VIEW` 的边界就是「只商掉没有断言提到的变量」**：`VIEW View` 是
   `<<tstate, nudges, budgetSent, todoOpen, emptyRetries, awaiting, lastTimeout>>`——`turns`/`repeats`
   被商掉，而 `nudges` 必须保留，因为 `CapClosesTheTurn` 的前提正是 `nudges = MaxNudges`；
   `todoOpen` 与 `emptyRetries` 同理：前者的两个取值是两条不同的饥饿路径，后者决定
   空回合守卫是否已达上限，商掉任一个都会把两条路径合并成一个状态。
   实测反例：把 `VIEW` 写成 `tstate`（连 `nudges` 一起商掉）会让本设计的图缩成 `6 generated / 3 distinct`、
   `FinishAtCap 0:0`，cap 态**根本不存在**，于是 `CapClosesTheTurn` 在**两侧都是空真**。
   现在这份 `VIEW` 下 cap 态可达（`FinishAtCap 1:1`）。
2. **反例可对齐现象**：基线的 `FinishFirst 0:0` 与 `work ⇄ reminded` 的绕圈，与现场转录症状一致。
3. **通过侧跑到过关键动作**：§2.4 的 `FinishFirst 1:3` + 2 状态即达 `done`。
4. **`done` 是完成不是死锁**：`CHECK_DEADLOCK FALSE` 是有意的——`done`（idle + 完成信入队）本就静止。
   非完成的缺陷由 `DoneUnreachable` 在基线侧**穷举确认**，所以关掉死锁检查不隐藏东西。
5. **不写成 `~>`（leads-to）**：基线 stutter 会无限生成状态，leads-to 需要公平性，要么不终止、
   要么靠人为 `CONSTRAINT` 截断——截断会把 bug 从状态空间里删掉。
6. **模型未覆盖的分支（显式声明，不是悄悄丢掉）**：
   - **工具轮**（`:703-705` 置 `budgetSent`）：不在模型内。一次工具成功调用之后这个缺陷就不再触发，
     所以模型只覆盖「从不调用工具的队友」。代价是「工具轮本身会不会自旋」没有模型证明。
- 空回合保护与有 open todo 的无工具轮**已在模型内**（`EmptyTurnRetry` / `EmptyTurnGivesUp` /
   `OpenTodoNudge` / `OpenTodoRepeat` / `OpenTodoContinue` / `OpenTodoAtCap`），由
   `TodoOpenAtStart = TRUE` 的配置单独判决。

---

## 3. 基线代码应如何修改（P1–P6 已实施；本节锚点 = HEAD `7d8e037b`，描述的是改前形状）

> 主体落在 `src/context/teammate-worker.ts`，外加提示词与 `tm_await` 两处增强。
> 每条只动被指出的那几行附近，不做顺手重构。

### P1（必须）完成出口先于预算提醒，且不被门控

`:628-643` 现状：

```ts
if (!budgetSent) {
  triologue.note('REMINDER', 'Request a time budget from lead via mail_to(...)');
} else if (!ctx.todo.hasOpenTodo()) {
  ctx.team.mailTo('lead', 'Teammate phase completed', assistantMessage.content || '');
  const result = await enterIdleState(triologue);
  if (result === 'shutdown') { process.exit(0); }
  continue;
}
```

改为（顺序：完成 → 有界提醒，提醒不再独占回合）：

```ts
// 1) 有内容、无工具调用、无 open todo ⇒ 完成。不看 budgetSent。
if (!ctx.todo.hasOpenTodo() && (assistantMessage.content || '').trim().length > 0) {
  ctx.team.mailTo('lead', 'Teammate phase completed', assistantMessage.content || '');
  const result = await enterIdleState(triologue);
  if (result === 'shutdown') { process.exit(0); }
  continue;
}
// 2) 预算提醒：饱和计数
if (!budgetSent && budgetNudges < MAX_BUDGET_NUDGES) {
  budgetNudges++;
  triologue.note('REMINDER', 'Request a time budget from lead via mail_to(...)');
}
// 3) 落到本回合正常的收尾，不再提前 continue
```

> 模型里 P1 的对应物是 `FinishFirst`，它在 Bounded 侧 `1:3`，在基线侧 `0:0`。

### P2（必须）提醒有界，且上限回合收口

**已实施**（`src/context/teammate-worker.ts:74-75` 常量、`:377` 计数器、`:683` streak 收口、
`:710` 预算提醒饱和）：

```ts
const MAX_BUDGET_NUDGES = 3;
const MAX_NO_TOOL_STREAK = 4;
let budgetNudges = 0;
let noToolStreak = 0;
```

两个计数器在完成分支与 cap 分支都重置，所以被新邮件唤醒的下一阶段有全新的配额；
任一达限即 `notifyLeadInBestEffort(...)` 一次并 `enterIdleState()`，而不是把同一段文本再喂回模型。

> **证明强度限定**：正式 Bounded 配置先被 `DoneUnreachable` 打断，`FinishAtCap` 覆盖必然是 `0:0`，
> 所以 P2 的 cap 义务不由它证明。cap 出口的证据在只断言这一条的
> `cell-CapClosesTheTurn-Bounded.cfg`：`14 states / 13 distinct`，`FinishAtCap 1:1`、
> `RemindedToWork 1:1`、`ForcedIdle 0:1`——cap 态真的可达、出口真的开启。即便如此，
> `CapClosesTheTurn` 仍只是**存在量词**；「每条路径都离开 cap」由可达图本身保证。
> `noToolStreak`（`:647-650`）是**同形的兄弟路径**，§2.5.6 已列为模型缺口——它未被证明。

### P3（建议）心跳不再被预算门控

**已实施**（`src/context/teammate-worker.ts:415` 置 `workStarted`、`:812` 换门控）；
`:813` 的文案对未报预算者改为 `… , budget not declared`。

### P4（建议）提示词不得自相矛盾

**已实施**：`src/loop/prompts/teammate.ts` 保留 `MUST be a mail_to … with an eta`，并补一句
「`mail_to` 不可用（被拒或指令禁止）时不要把时间耗在提醒上——把交付物写在回复正文里，
无 open todo 的纯文本回合的结尾会被自动寄给 lead，完成信不需要 eta」；
`src/loop/prompts/lead.ts:208` 禁止把「不调用 `mail_to`」写进任务书（INV-4）。

### P5（建议）`tm_await` 超时回执可诊断

**已实施**：`src/tools/tm_await.ts` 的 `teammateEvidence(ctx, name)` 在 `reason === 'timeout'` 时
附每位队员的 `status` 与 `getTeammateEtaDeadline(name)`；没有声明 ETA 的会显式写成
`no ETA declared (mail_to(eta=…) never accepted)`。

### P6（建议）文档

**已实施**：`docs/context/child-context.md` 补两句——**完成信不依赖 eta**、**提醒有界且必须收口**，
并注明心跳由 `workStarted` 门控。

### 回归测试（已实施）

- `src/tests/context/teammate-worker-liveness.test.ts`（6 例）：源码形状断言——完成分支早于
  预算提醒；提醒受 `MAX_BUDGET_NUDGES` 守卫且不再 `continue`；`noToolStreak` 达限落到
  `enterIdleState`；心跳不含 `budgetSent &&`；被拒绝的 `mail_to` 不 latch `budgetSent`。
- `src/tests/loop/prompt-teammate.test.ts`（3 例）与 `src/tests/loop/prompt-lead.test.ts`（3 例）：
  P4 的两句提示词各有断言，6/6 绿。
- `src/tests/tools/tm_await.test.ts`（10 例，含 2 例新增）：超时回执含 teammate status 与 deadline。

---

## 4. 审查证据（同一缺陷的独立复核）

`reports/rv-ctx-R{1..5}.md` 对 `src/context/**` 的裁决与 §0/§3 指向同一处：

| 报告 | 结论 |
|---|---|
| `rv-ctx-R1.md` | R1-6：`:628` 的 `!budgetSent` + `continue` 排在完成出口 `:633` 之前 → 未报预算者永不到达完成信与 `enterIdleState` |
| `rv-ctx-R2..R5.md` | 该处在审查期间被修复后复核为 FIXED；并指出 `:713` 若用 `return` 会退出整个 `teammateLoop`（只能门控闩锁） |
| `rv-ctx-R5.md` | 余两条 P2：`teammate-worker.ts:703` 只判 `eta > 0` 而 `child/team.ts:121` 要求整数；`teammate-worker.ts:646` 有 open todo 的无工具轮**无上限**（即 P2 的 `MAX_NO_TOOL_STREAK`） |

这些报告描述的是审查过程中被提出、（当时）被改动的位置，锚点都是**未修复的基线**。
`AUDIT-SUMMARY.md` 记录了审查期间对 `src/**` 的改动曾被全部回退；随后 P1–P6 作为正式实施重新落到
`fix/tm-liveness` 的工作区，实施后的锚点与回归测试见 `docs/misc/plan-protect-mail-to-liveness.md`。

---

## 5. 一页速查

| 问题 | 现状（HEAD `7d8e037b`） | 本设计 | 模型证据 |
|---|---|---|---|
| 队友能否完成？ | 不能：`done` 不可达，worker 在 `work ⇄ reminded` 环里转（前提是队友从不调用工具） | 完成先于提醒、不门控（P1） | 基线 `DoneUnreachable` HOLDS（穷举 6/2）、`FinishFirst 0:0`；本设计 `DoneUnreachable` VIOLATED（2 状态），`FinishFirst 1:3` |
| 提醒有上限吗？ | 预算提醒没有（`:628-630`）；有 open todo 的无工具轮也没有（`:647-650`） | `MAX_BUDGET_NUDGES` / `MAX_NO_TOOL_STREAK`，上限回合收口（P2） | cap 出口可达且开启：`cell-CapClosesTheTurn-Bounded.log` 的 `14/13`、`FinishAtCap 1:1`、`RemindedToWork 1:1`；`CapClosesTheTurn` 仍只是**存在量词** |
| lead 靠什么醒来？ | 常常只能靠 `tm_await` 超时 | 完成信；超时仅作兜底且可诊断（P5） | `LeadNotStarved`（表述，非证据） |
| 证明的边界在哪？ | — | — | 无回合预算 + `VIEW` 只商掉 `turns`/`repeats`（保留 `nudges`，否则 cap 断言两侧空真）；P2 的 cap 义务只有存在量词 + 可达图；`noToolStreak` 未建模（§2.5） |
