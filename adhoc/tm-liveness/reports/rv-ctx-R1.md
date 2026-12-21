# rv-ctx R1（Z4）

## ①VERDICT
BLOCK 2

## ②问题清单
- [P0] src/context/teammate-worker.ts:628 — `if (!budgetSent){note(REMINDER…);continue;}` 在完成出口 :633 之前，未报预算者永不到 `mailTo('lead','Teammate phase completed')`+`enterIdleState`；空回合守卫只认无正文（:592），有正文的纯文本轮不计数 — 触发：任务书禁 mail_to，或只发 eta=0（:703 仅 eta>0 闩锁）— 修法：完成出口上移，并加 MAX_NO_TOOL_STREAK 兜底 — 证据：rg budgetSent/enterIdleState 得 592/628/633/646/957；MAX_NO_TOOL_STREAK 零命中。文档断言与代码一致。
- [P1] src/context/teammate-worker.ts:701 — 只看 toolName 即置 budgetSent，不看 :666 的 output；mail_to.ts:266 对 eta>86400/非整数早退，不发 mailTo/eta_update — 被拒的 mail 令本地误判预算已报，心跳(:723)与提醒同时失效 — 修法：output 非 Error 才闩锁 — 证据：worker:666/701-707 与 mail_to.ts:235-279。
- [P1] src/context/child/team.ts:121 — 仅整数 eta 才发 eta_update，worker:702 只判 >0，浮点 eta 时 lead 无 deadline — 修法：共用校验 — 证据：两处条件不一致。
- [P2] src/context/teammate-worker.ts:646 — 有 open todo 的无工具轮仅注入提醒，无上限、不落终态（INV-2）；pinned 的 done 行不被清理（shared/todo.ts:185）可长期占位 — 证据：:645-650 无计数器。

## ③放行理由
（BLOCK，不适用）

## ④未决存疑
- UNVERIFIED：P0 是否在真实会话必然复现（未跑现场转录，仅静态推演）。
- manager.ts:93 改写后的不变式成立：clear 三处（slashes/clear.ts:37、slashes/todos.ts:51、agent-repl.ts:363）不解绑引擎，COLLECT:514 resyncTodos 经 pinShareTodo 重建，已核验无缺陷。
