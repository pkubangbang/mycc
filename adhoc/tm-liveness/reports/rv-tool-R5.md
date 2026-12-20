# R5 复验 — Z3 src/tools · src/slashes · src/native

## ① VERDICT

APPROVE

## ② 问题清单

FIXED=1（R5-1），保持 FIXED=1（R2-2），P2 仍为 P2（2 条），新增 P2=1。

[FIXED] R5-1 src/slashes/load.ts:90 — 本地 `hasNameFlag(collectReloadLeadArgs(process.argv))` 在 `sendToParent`(:107) 与 `await new Promise(()=>{})`(:115) 之前，命中即打印并 `return`；非 compose 路径逐字未变（仍走 :106-120） — 证据：`node -e` 量偏移 → guardIndex 4088 < awaitIndex 5214；`pnpm test --run src/tests/slashes` → 6 files / 72 passed。

[FIXED 保持] R2-2 src/context/child/team.ts:127 — `new MailBox(name.toLowerCase())` 仍在 — 证据：`rg -n "new MailBox\(name.toLowerCase\(\)\)" src/context/child/team.ts` → :127。

[新 P2] src/tools/mail_to.ts:286 — lead 自身路径仍把原始 `name` 交给 parent `team.ts:870 new MailBox(name)`；lead 发 "Lead" 会写 `unread-Lead.jsonl` 而无人读。触发面极窄（lead 给自己发信） — 证据：:286 与 :870 连线无归一。

[P2 仍为 P2] src/tools/issue_close.ts:65 无终态守卫；src/tools/tm_create.ts:38 不校验保留名 — 证据：`git diff --stat` 两者为空。

## ③ 放行理由

本轮 P1 已闭合：守卫先于任何 IPC 与等待，非 compose 路径未改，child 侧 MailBox 归一仍在；余项均为窄触发面 P2。

## ④ 未决存疑

UNVERIFIED：Windows 上 psmux 是否以 `tmux` 名暴露（hand_over.ts:170）。
UNVERIFIED：/load 的 compose 分支无专门单测（tests 中无 loadCommand 引用），仅代码顺序证据。
