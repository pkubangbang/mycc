# rv-loop R4 — Z1 (src/loop/**, src/engine/**)

## ① VERDICT

BLOCK 1

## ② 问题清单

[R2-4 / R4-3 → FIXED] 游标移入 `MachineEnv.lastRenderedTodoState`（state-machine.ts:88,252），auto 跨周期不再恒判变化；两条红测试复绿：`pnpm test --run src/tests/state-machine` → 1 file / 17 passed（R3 时 1 failed / 2 failed）；`node .mycc/scratch/r4-collect-cadence.cjs` → R4 1 write。

[P1] src/loop/states/collect.ts:558-567 — 注释称 `evictNotesByTopic(topic,2)` 是「used as a READ … without touching them」，实为写操作：store.ts:426-441 对非 assistant/assistant 夹心的旧行执行 `messages[idx]=undefined` 洞删；调用点只取 `.evicted`、丢弃 `blanked`，且不 `recomputeTokenCount`（违反同文件 :582 自陈的「reclaimed text must show up in tokenCount」）→ tokenCount 偏高、提前触发 compact；同时 blanked 行保留 `meta.topic` 使候选累积，predicate 一旦 evict 就返回「未存活」，造成一次多余发射 — 同 topic 出现 3 个以上候选时 — 换纯读实现（新增 `countLiveByTopic`），或改用 `blankNotesByTopic` 并按 `blanked` 补 recompute — 证据：`node -e` 复刻 store.ts:417-443 + collect.ts:558-604，3 次正常变更后 steady state → 第 4 轮 `evicted:1`、`wrote=true`（共 4 写，契约 3）；`rg -n "recomputeTokenCount" src/loop/states/collect.ts` → 仅 :194、:582

[P2] src/loop/states/collect.ts:596 + src/loop/state-machine.ts:322 — `nextTodoNudge` 在 turn 边界重置为 3，`every:5` 只在单 turn 内成立，跨 turn 永不累计；长 turn 内仍按 3 而非 5 触发，换 turn 即归零

[P2 仍开] R1-19：`collect.ts:506` 早于 `:515` 的 `resyncTodos()`；R2-6：`peer` 行无 retirement（`rg -n "blankNotesByTopic\('peer'" src` → exit 1）。两条均未动。

## ③ 放行理由

（BLOCK，不适用）

## ④ 未决存疑

- `rowSurvived` 对空 store 返回 `true`（无候选 → `evicted===0`），与注释「blanked by retention, or never written」相反；未构造出真实丢行，标 UNVERIFIED。
- `src/engine/**` 本轮零改动；`pnpm test --run src/tests/loop src/tests/engine` 全绿。上轮 3 条 UNVERIFIED 不变。
