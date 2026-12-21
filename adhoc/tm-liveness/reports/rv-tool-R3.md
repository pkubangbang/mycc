# R3 复验 — Z3 src/tools · src/slashes · src/native

## ① VERDICT

BLOCK 1

## ② 问题清单

FIXED=1，STILL-BROKEN=1，P2 仍为 P2（2 条）。

[FIXED] R2-2 src/context/child/team.ts:122 — `new MailBox(name.toLowerCase())`，lead 分支 owner 归一为 `lead`，`name="Lead"` 与 `unread-lead.jsonl` 对齐；eta 分支同样归一 — 证据：`pnpm test --run src/tests/tools src/tests/slashes` → 39 files / 726 passed（4 skipped）。

[STILL-BROKEN] R2-3 src/slashes/load.ts:90 → src/index.ts:364-378 — compose 守卫放错位置：`restart()` 在 :327 置 `isRestarting=true`、:360 已 SIGTERM 旧 Lead，:370 才判 `hasNameFlag` 并 `return`；而 :299 的 exit 处理器因 `isRestarting` 为真跳过，:417 的重置在成功路径之后 —— 结果是旧 Lead 已死、无新 Lead、协调器不退出 — 触发：compose 托管（`--name`）的 lead 跨目录 `/load` — 影响：会话被静默杀掉且协调器悬挂，比原来的“通道孤儿”更糟 — 修法：把守卫前移到 :326 函数首行（`reloadLead` 的注释正是“before isRestarting and before the old Lead is SIGTERM'd”） — 证据：`rg -n isRestarting src/index.ts` → 327/417；:299 `if (child === lead && !isRestarting)`。

[P2 仍为 P2] src/tools/issue_close.ts:65 无终态守卫；src/tools/tm_create.ts:38 不校验保留名 — 证据：`git diff --stat` 两者为空。

## ③ 放行理由

不适用（BLOCK）。

## ④ 未决存疑

UNVERIFIED：Windows 上 psmux 是否以 `tmux` 名暴露（hand_over.ts:170 前置）。
UNVERIFIED：守卫误置只在 compose 托管实例可触发，无运行日志佐证（纯代码路径）。
