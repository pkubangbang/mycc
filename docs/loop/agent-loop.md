## 什么是agent loop

agent loop是一个按照STAR原则设计的循环：

1. situation：当前的工作进展是什么，有什么阶段性成果
2. task：告诉大模型，目标是什么
3. action：大模型给出解决办法，程序员写代码解析"解决办法"：
如果使用工具，那就执行工具调用
如果不使用工具，那就结束本次循环，等待用户指令
4. result：收集执行的结果，进入下一次循环。

## 状态机架构

agent loop 已从早期的 `while(true)` 命令式循环重构为**显式状态机**（`src/loop/state-machine.ts`）。状态之间通过显式转移连接，每个状态有独立的 handler：

```
        ┌────────────────────────────────────────┐
        │                                        │
   ┌─── PROMPT ◄────────────────────┐           │
   │    │   ▲                       │           │
   │    ▼   │                       │           │
   │  SLASH─┘                       │           │
   │                                │           │
   │    ▼                           │           │
   │  COLLECT ◄─────── TOOL ─────┐ │           │
   │    │              ▲         │ │           │
   │    ▼              │         │ │           │
   │  LLM ────► HOOK ──┘       STOP ──────────┘
   │                │              │
   │          has calls        no calls
   └── (pendingSlashQuery set by SLASH)
```

状态枚举（`AgentState`）：

| 状态 | 说明 | 源文件 |
|------|------|--------|
| `PROMPT` | 等待用户输入，新对话轮的起点 | `src/loop/states/prompt.ts` |
| `SLASH` | 处理 `/` 斜杠命令 | `src/loop/states/slash.ts` |
| `COLLECT` | LLM 前的预收集：子进程问题、邮件、hint round、todo nudge、brief nudge、worktree nudge、技能发现 | `src/loop/states/collect.ts` |
| `LLM` | 构建 system prompt、调用 LLM、auto-compact、crossroad 检测 | `src/loop/states/llm.ts` |
| `HOOK` | 执行 hook，处理 hook 对 tool call 的拦截/增强 | `src/loop/states/hook.ts` |
| `TOOL` | 顺序执行 tool calls，记录 sequence，语义重复检测 | `src/loop/states/tool.ts` |
| `STOP` | 无 tool call 时的收尾：neglected mode wrap-up 或 team awaiting | `src/loop/states/stop.ts` |
| `AWAIT` | auto 模式下的自主循环等待 | `src/loop/states/await.ts` |

### 数据分层

状态机使用三层数据生命周期（`src/loop/state-machine.ts`）：

- **MachineEnv**（机器生命周期）：构造一次，不重置。包含 `triologue`、`ctx`、`scope`、`conditions`、`sequence`、`hookExecutor`、`inputProvider`、`sessionFilePath`、`pendingSlashQuery`、`crossroadOccurred`、`requestEmbeddingTracker`、`nextWtNudge`。
- **TurnVars**（轮生命周期）：进入 PROMPT **或 AWAIT** 时刷新（两者都是轮边界，SLASH 返回除外），跨 COLLECT→LLM→HOOK 迭代保持。包含 `isFirstRound`、`nextTodoNudge`（初值 3）、`lastTodoState`、`nextBriefNudge`（初值 5）、`lastUserQuery`、`lastBriefMessage`、`lastHintFocus`、`lastReadFiles`、`collectTransientRetries`。初值字面量写在 `src/loop/state-machine.ts` 的 TurnVars 构造处；之后的节奏由 `REMINDER_POLICY` 注册表（`src/loop/states/collect.ts`）决定——`nudgeEvery('todo')` / `nudgeEvery('brief')` 读注册表后重新装填计数器，而 `brief` 工具调用与 PROMPT 入口各自把 `nextBriefNudge` 重置为 5（`src/loop/states/tool.ts`、`src/loop/states/prompt.ts`）。
- **ChatData**（pass 生命周期，代码中的类型名）：每次进入 COLLECT 时刷新，流经 LLM→HOOK→{TOOL|STOP}。包含 `abortController`、`rawToolCalls`、`assistantContent`、`assistantReasoningContent`、`augmentedCalls`、`hookResult`、`crossroadContinuation`、`deferredCompact`。

### 转移规则

- **会话轮**：PROMPT → ... → STOP → PROMPT（重置 TurnVars）
- **管线 pass**：COLLECT → LLM → HOOK → {TOOL → COLLECT | STOP}
- **Slash**：PROMPT → SLASH → PROMPT（不重置 TurnVars）
- **Auto 模式**：`willParkInAwait()`（`src/loop/await-park.ts`）判定这一回合结束时会把循环停在 AWAIT——auto 已开启，或 autofly 已就绪（`--debug-autofly` / 已连接 peer）且 streak 达到阈值（此时 `getAuto()` 仍为 false，PROMPT 之后才开启）；有待执行的种子首问（`--from`）时不进入 AWAIT。AWAIT 完成一个自主循环后回到 PROMPT（重置 TurnVars）

## 核心机制

### autoCompact - LLM 智能压缩

当 token 估计值超过阈值时触发。阈值默认 50000（`src/loop/triologue.ts` 中 `tokenThreshold ?? 50000`）。

**关键：auto-compact 现在在 LLM 状态顶部执行**（`src/loop/states/llm.ts`），不再在循环顶部或 TOOL 状态执行。原因：LLM 状态中 `loader.getToolsForScope(scope)` 在作用域内，且 `triologue.getMessages()` 是下一次 `retryChat` 的精确缓存前缀，使 `compact()` 内部的 `forkChat` 是缓存命中。

两个触发源（均在 LLM 状态处理）：

1. **Proactive** — `triologue.needsCompact()`：之前的 tool 结果将 token 数推过阈值。
2. **Deferred** — `pass.deferredCompact`：hook（如 compact-on-intent-trap）在 HOOK 状态请求压缩，延迟到 LLM 状态执行。

压缩流程（`triologue.compact()`）：

1. 保存完整历史到 `.mycc/transcripts/transcript_{timestamp}.jsonl`
2. 让 LLM 生成摘要，包含已完成的工作、当前状态、关键决策，并保留 `lastUserQuery`（用户最后指令）
3. 用摘要替换历史消息
4. 重置 confusion index、sequence、crossroad cooldown（旧上下文已被摘要化）

### Todo Nudging - 任务提醒

在 COLLECT 状态执行（`src/loop/states/collect.ts`）。只要清单里还有值得处理的东西——未完成的项，或任意状态下的 pinned 项——就按注册表节奏（`REMINDER_POLICY` 中 `todo` 的 `every`，上限 5 次 pass）提醒 agent 更新进度；有活跃 peer 通道时同一处也会追加通道信息：

```ts
const todoList = shouldNudgeTodos(ctx.todo.getItems()) ? ctx.todo.printTodoList() : '';
if (state !== turn.lastTodoState) {
  turn.lastTodoState = state;
  turn.nextTodoNudge = every;
  // 清单变空：没有 replaceTopic 可触发 once 清扫，生产者自行退休最后一份
  if (!todoList) { /* blankNotesByTopic('todo', 0) + recomputeTokenCount() */ }
}
if (todoList) replaceTopic('todo', `Update your todos. ${todoList}`);
```

计数器与清扫**不看**门控条件：只有“是否发出”取决于有没有内容可说。`hasOpenTodo()` 只回答“是否还有未完成的工作”，供 teammate worker 使用。

注意：nudge 通过 `triologue.note('REMINDER', ...)` 注入，不再直接 push user 消息。当 todo 状态发生变化时计数器重置（避免在列表未变时重复 nudge）。同时检查 peer channel 状态并附加到同一 nudge。

### Brief Nudging - 进度报告提醒

COLLECT 状态中每 5 次 pass 提醒一次使用 brief 工具（`turn.nextBriefNudge` 初始为 5）。使用 brief 工具后重置为 5（在 `src/loop/states/tool.ts` 中）。

### Team Awaiting - 等待队友完成

在 STOP 状态处理（`src/loop/states/stop.ts`）。当 agent 没有工具调用时：

```ts
const { result } = await ctx.team.awaitTeam();

if (result === 'got question' || ctx.mail.hasNewMails()) {
  return AgentState.COLLECT;  // 有新输入，继续工作
}
if (result === 'timeout') {
  triologue.note('SYSTEM', `Timeout waiting for teammates.\n${teamInfo}...`);
  return AgentState.COLLECT;  // 超时，继续
}
// 'all done' or 'no teammates'
presentResult(triologue);
return AgentState.PROMPT;  // 轮完成，回到提示
```

## COLLECT 状态详情

COLLECT（`src/loop/states/collect.ts`）在每次 LLM 调用前执行预收集管线：

1. **处理子进程问题** — `ctx.team.handlePendingQuestions()`
2. **收集邮件** — `ctx.mail.collectMails()`，通过 `triologue.note('MAIL', ...)` 注入。neglected mode 下标记为 URGENT。
3. **注入团队状态** — `ctx.team.printTeam()`，非空时作为 SYSTEM note 注入。
4. **Steering 队列**（webui）— `env.steering.drainNotes()`，作为 REMINDER note 注入。
5. **文件上传队列**（webui）— 保存到 `.mycc/uploaded/`，作为 REMINDER note 注入。
6. **Hint round** — confusion index ≥ 10 且消息数 ≥ 6 时生成 hint（`CONFUSION_THRESHOLD = 10`，`MIN_MESSAGES_FOR_HINT = 6`）。整个特性由**无状态参与者** `hintRound`（`src/loop/hint-round.ts`）拥有：依赖按调用传入，`run(env)` 返回 `HintOutcome`（`{ kind: 'continue' | 'inject' | 'stop' }`），自身不保留 `MachineEnv`、也没有 `init()`/`reset()` 绑定步骤。COLLECT 以 `env.scope === 'main'` 门控调用（子进程根本不调用 `run()`）；`'inject'` 的 `[HINT]` note 由 **COLLECT 落笔**，落笔成功后它才记录 `turn.lastHintFocus` 并调用 `ctx.core.resetConfusionIndex()` —— 因此「信号已清」和「focus 已设」永远等价于「提示已在对话里」。策略与机制（gate、状态快照、escAware、`generate`/`retryLoop`/wiki 预过滤）都在这一个模块里。

**预算不变量（`A_SIGNAL_BUYS_ONE_ADVISORY_ROUND`）**：confusion signal 是一次性 token，至多购买**一次**咨询轮次，只有**已落地**的 `[HINT]` 才全额清算它。五个投影：`HINT_CALL_BUDGET.attempts = 2` 是这一轮 LLM 尝试的**唯一**乘数（`retryChat` 收 `maxRetries: 0`，不再继承为对话主调用设计的 4 次 POST + 20→40→80→120s 首字升级；per-attempt 超时仍取 chat 模型的默认值，hint 与一次普通对话同样耐心、只是不重复四遍）；分析失败时 `HintOutcome` 带 `confusionSpend = CONFUSION_THRESHOLD / 2`，是个**固定绝对量**的扣减，COLLECT 扣减该部分信号（不清零）：每失败一轮扣 5、信号单调衰减 —— confusion 正好越过门槛时一轮即关闸，而 25 这样的高信号在门槛 10 前还能再重入 3 轮、第 4 轮才关闸，因此同一失败无法凭同一份陈旧证据免费重入；`HINT_PRE_FILTER_DEADLINE_MS = 5000` 兜住 wiki 预过滤那次**自身既无 timeout 也接不到 ESC** 的 embedding 调用，超时按 `search-error` 静音 wiki 行而 hint 照常注入。`HINT_SCHEMA.required` 只有三个指导字段 —— OpenAI 兼容端点把 `format` 只当 `response_format:{type:'json_object'}`，缺一个 wiki 建议不构成废品。`hint_round` verdict 携带 `durationMs` 与 `model`，因此"这一轮 hint 占用了多久、跑在哪个模型上"可由 trace 直接读出。

分析 prompt 只携带**转录无法重建的带外状态**（`buildStateSections()`），前缀在 `## Conversation Context` 之前：`## Todo List`（`getItems()` 渲染，note/preventStop 经过 `sanitizeField()` 压缩与截断）、`## Mode & Write Scope`（**仅 plan 模式**，列出允许写入的文件）、`## Recent Permission Blocks`（**只来自精确记录**：`Core.requestGrant()` 在 grant chokepoint 用 `recordDenial()` 记下每次拒绝的 tool / target / reason，`kind` 在记录时由 reason 结构推导；`readRecentDenials()` 只读该记录，**没有 recorder 的上下文（child/lite/测试替身）整节省略** —— 旧的 `summarizePermissionBlocks()` 用正则匹配工具输出散文已被删除，因为它会把"引用了拦截信息"的普通输出误判为拒绝，且无从得知哪条规则、哪个 target；无记录时沉默是唯一诚实输出）、`## Loop Evidence`（`detectRepeatedActions()`；无重复时输出显式的 "No repeated-action evidence…" 中性行，避免 LLM 凭长度臆造循环）。**confusion score、assistant turn 数、tool error 数已移除**：它们是转录可推导的（turn 数还是 `Math.ceil(events.length / 3)` 的估算）；confusion index 仍然只负责**触发**该轮。`HINT_SCHEMA` 未变。
7. **Todo nudging** — 见上文。
8. **Brief nudging** — 见上文。
9. **Worktree cleanup nudge** — `env.nextWtNudge` 为 0 时检查 worktree 列表，有则提醒清理。
10. **技能发现** — 用 `turn.lastBriefMessage` + 最新 steering note/`turn.lastUserQuery` + `turn.lastHintFocus` 合成查询，匹配已加载技能，作为 HINT note 注入（详见 MYCC.md「Skill Suggestion」）。
11. **详细日志** — verbose 模式下输出消息数和 token 利用率。

## System Prompt

系统提示根据模式动态构建（`src/loop/prompts/lead.ts` 导出
`buildPlanModePrompt` / `buildNormalModePrompt` / `isInPlanMode`），调用点在
`src/loop/states/llm.ts`。共享段落来自 `src/loop/prompts/common.ts`，teammate 版在
`src/loop/prompts/teammate.ts`，由 `buildNormalModePrompt` 在传入 `identity` 时选中。

- **Plan 模式** — `buildPlanModePrompt(workDir, hasTeam)`：Solo plan / Team plan
- **Normal 模式** — `buildNormalModePrompt(workDir, identity?, hasTeam)`：
  - **Solo normal**（无 team）：`"You are a coding agent at ${workDir}."` + 任务管理 + pinned todo + 知识边界 + 公共部分 + brief
  - **Team normal (Lead)**：`"You are the lead of a coding agent team at ${workDir}."` + team workflow + issue 管理 + 通信规则 + 边界规则
  - **Teammate (Child)**：`"You are ${name}, a specialized agent working as part of a team, created by the \"lead\"."` + 三种通信方式 + 时间预算协议 + worktree 用法

所有提示共享公共部分：Verification、Platform、Intent Language、Calendar、Output Behavior。Normal 模式还包含 Knowledge Boundary 和 Brief 部分。

## 工具执行

工具在 TOOL 状态（`src/loop/states/tool.ts`）顺序执行。结果通过 `triologue.tool(toolName, output, toolCallId)` 添加到历史：

```ts
for (const toolCall of hookResult.calls) {
  const output = await ctx.core.escAware(
    async (abortController) => {
      return await loader.execute(toolName, ctx, args, abortController.signal);
    },
    () => 'Tool interrupted by user.'
  );
  triologue.tool(toolName, output, toolCallId);
}
```

注意：工具结果通过 triologue 的 `tool()` 方法添加，triologue 内部处理消息角色验证和 auto-fix。执行后返回 COLLECT 状态继续下一轮 pass。tool 结果中的错误会增加 confusion index（+2），语义重复通过 embedding 相似度检测（`requestEmbeddingTracker`）。