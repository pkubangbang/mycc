# rv-loop R1 — Z1 (src/loop/**, src/engine/**)

## ① VERDICT

BLOCK 1

## ② 问题清单

[P1] src/loop/states/collect.ts:563-570 — todo/peer 每轮无条件 replaceTopic，注册表 `every:5`(74 行) 与 docs/loop/reminder-retention.md:41「每 N 轮发射」被绕过；计数归零那轮 563 与 567 再写一条同文本 note，随即被 `once` 扫成占位行，store 行数每轮 +1 — 有任何未完成/置顶 todo 或活跃 peer 的每个 COLLECT（auto/daemon 无界，每轮都触发） — 把 563-564 收进 566 分支，仅在归零或 `state` 变化时发射 — 证据：74 行 `todo:{…every:5…}`、563/567 两处同文本 emit；`rg -n "Update your todos" src/tests` 只命中手工 note()，发射节奏零测试（`pnpm test --run src/tests/loop/reminder-retention.test.ts` → 22 passed）

[P2] src/loop/states/collect.ts:505 vs 514 — `todoList` 在 `resyncTodos()` 之前快照，而 514 行正是本轮重钉被 /clear 抹掉的 filesync 置顶行的唯一时机；结果 547 行按空表走 retirement 并抹掉 todo 提示，新钉行要到下一轮才可见（506-513 注释却声称本轮即可见） — 共享被清空后的首个 COLLECT — 把 514 行提到 505 行之前 — 证据：505/514/547 行顺序 + 514 行注释

## ③ 放行理由

（BLOCK，不适用）

## ④ 未决存疑

- [UNVERIFIED] src/loop/states/stop-conclusion.ts:209-213 注释称 ESC 落在 checker fork 期间会「leave auto ON」，实际 stop.ts:248 仍进 AWAIT、由 awaitTeammates 的 esc 分支 exitAutoMode 兜底；未构造出 auto 真留开的序列，故未计为缺陷。
- [UNVERIFIED] src/loop/states/stop-prevent-stop.ts:376-380 零守卫 held 无上限（62 行注明 by-design），模型持续回 `partial` 是否可无限 COLLECT↔STOP 未验证。
- [UNVERIFIED] src/engine/chat-helpers.ts:429-435 `timeoutMs` 分支不 clearTimeout，且全仓无调用方传该参数（ollama.ts:461、deepseek.ts:302），疑死分支。
