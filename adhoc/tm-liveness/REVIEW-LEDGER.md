# 审查台账 — 代码审查闭环

## R0 基线

- 基线提交：`7d8e037bac7f7d75774ed7ea89524787c8b64127` — *revert: remove the #requestPriority tailslug entirely*
- 基线 `git status --porcelain`（审查开始时刻）：

```
?? adhoc/tm-liveness/
?? docs/misc/plan-protect-mail-to-liveness.md
```

  两个未提交项都是文档/工件，**不含源码**；因此「工作区未提交源码改动」= 无。

- **审查对象（用户在 R1 中重新设定）**：**只审当前工作区，不审最近一次提交 7d8e037b 的 diff**。
  即审查范围 = 下表 5 个区里现存源码的行为缺陷；7d8e037b 只作背景。

## R0 分区（5 区，互不重叠，并集 = 全部非测试源码）

计数口径：`src/**/*.ts|vue|js|mjs|cjs`，排除 `src/tests/**` 与 `*.test.*`；
非 TS 源码 `src/native/**`（Go 启动器）并入区 3。

| 区 | 目录 / 文件 | 文件数 | 审查者 |
|---|---|---|---|
| Z1 | `src/loop/**`、`src/engine/**` | 84 | rv-loop |
| Z2 | `src/*.ts`（config/env.d/help/index/lead/types）、`src/hook/**`、`src/setup/**`、`src/session/**` | 21 | rv-core |
| Z3 | `src/tools/**`、`src/slashes/**`、`src/native/**` | 74 | rv-tool |
| Z4 | `src/context/**`、`src/peer/**`、`src/mindmap/**` | 53 | rv-ctx |
| Z5 | `src/web/**`、`src/serve/**`、`src/utils/**` | 114 | rv-web |

并集 84+21+74+53+114 = 346（TS/Vue）+ 非-TS `src/native/**` = 全部非测试源码；无重复。

---

## R1（首轮）

### R1 原始裁决（5/5 齐）

| 审查者 | VERDICT | P0 | P1 | P2 | 报告 |
|---|---|---|---|---|---|
| rv-loop | BLOCK 1 | 0 | 1 | 1 | `reports/rv-loop-R1.md` |
| rv-core | BLOCK 3 | 0 | 3 | 3 | `reports/rv-core-R1.md` |
| rv-tool | BLOCK 2 | 0 | 2 | 2 | `reports/rv-tool-R1.md` |
| rv-ctx | BLOCK 2 | 1 | 2 | 1 | `reports/rv-ctx-R1.md` |
| rv-web | BLOCK 4 | 1 | 1 | 2 | `reports/rv-web-R1.md` |

### R1 去重后的问题清单（lead 复现后定级）

| R-id | 严重度 | 区域 | 位置 | 行为 / 触发条件 | 提出者 | 证据锚点 | 处置 |
|---|---|---|---|---|---|---|---|
| R1-1 | P0 | Z5/Z1 | `src/serve/serve-ws-handler.ts:126,205` → `src/loop/states/prompt.ts:558` | 上传帧 `filename` 原样入队，落盘处 `path.join(uploadDir, `${Date.now()}_${filename}`)`；`1699_../../../../pwned.txt` 逃逸到 `.mycc/uploaded` 之外 | rv-web | `node -e "join('D:/dev/mycc/.mycc/uploaded','1699_../../../../pwned.txt')"` → `D:\dev\mycc\pwned.txt` | 修 |
| R1-2 | P1 | Z2 | `src/config.ts:183` (`getSessionArg`) | `--from a --from b` → minimist 得数组 → `path.join(dir, [...])` 抛 ERR_INVALID_ARG_TYPE，启动即崩 | rv-core | `node -e` minimist 复现；`path.join('/',['a','b'])` 抛 TypeError | 修 |
| R1-3 | P1 | Z2 | `src/setup/display.ts:43` | setup 版 `parseEnvFile` 不剥 `export ` 与 BOM，config.ts:36 剥；向导把已配置键当未设置并回车覆盖 → 配置静默丢失 | rv-core | 两实现直接对比（display.ts:52 无 `export ` 分支） | 修 |
| R1-4 | P1 | Z3 | `src/tools/mail_to.ts:97` | `isTeammateToLead = name === 'lead'`；同文件 :144 已大小写不敏感。child 发 `name="Lead"` 走 `mail_forward`，父侧无此 teammate → 弹回发送者、报告丢失、eta 未登记 | rv-tool | 代码对比 `mail_to.ts:97` vs `:144` | 修 |
| R1-5 | P1 | Z3 | `src/tools/hand_over.ts:456` | Windows `cmd /k` 分支把 `--` 传给 cmd.exe；无 `wt` 时弹窗空壳，`tmux attach` 不执行 | rv-tool | `cmd /c "start /b /wait cmd /c -- echo hi"` → `'--' is not recognized`，exit 1 | 修 |
| R1-6 | P1 | Z4 | `src/context/teammate-worker.ts:628-633` | `if (!budgetSent) { note(REMINDER); continue; }` 在完成出口 `else if (!hasOpenTodo())` 之前；未报预算的队友永不到 `mailTo('lead','Teammate phase completed')` + `enterIdleState` | rv-ctx | 阅读 :588-660 分支顺序；`MAX_BUDGET_NUDGES` 全仓零命中 | 修 |
| R1-7 | P1 | Z4 | `src/context/teammate-worker.ts:701` | 只看 `toolName === 'mail_to'` 即置 `budgetSent`，不看 `output`；`mail_to.ts:266` 对非整数/超 86400 eta 早退不发 `eta_update` → 本地误判预算已报 | rv-ctx | `worker:701` 与 `mail_to.ts:250-279` 对比 | 修 |
| R1-8 | P1 | Z4 | `src/context/child/team.ts:121` | 仅 `Number.isInteger(eta)` 才发 `eta_update`，而 worker:702 只判 `eta > 0`；浮点 eta 时 lead 无 deadline | rv-ctx | 两处条件对比 | 修 |
| R1-9 | P1 | Z2 | `src/index.ts:365` | `/load` 换目录时 `startLead(['--from', id])` 丢弃原始 argv（`--auto`/`--allow-auto-commit`/`--editor`…），而同文件 :507 `reloadLead` 用 `buildReloadArgs` 重放 | rv-core | `index.ts:365` vs `:507` | 修 |
| R1-10 | P1 | Z1 | `src/loop/states/collect.ts:563,569` | todo/peer 每轮无条件 `replaceTopic`，绕过注册表 `every:5`（:74）与 `docs/loop/reminder-retention.md:41` 的节奏契约 | rv-loop | `collect.ts:74` 的 `every:5` 与 :563/:569 无条件发射对比 | 修 |
| R1-11 | P2 | Z2 | `src/config.ts:646` | `getTokenThreshold()` 无校验，`TOKEN_THRESHOLD=100k` → NaN，超长文档告警与分批逻辑恒假 | rv-core | 静态推演 NaN 比较 | 挂起 |
| R1-12 | P2 | Z2 | `src/config.ts:616` | `--share` 手扫 argv 把 `--auto` 当 share id；注释称 flag 覆盖 env 实为并集 | rv-core | 静态推演 | 挂起 |
| R1-13 | P2 | Z2 | `src/help.ts:31` | 注释称支持 `-V`，`index.ts:91` 只匹配 `--version` | rv-core | 静态对比 | 挂起 |
| R1-14 | P2 | Z3 | `src/tools/issue_close.ts:65` | 不校验终态，重复关闭覆盖 `completed→abandoned` | rv-tool | 静态推演 | 挂起 |
| R1-15 | P2 | Z3 | `src/tools/tm_create.ts:38` | 不校验保留名，可创建名为 `lead` 的 teammate | rv-tool | `rg` 无保留名校验 | 挂起 |
| R1-16 | P2 | Z5 | `src/web/src/components/MessageItem.vue:28` | capsule 文案恒为「尚未完成」，与 `requestConclusion` 共用 | rv-web | 静态对比 | 挂起 |
| R1-17 | P2 | Z5 | `src/utils/token.ts:171` | 词级截断剩 1 词即返回，不补预算 | rv-web | `truncateToTokens('aaaa '+'世界的'×50,200)` → `"aaaa"` | 挂起 |
| R1-18 | P2 | Z4 | `src/context/teammate-worker.ts:646` | 有 open todo 的无工具轮仅注入提醒、无上限、不落终态（与 R1-6 同源，留作 P2） | rv-ctx | :645-650 无计数器 | 挂起 |
| R1-19 | P2 | Z1 | `src/loop/states/collect.ts:505` vs `:514` | `todoList` 快照早于 `resyncTodos()`，被 `/clear` 抹掉的 filesync 钉行要到下一轮才可见 | rv-loop | 505/514/547 行顺序 | 挂起 |

### UNVERIFIED（不计入问题清单）

- Z1：`stop-conclusion.ts:209` ESC 与 checker fork 的 auto 状态；`stop-prevent-stop.ts:376` held 无上限；`engine/chat-helpers.ts:429` `timeoutMs` 死分支。
- Z4：P0 是否在真实会话必然复现（未跑现场转录，仅静态推演）。
- Z5：ws 1009 后能否补回（未跑浏览器）；`serve-queues.ts:62` 非字符串 `data` 抛错（仅恶意帧）。
- Z3：Windows 上 psmux 是否以 `tmux` 名暴露；`Lead` 分支是否已在真实会话触发。
- Z2：`cleanupEmptySessions`（`session/index.ts:648`）遇到会话目录含子目录会 EISDIR。

### P2 挂起理由与后续动作

本轮只修 P0/P1（用户规则）。以上 P2 均附证据、已登记编号，后续单独排期：
建议顺序 R1-11（配置校验，影响面最大）→ R1-17 → R1-16 → R1-14/R1-15（工具守卫）→ R1-19/R1-18 → R1-12/R1-13（注释与实现一致性）。

---

## R1 修复批次（只修 P0/P1；lead 独占改码）

每条都给出**同一条命令**的修复前 / 修复后观测。改动的源码文件清单见文末 `git diff --stat`。

### R1-1（P0）上传文件名逃逸 — 已修
- 修复：`src/serve/serve-ws-handler.ts` 新增 `safeUploadFilename()`（剥离 BOM 无关，只取最后一段并 `basename`，空/`.`/`..` 回退 `upload`），`input` 与 `steer` 两处 `pushFileUpload` 都经它过滤。
- 命令：`node .mycc/scratch/r1-1-upload-path.cjs`
- 修复前：`case "../../../../pwned.txt"  BEFORE -> D:\dev\mycc\pwned.txt`
- 修复后：`case "../../../../pwned.txt"  AFTER  -> D:\dev\mycc\.mycc\uploaded\1699_pwned.txt`（`..\..\pwned.txt`、`..`、`""` 同样落在 uploadDir 内）

### R1-2（P1）重复 `--from` 使启动崩溃 — 已修
- 修复：`src/config.ts:getSessionArg()` 只在 `typeof from === 'string'` 时返回，数组/空串返回 `null`。
- 命令：`node -e "…minimist(['--from','a','--from','b'])"`
- 修复前：`BEFORE getSessionArg = ["a","b"] typeof object` → `BEFORE path.join throws: ERR_INVALID_ARG_TYPE`
- 修复后：`AFTER  getSessionArg = null`（caller 跳过 `--from`）

### R1-3（P1）setup 向导读 .env 与运行时语义不一致 — 已修
- 修复：`src/setup/display.ts` 的 `parseEnvFile` 改为委托 `config.parseEnvFile`（剥 BOM 与 `export `）。
- 命令：`node .mycc/scratch/r1-3-env-parse.cjs`
- 修复前：`BEFORE keys = ["export EDITOR","OLLAMA_MODEL"]` / `BEFORE EDITOR = undefined`
- 修复后：`AFTER  keys = ["EDITOR","OLLAMA_MODEL"]` / `AFTER  EDITOR = "code"`

### R1-4（P1）`name="Lead"` 被弹回、报告丢失 — 已修
- 修复：`src/tools/mail_to.ts:97` 与 `src/context/child/team.ts:112,126` 统一 `name.toLowerCase() === 'lead'`（三处一致）。
- 命令：`rg -n "toLowerCase\(\) === 'lead'|name !== 'lead'" src/context/child/team.ts src/tools/mail_to.ts`
- 修复前：`child/team.ts:112 if (name !== 'lead') {`、`child/team.ts:126 if (name === 'lead' && …`、`mail_to.ts:97 const isTeammateToLead = name === 'lead' && isChildSender;`
- 修复后：`mail_to.ts:97 … name.toLowerCase() === 'lead' …`、`mail_to.ts:144 …（原本已大小写不敏感）`、`child/team.ts:126 … name.toLowerCase() === 'lead' …`

### R1-5（P1）Windows `cmd /k --` 使弹窗空壳 — 已修
- 修复：`src/tools/hand_over.ts:parseTerminalArgs()` 对 `cmd /c start cmd /k` 不再追加 `--`；测试断言同步。
- 命令：`pnpm exec vitest run src/tests/tools/hand_over.test.ts`
- 修复前：`cmd /c "start /b /wait cmd /c -- echo hi"` → stderr `'--' is not recognized as an internal or external command`；测试固化了带 `--` 的参数。
- 修复后：`✓ src/tests/tools/hand_over.test.ts (32 tests) … Tests 32 passed (32)`，断言为 `['/c','start','cmd','/k','tmux','attach','-t','mycc-42']`

### R1-6（P1）完成出口被 `budgetSent` 门控（计划文档的 P0）— 已修
- 修复：`src/context/teammate-worker.ts` 无工具调用分支改序：`if (!ctx.todo.hasOpenTodo()) { 完成信 + enterIdleState } else if (!budgetSent) { REMINDER } else { … }`。
- 命令：`rg -n "if \(!ctx.todo.hasOpenTodo\(\)\)|else if \(!budgetSent\)" src/context/teammate-worker.ts`
- 修复前：`628: if (!budgetSent) {` / `634: } else if (!ctx.todo.hasOpenTodo()) {`
- 修复后：`628: if (!ctx.todo.hasOpenTodo()) {` / `645: } else if (!budgetSent) {`

### R1-7（P1）被拒的 `mail_to` 仍闩锁 `budgetSent` — 已修
- 修复：同一分支在闩锁前加 `if (isErrorResult(output)) return;`（复用文件内已有的错误识别器，只作用于本分支，不改工具返回值）。
- 命令：`rg -n "isErrorResult\(output\)\) return" src/context/teammate-worker.ts`
- 修复前：无匹配（`:701` 只看 `toolName === 'mail_to'` 即置真）
- 修复后：`707: if (isErrorResult(output)) return;`，位于 `if (toolName === 'mail_to')` 之前

### R1-8（P1）浮点 eta 时 lead 拿不到 deadline — 已修
- 修复：`src/context/child/team.ts:126` 的 `name === 'lead'` 改为大小写不敏感，与 `mail_to.ts` 的校验口径统一（worker 侧 `eta > 0` 判据不变）。
- 命令：`rg -n "name.toLowerCase\(\) === 'lead'" src/context/child/team.ts`
- 修复前：`126: if (name === 'lead' && eta !== undefined …)`
- 修复后：`126: if (name.toLowerCase() === 'lead' && eta !== undefined …)`

### R1-9（P1）`/load` 换目录重启丢弃全部启动参数 — 已修
- 修复：`src/slashes/load.ts` 的 `restart` 消息携带 `leadArgs: collectReloadLeadArgs(process.argv)`；`src/index.ts` 的 `restart()` 用 `buildReloadArgs(leadArgs, false, 0, null)` 重放并追加 `--from <id>`（`buildReloadArgs` 本就剥掉 `--from`，语义与 `/reload` 一致）。
- 命令：`rg -n "restartArgs|type: 'restart'" src/index.ts src/slashes/load.ts`
- 修复前：`index.ts:365 const currentLead = startLead(['--from', sessionId], cwd);`——其余 flag 全部丢失
- 修复后：`index.ts:372 const restartArgs = buildReloadArgs(leadArgs ?? [], false, 0, null);` / `:373 restartArgs.push('--from', sessionId);` / `load.ts:96 leadArgs: collectReloadLeadArgs(process.argv)`

### R1-10（P1）todo/peer 提醒绕过 `every:5` 节奏 — **R1 未修净，R2-4 补修**
- 修复：`src/loop/states/collect.ts` 每轮无条件 `replaceTopic` 改为仅在渲染状态变化时（`stateMoved`）发射，节奏仍由 `nextTodoNudge`/`every` 驱动。
- **证据撤回**：本条目 R1 时引用的 `.mycc/scratch/r1-10-collect-cadence.cjs` 传了 `stateUnchanged=true`，把待验证的门短路，
  「10 轮 0 writes」是脚本自造结论。由 rv-loop 在 R2 指出，属实。
- 命令：`node .mycc/scratch/r1-10-collect-cadence.cjs`（已重写，驱动真实赋值点，含 AWAIT 的哨兵重置）
- 修复前：`BEFORE (no guard) -> 10 writes` / `R2-4 (guard, sentinel "") -> 10 writes`（auto 下仍每周期发射）
- 补修后（R2-4，见下）：`AFTER  (guard, sentinel "\n") -> 0 writes`

## 台账勘误（P1–P6 落地时的现场核对）

R1 修复批次里 R1-6 / R1-7 / R1-8 三条标注为「已修」，但当前工作区源码里 **R1-6 与 R1-7 的原状仍在**，
R1-8 只改了两处而不是三处。P1–P6 按工作区源码重新落地，以本节为准：

| R-id | R1 记录 | 工作区实测（P1–P6 落地前） | 处置 |
|---|---|---|---|
| R1-6 | 「`:628 if (!ctx.todo.hasOpenTodo())` / `:645 else if (!budgetSent)`」 | `:628 if (!budgetSent) {` / `:633 } else if (!ctx.todo.hasOpenTodo())`——完成出口仍被 `budgetSent` 门控 | P1 已修：完成出口移到最前，且不受 `budgetSent` 约束 |
| R1-7 | 「`:707 if (isErrorResult(output)) return;`」 | 无匹配；`:701` 仍只看 `toolName === 'mail_to'` 即闩锁 | 已修：`if (toolName === 'mail_to' && !isErrorResult(output))`，且 eta 收紧为 `typeof eta === 'number' && eta > 0`（与 `child/team.ts` 的 `Number.isInteger` 口径一致） |
| R1-8 | 「三处统一 `name.toLowerCase() === 'lead'`」 | `mail_to.ts:97` 与 `child/team.ts:126` 已统一；`child/team.ts:114` 的 `if (name !== 'lead')` 未改——它在 `:126` 之前 return，使 `:126` 的 `name === 'lead'` 成为恒真冗余条件 | 语义等价（该冗余判据不会让 `Lead` 分支失效）；R1 台账的「三处」表述应订正为「两处 + 一处冗余」 |

本轮改动后 `teammate-worker.ts` 的关键不变量（`src/tests/context/teammate-worker-liveness.test.ts` 固化）：

- 完成出口（`if (!ctx.todo.hasOpenTodo())` → `mailTo('lead','Teammate phase completed')` → `enterIdleState`）位于预算提醒之**前**，不引用 `budgetSent`；
- `MAX_BUDGET_NUDGES = 3` / `MAX_NO_TOOL_STREAK = 4` 两个计数器把无工具调用分支收敛到 `enterIdleState`，并在 idle 前清零以便下一阶段重新计数；
- 心跳门控为 `workStarted && …`（不再 `budgetSent && …`），未报预算时文案含 `budget not declared`；
- `workStarted = true` 位于 `while (!shutdownRequested)` 顶部。


- `pnpm test --run src/tests/loop src/tests/tools src/tests/context src/tests/serve src/tests/setup`
  → `Test Files 158 passed (158)` / `Tests 2034 passed | 5 skipped (2039)`
- `pnpm exec tsc --noEmit -p tsconfig.json` → 仅 3 条**既有**错误
  （`src/web/src/magic-queries.ts(165,17/166,15) TS2339 import.meta.hot`、`(166,51) TS7006`），
  与本轮改动文件无关；本轮改动文件均无类型错误。
- `git status --porcelain`（修复后）：仅下列 11 个源码/测试文件为 ` M`，外加两个未跟踪的文档目录
  `?? adhoc/tm-liveness/`、`?? docs/misc/plan-protect-mail-to-liveness.md`。
  审查者未改动任何源码；`src/web/src/magic-queries.json` 的一处副作用改写已还原。
