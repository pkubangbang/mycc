# R4 复验 — Z3 src/tools · src/slashes · src/native

## ① VERDICT

BLOCK 1

## ② 问题清单

FIXED=2，STILL-BROKEN=1，P2 仍为 P2（2 条）。

[FIXED] R2-3/R4-1 src/index.ts:335 — compose 守卫已是 `restart()` 第一条语句，`isRestarting = true` 在 :345、SIGTERM 在 :378，拒绝路径留下活着的旧 Lead — 证据：`rg -n "Restart refused|isRestarting = true|hasNameFlag" src/index.ts` → 335 / 345 / 469+479；kill 后那份重复守卫已无。

[FIXED] R2-2 src/context/child/team.ts:127 — `new MailBox(name.toLowerCase())` 仍在，`name="Lead"` 与 `unread-lead.jsonl` 同路径 — 证据：`pnpm test --run src/tests/tools src/tests/slashes` → 39 files / 726 passed（4 skipped）。

[STILL-BROKEN P1 新] src/slashes/load.ts:90-99 — 守卫拒绝后 `/load` 仍无条件 `await new Promise(() => {})`：sendToParent（parent-ipc.ts:39-51）只要 `process.send` 存在就返回 true，它看不到协调器在 index.ts:335 拒绝了重启；协调器不再 SIGTERM 这个 Lead，于是斜杠处理器永久挂起，`slash.ts:47` 的 `await` 永远不返回，用户只能杀进程 — 触发：compose 托管（`--name`）lead 跨目录执行 `/load` — 修法：发送前 `hasNameFlag(collectReloadLeadArgs(process.argv))` 直接打印拒绝并 return（与 reload.ts:95 同规则），或让协调器回一个 restart_rejected 应答 — 证据：`rg -n "hasNameFlag" src/slashes/load.ts` 无命中；R4-1 已让拒绝成为“不杀”路径，正是它让这个挂起可达。

[P2 仍为 P2] src/tools/issue_close.ts:65 无终态守卫；src/tools/tm_create.ts:38 不校验保留名 — 证据：`git diff --stat` 两者为空。

## ③ 放行理由

不适用（BLOCK）。

## ④ 未决存疑

UNVERIFIED：Windows 上 psmux 是否以 `tmux` 名暴露（hand_over.ts:170）。
UNVERIFIED：`/load` 挂在 compose 实例上是否有运行日志佐证（纯代码路径推断）。
