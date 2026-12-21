# R4 — Z2

①VERDICT —— BLOCK 1

②问题清单

STILL-BROKEN [P1] src/index.ts:335-343 + src/slashes/load.ts:91-99 — 守卫已上移（`rg -n "Restart refused|isRestarting = true" src/index.ts` → 335 / 345，崩因消除），但拒绝只 `console.error` 后 `return`：既不杀旧 Lead，也不回任何 ack（`rg -n "restart_refused|type: 'restart" src/index.ts` 仅有 :121 类型与 :256 入口）。而发请求的 Lead 已在 :99 `await new Promise(() => {})` 上永久挂起，`slashRegistry.execute`（src/slashes/index.ts:80）与 `handleSlash`（src/loop/states/slash.ts:47）均无超时，ESC 的 neglection 只中止 LLM/ask，解不开该 promise — 后果：compose peer 内 `/load` 跨目录会话后，Lead 永久卡死（无输出、无重绘），只能 Ctrl+C；注释所称「leaves a live, working Lead」只做到 live — 修法：load.ts 在发 IPC 前用 `hasNameFlag()` 本地拒绝（与 reload.ts:95 同形），或 coordinator 拒绝时回一条 ack 让 :99 的 await 收尾 — 证据：`rg -n "hasNameFlag" src/slashes/load.ts` → 0 命中（仅 :18 import shouldDaemon）。

FIXED [R3/R4-1 崩溃面] index.ts:335 守卫先于 :345 闩锁与 :379 SIGTERM；`rg -n "isRestarting" src/index.ts` → 345 置真 / 419 复位，拒绝路径不再留下已死 Lead。

FIXED [R1-2] config.ts:182-189；FIXED [R1-3] setup/display.ts:49-52；FIXED [R1-9] index.ts:390-392。

回归：`pnpm test --run src/tests/session src/tests/config src/tests/slashes src/tests/state-machine` → 13 files / 126 passed；`tsc --noEmit` 区内零输出。

仍为 P2（本轮未动）：config.ts:651 `getTokenThreshold` 无校验；config.ts:626-638 `--share` 收 `--auto` 且 flag/env 取并集；help.ts:31 仍写 `mycc -V`。

③放行理由

不适用（BLOCK）。

④未决存疑

- UNVERIFIED：卡死链路为代码串接（load.ts:99 → slashes/index.ts:80 → slash.ts:47），未在真实 compose peer 中实测。
