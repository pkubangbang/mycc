# 运行时模型配置（hint / vision）重构方案

> 状态：**审计完成，待执行**。七路交叉审计共 13 轮（每轮 7 名审计员，全部报告均带 `file:line` 代码证据）；第 1 轮判定 7/7 **SOUND-WITH-FIXES**（无设计级冲突，此后设计再未变动），第 2–13 轮累积修掉约 70 条执行级缺陷：漏改的 import/调用点、错误的删除区间（会留下孤儿 `}` 或无 `*/` 的注释头）、引错成员的锚点、以及我自身编辑留下的重复块。**第 13 轮 7/7 全清（NO NEW FINDINGS）**，收尾判据满足。仍**未写任何源码**——本文是唯一产出。

## 1. 目标

1. `src/config.ts` 暴露 `getChatModel()` / `getHintModel()` / `getVisionModel()`，全代码库一律通过它们取模型名，**不存在 import 时冻结的模型快照**。
2. hint 与 vision 模型可在会话运行期间切换：`/config hint <model>`、`/config vision <model>`。
3. `/config` 输出分成 **Static**（launch-time，只读）与 **Configurable**（本会话可写）两栏；`hint` / `vision` 是指向当前 provider 的 `*_HINT_MODEL` / `*_VISION_MODEL` 的别名。
4. 运行时改动**不跨会话**：值随进程结束消失；`/clear` 与双击 Ctrl+L **不**重置。
5. 本次只开放 `hint`、`vision` 两个可写键。其余所有键（含 static 栏全部）CLI 不提供写入接口。
6. `API_PROVIDER` 保持静态，不可运行时切换——它决定上述别名解析到哪一组 env key。

## 2. 核心设计决定

### 2.1 `process.env` 就是 runtime 配置的存储

不引入 override 层、不引入 boot 快照、不新增 `setXxx` 函数。getter 本来就在读 `process.env[provider.hintModelEnv]` / `[provider.visionEnv]`，`/config` 直接写同一个键。

**已有先例**：`src/index.ts:70` `process.env.MYCC_PLAIN = '1'` 就是运行期写 env，本方案不引入新范式。

**明确拒绝的方案**（勿 reintroduce）：

- *进程内 override Map*：与 `process.env` 形成两条真相。
- *boot 快照*：`--unset` 是**删键**而非写回，快照失去唯一正当用途。判断"是否被覆盖"直接看 `process.env[key] === undefined`。
- *`none` 作为 `--unset` 的写值*：那会需要特殊键值表达"未配置"。改为删除 provider 的隐式默认（§2.2）。
- *第三个 alias→env 表*：`src/utils/arg-canonical.ts:157` 的 `ARG_ENV_MAP` 键是**带连字符的 flag 名**（`'ollama-hint-model'`），无法表达 `hint`/`vision` 别名。`getProviderEntry(getApiProvider()).hintModelEnv` 是 `getHintModel()` 已在用的同一来源（`src/config.ts:812-813`），复用它，不建新表。

### 2.2 删掉 vision 的隐式默认与 `vision` 结构

**不变量 — vision 模型只能由显式配置提供；未设置一律等于关闭。**

`DEEPSEEK_VISION_MODEL` 未设时今天静默回落到 `deepseek-flash`，这使 `--unset` 在 DeepSeek 上无法表达"关闭"。删掉这个隐式默认，而不是引入特殊键。

| 操作 | Ollama | DeepSeek |
|---|---|---|
| 键未设 | vision 关闭 | vision 关闭 |
| 设为模型名 | 启用 | 启用 |
| 设为 `none` | 关闭 | 关闭 |

**结构减法**：`ProviderEntry.vision` 这个嵌套对象在两个 provider 里都是 `{ disableWord: 'none' }`（`src/engine/provider-registry.ts:98` 与 `:122`），删掉 `default` 后它对每个 provider 完全相同。因此**整个 `vision` 结构删除**，字面量 `'none'` 收进 `src/config.ts` 的模块内私有常量：

```ts
// config.ts —— 模块内私有，不导出
const VISION_DISABLE_WORD = 'none';
```

它**不导出**：改完之后唯一的读者就是 `config.ts` 自己的四个站点（`:874`、`:890`、`:893`、`:895`），而 `provider-registry.ts` 从来只是逐条写死 `'none'`。放成导出常量只是给一个单文件常量加公共表面积。

`visionEnv` 保留——它确实逐 provider 不同。净减：1 个字段、1 个嵌套类型、2 处字面量、`config.ts` 内 6 处 `provider.vision.*` 跳转（`:873`、`:874`、`:887`、`:890`、`:893`、`:895`）。

**同时删除 `visionGuidance`**：`ProviderEntry.visionGuidance`（`src/engine/provider-registry.ts:76-80`，两个 provider 各一条 `disabledHint`）的唯一消费者是 `src/context/parent/core.ts:455-457` 的守卫。改造后同一条件会有**三套**文案（config.ts 的新文案 + 两条 provider 文案），且 Ollama 那条仍叫一个已被禁用的用户去输入 `none`——正是本方案要消灭的那类过期指示。因此：

- 删除 `visionGuidance` 成员（接口 `:76-80`、`ollama` 的 `:110-113`、`deepseek` 的 `:134-137`——两个 provider 的范围都要到各自的 `}`，见 Step 2）；
- 删除 `src/context/parent/core.ts:455-457` 的 `if (!isVisionEnabled()) throw …` 守卫，让紧随其后的 `getVisionModel()`（`:459`）成为**唯一抛错点**——它的文案已经说明「vision is disabled; set <ENV> …」。**同批把 `:14` 的 `isVisionEnabled` 从 import 里删掉**：该符号在 core.ts 中只有 `:455` 这一处使用，而 `tsconfig.json` 开了 `noUnusedLocals`，留着 type-check 必红。

净减：1 个接口成员、2 处逐 provider 文案、1 个分支，两个抛错点合一。已确认没有任何测试断言这两段文案（`rg "Vision features are disabled" src/tests` 为空），`src/tests/context/core.test.ts:60` 的 `isVisionEnabled: vi.fn(() => false)` 桩因此从「命中守卫」变成无效桩，可保留（无害）。

### 2.3 不持久性由进程边界保证（生命周期零代码，`/fork` 除外）

- 进程退出 —— env 消失。
- `/reload` —— 新 Lead 进程，env 来自协调器的 `const env = { ...process.env };`（`startLead` 在 `src/index.ts:217`，那句赋值在 `:224`——**引文与锚点要对齐，别只用 `:217`**，那是函数签名行、不含被引的代码），协调器从未持有 Lead 内的写入；`reloadLead` 与 `restart`（函数在 `src/index.ts:326`，SIGTERM 在 `:360` `previousLead.kill('SIGTERM');`，respawn 在 `:365`；**不要只引 `:365`**，那只是 spawn 那一半；也不要引 `:355`，那是 `setInterval` 回调的闭合 `}`）都是 SIGTERM 后 spawn 新进程。`loadEnv()` 的合并顺序 `Object.assign({}, userConfig, projConfig, process.env, cmdArgsEnv)`（`src/config.ts:110`）把 `process.env` 放在 `.env` 之后，故 `.env` **永远无法携带**运行期值。
- `--from` / `/load` triggder 的 restart —— 同上。
- `/clear` 与双击 Ctrl+L —— 按要求**不重置**。`beginFreshSession()`（`src/loop/states/collect-skill.ts:692`）只重置 skill suggester 与 TurnVars；`src/slashes/clear.ts` 与 `/compact` 都不碰 `process.env`。
- `identity.json` 发布 argv（`src/peer/identity.ts:572` 的 `getLaunchArgs()`），不含 env。

**teammate 继承已核实无害**：覆盖后 spawn 的 teammate 经 `spawnTsx` `env: options.env ?? process.env`（`src/utils/tsx-run.ts:233`）继承这两个键，但 hint round 只在 Lead 运行（`HintRound` 仅由 `src/loop/state-machine.ts:216` 构造，状态机仅 `src/loop/agent-repl.ts:39` 导入），child 的 vision 走 IPC（`src/context/child/core.ts:107`），`src/context/child/core.ts` 只从 config 导入 `isVerbose`。**子进程从不读这两个键，不加 env 擦除。**

**`/fork` 必须 scrub（唯一需要代码的地方）**：`src/slashes/fork.ts` → `openTerminal(fullCommand)`（`src/utils/open-terminal.ts:343`，spawn `{ detached: true, stdio: 'ignore' }` 且**无 `env` 键**）→ 新窗口继承 Lead 的全量 env，而 `loadEnv()` 把 `process.env` 排在 `.env` 之后，于是运行时值会**压过**新窗口自己的 `.env`，与 `fork.ts` 头部注释「reads its own config from .env files」矛盾。

**scrub 范围必须精确到这两个键，不能复用 `buildPopupEnv`**：`buildPopupEnv`（`src/tools/hand_over.ts:56`）删除 `ARG_ENV_MAP` 的**全部**值键，其中含 `API_PROVIDER`、`TOKEN_THRESHOLD`、`EDITOR`、`MYCC_ALLOW_AUTO_COMMIT`、`MYCC_ALLOW_PLAN_OFF`（`src/utils/arg-canonical.ts:157-212`）。用它会让「`--api-provider deepseek` 启动的实例 fork 后悄悄变回 `.env` 的 provider」——比它要修的 hint/vision 泄漏更令人意外，等于撤销了操作者明确授予的启动开关；还会把 tools 层的 `hand_over` 反向引进 slash 层。

因此在 `fork.ts` 就地擦除，**需要新增两个 import**（当前 `fork.ts:22-28` 只有 types/chalk/path/session/tsx-run/config 的 `shouldSkipHealthCheck`/open-terminal；`getProviderEntry` 只能来自 `provider-registry.js`，全文件没有该 import）：

```ts
// fork.ts 顶部（新增 / 扩展现有两行）
import { shouldSkipHealthCheck, getApiProvider } from '../config.js';
import { getProviderEntry } from '../engine/provider-registry.js';

// fork.ts 命令体 —— 只擦除 /config 实际可写的两个键
const entry = getProviderEntry(getApiProvider());
const env = { ...process.env };
delete env[entry.hintModelEnv];
delete env[entry.visionEnv];
openTerminal(fullCommand, env);
```

`openTerminal` 需要新增一个参数，但**不能叫 `env`**：`src/utils/open-terminal.ts:344` 已有 `const env = detectEnvironment();`，同名参数会 TS2451 重复声明。签名为 `openTerminal(cmd: string, spawnEnv?: NodeJS.ProcessEnv)`，并在 `spawnOptions` 字面量之后 `if (spawnEnv) spawnOptions.env = spawnEnv;`。`fork.ts:181` 是 `src` 内唯一调用点（`open-terminal.ts:338-340` 是 JSDoc 示例），改动不波及其他调用方。

## 3. 施工步骤

### Step 1 — `src/config.ts`

- `getChatModel()` 不变。`getHintModel()` 不变（`process.env[hintModelEnv] || getChatModel()`）。
- `getVisionModel()` 与 `isVisionEnabled()`：去掉 `?? provider.vision.default` 回落，改为只读 `process.env[provider.visionEnv]`；`provider.vision.disableWord` → `VISION_DISABLE_WORD`。
- **保留两条错误文案的可断言前缀**：`src/tests/vision-config.test.ts` 有三处断言依赖现文案——`:60` 断言 `/OLLAMA_VISION_MODEL is not set/`，`:65` 断言 `/OLLAMA_VISION_MODEL=none/`，`:90` 断言 `/DEEPSEEK_VISION_MODEL=none/`。因此两条分支的开头逐字保留 `"<ENV> is not set"` 与 `"<ENV>=<disableWord>"`，只在后面追加说明，避免无谓 churn。
- 删除 `DEFAULT_DEEPSEEK_VISION_MODEL`（`:859`）及其 JSDoc——注意 `:861-884` 两段 JSDoc 现在写的是「DeepSeek has a usable vision default / defaults to deepseek-flash」，改完后是假话，必须同批重写。
- **新增模块私有常量** `const VISION_DISABLE_WORD = 'none';`（不导出，见 §2.2），`isVisionEnabled()` 与 `getVisionModel()` 的四处 `provider.vision.disableWord` 全改读它。
- **`describeEffectiveConfig()` 的 `known` 列表必须补 `DEEPSEEK_VISION_MODEL`**：当前列表（`:682-701`）只有 `OLLAMA_VISION_MODEL`(:686)、`OLLAMA_HINT_MODEL`(:687)、`DEEPSEEK_HINT_MODEL`(:691)，**缺 DeepSeek 的 vision 键**。不补则 `/config DEEPSEEK_VISION_MODEL` 只回「No known configuration keys matched.」，且 Step 4 的「static 栏剔除四个别名键」无法成立。
- 删除 `formatEffectiveConfig()`（`:730-734`，**连 `:729` 的一行 JSDoc 一起删**——那条注释只描述这个函数，留下它会变成 `getSkillMatchThreshold`（`:739`）的前导注释，等于文件仍在断言一个已不存在的渲染助手）——零调用点，是死函数；两栏渲染由 Step 4 自己完成（它需要逐行着色，与本函数签名不符）。**同批删掉 `:674` 的陈旧 JSDoc 句子**「callers that print it do so on explicit request (`--print-config`)」——`--print-config` 在全仓库不存在（`rg print-config src` 只命中这句注释本身），留着就是本文件里最后一句假话。
- 新增一段注释（模型 getter 区顶部）：runtime 层的存储就是 `process.env`，写入点只有 `/config hint|vision`。
- **明确声明延后项**（同一缺陷类，不在本次范围）：`ollama.ts:50-51` 的 `OLLAMA_HOST`/`OLLAMA_API_KEY`、`rag-provider.ts:41` 的 `EMBEDDING_MODEL` 仍是 import 时快照。写一句注释说明本次只清模型常量，避免后人以为该类已根除。

### Step 2 — `src/engine/provider-registry.ts`

- 删除 `vision` 字段（接口 `:36-45`——**从 `:36` 的 `/**` 起**，`:38` 只是 JSDoc 正文首行（`:36` `/**`、`:37` `* Vision capability.`、`:38` `* - \`default\`…`），只删 `:38-45` 会留下无 `*/` 的注释开头把后续 `troubleshooting` 的 JSDoc 吞掉 → TS1109/TS1005；另 `:27` 的 `visionEnv` 注释一并修正）。
- `deepseek` 条目：删 `vision: { default: 'deepseek-flash', disableWord: 'none' }`（`:122`）；`ollama` 条目删 `vision: { disableWord: 'none' }`（`:98`）。
- 删除整个 `visionGuidance` 成员：接口 `:76-80`、`ollama` 的 `:110-113`、`deepseek` 的 `:134-137`。**两个 provider 的范围必须到 `}` 那一行**——`:112`/`:136` 只是 `'…tools.'` 字符串，成员自己的闭合 `}` 在 `:113`/`:137`，只删到 `:112`/`:136` 会留下孤儿 `}`（TS1109/TS1005）。接口那条 `:76-80` 正好包含 `};` 才不需要放宽。**不要**改写 `disabledHint` 文案——该字段随成员一起消失，逐 provider 的视觉禁用提示改由 `getVisionModel()` 的统一文案承担（见 §2.2）。
- 本步骤**不新增任何导出**：`'none'` 字面量只留在 `src/config.ts` 的模块私有常量里（§2.2），registry 从此不再知道 disable word 这个概念。

### Step 3 — 拆掉 import 时冻结的 `MODEL` 常量

三个 `export const MODEL` 删除，不留别名：`chat-provider.ts:17`、`ollama.ts:47`、`deepseek.ts:33`。

engine 内部：

- `src/engine/deepseek.ts`：`getProfile()` 的 `model: MODEL`（`:76`）→ `getChatModel()`（`getProfile` 是以**函数**传给 `retryOpenaiChat`——`deepseek.ts:105` `return retryOpenaiChat(request, getProfile, config);`，**不是 `:92`**，那是 `getProfile()` 自己 `extendBody` 里的 `if (request.format)`；实际调用点在 `openai-compat.ts:447` `const profile = getProfile();`，故每次请求解析）；`:221`、`:326`、`:366`、`:375` 同步。`import` 需**新增** `getChatModel` 与 `getVisionModel`，并**同批删掉 `:20` 的 `DEFAULT_DEEPSEEK_VISION_MODEL`**——Step 1 已删该常量、`:137` 是它唯一使用点，留着 import 说明符会 TS2305（`noUnusedLocals` 让残留绑定同样致命），与 `:120` 对 `ollama.ts:14` 的处置同理。现有 import 为 `isVisionEnabled, DEFAULT_DEEPSEEK_VISION_MODEL`。
- `src/engine/deepseek.ts:137`（`imgDescribe`）：`process.env.DEEPSEEK_VISION_MODEL ?? DEFAULT_…` → `getVisionModel()`。**失败模式变化必须记录**：`getVisionModel()` 会 throw（今天是永不 throw 的回落）。安全性不依赖任何前置守卫——`src/context/parent/core.ts:459` 的 `getVisionModel()` 早在 `:519` 的模型调用之前就执行，未配置即在那里抛错；而 `:455-457` 的旧 `isVisionEnabled()` 守卫**在本方案中被删除**（§2.2），因此**不要**用「已被 `:455` 挡住」作为理由。`imgDescribe` 经 `chat-provider.ts:24` 重新导出，其禁用路径的**唯一**抛错点就是它内部的 `getVisionModel()`；注释里写明这一点即可，**不要**再要求调用方先判 `isVisionEnabled()` —— §2.2 删除守卫后 `rg -n "isVisionEnabled" src/context` 已无剩余调用点，那条指令无法被满足。
- `src/engine/deepseek.ts:347-357`（healthCheck 警告）：注释「Vision is ON by default (deepseek-flash)」与两条 warning 文案（`'…disabled (DEEPSEEK_VISION_MODEL=none).'` / `'Unset DEEPSEEK_VISION_MODEL (default: deepseek-flash) or …'`）在改完后都是假话，且它正是升级后用户会读到的 boot 警告。改写为「未设置即关闭」。
- `src/engine/ollama.ts`：删 `:47`；`:332`、`:567`、`:588`、`:598`、`:638`、`:640`、`:649`、`:660` → `getChatModel()`。**同批删掉 `:14` 的 `getOllamaModel,`**——`:47` 删除后它是该文件唯一用途，留着 `pnpm lint` 必红；import 需新增 `getChatModel`。
- `src/engine/chat-provider.ts`：删 `:17`；`forkChat` 内 `model: MODEL`（`:102`）→ `getChatModel()`，**同批把 `:8` 的 import 补上 `getChatModel`**（该行今天只有 `import { getApiProvider } from '../config.js';`，不补则 `:102` 是未绑定标识符 TS2304）。`const active = …`（`:14`）保留——它冻结的是 provider，而 provider 按设计静态。
- `src/context/parent/core.ts:543`：报错文案去掉 `visionProfile.vision.default ?? 'unset'`，改为直接指向 env key。
- `src/serve/serve-web-stack.ts:299-302` 注释「exactly like the engine's own model constant」→「exactly like `getChatModel()`」。**区间到 `:302` 为止**：`:303` 是 `provider: getApiProvider(),`，那是代码不是注释，按 `:299-303` 替换会把 WebUI 身份卡的 `provider` 字段删掉。该 HTTP 路由**不改逻辑**：聊天模型本次不做运行时可写，卡片不可能变旧。

engine 外 **12 个文件**（此前写的 13 是有误的计数）：

| 文件 | 行 |
|---|---|
| `src/loop/states/llm.ts` | 39（import）、147（事件）、151（请求体） |
| `src/loop/esc-wrap-up.ts` | 33、64、74 |
| `src/loop/triologue/compact.ts` | 15、199 |
| `src/loop/keyword-extractor.ts` | 40、150 |
| `src/loop/startup.ts` | 9、101（banner） |
| `src/loop/agent-repl.ts` | 8、800（报错文案） |
| `src/tools/read-read.ts` | 9、103、120 |
| `src/tools/hand_over.ts` | 22、360 |
| `src/context/grant/bash-judge.ts` | 8、601、669 |
| `src/context/teammate-worker.ts` | 14、681 |
| `src/session/restoration.ts` | 15、303 |
| `src/mindmap/explorer-agent.ts` | 20、770、884 |

说明（写进注释，避免后人过度解读）：`llm.ts:147` 的 `llm_call` **零订阅者**（`rg llm_call src` 只有 `loop-events.ts:25` 的类型与 `llm.ts:147` 的 emit）。因此**不要**把 `getChatModel()` 塞进这个死事件——直接从 emit payload 与 `LlmCallPayload` 类型里删掉 `model` 字段（`model` 本就被声明为 optional，`loop-events.ts:63-66`），emit 的其余字段保留。`forkChat` 的改动同理是 hygiene 而非修 bug——聊天模型不可运行时写，prompt cache 不会被中途换模型打断。

### Step 4 — 重写 `src/slashes/config.ts`

**分派（注意三个坑）**

```
rest = context.args.slice(1).filter(Boolean)   // ⚠ 必须 filter：query.split(/\s+/) 会产生空串
alias = rest[0]                                // ⚠ 大小写敏感，只认小写 hint / vision
```

| 输入 | 行为 |
|---|---|
| `/config` | 两栏全量 |
| `/config <KEY> …`，`rest[0]` 不是别名 | **只读**过滤，行为与今天一致（含 `/config A B` 双键只读） |
| `/config hint` / `/config vision` | **只读**一行报告 |
| `/config hint <model>` / `/config vision <model>` | 写入 |
| `/config hint --unset` / `/config vision --unset` | 删键 |

**语法冲突必须避免**：`src/slashes/config.ts:18` 明确记录 `/config TOKEN_THRESHOLD OLLAMA_MODEL` 这种**双键只读**用法。因此「arity 2 = 写入」是错的判据——写入意图只由 `rest[0] ∈ {hint, vision}` 决定。非别名键永远只读，多余参数忽略（与今天一致）。

**非别名只读分支必须保留今天的 `.map(a => a.toUpperCase())`**：现实现是 `context.args.slice(1).map((a) => a.toUpperCase()).filter(Boolean)`（`src/slashes/config.ts:18-22`），小写键能被 `describeEffectiveConfig` 匹配就靠这一步。`rest` 只负责分派（别名判定必须大小写敏感），送进 `describeEffectiveConfig` 前要重新大写，否则 `/config ollama_model` 静默变成「No known configuration keys matched.」——这是一处文档承诺不了的静默回归。即：`describeEffectiveConfig(rest.map((a) => a.toUpperCase()))`。

**别名分支的参数个数必须显式处理**：`rest.length === 1` → 只读报告；`rest.length === 2` → 写入或 `--unset`；`rest.length > 2` → 报错「a model name is one token」（不要静默取 `rest[1]` 丢掉其余——那会让 `/config hint m1 m2` 看似成功而实际只写入 m1）。另外 `--unset` 按 `rest[1] === '--unset'` 匹配，故字面名为 `--unset` 的模型无法设置——这是可接受的取舍，写进注释。

**`rest` 可能为空数组**：裸 `/config` 经 `query.split(/\s+/)`（`src/loop/states/slash.ts:31`）得到 `['/config']` → `rest = []` → `rest[0] === undefined`。因此**不要**写无保护的 `rest[0].toLowerCase()`，先判 `rest.length === 0` 走两栏渲染，其余比较用 `alias === 'hint'` 这种对 `undefined` 安全的形式。

写入实现（无新增 API）：

```
key = getProviderEntry(getApiProvider()).hintModelEnv | .visionEnv
set:   process.env[key] = value.trim()
unset: delete process.env[key]
```

**writer 必须是 `agentIO.brief('info', 'config', line)`，不是 `agentIO.log` 也不是 `console.log`。**

- `console.log` 完全不进 WebUI：只有 `agentIO.*` 的输出经 `src/serve/activate.ts:81` 的 `outputCallback` → `hub.broadcast`，`src/serve/` 不读 stdout。（`src/slashes/token.ts` 用 `console.log` 是既有缺口，不构成理由。）
- `agentIO.log` **对 WebUI 用户不可见**：它把 label 传成 `undefined`（`src/loop/agent-io.ts:560` `this.outputCallback('log', args, undefined);`），而 `src/web/src/main.ts:113` 的规则是「有 label 才无条件显示，无 label 仅当『详细日志』打开时显示」（`src/web/src/stores/chat-store.ts:138` `verboseLogs = ref(false)` 默认关），过滤点在 `ChatLog.vue:132`。用户在浏览器里敲 `/config hint <model>` 会**什么都看不到**——正好违背本次改动要服务的目标。且 `log()` **从不写 journal**：它的方法体（`agent-io.ts:544-562`）只调 `this.outputCallback('log', args, undefined)`，从不调 `this.displayNoteSink(...)`——后者只有 `brief()` 调（`:658`）。故 `/history`（journal notes 的投影：`src/serve/serve-history.ts:106` 的 `projectDisplayRecord`，note 行在 `:160` 带 `label: note.tool`）里也没有这条记录，刷新后同样找不到。（不要引 `:695` 或 `:704-706`：那是 `verbose()` 的 JSDoc 与注释，讲的是 `-v` 行为，不是 `log()`。）
- `agentIO.brief(level, tool, message, detail?)`（`src/loop/agent-io.ts:611`，无需 ctx，注释即写 "available without ctx"）：写一条 `tool`-labelled journal note（`:658` `this.displayNoteSink({ … tool … })`），replay 行带着 `label: note.tool`（`serve-history.ts:160`），于是**默认可见且可回放**。这正是「用户主动执行的动作要有回执」该走的那条通道，且不需要新增任何结构。

`--unset` 与错误提示同理走 `brief`（level 用 `'error'`/`'warn'`，tool 固定 `'config'`）。

**需要新增三行 import**（`src/slashes/config.ts` 今天只有 `chalk`（`:10`）、`SlashCommand` 类型（`:11`）、`describeEffectiveConfig`（`:12`））：

```ts
import { agentIO } from '../loop/agent-io.js';                        // agentIO.brief 输出
import { describeEffectiveConfig, getApiProvider, getChatModel, getHintModel, getVisionModel, isVisionEnabled } from '../config.js';
import { getProviderEntry } from '../engine/provider-registry.js';    // hintModelEnv / visionEnv
```

缺任一个都是 TS2304/TS2305。`agentIO` 的静态 import 写法照 `src/slashes/load.ts:15` 与 `src/slashes/auto-commit.ts:35`。

**这个 import 会闭环一条已存在的环，不需要规避**：`src/loop/agent-io.ts:17` 本来就 `import { slashRegistry } from '../slashes/index.js'`，而 `src/slashes/index.ts` 已静态导入 `load.js`（`:114`）与 `auto-commit.js`（`:129`）——两者都在顶层 import `agentIO`（`load.ts:15`、`auto-commit.ts:35`）。因此 `config.ts → agent-io.ts → slashes/index.ts → config.ts` 只是复用既有环，**不要**为此改成 `await import()` 动态导入：那会给一个纯同步的 slash 处理器引入异步边界，是新增结构而非减少结构。`agentIO` 是模块顶层 `const` 单例（`agent-io.ts:1295` `export const agentIO = new AgentIO();`——`:` 不是 `:544`，那是 `log()` 方法头），在 handler 调用期才被解引用，环在 ESM 下可安全复用。

确认行写明：生效模型、被改写的 env key、`this session only — /reload or restart reverts it`。

`--unset` 报告按 getter 现算：`hint → falling back to chat model <getChatModel()>`；`vision → disabled`。

`hint` **拒绝** `none`：`getHintModel()` 是 `env || getChatModel()`，字面 `none` 会被当成模型名真的去请求并报「model not found」，所以 slash 层就地拦下并提示改用 `--unset`。该判断用 slash 文件里的**内联字面量** `'none'`，不从 `config.ts` 取——它是防止用户误用的措辞层守卫，不是 vision 语义的一部分；万一将来 config 的禁用词改成别的字，这里的后果是「提示不再触发、用户看到模型不存在的报错」，属于响亮失败而非静默错配置。

`vision` **不需要**判断禁用词，因此**也不需要**把 `VISION_DISABLE_WORD` 导出，`:48` 的「不导出」结论保持不变：`/config vision none` 就是把 `'none'` 原样写进 `process.env[visionEnv]`，而 `getVisionModel()` 本来就把 `=== 'none'` 与「未设置」一并判为关闭（两条分支都 throw）。于是 vision 的写入路径**没有任何特例分支**：`set` 写值、`--unset` 删键，两者都关闭 vision，用户两种写法都对。

**两栏渲染**

```
=== Configuration ===
Static (launch-time — restart to change)
  API_PROVIDER    ollama          (cli)
  OLLAMA_MODEL    glm-5:cloud     (default)
  TOKEN_THRESHOLD 100000          (default)
Configurable (this session only)
  hint    glm-5:cloud       (chat fallback)  → OLLAMA_HINT_MODEL
  vision  gemma4:31b-cloud  (set)            → OLLAMA_VISION_MODEL
Set: /config hint <model> · /config vision <model>|none · either --unset
```

- Static 栏 = `describeEffectiveConfig()` 剔除四个别名键（`OLLAMA_HINT_MODEL`、`OLLAMA_VISION_MODEL`、`DEEPSEEK_HINT_MODEL`、`DEEPSEEK_VISION_MODEL`），沿用现有 source 着色。
- Configurable 栏两行值取自 `getHintModel()` / `getVisionModel()`（vision 禁用时**不调用**抛错的 getter，用 `isVisionEnabled()` 分支并标红），env key 列取自 provider entry。hint 行未设时标 `(chat fallback)`，vision 行未设时标 `(unset — disabled)`。
- **这条排除是承重的**：`describeEffectiveConfig` 对运行期写入的键会落到 `source:'env'`（与 shell export 无法区分），若用 CLI flag 启动过还会报陈旧的 `(cli)`。别名键一律不进 Static 栏，provenance 由 getter 现算——因此 `describeEffectiveConfig` 本身不需要改。
- `description` 同步改写（`/help` 从注册表自动读）。

### Step 5 — `src/slashes/help.ts`

`:20`（**不是 `:23`**）的 `withArgs` 数组加入 `'config'`。纯显示分类。

### Step 6 — 测试

**新增 `src/tests/config/model-override-lifetime.test.ts`**

- `delete process.env.OLLAMA_HINT_MODEL` → `getHintModel() === getChatModel()`
- vision 键删除后，`API_PROVIDER=ollama` 与 `deepseek` 下 `isVisionEnabled()` 均为 `false`，`getVisionModel()` 均抛错
- 断言 `process.env[key]` 的写入与 getter 一致（**不要**断言"未写文件"：本 checkout 根本没有 `.env`，该断言恒真、无意义）

**新增 `src/tests/slashes/config-runtime.test.ts`**

- 测试骨架照 `src/tests/slashes/peer-slash.test.ts:35-53`（`run()` 辅助函数的完整区间：`:35` 函数头、`:53` 闭合 `}`；**不要写 `:35-56`**，`:55` 已经是 `describe` 头、`:56` 是一个变量声明）。要点：`vi.spyOn(console,'log')` + `finally` 里 `mockRestore`，`args` 数组含命令名本身。**不要**用 `src/tests/loop/console-capture.ts`——零消费者、且不做 stripAnsi。
- 必须 `vi.mock('../../setup/paths.js', …)` 隔离 `getUserConfigPath`/`getProjectConfigPath`，照 `src/tests/config/effective-config.test.ts:18-21`（**mock 工厂的完整区间**：`:18` `vi.mock('../../setup/paths.js', () => ({`，`:19`/`:20` 两个路径函数，`:21` `}));`；写 `:15-18` 会从 `const tmp = mkdtempSync(...)` 起算、只取到 `getUserConfigPath`，`getProjectConfigPath` 仍指真实 home）。
- 必须固定 `API_PROVIDER='ollama'` 并在 `afterEach` 还原，否则在 deepseek 机器上断言的是 `DEEPSEEK_HINT_MODEL`。
- 用例：两栏标题与两行别名；`/config hint test-model` 后 getter 与 env 一致；`--unset` 回落；`vision none` 与 `--unset` 均使 `isVisionEnabled()` 为 false；`hint none` 被拒且未写；`/config A B` 双键只读仍工作（回归 Step 4 的语法冲突）；`/config` 别名行不泄漏进 static 栏。

**改写既有测试**

- `src/tests/vision-config.test.ts`：`:81-85` 的「enabled by default」反转为 disabled/throws；文件头 `:6-7` 的注释同步。
- **`src/tests/vision-config.test.ts:98-102`（`ignores OLLAMA_VISION_MODEL`）不要翻转**：它的语义是「DeepSeek 路径不读 Ollama 的键」，靠 `delete DEEPSEEK_VISION_MODEL` 后断言 `getVisionModel() === 'deepseek-flash'` 来证明。翻转它只会得到第二份「未设置即抛错」，把这条跨 provider 隔离断言静默删掉。正确改法是**显式设两个键**：保留 `process.env.OLLAMA_VISION_MODEL = 'gemma4:31b-cloud'`，并新增 `process.env.DEEPSEEK_VISION_MODEL = 'deepseek-flash'`（替代那行 `delete`），断言 `getVisionModel()` 仍为 `'deepseek-flash'`——隔离语义不变且不再依赖已删除的隐式默认。仅 `:81-85` 翻转。
- `deepseek-parity.test.ts:5-8`、`deepseek-profile.test.ts:5-8`、`stream-reconstruct.test.ts:5-8`：删 `DEFAULT_DEEPSEEK_VISION_MODEL`，**补 `getChatModel`**；这三个 mock 会走到 `imgDescribe` 的还要补 `getVisionModel`。`deepseek-profile.test.ts` 里 `MODEL` 有**六个**发生点，只改 import 行不够：`:13` 的 `import { retryChat, MODEL } from '../../engine/deepseek.js'` 去掉 `MODEL`、改从 `config.js` 取 `getChatModel`，**并把 `:61`、`:77`、`:90`、`:101`、`:111` 五处 `model: MODEL` 全改为 `model: getChatModel()`**（否则五处 TS2304）。
- **静态 config mock 补 `getChatModel` 才会 throw 的文件**（缺导出时只在访问处抛错）：`esc-wrap-up-lifecycle:28`、`context/core.test.ts:57`、`team-question-auto-shortcircuit:20`、`teammate-brief-level:29`、`web-routing:12`、`timeout-escalation:49`、`tp-violation/tp-fix.test.ts:45`、`loop/triologue-lite.test.ts:39`。**后两个行号是 `vi.mock('../../config.js'` 的声明行**（`tp-fix.test.ts:45`、`triologue-lite.test.ts:39`），不是 `:38`——`:38` 在 tp-fix 里是 `mockProviders[...]` 那一行，按它定位会改错位置。
- **`src/tests/engine/compact-wrapup-stale-mark.test.ts:44-47` 的 mock 说明注释必须同批改写**：它现在的措辞是「Must also include getOllamaModel (ollama.ts reads it at module load: \`export const MODEL = getOllamaModel()\`) and the other config fns chat-provider/ollama import eagerly」——Step 3 删掉 `ollama.ts:47` 后这句就是假话。该文件**不在**任何既有清单里，容易漏。改法：说明改为「mock 必须覆盖 `getChatModel` 等运行时 getter，因为 chat-provider/ollama 现在在**请求时**解析模型」，mock 体本身不需要增删键（多余键无害，见下条）。
- 各 chat-provider mock 里残留的 `MODEL: 'test-model'`（25 处）是**清理项而非门禁**——vi 只在访问未定义导出时抛错，多余键无害。
- `src/tests/tp-violation/tp-fix.test.ts:25-31` 的 `mockProviders` 字面量只写 `capabilities`（`ollama: { capabilities: { ...caps } }`），既无 `vision` 也无 `visionGuidance`——所以 Step 2 删成员它不受影响，**因为它本身是 untyped mock**。记一句「不要为对齐新 interface 而回填字段」，否则后人按类型补齐反而制造无意义 churn。
- **`src/tests/engine/vision-think.test.ts` 三个用例都必须钉住 `API_PROVIDER`**：该文件全无 `API_PROVIDER`（`rg -n "API_PROVIDER" src/tests/engine/vision-think.test.ts` 无命中），只有 `:66` `savedEnv` 与 `:73` 的 `process.env = { ...savedEnv }` 还原。Step 3 之后 `src/engine/ollama.ts:533` 的 `model: getVisionModel()` 也按**活动 provider** 取键（`config.ts:887` `process.env[provider.visionEnv]`，provider 来自 `getApiProvider()`），所以 **`:77` 的 ollama 用例**在 `API_PROVIDER=deepseek` 的开发者 shell 下会读到未设的 `DEEPSEEK_VISION_MODEL` 并在 `:81` 抛错；反之两个 deepseek 用例（`:94`、`:113`）在 ollama 环境下会去读 `OLLAMA_VISION_MODEL` 并让 `:98`、`:117` 的既有断言全红。三处各加一行：`:77` 设 `process.env.API_PROVIDER = 'ollama'`，`:94` 与 `:113` 设 `'deepseek'`。`:73` 的还原已覆盖 teardown，既有断言一律不改。**只钉两个 deepseek 用例等于把 Step 6 自己写下的「必须固定 `API_PROVIDER`」规则执行了一半。**
- `src/tests/config/effective-config.test.ts` 四条断言不改。
- 不属于本改动：`tools/hand-over-env.test.ts:68` 的 `DEEPSEEK_MODEL: 'deepseek-flash'` 是 chat 键、在 ARG_ENV_MAP scrub 用例里，与 vision 无关。

**验收第 7 条（`/clear` 保留、`/reload` 还原）标记为手工验证**：`/clear` 不碰 env（"保留"无法失败），`reloadLead` 位于 `src/index.ts` 的 `main()` 闭包内、无测试导入该文件。

### Step 7 — `--setup` 向导

现成结构已存在，只改措辞（**且不新增流程**）。原则：即便只有一个可用值也保留提示让用户确认，不自动填充。

- `src/setup/prompts.ts:143-148`（`DEEPSEEK_VISION_MODEL`，**不是 `:118-123`**——那是 `getDeepSeekPrompts` 的头部）：`default: 'deepseek-flash'` **保留**。已核实向导在用户按 Enter 时会把 default 原样写入 `.env`（`wizard.ts` 空输入分支取 `config.default`，非空守卫通过，无 `transform`，`index.ts` 写 `key=value`），这正是「显式配置」在安装入口的落实。`help` 改为 `suggested: deepseek-flash (the only DeepSeek model accepting image input). Press Enter to accept, or type "none" to disable.`——**"type none to disable" 必须逐字保留**：提示无法返回空串（空 ⇒ default），删键者重跑 `--setup` 会被重新写回 `deepseek-flash`。
- `src/setup/prompts.ts:109-114`（`OLLAMA_VISION_MODEL`）：help 同步为「不填或 `none` 即关闭」。
- `src/setup/prompts.ts:249-252`（`ENV_REQUIREMENTS`）：改写 `instruction`（`(default: deepseek-flash)` → `(suggested: deepseek-flash; unset = vision disabled)`），并**删掉 `:251` 的 `default: 'deepseek-flash'` 字段**（注意：`:249` 是 `name`、`:250` 是 `required: false`、`:251` 才是 `default`——按 `:250` 删会删掉 `required` 而留下那个假默认值，正好反向）。理由不是美观：`ENV_REQUIREMENTS.default` 是 `--setup` 的「Current Settings」面板**当作事实打印**的字段——`display.ts:148` `getSettingDisplay(req.name, userConfig, projectConfig, req.default)` → `:127` 的 `[default]` → `:131` 逐行输出。保留它，升级后的 DeepSeek 用户会看到面板断言「DEEPSEEK_VISION_MODEL: deepseek-flash [default]」，而 §2.2 之后未设置的真实含义是**关闭**。删掉该字段后同一行渲染为 `(not set)`，与真相一致。`validateEnv()` 只读 `required`/`instruction`，删掉无副作用；向导自己的 `default` 在另一个结构 `getDeepSeekPrompts()`（`:146`，`PromptConfig`）里，**不受影响也不应删**——那才是「安装期建议」的正确落点。
- `src/setup/wizard.ts:290`：位于 `displaySetupHelp()`，是**向导之前的抬头块**而非结尾提示。在 DeepSeek 小节（`:294` 之后）按现有两空格缩进加一行 `DEEPSEEK_VISION_MODEL`，并把 `\n` 从 `:294` 移到新行。

### Step 8 — 文档

| 文件 | 改动 |
|---|---|
| `README.md:87` | vision 未设置即关闭；可被 `/config hint\|vision <model>` 本会话覆盖，`--unset` 还原，`/reload`/重启回到 `.env`/CLI 值 |
| `QUICKSTART.md:65,133,140` | 同上；`:65` 与 `MYCC.md:10` 虽未写「默认」但暗示 DeepSeek 开箱可用 vision，需一并修 |
| `MYCC.md:197` | Config layering 补一句：runtime 层存储就是 `process.env`，无第二份状态 |
| `MYCC.md:391` | DeepSeek pitfalls 段同步 |
| `src/help.ts:53-83` | 四个 flag 的 desc（**范围到 `:83`**，`DEEPSEEK_HINT_MODEL` 溢出到该行）；同时把 `:77` 的 `(default: deepseek-flash)` 改掉 |
| `src/utils/arg-canonical.ts:199` | 注释 `(default deepseek-flash)` 改掉 |
| `skills/mycc-self-awareness/configuration.md:22,42` | 两表格里的 `(default: deepseek-flash)` 改掉 |
| `skills/mycc-self-awareness/SKILL.md:136-139` | SOFT 段把 vision 说成「provider-aware — under DeepSeek handled by `DEEPSEEK_VISION_MODEL`, **so available on both providers**」。§2.2 之后这句是假话：DeepSeek 未设置该键即关闭，而它只出现在 `ARG_ENV_MAP`（`src/utils/arg-canonical.ts:202`）里、没有任何默认值。改为「under DeepSeek only when `DEEPSEEK_VISION_MODEL` is set (unset = disabled)」。**`:141-142` 恰好把读者引向正在被修的 `ollama-dependencies.md`**，所以这处摘要不同步就形成「摘要错、详情对」的不一致 |
| `skills/mycc-self-awareness/ollama-dependencies.md:30` | 同步「DeepSeek vision 未设置即关闭」；同一行还带**两处陈旧的行号引用**，必须一并改：`src/config.ts:651` → `:859`（`DEFAULT_DEEPSEEK_VISION_MODEL`，本次将被删除，故改为指向 `getVisionModel()`），以及 `src/engine/deepseek.ts:788-815` —— 该文件共 **378 行**（`(Get-Content src/engine/deepseek.ts).Count` = 378；`Measure-Object -Line` 报 338 是因为它跳过 40 个空行，**不要**用那个数字作证据），引用指向不存在的区域，改为 `:347-357`（healthCheck 警告块，正是 Step 3 要改写的那段） |
| `docs/manuals/user-manual-20260507.md:589-596` | **该块是 `displaySetupHelp()` 输出的近似样例（非逐行复刻）**（`src/setup/wizard.ts:269-299`——该文件共 **299** 行，`:299` 就是函数的闭合 `}`；写 `:269-300` 会越过 EOF）：手册那块只有**一个** `Environment variables:` 头 + 7 条平铺项，而向导打印**四个**小节头（`wizard.ts:282`、`:285`、`:291`、`:295`）共 11 条，且手册把 `OLLAMA_EMBEDDING_MODEL`（`:593`）排在 `OLLAMA_HOST` 与 `OLLAMA_VISION_MODEL` 之间、与向导的分节顺序不同——**不要**去找逐行 diff，那是找不到的。Step 7 在 DeepSeek 小节加 `DEEPSEEK_VISION_MODEL` 后，这块样例就与真实输出不一致——它现在已缺 `API_PROVIDER` 小节、缺整个 DeepSeek 小节（`wizard.ts:291-294`）。把样例更新为当前真实输出（含 Ollama / DeepSeek / shared 三小节），或明确标注它是历史样例。**不要**只改 `:658` 的 `/config` 行就收工 |Step 7 在 DeepSeek 小节加 `DEEPSEEK_VISION_MODEL` 后，这块样例就与真实输出不一致——它现在已缺 `API_PROVIDER` 小节、缺整个 DeepSeek 小节（`wizard.ts:291-294`）。把样例更新为当前真实输出（含 Ollama / DeepSeek / shared 三小节），或明确标注它是历史样例。**不要**只改 `:658` 的 `/config` 行就收工 |
| `docs/manuals/user-manual-20260507.md:658` | `/config` 行改写为两栏 + 四种用法 |
| `skills/mycc-self-awareness/ollama-dependencies.md:31` | **紧邻 `:30` 的下一行同样引着越界行号**，必须同批改，否则就是「详情行修好、邻居行还错」：`src/engine/deepseek.ts:776,696` → `:296`（`export async function webSearch`）与 `:206`（`async function deepseekResponsesWebSearch`）；`:783-784` → `:312`（`throw new Error('webFetch not supported by DeepSeek provider')`）。理由同 `:30` 行：该文件只有 **378 行** |
| `docs/providers/deepseek-api-reference.md:30,280` | 「mycc 的 `DEEPSEEK_VISION_MODEL` 默认值」改为「显式设置后使用」 |

`docs/archived/` 下三处提到 deepseek-flash 的历史文档**不更新**（归档）。

**必须写明的行为变更**：`API_PROVIDER=deepseek` 且未设 `DEEPSEEK_VISION_MODEL` 的用户，升级后 `screen` / `read_picture` 由「默认可用」变为「默认关闭」。新装用户由 `--setup` 显式写入 `deepseek-flash`。

## 4. 验收标准

1. `rg -n "export const MODEL" src` 为空。
2. `/config` 含 `Static` 与 `Configurable` 两标题，后者恰好两行且各带 `→ <ENV_KEY>`。
3. `/config hint <模型>` 后 `-v` 的 `hint_round … model=<模型>` 随之改变（下一轮起）。
4. `/config vision <模型>` 后 `screen`/`read_picture` 可用；`--unset` 与 `none` 后均报「vision 已关闭」。
5. `/config hint --unset` 后 hint round 用 chat 模型。
6. `/config OLLAMA_MODEL TOKEN_THRESHOLD` 仍按双键只读工作；`/config DEEPSEEK_VISION_MODEL` 在**该键已设置**时能读到它——`describeEffectiveConfig`（`src/config.ts:676-727`；`known` 列表在 `:682-701`，逐键判定循环在 `:704-726`）只在 cli/env 各层真的有值、或键是 `TOKEN_THRESHOLD`（`:723` 是唯一硬编码默认）时才产出条目，所以键未设置时仍打印「No known configuration keys matched.」（语义不变；把该键加入 `known` 是为了让**已设置**的值可见，并让 Step 4 的 Static 栏排除有明确定义）。
7. **（手工）** `/clear` 后覆盖值仍在；`/reload` 后回到启动值。
8. `API_PROVIDER=deepseek` + 无 `DEEPSEEK_VISION_MODEL` → `isVisionEnabled() === false`。
9. `/fork` 后新窗口的 `/config` 里 hint/vision 显示的是它自己的 `.env` 值（不是父窗口的运行时值）；而 `API_PROVIDER`、`TOKEN_THRESHOLD`、`*_API_KEY` 等**仍然照旧继承**——本方案只擦除两个模型键，不得让 fork 丢失 CLI/shell 提供的凭据。`/fork --env KEY=VALUE` 仍工作（它是在新窗口的命令串里 export，发生于 spawn 之后）。
10. `pnpm lint` 与 `pnpm test` 全绿（precommit 不跑这两项）。

## 5. 风险与回退

- **唯一真实行为变更**：DeepSeek 的 vision 隐式默认消失。回退：在 `deepseek` 条目恢复 `vision.default: 'deepseek-flash'`（或恢复常量与两处回落）、`src/config.ts` 恢复 `DEFAULT_DEEPSEEK_VISION_MODEL`。
- **`MODEL` 拆除面较宽**（3 个定义 + 12 个文件 20+ 处 + 8 个必补 mock），但每处都是等值替换，由 `pnpm test` 逐轮收敛。
- 单键回退：删掉 `src/slashes/config.ts` 的别名分支，即回到只读过滤。

## 6. 明确不在范围内

- `API_PROVIDER` 运行时切换（设计上静态）。
- WebUI 为这两个键提供图形界面（IdentityCard 只显示 chat 模型，不受影响）。
- 除 `hint`/`vision` 之外的运行时可写键。
- 子进程 env 擦除（已验证子进程从不读这两个键）。
- **同类但延后的快照**：`ollama.ts:50-51` 的 `OLLAMA_HOST`/`OLLAMA_API_KEY`、`rag-provider.ts:41` 的 `EMBEDDING_MODEL`。本次只清模型常量，注释里声明延后。
- vision 描述缓存按路径键控（`core.ts:643`），切换模型可能复用旧模型生成的描述——与今天跨重启的行为相同，不引入新缺陷。
