# runtime-model-config — tests 区 第2轮 复验

## ① VERDICT

APPROVE

## ② 问题清单

三条 P1 复核结果（只读核验，未跑套件）：

- **P1-2（本区）已修，且修得对。** `src/tests/config/model-override-lifetime.test.ts:30-32` 新增 `vi.mock('../../loop/agent-io.js', …)`，`:39-45` 的 `runConfig()` 以 `args: ['/config', ...args]` 调用真实 `configCommand.handler`（`src/slashes/config.ts:160-189`），`:110-123` / `:125-135` 断言写入与 `--unset` 后两份 `.env` 字节不变。首轮「恒真」的根因是 `.env` 不存在、且写入路径根本没被执行；现在 `:55-56` 先把两个 `.env` 真写出来、再走真实 handler，断言可失败。7 个 `it` 与台账一致。
- P1-1 `MYCC.md:391`：`deepseek-flash` 全文件命中 0，且改后原文明确 "unset means vision is DISABLED, there is no default"。通过。
- P1-3 `src/setup/prompts.ts:147`：help 已改为 "Press Enter to accept the suggested deepseek-flash, or type \"none\"…"，与 `wizard.ts:81-89`「空输入取 `config.default`」一致。通过。

补充复核（非 BLOCK）：`src/tests/config/config-runtime.test.ts` 12 个用例覆盖两栏、别名写入、`hint none` 拒绝、`vision none`、`--unset`、多参报错、活动 provider 定位，与 `slashes/config.ts` 的分派完全对应；`vision-config.test.ts:81-106` 三处已按新语义改写（含跨 provider 隔离 `:99-106`），`config.ts:691` 的 `DEEPSEEK_VISION_MODEL` 已入 `known`。

## ③ 放行理由

本区唯一 P1（「不写盘」用例恒真）已被真实驱动替换并有可失败断言，另两条 P1 亦与源码一致。

## ④ 未决存疑

P2（挂起，不 BLOCK）：`src/tests/loop/console-capture.ts` 仍是零消费者死代码；各 chat-provider mock 里 25 处 `MODEL: 'test-model'` 仍是清理项。另 `slashes/config.ts:72` 只从 Static 栏剔除**当前** provider 的两个别名键，另一 provider 的两个键仍会出现在 Static 栏——与方案「剔除四个别名键」的字面不符，但语义上正确（它们确属 launch-time 且本会话不可写），仅备记录。
