# rv-loop R3 — Z1 (src/loop/**, src/engine/**)

## ① VERDICT

BLOCK 2

## ② 问题清单

[R2-4 → STILL-BROKEN，P1] src/loop/states/collect.ts:549-578 + src/loop/state-machine.ts:278,315 — 哨兵改成 `'\n'` 只覆盖了「待办为空」这一态，而该态在修前也从不发射（:579-580 的 `if (todoList)`/`if (peerBlock)` 已把空态挡住）；真正的缺陷态是**跨周期不变的待办文本**（filesync 置顶行永不清空，见 parent-context.ts:249），每周期 TurnVars 重置后 `'\n' !== '- [x] …'` 恒真仍必发 — auto/daemon 有任一未完成或置顶待办 — 令哨兵等于「本轮真实渲染态」不可行，应改为按 turn 边界以外的方式记忆，或对 `state` 做跨 turn 的持久游标 — 证据：`node -e` 复刻 535/549-578 + 311 重置：空态 sentinel `''`/`'\n'` 均 0 writes，而置顶行 10 周期 → 10 行（every=5 应为 2）；台账 harness 只喂 `emptyState`，故「AFTER 0 writes」证明的是一个本来就不发射的态

[R2-4 引入的回归，P1] src/tests/state-machine/state-machine.test.ts:356,650 — 断言 `lastTodoState` 为 `''`，改动后实际为 `'\n'`，两条用例红 — 直接跑该套件即复现 — 同 R2-4 一起更新断言（或回退哨兵改法） — 证据：`pnpm test --run src/tests/state-machine` → `1 failed | 2 failed | 15 passed`，报错 `expected '\n' to be ''`；台账门禁 `src/tests/{loop,context,serve,slashes,session,tools,setup}` **不含 state-machine**，故「169 files passed」未能覆盖它

## ③ 放行理由

（BLOCK，不适用）

## ④ 未决存疑

- P2 确认仍在：R1-19（`collect.ts:505` 早于 `:514` 的 `resyncTodos()` 快照）、R2-6（`peer` 行无 retirement，`rg` 无命中）。两条均未动，仍为 P2。
- 上轮 3 条 UNVERIFIED 不变（stop-conclusion ESC/auto、stop-prevent-stop held 无上限、engine/chat-helpers.ts:429 `timeoutMs` 无调用方）。`src/engine/**` 本轮零改动。
- `src/tests/loop/esc-test-helpers.ts:33` 仍用 `lastTodoState: ''`，与生产哨兵不一致，使 R2-4 的门无测试可拦——未单独计为缺陷（UNVERIFIED 影响面）。`pnpm test --run src/tests/engine` → 12 files / 141 passed，engine 侧无回归；该目录同样不在台账门禁清单内。
