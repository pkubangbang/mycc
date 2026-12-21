# R3 — Z2

①VERDICT —— BLOCK 1

②问题清单（复验区内仍开的 P0/P1）

STILL-BROKEN [P1] src/index.ts:370-378 — `hasNameFlag` 守卫被放在 `:327 isRestarting=true` 与 `:360 previousLead.kill('SIGTERM')` **之后**：拒绝时旧 Lead 已死，`lead` 仍指着它，`isRestarting` 永不复位 — 后果：进程未退出但已无 Lead，300ms resize 轮询 `lead?.send` 触发 `ERR_IPC_CHANNEL_CLOSED` → `:318` error 处理器 `process.exit(1)`，整个 mycc 崩溃（正是 `:464` reloadLead 注释写的「teardown here would leave the topology half-dead」） — 触发：compose peer（argv 含 `--name`）内 `/load` 跨目录会话 — 修法：把守卫整体上移到 `isRestarting = true` 之前，与 reloadLead 同序 — 证据：node 复现 `kill` 后 `send` 不抛但派生 `ERROR EVENT: ERR_IPC_CHANNEL_CLOSED`；`rg -n "isRestarting" src/index.ts` → 327/417。

FIXED [R1-2] src/config.ts:182-189 — 重复 `--from` 现返回 null，不再进 `path.join`。

FIXED [R1-3] src/setup/display.ts:49-52 — 委托 config.parseEnvFile，`rg -n "function parseEnvFile" src` 仅 config.ts:37。

FIXED [R1-9] src/index.ts:387-390 — `/load` 重启走 `buildReloadArgs` 后追加 `--from`；`pnpm test --run src/tests/session src/tests/config src/tests/hook` → 194 passed。

仍是 P2（本轮未动）：config.ts:651 `getTokenThreshold` 无校验（`TOKEN_THRESHOLD=100k`→NaN）；config.ts:616-631 `--share` 手扫 argv 收下 `--auto` 且 flag/env 取并集；help.ts:31 仍写 `mycc -V`（index.ts 只认 `--version`）。

③放行理由

不适用（BLOCK）。

④未决存疑

- UNVERIFIED：崩溃链路为 node 侧复现＋静态串接，未在真实 compose peer 中跑一次跨目录 `/load` 观测 exit code。
