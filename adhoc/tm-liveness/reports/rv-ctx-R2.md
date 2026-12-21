# rv-ctx R2（Z4）

## ①VERDICT
BLOCK 1

## ②问题清单
- [P0] src/context/teammate-worker.ts:707 — `if (isErrorResult(output)) return;` 直接 return 出 `teammateLoop`（252–964 之间无内层函数包裹，for/try 均在函数体内）：剩余 toolCalls 拿不到 tool 结果（:662 已把整批登记为 pending，:788 的取消分支正是为此补发），且跳过 :959 `sendStatus('shutdown')`，进程靠 IPC 存活、状态永久停在 `working`，再进不了 idle/mail 轮询 — 触发：任一工具返回 `Error: …`（read.ts:162 `Error: File not found`、write.ts:118、bash.ts:158）— 修法：改为只门控闩锁 `if (!isErrorResult(output) && toolName === 'mail_to')` — 证据：rg -n "isErrorResult\(output\)\) return" 得 707；`finally` 仅 511（loop 内 LLM 段）。
- [P1] src/context/child/team.ts:122 — 判等改为小写后写入仍用原始 `name`（`new MailBox(name)`），`name="Lead"` 写入 `unread-Lead.jsonl`，lead 读 `unread-lead.jsonl`（mail.ts:63；parent-context.ts:55 用 `'lead'`）→ 报告静默丢失，:112-116 注释自称已修 — 证据：team.ts:117/122/126；mail_to.ts:276 原样透传 name。
- [P2] src/context/teammate-worker.ts:710 — `eta && eta > 0` 仍接受浮点，team.ts:126 要求 `Number.isInteger` → 浮点 eta 时本地闩锁、lead 无 eta_update — STILL-BROKEN。
- [P2] src/context/teammate-worker.ts:646 — open todo 的无工具轮仍只注入提醒、无上限不落终态 — STILL-BROKEN。

## ③放行理由
（BLOCK，不适用）

## ④未决存疑
- R1 的 P0（完成出口被 budgetSent 门控）→ FIXED（:628 现为完成出口，:645 才是预算提醒）。
- UNVERIFIED：R1-7 的僵死是否在真实会话先表现为 tm_await 超时（未跑现场复现）。
