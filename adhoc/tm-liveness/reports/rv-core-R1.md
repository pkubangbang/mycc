# R1 — Z2 (root/hook/setup/session)

①VERDICT —— BLOCK 3

②问题清单

[P1] src/config.ts:183 — `--from` 重复时 minimist 得数组，原样传 `loadSessionById`，`path.join(dir,[...])` 抛 ERR_INVALID_ARG_TYPE，启动即崩 — 触发 `mycc --from a --from b` — 修法 `getSessionArg()` 非 string 返回 null — 证据 `minimist(["--from","a","--from","b"],{string:["from"]})`→`{"from":["a","b"]}`

[P1] src/setup/display.ts:43-60 — setup 版 parseEnvFile 不剥 `export ` 与 BOM，config.ts:44-50 剥；向导把已有键当未设置，回车按默认覆盖，配置静默丢失 — 触发 按 config.ts 提示写 `export EDITOR=code` 后 `--setup` — 修法 复用 config.parseEnvFile — 证据 两处实现对比

[P1] src/index.ts:365 — `/load` 换目录时 `startLead(['--from',id])` 丢弃原始 argv（--auto/--allow-auto-commit/--serve/--editor），同文件 :509 reloadLead 却重放 — 触发 `mycc --auto …` 内 `/load` 其它目录会话 — 后果 无头实例变交互卡死、授权静默失效 — 修法 复用 buildReloadArgs

[P2] src/config.ts:646 — `getTokenThreshold()` 无校验，`TOKEN_THRESHOLD=100k` 得 NaN，`project-doc.ts:136 Math.floor(NaN)`→NaN，`length>NaN` 恒 false（超长告警失效），restoration.ts:330 分批失效 — 修法 仿 getMaxUploadMb 回退默认

[P2] src/config.ts:616-631 — `--share` 手扫 argv，后随任意 token 当 id（`--share --auto`→id `--auto`，正则接受）；注释称 flag 覆盖 env，实际 `[...fromFlags,...fromEnv]` 并集 — 修法 用 args.share 并按注释实现覆盖

[P2] src/help.ts:31 — 注释称支持 `mycc -V`，index.ts:91 只匹配 `--version`，`-V` 被忽略后直接启动 agent — 修法 删注释或补拦截

③放行理由

不适用（BLOCK）。

④未决存疑

- UNVERIFIED：cleanupEmptySessions（session/index.ts:648-685）逐条 unlinkSync+rmdirSync，会话目录若含子目录抛 EISDIR；未找到现存创建嵌套目录的调用。
