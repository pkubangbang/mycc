# R2 复验 — Z3 src/tools · src/slashes · src/native

## ① VERDICT

BLOCK 2

## ② 问题清单

FIXED=1，STILL-BROKEN=3，新增 P1=1。

[FIXED] R1-P1 src/tools/hand_over.ts:456 — cmd 分支已按 launcher 判断不追加 `--` — 证据：hand_over.test.ts:706 断言 `cmd,/c,start,cmd,/k,tmux,…`；`cmd /c start /b /wait cmd /c echo ok` → exit 0；tools 三文件 59 tests passed。

[STILL-BROKEN] R1-P1 src/context/child/team.ts:122 — 仅改了路由判断，`new MailBox(name)` 仍用原始串：`name="Lead"` 写 `unread-Lead.jsonl`，lead 读 `unread-lead.jsonl`（mail.ts:63 原样拼 owner）；mail_to.ts:276 也未归一 — 触发：大小写敏感文件系统（Linux/区分大小写 macOS 卷），NTFS 掩盖 — 修法：建 MailBox 前归一为 `lead` — 证据：`node -e path.join` → 两路径不同。

[STILL-BROKEN] R1-P2 src/tools/issue_close.ts:65 — 无终态守卫，重复关闭覆盖终态并追加第二条 "Status changed" — 证据：`git diff --stat src/tools/issue_close.ts` 空；parent/issue.ts:95-117。

[STILL-BROKEN] R1-P2 src/tools/tm_create.ts:38 — 不校验保留名，`name="lead"` 仍可与 lead 收件箱同名 — 证据：同上 diff 空；mail.ts:63。

[新 P1] src/slashes/load.ts:90 — R1-9 开始重放 leadArgs，却缺 /reload 已有的 compose 守卫（reload.ts:95、index.ts:451），restart()（index.ts:326）也无；`--name` 在 STRING_FLAGS（arg-canonical.ts:82）会被重放 — 触发：compose 托管 lead 跨目录 /load → 重启后通道成孤儿、name↔sid 失配 — 修法：发送前 `hasNameFlag(...)` 拒绝 — 证据：`rg -n hasNameFlag src/slashes/load.ts` 无命中。

## ③ 放行理由

不适用（BLOCK）。

## ④ 未决存疑

UNVERIFIED：Windows 上 psmux 是否以 `tmux` 名暴露（hand_over.ts:170）。
UNVERIFIED：`Lead` 路径是否真的触发过（无日志，纯代码推断）。
