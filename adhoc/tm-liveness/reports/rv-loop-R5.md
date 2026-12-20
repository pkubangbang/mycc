# rv-loop R5 — Z1 (src/loop/**, src/engine/**)

## ① VERDICT

APPROVE

## ② 问题清单

[R5-2 → FIXED] `rowSurvived` 改问 `countLiveByTopic(topic).live > 0`（collect.ts:558-566），store.ts:455-466 是严格只读遍历，`isRetainedPlaceholder`（:649-654）与 `blankAt`/`blankNotesByTopic` 写出的后缀一致（store.ts:388、482 同串）→ 无 mutate、无 tokenCount 偏移；`rg -n "evictNotesByTopic" src/loop/states/collect.ts` 仅剩 :184 的 sweep 自用处，探测路径已不写。`pnpm test --run src/tests/loop src/tests/state-machine` → 78 files / 909 passed；`tsc --noEmit` 仍仅 3 条既有 `magic-queries.ts` 错误。

[P2 仍开，均确认未动] R1-19：`collect.ts:506` 早于 `:515` 的 `resyncTodos()`；R2-6：`peer` 行无 retirement（`rg -n "blankNotesByTopic\('peer'" src` → exit 1）；`nextTodoNudge` 跨 turn 不累计：`collect.ts:597` 的 `due` 从 `state-machine.ts:286,322` 的初值 3 起算，单 turn 内首次发射在第 3 轮而非 5（`node -e` 复算 fires at 3,8）。

## ③ 放行理由

R5-2 把写探测换成 `countLiveByTopic` 纯读，store.ts:455-466 只遍历不写，占位符串与 `blankAt` 一致；我 R4 指认的洞删、tokenCount 偏移与多余发射三条通路均已消失，区内测试 78 files / 909 passed 全绿，engine 零改动。

## ④ 未决存疑

- `countLiveByTopic` 无单测（`rg -n "countLiveByTopic" src/tests` → exit 1）；其 `live` 判据依赖占位符「后缀匹配」，若将来 `blankAt` 改串会静默失配——UNVERIFIED（当前两处串一致，见 store.ts:388/482/652）。
- 上轮 3 条 UNVERIFIED 不变（stop-conclusion ESC/auto、stop-prevent-stop held 无上限、engine/chat-helpers.ts:429 `timeoutMs` 无调用方）。
