# R2 — Z2

①VERDICT —— APPROVE

②问题清单（复验上轮各项）

FIXED [R1-2] src/config.ts:182-189 — 只接受非空字符串，重复 `--from` 得数组时返回 null，不再进 `path.join` — 证据：`minimist(["--from","a","--from","b"])`→`{"from":["a","b"]}`。

FIXED [R1-3] src/setup/display.ts:11,49-52 — 本地 parseEnvFile 删除并委托 config 版（剥 BOM/`export `），向导与运行时语义合一 — 证据：`rg -n "function parseEnvFile" src` 仅 config.ts:37。

FIXED [R1-9] src/index.ts:371-375 + slashes/load.ts:88-95 — `/load` 重启改走 `buildReloadArgs(leadArgs,…)` 后追加 `--from` — 证据：`pnpm test --run src/tests/slashes src/tests/session` 33 tests 全绿。

STILL-OPEN [P2] config.ts:646 — `getTokenThreshold()` 未动，`TOKEN_THRESHOLD=100k` 仍 NaN（`parseInt("abc")`→NaN，`5<=NaN`→false），project-doc.ts:169 超长告警恒不触发。

STILL-OPEN [P2] config.ts:616-631 — `--share --auto` 仍把 `--auto` 当 share id；flag/env 仍是并集而非注释所称覆盖。

STILL-OPEN [P2] help.ts:31 — 注释仍称 `mycc -V`，index.ts:91 只认 `--version`。

[NEW P2] index.ts:373 与 :451 — reloadLead 以 `hasNameFlag` 拒绝 compose peer，restart 却原样重放 `--name`，load.ts 只挡 `shouldDaemon()` — 「/load 跨目录」使新 sid 持同名重注册，旧 `${sid}-${cid}.json` 通道无人接管 — 修法：restart 复用 `hasNameFlag(leadArgs)` 前置拒绝。

③放行理由

三条 P1 均以同一证据链复核为 FIXED；区内 266 项测试（session 33＋config/hook/slashes 233）与 tsc 零回归，余下仅 P2 与一条新 P2。

④未决存疑

- UNVERIFIED：新 P2 的通道孤儿为静态推断，未实机跑 compose peer + 跨目录 `/load` 观测。
