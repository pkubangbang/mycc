# R1 — Z3 src/tools · src/slashes · src/native

## ① VERDICT

BLOCK 2

## ② 问题清单

[P1] src/tools/hand_over.ts:456 — Windows 回退启动器把 `--` 传给 `cmd /k`，cmd 直接报错，`tmux attach` 不执行、弹窗空壳 — 触发：Windows 且无 `wt` — 修法：该分支去掉 `--`，并修正 hand_over.test.ts:706 固化的断言 — 证据：`cmd /c start /b /wait cmd /c -- echo hi` → stderr `'--' is not recognized`。

[P1] src/tools/mail_to.ts:97 — `isTeammateToLead` 严格比对 `name === 'lead'`，而 :144 校验已大小写不敏感；child 发 `name="Lead"` 通过校验后 ChildTeam(child/team.ts:112) 转 `mail_forward`，父侧 forwardChildMail(parent/team.ts:515-536) 无此 teammate → 邮件弹回发送者，报告静默丢失且 eta 未登记 — 修法：入口统一 `toLowerCase()`。

[P2] src/tools/issue_close.ts:65 — 不校验当前状态，重复关闭覆盖终态（completed→abandoned）并追加第二条 "Status changed" — 修法：已终态则拒绝 — 证据：parent/issue.ts:95-117 无状态守卫。

[P2] src/tools/tm_create.ts:38 — 不校验保留名，`name="lead"` 可创建，与 lead 收件箱同名（mail.ts:63 `unread-${owner}.jsonl`） — 修法：拒绝 `lead` 与含 `/` 的名字 — 证据：rg 无 reserved/name 校验。

## ③ 放行理由

不适用（BLOCK）。

## ④ 未决存疑

UNVERIFIED：Windows 上 psmux 是否以 `tmux` 名暴露（hand_over.ts:170 前置），本机未验证。
UNVERIFIED：`Lead` 分支是否已在真实会话触发（无日志，纯代码路径推断）。
