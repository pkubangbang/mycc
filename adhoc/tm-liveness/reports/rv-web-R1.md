## ①VERDICT
BLOCK 4

## ②问题清单
- [P0] src/serve/serve-ws-handler.ts:126 — 上传 `filename` 直入队无 basename — /ws 发 `1699_../../../pwned.txt` — 落盘前取 basename — `node` path.join→`C:\w\pwned.txt`
- [P1] src/serve/serve-web-stack.ts:329 — maxPayload 按原始字节，帧为 base64×4/3 — 38–50MB 文件过双层校验仍超帧，ws 1009 丢提交 — 改按 base64 计 — `node` 40MB→53.3MB
- [P2] src/web/src/components/MessageItem.vue:28 — pill 文案恒为“尚未完成”，却与 `requestConclusion` 共用 — 该 slug 收尾 — 按名分支 — `closingTailSlug('#requestConclusion')` 命中
- [P2] src/utils/token.ts:171 — 剩 1 词即返回，不补预算 — 1 词+长 CJK — 不足仍走字符级 — `truncateToTokens('aaaa '+'世界的'×50,200)`=`"aaaa"`(504→4)

## ③放行理由
不适用（BLOCK）。

## ④未决存疑
- 落盘文件名白名单：UNVERIFIED（sink 在 Z4）
- ws 1009 后能否补回：UNVERIFIED
- serve-queues.ts:62 `data` 非串抛 TypeError 中止整帧：node 已复现，仅恶意帧，UNVERIFIED
