# rv-loop R2 — Z1 (src/loop/**, src/engine/**)

## ① VERDICT

BLOCK 1

## ② 问题清单

[R1-10 → STILL-BROKEN，P1] src/loop/states/collect.ts:535,543 + src/loop/state-machine.ts:311,315 — `state` 恒为 `${todoList}\n${peerBlock}`（空表也 `"\n"`），而 AWAIT 入口把 `lastTodoState` 重置回 `''`，故 auto/daemon 每周期首个 COLLECT 必判 `stateMoved=true` 并发射；`every:5` 仍被绕过、`once` 每轮把旧行扫成占位行 → 每周期 +1 行 — auto/daemon（我上一轮点名的路径，interactive 单轮内已修）— 令 sentinel 与组合空态同值（或分比较 todoList/peerBlock）并同步初值 — 证据：`node -e` 忠实复刻 535/543 与 311，5 个 auto 周期（todo 文本恒定）→ `emits=5`，every=5 契约应为 0；台账 harness `.mycc/scratch/r1-10-collect-cadence.cjs:38` 传 `stateUnchanged=true`，:15 的 `if (!stateUnchanged && stateMoved)` 直接短路待验证的门、`last` 从不回写，故「0 writes」是脚本构造的；`rg -n "stateMoved|lastTodoState" src/tests` 无 collect 侧断言

[R1-19 → STILL-BROKEN，P2 挂起] src/loop/states/collect.ts:505 vs 514 — `todoList` 仍早于 `resyncTodos()` 快照，/clear 后首轮按空表走 :556 retirement，重钉行下一轮才可见 — 与台账「挂起」一致

[新发现 P2，非本轮回归] src/loop/states/collect.ts:556,574,579 — retirement 只清 `todo`；`peerBlock` 变空（通道关闭）时无路径清理 `peer` 行，而 531-533 注释只论证了 todo 侧 — 关闭最后一个 peer 通道后 — peer 侧补 `blankNotesByTopic('peer', 0)` — 证据：`rg -n "blankNotesByTopic\('peer'|evictNotesByTopic\('peer'" src` → exit 1（全仓无命中）

## ③ 放行理由

（BLOCK，不适用）

## ④ 未决存疑

- 上轮 3 条 UNVERIFIED 不变：stop-conclusion.ts:213/237 的 ESC 与 auto 实际由 AWAIT 兜底；stop-prevent-stop.ts:376 held 无上限；engine/chat-helpers.ts:429 `timeoutMs` 无调用方传（复核 ollama.ts:461/473、deepseek.ts:302 仅 `maxRetries`+`signal`）。
- 回归门禁：`pnpm test --run src/tests/loop` → 77 files / 892 tests passed（无失败）；`pnpm exec tsc --noEmit -p tsconfig.json` → 仅 3 条既有 `magic-queries.ts` 错误。Z1 本轮仅 collect.ts 一个文件改动，engine/** 零改动。
