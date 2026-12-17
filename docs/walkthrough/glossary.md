# Glossary / 术语表

> Terms used in the mycc agent loop walkthroughs.

| # | English | 中文 | Description |
|---|---------|------|-------------|
| 1 | Agent | 代理 | The LLM-powered entity that processes user requests and uses tools. |
| 2 | Agent Loop | 代理循环 | The main execution cycle of the agent, moving through states. |
| 3 | Auto-Claim | 自动认领 | Feature where idle teammates automatically pick up unassigned issues. |
| 4 | Auto-Compact | 自动压缩 | When token count exceeds threshold, LLM summarizes conversation to save context. |
| 5 | Bang Command | Bang 命令 | Shortcut (`!<command>`) that opens a terminal popup, bypassing the LLM. |
| 6 | Brief | Brief | Tool for the agent to report status to the user with a confidence level. |
| 7 | Broadcast | 广播 | Send a message to all teammates at once. |
| 8 | Child Context | 子上下文 | Restricted AgentContext for teammate processes, with IPC-based write operations. |
| 9 | Child Scope | 子作用域 | Restricted tool set for teammates (no tm_create, tm_remove, tm_await, broadcast, etc.). |
| 10 | COLLECT | COLLECT | State where the system prepares context before the LLM call. |
| 11 | Confusion Index | 困惑指数 | Counter on `ctx.core` measuring how stuck the agent is (`getConfusionIndex()` / `increaseConfusionIndex()`). The hint-round policy reads it. |
| 12 | Coordinator | 协调器 | Parent process that manages the Lead agent and forwards I/O. |
| 13 | Crossroad | 十字路口 | Feature that detects turning words in LLM output and generates alternative continuations. |
| 14 | ESC / Neglected Mode | ESC / 被忽略模式 | User presses ESC to abort the current operation; agent produces a quick wrap-up. |
| 15 | escAware | escAware | Utility wrapping slow operations for ESC-aware quick return with AbortController. |
| 16 | forkChat | forkChat | Single-turn side-chat from current triologue state, used by crossroad and plan-scope. |
| 17 | Grant System | 授权系统 | 5-step judging process for bash command approval. |
| 18 | Heartbeat | 心跳 | Periodic signal (every 30s) from teammate to lead indicating it's alive. |
| 19 | Hint Round | 提示轮次 | Process-wide singleton (`src/loop/hint-round.ts`) that fires when the confusion index is ≥10 and the conversation holds ≥6 messages: the LLM analyzes blockers and next steps, injected as a HINT note. |
| 20 | HOOK | HOOK | State where compiled hook conditions are evaluated before tool execution. |
| 21 | Hookish Skill | Hook 技能 | A skill with a `when` condition that auto-triggers at specific points in the loop. |
| 22 | InputProvider | 输入提供器 | Pluggable input source; UserInputProvider for interactive mode, mailbox for teammates. |
| 23 | Intent Language | 意图语言 | Structured format `VERB OBJECT TO PURPOSE` for bash tool intent. |
| 24 | IPC | 进程间通信 | Communication between lead and teammate processes via `child_process.fork()`. |
| 25 | Issue | 任务项 | Structured task with status lifecycle (pending→in_progress→completed/failed/abandoned). |
| 26 | jsep | jsep | JavaScript Expression Parser used to safely evaluate hook conditions. |
| 27 | Lead | 领导 | Main agent process that runs the agent loop and spawns teammates. |
| 28 | Letter Box | 信函框 | Green-bordered display box (80 chars) showing the LLM's final reply. |
| 29 | LLM | 大语言模型 | The language model that processes requests and generates responses. |
| 30 | MachineEnv | 机器环境 | Lifetime data tier: Triologue, AgentContext, HookExecutor, InputProvider. |
| 31 | Mail | 邮件 | File-based async messaging between agents via JSONL files. |
| 32 | markPromptBoundary | 标记提示边界 | Method that clears per-turn events, defining a turn boundary. |
| 33 | Meta-Tool | 元工具 | the plan-mode brief reflection — handled in HOOK state, not TOOL, because they need triologue access. `checkpoint` and the rewind tool were removed; a `brief` never rewinds. |
| 34 | Mindmap | 思维导图 | Tree-structured knowledge system compiled from MYCC.md. |
| 35 | Neglected Mode | 被忽略模式 | See ESC. |
| 36 | PassData | 传递数据 | Per-pass data tier: tool calls, assistant content, hook results, crossroad continuation. |
| 37 | Plan Mode | 计划模式 | Restricted mode where project code changes are prohibited; reads and exploration work, and only the `allowed_file` target, the tool-output dirs (`.mycc/longtext`, `.mycc/imgcache`) and the wiki tools stay writable. |
| 38 | PROMPT | PROMPT | State where the system waits for user input. |
| 39 | retryChat | retryChat | LLM call with internal retry loop and exponential backoff. |
| 40 | Sequence | 序列 | Query interface over conversation history for hook condition evaluation. |
| 41 | Slash Command | 斜杠命令 | User commands starting with `/` that bypass the LLM (e.g., `/mode`, `/plan`). |
| 42 | SLASH | SLASH | State that handles slash commands. |
| 43 | STOP | STOP | State that displays results and returns to PROMPT. |
| 44 | Teammate | 队友 | Child process agent spawned by Lead for parallel work. |
| 45 | TOOL | TOOL | State where the LLM's tool calls are executed. |
| 46 | Triologue | 三方对话 | Message management class handling conversation history with role rotation: system→user→assistant→tool. |
| 47 | Turn | 轮次 | From one user query to the next. Sequence.events operate at this scope. |
| 48 | TurnVars | 轮次变量 | Per-turn data tier: `lastUserQuery`, `lastBriefMessage`, `lastHintFocus`, `lastReadFiles`, and the nudge counters. |
| 49 | tm_await | 等待队友 | Tool that blocks on the teammate event stream (`TeamManager.awaitTeammates()`), returning the first event from `all done` / `failed` / `holding` / `mail` / `steering` / `esc` / `timeout`. |
| 50 | Wiki | 知识库 | Persistent knowledge base using LanceDB for vector similarity search. |
| 51 | Worktree | 工作树 | A parallel checkout of the same repo on another branch — plain git state, created and removed with `git worktree` via bash; a periodic nudge lists stale ones. |
| 52 | Wrap-Up | 收尾 | Background LLM call after ESC to produce a quick text-only response. |
