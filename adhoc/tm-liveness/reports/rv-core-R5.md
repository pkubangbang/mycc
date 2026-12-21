# R5 — Z2

①VERDICT —— APPROVE

②问题清单

FIXED [R4-1/R5-1 挂起] src/slashes/load.ts:90-104 — 本地拒绝已落在任何 IPC 之前（`:90 hasNameFlag(collectReloadLeadArgs(process.argv))` → `:95-103` 打印 + `return`），`sendToParent` 在 `:107`、`await new Promise(() => {})` 在 `:115`，均不可达；非 compose 路径行为不变 — 证据：`rg -n "hasNameFlag|sendToParent|new Promise" src/slashes/load.ts` → 90 / 107 / 115。

FIXED [R4-1 崩溃面] src/index.ts:335 — `rg -c "Restart refused" src/index.ts` → 1，守卫仍先于 `isRestarting = true`(:345) 与 SIGTERM(:379)。

FIXED [R1-2] config.ts:182-189；FIXED [R1-3] setup/display.ts:49-52；FIXED [R1-9] index.ts:390-392。

回归：`pnpm test --run src/tests/slashes src/tests/session src/tests/config` → 12 files / 109 passed。

仍为 P2（本轮未动，级别不变）：config.ts:651 `getTokenThreshold` 无校验（`TOKEN_THRESHOLD=100k`→NaN → project-doc.ts:169 超长告警恒不触发）；config.ts:634 `--share` 后随任意 token 当 id（`--share --auto`）且 flag/env 取并集；help.ts:31 仍写 `mycc -V`（index.ts 只认 `--version`）。

③放行理由

R4 的两条 BLOCK 均已按同一证据链复核为 FIXED：拒绝路径不再有不可达之后的等待，崩溃链路已断；区内 109 项测试与既有 P2 判定均未回归。

④未决存疑

- UNVERIFIED：R5-1 的「非 compose 路径仍由协调器杀进程」为代码推断，未实机跑一次跨目录 `/load` 观测新 Lead 接管。
