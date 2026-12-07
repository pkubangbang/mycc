# PowerShell 速查表 (Cheat Sheet)

只保留 **容易出错、且不查就回忆不起来** 的知识。基础语法（变量、数组、循环、函数、别名表）不在此列——直接 `Get-Help` / `Get-Member`。

---

## 1. 命令连接符（与 Bash 的差异）

PowerShell 5.1 **不支持** `&&` / `||`（PS7+ 才支持，语义同 Bash）。

| Bash | PowerShell 5.1 等价 |
|------|---------------------|
| `cmd1 && cmd2` | `cmd1 ; cmd2`（不检查成功）或 `if ($?) { cmd2 }` |
| `cmd1 \|\| cmd2` | `if (-not $?) { cmd2 }` |

> 注意 `;` 串接**两条常驻型 CLI 命令**本身就是错的——两个客户端会争同一 session（见第 3 节）。

---

## 2. ⚠️ 文件编码 — Windows 第一高频坑

`Get-Content` / `Set-Content` / `Out-File` / `Add-Content` 在 **5.1 默认用系统 ANSI 代码页**（中文系统 GBK），而源码几乎都是 UTF-8。后果：

- 读含中文/Emoji 的文件 → 乱码；
- 乱码字节宽度与原文不同 → **行号偏移不可信**；
- `Set-Content` 不带 `-Encoding` → 把 UTF-8 文件**改坏成 ANSI**。

| 操作 | ❌ 默认 ANSI | ✅ 正确 |
|------|--------------|---------|
| 读 | `Get-Content src/a.js` | `Get-Content src/a.js -Encoding UTF8` |
| 写 | `Set-Content f.txt "x"` | `Set-Content f.txt "x" -Encoding UTF8` |
| 追加 | `Add-Content f.txt "x"` | `Add-Content f.txt "x" -Encoding UTF8` |
| 管道落盘 | `... \| Out-File o.txt` | `... \| Out-File o.txt -Encoding UTF8` |

关键点：
- 控制台的 UTF-8 设置（`chcp 65001`、`[Console]::OutputEncoding`）**只影响 stdout 管道**，不影响 `Get-Content` 的文件解码。
- **读**：`-Encoding UTF8` 对带 BOM / 不带 BOM 都正确，无副作用。
- **写**：5.1 的 `-Encoding UTF8` **会写 BOM**。需要无 BOM：
  ```powershell
  [System.IO.File]::WriteAllText($p, $content, [System.Text.UTF8Encoding]::new($false))
  ```
  PS7+ 可直接用 `-Encoding utf8NoBOM`。
- **遇到乱码的恢复**：不要沿用已读出的行号。改用 `Select-String` 按英文锚点定位，或用 `edit_file` 的 `old_text` 精确匹配英文代码段；对目标区间用 `-Encoding UTF8` 一次性重读，不要分段试探。
- 代码文件优先用 `read_file` / `edit_file` / `write_file`（内置 UTF-8 处理），仅在需要行号切片或走 shell 管道时才手写 `Get-Content -Encoding UTF8`。

---

## 3. ⚠️ `2>&1 | Select-Object` 会挂死常驻型 CLI

`2>&1` + 管道接给**自己 spawn 常驻 daemon 的 CLI**（agent-browser、playwright、dev server 包装器、LSP 客户端等）时，PowerShell 会等**整个管道流关闭**才算命令结束；而这类 CLI 打印结果后仍持有 stdout/stderr 句柄（还要与 daemon 通信）→ 命令一直挂到 bash 工具超时被杀。SIGKILL 连带杀死 daemon/浏览器进程树，留下孤儿进程，**下一条命令也超时**——极易误判成工具坏了。

```powershell
# ❌ 挂死
agent-browser open about:blank 2>&1 | Select-Object -Last 5

# ✅ 裸命令，一次一条
agent-browser open about:blank
agent-browser get title
agent-browser close
```

规则：
1. 常驻型 CLI **一律裸调用**，不接 `2>&1`、不接任何管道；要截断用 CLI 自身参数（`--max-output`、`--json`）。
2. 一次 shell 调用只跑**一条**浏览器/daemon 命令。
3. 已超时过：先查 daemon pid 与孤儿进程，不要盲重试。
   ```powershell
   Get-ChildItem "$env:USERPROFILE\.agent-browser\*.pid" | ForEach-Object { "$($_.BaseName)=$((Get-Content $_.FullName -Raw).Trim())" }
   Get-Process chrome | Where-Object MainWindowTitle | ForEach-Object { "win=$($_.Id)" }
   ```
4. 一次性、自行退出的命令（`git status`、`node -v`）用 `2>&1 | Select-Object -Last N` 是安全的。区分点：**命令是否 spawn 常驻子进程**。

### 超时要点补充

| 陷阱 | 翻车写法 | 正解 |
|------|----------|------|
| 死循环条件永真 | `for($i=1;$i -ge 1;$i++){ }` | 循环必须有可达终止条件；延时用 `Start-Sleep` |
| `.Wait()` 无 deadline | `$ws.ConnectAsync(...).Wait()`（对端未启动即挂死） | `CancelAfter(ms)` 或 `Wait(TimeSpan)` |
| 单引号里 `\t` 吃路径 | `-notmatch 'node_modules\|\target\\'`（`'\target'` → TAB+arget） | 路径段写 `[\\/]target[\\/]` |
| GCI 递归后置过滤 | `Get-ChildItem -Recurse -Include *.test.ts \| Where-Object {...}` | `git ls-files '*.test.ts'` / `rg -g`；GCI 必须加 `-Depth` + `-Filter` |

通用：等待外部资源必带总限；>60s 的工作 → `bg_create`。

---

## 4. 转义与引号

转义符是**反引号 `` ` ``**（ASCII 96），不是 `\`（Bash）也不是 `^`（CMD）；且**只在双引号内被解释**。

```powershell
"Line1`nLine2"     # -> 两行
'Line1`nLine2'     # -> 字面 "Line1`nLine2"
```

| 引号 | 插值 `$var` | `` `n `` 转义 | 用途 |
|------|:---:|:---:|------|
| `'...'` | ❌ | ❌ 字面 | 字面字符串：路径、正则、JSON、含 `$` 的文本 |
| `"..."` | ✅ | ✅ | 需要插值/换行 |

高频摩擦：
```powershell
"Price is $5"      # ❌ $5 被当变量（空）      -> "Price is "
'Price is $5'      # ✅ 单引号字面
"He said "hi""     # ❌ 引号提前闭合
'He said "hi"'     # ✅ 外层单引号
'It''s'            # ✅ 单引号内用 '' 表示一个字面 '
```

版本差异（5.1 无）：

| 序列 | 5.1 | 7+ | 跨版本替代 |
|------|:---:|:---:|------|
| `` `e `` (ESC) | ❌ | ✅ | `[char]27` |
| `` `u{1F44D} `` (Unicode) | ❌ | ✅ | `[char]::ConvertFromUtf32(0x1F44D)` |

其他：
- 行延续：反引号在行**末**，后面**不能有空格**。优先用 `|`、`{`、`(` 等天然换行点。
- `--%`：其后全部按字面传给外部 exe（不再插值/解析），用于 `icacls`、`cmd.exe /c` 等。
- `--`：其后参数名不被解析，用于传以 `-` 开头的字面值。
- `~` 仅在路径**开头**展开为主目录。

### mycc 上下文

bash 工具在 Windows 上以 `powershell -EncodedCommand <Base64(UTF-16LE)>` 整体送命令，**不需要**为分号/引号嵌套额外转义；传给外部 exe 的参数仍照上述规则处理。能走 `read_file`/`edit_file`/`write_file` 时就不走 shell。

---

## 5. curl 别名遮蔽

PowerShell 5.1 的 `curl` 是 `Invoke-WebRequest` 别名，会遮住真正的 curl。用 `curl.exe`（PS7+ 无此问题）。

---

## 6. 错误处理

```powershell
Get-ChildItem -ErrorAction SilentlyContinue  # 静默忽略
Get-ChildItem -ErrorAction Stop              # 转异常，可被 catch
Get-ChildItem -ErrorAction Continue          # 默认：显示错误继续
```
`try/catch/finally` 只捕获 **terminating** 错误；非终止错误必须先 `-ErrorAction Stop`。

---

## 7. 快速定位（避免全仓扫描）

```powershell
git ls-files '*.test.ts'                  # 受控文件列表，比 GCI -Recurse 快且无 node_modules
rg -g '*.ts' -l 'pattern'                 # 优先用 rg
Get-ChildItem env:                        # 列环境变量
$env:PATH                                 # 读单个
```
