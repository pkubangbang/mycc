# 上下文污染治理方案（两部分）

本文件包含两个**互相独立**的方案：

- **Part 1 — 移除 npm ripgrep 依赖 + 迁移 grep 检测 populator**（代码层，根除 `rg` 被劫持的机制）
- **Part 2 — 修正文档与 prompt 中的不一致**（知识层，清除被逐字喂回的错误事实）

两者可以分别执行、分别提交、分别回滚。唯一共享点是：Part 1 改完 `src/utils/grep-search.ts` 与 populator 后，Part 2 里关于搜索工具的措辞才最终稳定，因此建议 Part 1 先落地。

基线：`HEAD = ff35c5d0`（`wip: make mycc_title lazy`）。工作区仅 2 个与本方案无关的已修改文件（`src/loop/triologue/segment-archive.ts`、`src/tests/loop/title-anchor-archiving.test.ts`），执行时不要碰。

---

# Part 1 — 移除 npm ripgrep 依赖，并迁移 grep 检测 populator

## 1.1 问题链条（已实测）

| 环节 | 证据 |
|---|---|
| 依赖声明 | `package.json:46` `"ripgrep": "^0.3.1"`（WASM 包，`node_modules/ripgrep/lib/_rg.wasm.mjs` 732 KB，包自身无依赖） |
| 唯一作为库的使用点 | `src/utils/grep-search.ts:221` `const rg = await import('ripgrep')`（`tryNpmRipgrep()`，`:213`） |
| 唯一调用者 | `src/mindmap/explorer-agent.ts:455` → `grepSearch()`（`:393`），由 `compile.ts:36` / `diff-mindmap.ts:23` / `patch.ts:17` 触发 |
| 副作用来源 | 该包声明 `bin: { rg: ./lib/rg.mjs, ripgrep: ./lib/rg.mjs }` → pnpm 建立 `node_modules/.bin/rg` 软链 → PATH 首位即 `node_modules/.bin` → 顶替 `/usr/bin/rg` |
| 危害 | shim `lib/rg.mjs` 只转发 argv、**不转发 stdin**，且总是搜索 cwd。实测：`printf 'ZZMARKER\n' \| rg -i zzmarker` → 退出码 1、无输出；同一命令用 `/usr/bin/rg` → 正确打印。本次会话中 5 条 `... \| rg ...` 探针（flatpak/snap/dpkg/env）全部读到了仓库文件匹配，被误当作证据 |
| 检测也被骗 | `src/loop/prompt-populators.ts:563` `canRun('rg')` 只判断 `rg --version` 退出码为 0（`:566-577`），包装器同样返回 0，于是提示把非原生 rg 当成原生 rg 宣传 |

结论：作为**库**使用是正当的；作为 **CLI** 才是毒源。移除依赖后 pnpm 不再创建该软链，毒源从根上消失，不需要任何 postinstall 补丁脚本。

## 1.2 明确不做的事

- **不引入 `git grep`** 作为替代回退层。移除 WASM 层后，回退链直接落到系统 `grep`（Unix）/ `Select-String`（Windows）。
- **不删除 native rg 路径**（`tryNativeRg()` 保留，仍是第 1 级）。
- **不保留** `postinstall` 删软链方案（依赖已删，软链自然不存在）。
- **不改** `src/mindmap/explorer-agent.ts` 的探索逻辑，只改其注释里的回退链描述。

## 1.3 改动清单

### (a) 删除依赖

- `package.json:46`：移除 `"ripgrep": "^0.3.1",`。运行 `pnpm install` 刷新 `pnpm-lock.yaml`（当前 importer 条目在 `:66`，解析条目在 `:1957` 与 `:3813`，应由 pnpm 自动清除，不要手改 lockfile）。
- 顺带删除 `node_modules/.bin/rg` 与 `ripgrep`（若 install 后残留，直接删；这是本机状态，不入库）。

### (b) `src/utils/grep-search.ts`

1. 删除 `tryNpmRipgrep()` 整个函数块：自其文档注释（`:208`「Attempt to use the npm ripgrep WASM package.」）起，到函数结束（`trySystemGrep()` 的文档注释 `:252` 之前）。
2. `grepSearch()`（`:393`）：
   - 返回类型 `:399` 的联合类型去掉 `'ripgrep_wasm'`：`'rg' | 'grep' | 'powershell' | 'none'`。
   - 删除第 2 级代码块 `:412-419`（「2. Try npm ripgrep WASM package」整段），原第 3 级顺延为第 2 级，注释编号同步改为 1/2/3。
   - 保留 `cappedMax` 的双端 clamp 逻辑（`:407-410` 的注释说明了 `slice(0,-5)` 的历史缺陷），不要顺手改动。
3. 文件头注释 `:9-15` 与 `grepSearch()` 上方注释 `:380-385`：把四级链改为三级链，并说明 Windows 影响：

   ```
   回退链：1. 原生 rg → 2. 系统 grep（Unix）/ PowerShell Select-String（Windows）→ 3. none
   Windows 备注：原第 2 级（npm ripgrep WASM）已移除；在无原生 rg 的 Windows 机器上，
   Select-String 递归较慢，`-Depth` 边界与 node_modules 排除由 trySystemGrep() 保证。
   ```

4. 保留 `collectGitignores()` / `buildGrepExcludeFlags()` / `shellQuote()` 不变——它们是第 2 级的 .gitignore 排除基础。

### (c) 迁移 grep 检测 populator（本方案的核心重构）

**现状**：搜索工具检测与提示生成混在 684 行的 `src/loop/prompt-populators.ts` 里（`buildToolAlternativesMessages()` `:536`、`probeSearchTools()` `:561`、`canRun()` `:566-577`、`describeBestSearchTool()` `:586-607`），注册点在 `src/loop/agent-repl.ts:495` 与 `src/context/teammate-worker.ts:199`。

**迁移目标**：新建 `src/loop/populators/search-detection.ts`，把这 4 个符号整体搬过去。

1. 新建目录 `src/loop/populators/`，新建 `search-detection.ts`，搬入：
   - `export interface SearchTools`
   - `export function probeSearchTools()`
   - `export function describeBestSearchTool(tools, win)`
   - `export function buildToolAlternativesMessages()`
   - 内部 `canRun()` 与 `searchToolCache`
   依赖仅 `spawnSync`（`node:child_process`）、`getShellInfo()`（`../utils/shell-detect.js`）、`Message`（`../../types.js`）——不含 `getPlatformInfo()`（它留在 `prompt-populators.ts`，属于 Platform 段落）。`win` 判定改为在 `search-detection.ts` 内直接调用 `getShellInfo()`。
2. **检测逻辑改为不被包装器欺骗**：`canRun()` 拆成「可执行」+「是真正的 ripgrep」两步：
   - 用 `spawnSync(bin, ['--version'])` 取 stdout；
   - 判定 `rg` 时必须匹配 `/^ripgrep\s/`（原生 rg 输出形如 `ripgrep 15.1.0 (rev …)`）；npm 包装器在无参数时输出的是帮助文本/USAGE，不匹配。
   - 探测失败或格式不符 → `rg: false`。
3. **改提示措辞**：`describeBestSearchTool()` 的 rg 分支（原 `:588-594`）删除管道示例 `` `rg --files | rg pattern` ``（正是包装器破坏的用法），改为：
   - 文件搜索：`rg -n "pattern" path`；
   - 找文件名：`rg --files | grep pattern`（用 grep 过滤，不用 rg 过滤 stdin）；
   - 明确一句：「rg 只用于搜索文件内容；对 stdin 做过滤请用 `grep` / `sed` / `awk`」。
   - git 分支（原 `:595-602`）与 none 分支（原 `:604-607`）文字保持不变，仅随文件搬迁。
4. `src/loop/prompt-populators.ts`：删除上述 4 个符号与 `canRun`，改为从新模块 re-export 以保持向后兼容：
   ```ts
   export {
     buildToolAlternativesMessages,
     probeSearchTools,
     describeBestSearchTool
   } from './populators/search-detection.js';
   export type { SearchTools } from './populators/search-detection.js';
   ```
   这样 `src/loop/agent-repl.ts:495`、`src/context/teammate-worker.ts:199`、`src/tests/loop/prompt-populators.test.ts:29-34` 的既有导入无需改动。若希望导入路径彻底清晰，也可在这 3 处改为直接引新模块——**二选一，不要两套并存**（本方案选 re-export，改动面最小）。

### (d) 测试

1. `src/tests/utils/grep-search.test.ts`：
   - 头部注释 `:9` 的回退链描述改为三级。
   - `:382`、`:512`、`:532` 三处 `toContain(['rg','ripgrep_wasm','grep','powershell','none'])` → 去掉 `'ripgrep_wasm'`。
   - `:371`、`:377` 两处提到「WASM 引擎」的注释同步改写（`:371` 的语义是 "'none' 只在没有引擎应答时出现"，移除 WASM 后条件变成「rg 缺失且 grep/PowerShell 也失败」）。
   - 该文件无 `vi.mock('ripgrep')`（已核实），不需要删除 mock。
2. 新建 `src/tests/loop/populators/search-detection.test.ts`（迁移后的对应测试，从 `prompt-populators.test.ts:264` 的 `buildToolAlternativesMessages` 与 `:286` 的 `describeBestSearchTool` 两组用例搬过来并补强）：
   - 保留原 4 条 `describeBestSearchTool({rg,git}, win)` 组合断言。
   - 新增：包装器不被识别为原生 rg —— 用 `vi.mock` 或注入探测函数，模拟 stdout 为 USAGE 文本时 `rg: false`，提示落到 git 分支。
   - 新增：`buildToolAlternativesMessages()` 输出仍是 user+assistant 一对，且 assistant 行含 "Understood"。
3. `src/tests/loop/prompt-populators.test.ts`：删除已搬走的两组 describe（`:264-284`、`:286-311` 区间），保留 Platform/Calendar/todo 等其余用例；若保留 re-export，则这两组用例可直接引用新路径而不必删——**选搬走并删除，避免同一行为两处测试**。

### (e) 文档中提到 ripgrep 依赖的位置（仅 Part 1 负责的）

- `QUICKSTART.md:15`：原生依赖列表 `sharp`, `@lancedb/lancedb`, `ripgrep` → 去掉 `ripgrep`。
- `src/mindmap/explorer-agent.ts:444-445`：注释「native rg → system grep → npm ripgrep WASM → error」→ 改为三级链。
- `docs/tools/agent-tools.md:186` 的 `ripgrep, fastest, respects .gitignore` 保留（描述的是系统 rg 命令，不是 npm 包）；`:83` 同理保留。

## 1.4 验证（正负控成对）

| 检查 | 期望 |
|---|---|
| `type rg` | `/usr/bin/rg`（不再是 `node_modules/.bin/rg`） |
| `printf 'X\n' \| rg -i x`（正控） | 打印 `X` |
| `printf 'X\n' \| rg -i y`（负控） | 无输出、退出码 1 |
| `rg --version` | `ripgrep 15.1.0 …`（匹配 `/^ripgrep\s/`） |
| `pnpm test` | `grep-search.test.ts`、`prompt-populators.test.ts`、新 `search-detection.test.ts` 全绿 |
| `pnpm lint` | 通过 |

必须实跑 `grep-search.test.ts`：引擎从「可能走 WASM」变为「只走原生/系统 grep」，`method` 返回值会静默改变。

## 1.5 风险与已知代价

1. **Windows 且无原生 rg**：失去 WASM 层，搜索直接落到 `Select-String` 递归（较慢）。`trySystemGrep()` 已有 `-Depth` 边界与 node_modules 排除；此代价必须写进 `grep-search.ts` 头注释与 `QUICKSTART.md`（本方案已包含）。
2. **`pnpm install` 会重算 lockfile**：属正常。若 CI 有 `--frozen-lockfile`，需同时提交新 lockfile。
3. **populator 迁移是纯搬移 + 一处检测加固**，不改注册点、不改缓存策略（`searchToolCache` 仍为进程级缓存）。
4. 本方案不修复「`rg` 提示语本身在 system prompt 里重复出现」的问题——那属 Part 2。

---

# Part 2 — 修正文档与 prompt 中的不一致

来源：两位 auditor 的 20 条冲突（docs 层 14 条、live 层 6 条），全部经 lead 以 `src/` 复核。分三批：**被逐字喂回 agent 的（必修）**、**给人看的文档（必修）**、**本地状态（清理）**。

## 2.1 批次 A — `MYCC.md`（会被编译进 mindmap，逐次 recall 都会喂回）

| # | 位置 | 现状 | 改为 | 依据 |
|---|---|---|---|---|
| A1 | `MYCC.md:119` | `All 49 built-in tools` | **47** | `src/context/shared/registry.ts:62-111`；`docs/tools/agent-tools.md:23` 亦为 47 |
| A2 | `MYCC.md:68` | 内容限制 `50-1000 chars` | **10-1000 tokens** | `src/context/parent/wiki.ts:51-52` `MIN_CONTENT_TOKENS = 10` / `MAX_CONTENT_TOKENS = 1000` |
| A3 | `MYCC.md:72` | `src/setup/ollama-health-check.ts`（`checkHealth`） | `src/engine/health-check.ts`（`probeModel`/`probeEmbeddingModel`），80% 规则在 `src/engine/ollama.ts:600` | 该文件不存在 |
| A4 | `MYCC.md:142` | crossroad 在 `src/hook/crossroad.ts`、HOOK 阶段、`--debug-tp` | `src/loop/crossroad.ts`、**LLM 阶段**（`src/loop/states/llm.ts:218`）、用 `-v` 观察 | 文件只在 `src/loop/`；`--debug-tp` 只门控 TP（`src/config.ts:246-248`） |
| A5 | `MYCC.md:211` | `**Docker Support:** a Dockerfile is provided at project root…` | 删除整段，替换为一行事实：未提供 Dockerfile，见 `docs/ops/docker-bootstrap-install.md`（其第 5 行已自述） | 仓库无任何 `Dockerfile*` |
| A6 | `MYCC.md:66` | `agent queries nodes via get_node/recall` | 只保留 `recall` | `get_node` 是 `src/mindmap/get-node.ts:31` 的内部函数，未注册为工具 |
| A7 | `MYCC.md:215-228` 技能表 | 含 `hint-round`（不存在）、`set-title`（已随 `ff35c5d0` 删除），缺 16 行 | 按 `ls skills/` 重建：21 个目录 + 6 个顶层 `.md`；`hint-round` 改述为机制 `src/loop/hint-round.ts`（`CONFUSION_THRESHOLD = 10`） | `skills/` 实际内容 |

**关键交互（必须与 2.4 成对执行）**：`rebuildPatches()`（`src/mindmap/patch-jsonl.ts:222-258`）会把「从 MYCC.md 删除的节点」**保留成 `add` patch**。只改 A5 不清 patch，Docker 段落会以补丁形式复活。

## 2.2 批次 B — README / QUICKSTART / docs

| # | 位置 | 现状 | 改为 |
|---|---|---|---|
| B1 | `QUICKSTART.md:226` | 项目级配置 `./mycc/.env` | `./.mycc/.env`（自身 `:144` 与 `src/config.ts:10` 已正确） |
| B2 | `README.md:58` | `read_image` | `read_picture`（`src/tools/read-picture.ts:71`） |
| B3 | `README.md:66`、`docs/mindmap/mindmap-usage.md:13/113-151/179/255` | `get_node` | `recall`（`src/tools/recall.ts:18`，参数 `path`）。`mindmap-usage.md:113-151` 需**重写**：它讲的是一个注册表里不存在的工具 schema |
| B4 | `docs/mindmap/mindmap-design.md:130-132` | `get_node(mindmap, id) -> Node` | 明确标注这是**内部函数**签名，agent 面向工具是 `recall(path)`（`:415` 已正确，保持） |
| B5 | `docs/session/slash-commands.md:156` | `~/.mycc/sessions` | `~/.mycc-store/sessions`（`src/session/index.ts:165`）；顺手改 `src/context/shared/loader.ts:290` 注释 |
| B6 | `QUICKSTART.md:13` | `Node.js >= 18` | `^22.18.0 \|\| >=24.11.0`（`vite` 与 `vite-plus` engines 的交集；只写 `^22.18.0` 会排除 Node 24/26） |
| B7 | `docs/loop/reminder-retention.md:406` | `npx vp check` | `pnpm exec vp check`（对齐 `AGENTS.md:26-29`） |
| B8 | `src/config.ts:914` | EDITOR 报错文案暗示 `.env` 有效 | 补一句：进程环境优先于 `.env`（`loadEnv()` 顺序 user → project → process → args，`src/config.ts:86-108`） |

## 2.3 批次 C — prompt / 规则文件与工具链真相

| # | 位置 | 现状 | 改为 |
|---|---|---|---|
| C1 | `AGENTS.md:30` | 声称 `pnpm lint`/`pnpm test` 是 precommit gate | 改为事实：钩子是 `vp staged` → `vp check --fix`，**只对 staged 文件格式化+lint、不跑测试**；本 checkout 未安装（`core.hooksPath` 指向只含 `*.sample` 的 `.git/hooks`）；`.vite-hooks/pre-commit` 以 **100644** 提交，需 `chmod +x` 才能被 `vp config` 接线 |
| C2 | `AGENTS.md:37` | `pnpm test:slow`（`RUN_SLOW=1`）作为已验证通道 | `package.json:28/30` 的 `test:tty`/`test:slow` 都用 `cross-env`，而它不在 dependencies/devDependencies/lockfile/node_modules 中。执行 `pnpm add -D cross-env` 并**实跑** `pnpm test:slow` 验证；若环境中装不上，则改为 POSIX 内联写法 `RUN_SLOW=1 vp test run` 并同步文档，Windows 用 `cross-env` 的说明单独注明 |
| C3 | `skills/chores-handbook/chores/02-skipped-suites.md:58-61` | 声称存在 `test-after-edit` 提交钩子会挡住 `git_commit` | 删除该说法——全仓只有这一行提到它；`git_commit` 工具不跑任何检查 |
| C4 | `skills/chores-handbook/chores/05-slow-tmux-suites.md:101-102`、`02:45/55` | `npx vitest` / `npx tsc` | 改为 `pnpm exec vp …` 形式（对齐 `AGENTS.md:18-29` 的 pnpm-only 规则） |

C3 与 C4 **分开做**：一条是假事实，一条是流程违规，验收标准不同。

## 2.4 批次 D — mindmap 回收（必须在 2.1 之后）

1. 执行 `/mindmap compile --force`。
2. 清理 `.mycc/mindmap-patch.jsonl` 中与 A1/A4/A5/A7 对应的行（Docker、`49 tools`、`hint-round`、`src/hook/crossroad.ts`）。**必须在 compile 同一步完成**：compile 会按新 hash 重写 patch，使原本失效（inert）的行变为**生效**状态。
3. 验证方式**不能用 grep mindmap.json**：重放是 hash 门控的（当前 64 行 patch 都带 `26c16811…`，而树为 `c917e002…`，今天全部 inert）。改用：
   - `recall(path="/mycc.md/development")` → 不得出现「Dockerfile is provided」；
   - `recall(path="/mycc.md/modes-team/tool-scope-constraints")` → 显示 47；
   - 断言 `mindmap-patch.jsonl` 行数不增长。

## 2.5 批次 E — 本地状态清理（不入库，`/.mycc/*` 已 gitignore）

| 位置 | 处理 |
|---|---|
| `.mycc/conditions.json:2` | 删除 `set-title` 钩子块（`sourceFile` 指向已删的 `built-in:set-title/SKILL.md`） |
| `.mycc/skill-index-cache.json:50` | 删除 `"[built-in]:set-title"` 行 |
| `.mycc/mail/{lead,linguist,psychologist}.jsonl` | 三个 0 字节遗留 spool，删除 |
| `scripts/clear-sessions.sh:246` | `.mycc/mail/*.jsonl` 清理循环已无对象（邮件按会话存放于 `.mycc/sessions/<id>/readmail-*.jsonl`），删除该循环 |

**不修**：`EDITOR` 双值（`~/.mycc-store/.env` = `gnome-text-editor` vs 进程 `vi`）——行为正确，只改 B8 文案；`~/.mycc-store/sessions` 为空——用户会话仅由 `/save` 产生，属预期。

## 2.6 批次 F — 防回归测试（可选但推荐）

新建 `src/tests/docs/facts.test.ts`，三条静态断言：

1. `MYCC.md` 中声明的工具数 == `builtInTools.length`；
2. `MYCC.md` 技能表里每个名字在 `skills/` 下存在；
3. `MYCC.md` 中**代码块之外**的 `src/...` 路径都存在（先剥离 fenced code block，跳过 `bin/*.exe` 等构建产物——文档里确有合法的不存在路径示例，例如 `src/utils/arg-parser.ts`）。

理由：6 条 HIGH 冲突全部属于「手写事实漂移」这一类，静态断言可让该类问题无法复发。第三条若不加过滤会开局即红，必须按上述范围实现。

## 2.7 执行顺序与闸门

```
Part 1:  1.3(a) → 1.3(b) → 1.3(c) → 1.3(d) → 1.3(e) → 验证 → 提交
Part 2:  2.1 → 2.4 → 2.2/2.3（可并行）→ 2.5 → 2.6 → 验证 → 提交
```

- 唯一提交闸门：`pnpm lint` + `pnpm test`（按 C1 订正后的真实语义，测试必须显式跑）。
- 建议拆两个提交：`refactor(search): drop npm ripgrep, migrate search detection populator` 与 `docs: fix context inconsistencies surfaced by audit`。
