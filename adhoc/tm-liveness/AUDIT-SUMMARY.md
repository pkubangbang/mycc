# 审查台账 — adhoc/tm-liveness 审计

> **范围更正（用户中途两次指令，以最后一条为准）**
> 1. 审查对象 = 当前工作区（用户在 R1 明确：**不含最近一次提交 7d8e037b 的 diff**）。
> 2. 用户随后指出：**「我只需要有关 adhoc/tm-liveness 的审计」**、**「你越界了：我说过不要动 mycc 的代码」**、**「其他的代码变更你要回退掉，只保留设计文件」**。
>
> 因此 R1–R5 的**交付物** = 本目录的审计工件。R1–R5 期间对 `src/**` 做出的改动已用
> `git checkout --` 逐个还原（18 个文件，见文末「回退记录」）。

## 审查期终态（R5 收尾时）

| 项 | 值 |
|---|---|
| 基线提交 | `7d8e037bac7f7d75774ed7ea89524787c8b64127`（*revert: remove the #requestPriority tailslug entirely*） |
| 最终提交号 | **无** —— R5 收尾时未产生新提交，工作区回到基线内容，仅新增本目录与 `docs/misc/plan-protect-mail-to-liveness.md` 两个未跟踪文档 |
| 最终轮 | **R5** |
| 最终裁决 | **5/5 APPROVE**（rd. rv-loop / rv-core / rv-tool / rv-ctx / rv-web，均晚于最后一次改码） |
| 代码改动 | **R1–R5 期间全部回退**（用户指令），审计结论作为记录保留在本目录 |
| `git status --porcelain`（R5 收尾时） | `?? adhoc/tm-liveness/`、`?? docs/misc/plan-protect-mail-to-liveness.md` |

### 五份 R5 裁决（原文锚点）

```
adhoc/tm-liveness/reports/rv-ctx-R5.md:4   APPROVE
adhoc/tm-liveness/reports/rv-core-R5.md:3  ①VERDICT —— APPROVE
adhoc/tm-liveness/reports/rv-tool-R5.md:5  APPROVE
adhoc/tm-liveness/reports/rv-web-R5.md:2   APPROVE
adhoc/tm-liveness/reports/rv-loop-R5.md:5  APPROVE
```

## 后续：P1–P6 作为正式实施落到 `fix/tm-liveness`

R5 之后，`docs/misc/plan-protect-mail-to-liveness.md` 的 P1–P6 被**重新实施**（不是 R1–R5 的改动集，
只有 6 个文件），当前工作区状态：

```
 M docs/context/child-context.md
 M src/context/teammate-worker.ts
 M src/loop/prompts/lead.ts
 M src/loop/prompts/teammate.ts
 M src/tests/tools/tm_await.test.ts
 M src/tools/tm_await.ts
?? adhoc/tm-liveness/
?? docs/misc/plan-protect-mail-to-liveness.md
?? src/tests/context/teammate-worker-liveness.test.ts
?? src/tests/loop/prompt-teammate.test.ts
?? src/tests/loop/prompt-lead.test.ts
```

这一实施**不属于本台账的审计范围**（R1–R5 审的是被回退的那套改动），它的验证记录在
`docs/misc/plan-protect-mail-to-liveness.md` 的「验证记录」一节：
`pnpm lint` 干净、全量 `vp test run src/tests` 4766 通过 / 0 失败 / 55 跳过、TLA+ 判决按 §2.3 复跑。

之后按用户指令「plan 向证明对齐、代码向 plan 对齐」，TLA+ 规格被补全（原先把空回合守卫与
有 open todo 的无工具轮当作「建模缺口」），并据此补了两处代码：

- 规格新增 `todoOpen` / `emptyRetries` / `MaxEmptyRetries` / `TodoOpenAtStart` 与六条转移
  （`EmptyTurnRetry`、`EmptyTurnGivesUp`、`OpenTodoNudge`、`OpenTodoRepeat`、`OpenTodoContinue`、
  `OpenTodoAtCap`），新增断言 `StuckReminded`，并把 `CapClosesTheTurn` 扩展到两条 cap 出口。
- 实测发现「空回合放弃即终态」只属于修复侧（旧代码耗尽 `MAX_EMPTY_TURN_RETRIES` 后继续再提示），
  `EmptyTurnGivesUp` 因此带 `REMINDER_MODE = "Bounded"` 守卫。
- 代码补上模型的 `OpenTodoAtCap`：`noToolStreak` 达限时先 `mailTo('lead', 'Teammate phase blocked', …)`
  再 `enterIdleState()`——只翻 status 不足以让 `tm_await` 知道这一段是完成还是卡住。

## 后续：审计收敛后的施工（W1–W5）

审计（7 名独立复核者 + 可读性审计）收敛后，`fix/tm-liveness` 上又落了一轮施工，规格与代码一起向
「终局必须可观察」对齐：

- **W1 终局可观察性**：新增 `TeammateTerminalReason = 'completed' | 'blocked' | 'gave_up'`、
  `Teammate.terminalReason?` 与 `memory-store.ts` 的 `updateTeammateTerminalReason`（与
  `updateTeammateStatus` 分开存，避免崩溃路径继承陈旧原因）；三个终局分支各调一次 `markTerminal`，
  且**写原因在翻状态之前**。`tm_await` 的 `'all done'` 回执逐条列出该原因——`enterIdleState` 本来就会
  唤醒 `tm_await`（`parent/team.ts` 的 `'all done'`），丢失的是原因而不是唤醒。
- **W2 行为回归网**：把分支顺序与计数语义抽成纯函数 `src/context/teammate-no-tool-decision.ts`
  的 `decideNoToolCall`，副作用仍留在 worker。`teammate-worker-liveness.test.ts` 从「源码文本断言」
  改为只保留不可替代的顺序性形状断言；新增 `teammate-no-tool-decision.test.ts` 用真值表覆盖
  分支优先级与计数器（含「删掉 blocked 分支的 idle 仍能检测到」）。
- **W3 计数器**：`startTime` 只在主循环入口随 `workStarted` 初始化（原先只在首个 `mail_to(eta>0)`
  赋值，未报预算的心跳会报 `Date.now()-0 ≈ 1.79e9` 秒）；`noToolStreak`/`emptyTurnRetries` 的注释
  统一为「连续 / 工具调用清零」，偏一由纯函数的 `>=` 语义吸收。
- **W4 通知合并**：阻塞路径原发两封（WARNING + blocked）到同一 `unread-lead.jsonl`，即同一事件投递两次，
  现合并为一封 `sendTerminalMail`，note 按 `delivered` 双措辞。
- **W5 规格**：单 `done` 拆为 `completed` / `blocked` / `gaveup` 三终态并新增 `notified` 变量，
  新增 `TerminalIsNotified`（`tstate \in Terminal => notified`，即 W1 的形式对应物）；删除信息量为零的
  `CapClosesTheTurn`（`ForcedIdle`/`OpenTodoAtCap` 与 `FinishAtCap` 守卫和效果相同，`ENABLED` 蕴含
  按形状即成立），换成 `CapLeadsToTerminal`；`VIEW` 保留 `notified`，否则新断言空真。

## 轮次索引（R 编号连续，无空轮）

| 轮 | 裁决 | 记录 | 该轮修掉的 P0/P1 |
|---|---|---|---|
| R1 | rv-loop BLOCK1 / rv-core BLOCK3 / rv-tool BLOCK2 / rv-ctx BLOCK2 / rv-web BLOCK4 | 本文件 R1 段 | R1-1 … R1-10（11 条） |
| R2 | rv-core APPROVE / 其余 4 人 BLOCK（R1-10 证据被推翻） | `rounds/R2.md` | R2-1 … R2-5（含 R1-7 引入的 P0 回归） |
| R3 | rv-ctx APPROVE / 其余 4 人 BLOCK | 记录并入 `rounds/R4.md` 的复验段 | — |
| R4 | rv-web、rv-ctx APPROVE / rv-tool、rv-core、rv-loop BLOCK | `rounds/R4.md` | R4-1 … R4-3 |
| R5 | **5/5 APPROVE** | `rounds/R5.md` | R5-1（load.ts 本地拒绝）、R5-2（countLiveByTopic 纯读） |

## 仍然开放的问题（P2，未修，回退后依旧存在）

来源：`reports/rv-*-R5.md` 的 ②问题清单。它们**不是**本轮引入，而是基线 `7d8e037b` 既有行为。

| 编号 | 位置 | 行为 | 归属 |
|---|---|---|---|
| P2-1 | `src/config.ts` `getTokenThreshold` | 未校验，非法值 → NaN 阈值 | rv-core |
| P2-2 | `src/config.ts` `--share` 手工扫 argv | 会把 `--auto` 收作 id，flag/env 取并集 | rv-core |
| P2-3 | `src/help.ts:31` | 提示不存在的 `mycc -V` | rv-core |
| P2-4 | `src/tools/issue_close.ts:65` | 无终态守卫 | rv-tool |
| P2-5 | `src/tools/tm_create.ts:38` | 无保留名校验 | rv-tool |
| P2-6 | `src/tools/mail_to.ts:286` + `parent/team.ts:870` | lead 自寄路径不归一，`"Lead"` 写到无人读的邮箱 | rv-tool（R5 新记） |
| P2-7 | `src/web/src/components/MessageItem.vue:28` | pill 文案 | rv-web |
| P2-8 | `src/utils/token.ts:177` | 词级截断 | rv-web |
| P2-9 | `src/loop/states/collect.ts` | `peer` 行无 retirement 路径 | rv-loop |
| P2-10 | `src/loop/states/collect.ts` + `state-machine.ts` | `nextTodoNudge` 跨 turn 不累计：单 turn 首发射在第 3 轮而非 5 | rv-loop |
| P2-11 | `src/loop/triologue/store.ts` | `countLiveByTopic` 无单测 | rv-loop |

## 未决存疑（UNVERIFIED，不计入问题清单）

- 非 compose 路径的跨目录 `/load` 未实机观测（rv-core ④）。
- `serve-queues.ts` 收到非字符串 `data` 抛 `TypeError`（仅恶意帧，rv-web ④）。
- 同帧 `text` 无 `maxlength`，理论上可超 1MB 信封余量（rv-web ④）。

## 回退记录（用户指令：其他代码变更回退，只保留设计文件）

```
$ git checkout -- <18 files>
$ git status --porcelain
?? adhoc/tm-liveness/
?? docs/misc/plan-protect-mail-to-liveness.md
$ git diff --stat -- src
(空)
```

被还原的文件（R1–R5 的全部源码/测试改动）：
`src/config.ts`、`src/context/child/team.ts`、`src/context/teammate-worker.ts`、`src/index.ts`、
`src/loop/state-machine.ts`、`src/loop/states/collect.ts`、`src/loop/triologue.ts`、
`src/loop/triologue/store.ts`、`src/serve/serve-web-stack.ts`、`src/serve/serve-ws-handler.ts`、
`src/setup/display.ts`、`src/slashes/load.ts`、`src/tests/loop/esc-test-helpers.ts`、
`src/tests/state-machine/state-machine.test.ts`、`src/tests/tools/hand_over.test.ts`、
`src/tools/hand_over.ts`、`src/tools/mail_to.ts`、`src/web/src/composables/useAttachmentQueue.ts`

因此 `rounds/R2.md`、`rounds/R4.md`、`rounds/R5.md` 里记录的「修复前后证据」描述的是
**已被还原的改动**，它们作为审计过程的可复现记录保留，不表示 R1–R5 的那套代码仍在工作区。
