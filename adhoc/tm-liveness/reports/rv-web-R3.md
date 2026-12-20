## ①VERDICT
BLOCK 1

## ②问题清单
- R2-1 [P1] serve-web-stack.ts:346 — **FIXED**（单文件口径） — cap=`ceil(50MB/3)*4+1MB`=67.67MB；ws 实测 66.67MB base64 帧被接收，无 1009
- [P1] serve-web-stack.ts:346 + ChatInput.vue:313 — **STILL-BROKEN**（与上条同源，口径仍按单文件） — cap 只算单文件，一帧可带多文件且无数量/总量上限 — 两条合法 30MB 文件（各自过 useAttachmentQueue:130、serve-queues:64）→ 帧 80.00MB>67.67MB → 1009，同帧文本一并丢 — 按帧内总量计 cap 或限每帧文件数 — ws 实测 `frame MB 80.00 cap MB 67.67` → `Max payload size exceeded` / `client close 1009`
- R1-16 [P2] MessageItem.vue:28 — 仍 P2（`git diff --stat src/web` 空）
- R1-17 [P2] token.ts:177 — 仍 P2（`git diff --stat src/utils` 空）
- [P2] serve-ws-handler.ts:33 — 仍无单测（`rg safeUploadFilename src/tests` 退出码 1）

## ③放行理由
不适用（BLOCK 1）。

## ④未决存疑
- peer-wire.ts:90 的 4MB 上限对 mail 正文是否够用：UNVERIFIED
- serve-queues.ts:62 非字符串 `data` 抛 TypeError：仅恶意帧，UNVERIFIED

（Z5 门禁：`pnpm test --run src/tests/{serve,utils,web}` 79 文件 / 1378 通过）
