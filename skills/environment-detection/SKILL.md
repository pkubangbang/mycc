---
name: environment-detection
description: >
  Understand the "shape" of the current working directory (cwd) by answering
  five questions: Is it a well-known system folder? Does it contain a git
  repo (with remote/branch)? If not git, what is it (project, collection of
  repos, staging, empty)? What executables are available (ripgrep, fd, jq,
  python, node, etc.)? What is the user's likely intention? Each step gives
  cross-platform bash and PowerShell commands and reports via brief() with a
  confidence level (0-10). Use when starting in a new directory, facing an
  unusual project layout, or unsure of user intent. Covers common pitfalls
  (assuming structure, ignoring system folders, missing tools) and the
  Windows Get-Content ANSI-vs-UTF-8 mojibake trap. For mycc projects, also
  detects tool/skill extension layers (project and user) and priority.
keywords: [environment, detection, directory, project, git, executables, tools, cwd, "working directory", layout, exploration, workspace, setup, context, system, discover, analyze, assess, "mycc", "tool layers", "skill layers", "built-in", "user-level", "project-level", "extension", "encoding", "UTF-8", "mojibake", "乱码", "PowerShell", "Windows", "Get-Content"]
---

# Environment Detection

This skill guides you through understanding the current working directory (cwd).

## Purpose

Use this skill when:
- Starting work in a new directory
- Encountering an unusual project layout
- Need to understand available tools
- Unsure about user intentions

## Detection Questions

Answer these questions using `bash` commands and `brief()` to report findings:

### 1. Is cwd a well-known system folder?

Check for common system locations:

```bash
# Compare cwd to known paths
pwd
echo $HOME
echo $USER
```

**Well-known folders:**
- User home: `/home/{user}` (Linux), `/Users/{user}` (macOS), `C:\Users\{user}` (Windows)
- System paths: `/usr`, `/bin`, `/etc`, `/var` (Linux/macOS), `C:\Windows`, `C:\Program Files` (Windows)
- Temp paths: `/tmp`, `/var/tmp` (Linux/macOS), `%TEMP%` (Windows)

**Use `brief()` to report:** Is this a system folder? Which one?

### 2. Does cwd contain a git repo?

```bash
# Check for git repo (Linux/macOS)
git rev-parse --is-inside-work-tree 2>/dev/null && echo "Git repo found" || echo "Not a git repo"

# On Windows PowerShell:
# git rev-parse --is-inside-work-tree 2>$null; if ($?) { "Git repo found" } else { "Not a git repo" }

# If git repo, get more info
git remote -v 2>/dev/null   # Use 2>$null on Windows PowerShell
git branch --show-current 2>/dev/null
```

**If git repo exists:**
- This is likely a **project directory**
- Note the remote URL (if any)
- Note the current branch

**Use `brief()` to report:** Git repo status and branch info.

### 3. If not a git repo, what is this directory?

```bash
# List directory contents (Linux/macOS)
ls -la

# On Windows PowerShell: Get-ChildItem -Force

# Check for project indicators (Linux/macOS)
ls -la package.json pyproject.toml Cargo.toml go.mod pom.xml requirements.txt 2>/dev/null

# On Windows PowerShell: Get-ChildItem package.json, pyproject.toml, ... -ErrorAction SilentlyContinue

# Check for collection of repos (Linux/macOS)
ls -d */ 2>/dev/null | head -20

# On Windows PowerShell: Get-ChildItem -Directory | Select-Object -First 20

# Count files and directories (Linux/macOS)
find . -maxdepth 1 -type f | wc -l
find . -maxdepth 1 -type d | wc -l

# On Windows PowerShell:
# (Get-ChildItem -File).Count
# (Get-ChildItem -Directory).Count
```

**Possible scenarios:**
- **Project (no git)**: Has project files but no `.git` folder
- **Collection of repos**: Multiple subdirectories, some with `.git`
- **Materials/staging**: Mixed files, no clear project structure
- **Empty folder**: Few or no files

**Use `brief()` to report:** Directory classification and reasoning.

### 4. What executables are available?

```bash
# Check for common development tools (Linux/macOS)
which ripgrep rg 2>/dev/null && echo "ripgrep available"
which fd fdfind 2>/dev/null && echo "fd available"
which fzf 2>/dev/null && echo "fzf available"
which jq yq 2>/dev/null && echo "JSON/YAML processors available"
which ffmpeg 2>/dev/null && echo "ffmpeg available"
which python python3 2>/dev/null && echo "Python available"
which node npm pnpm 2>/dev/null && echo "Node.js available"

# On Windows PowerShell, use Get-Command:
# Get-Command rg -ErrorAction SilentlyContinue
# Get-Command python -ErrorAction SilentlyContinue
# Get-Command node -ErrorAction SilentlyContinue
```

**Common tools to check:**
- Search: `ripgrep`/`rg`, `grep`
- File finding: `fd`, `find`
- JSON/YAML: `jq`, `yq`
- Media: `ffmpeg`
- Languages: `python`, `node`, `go`, `rustc`

**Use `brief()` to report:** List of available tools.

### 5. What is the user's likely intention?

Based on findings, infer user intent:

| Finding | Likely Intention |
|---------|------------------|
| Empty folder | Create new project |
| Git repo | Work on existing project |
| Collection of repos | Manage multiple projects |
| Project files, no git | Initialize git or work locally |
| System folder | Be cautious, ask user |

**Use `brief()` to report:** Inferred intention and confidence level.

## mycc Tool/Skill Layer Detection

When the project is a **mycc project** (detected by `.mycc/` directory or `mycc` in package.json), tools and skills can be extended at two user-facing layers:

### Tool Layers

| Layer | Path | Scope | Priority |
|-------|------|-------|----------|
| **Project** | `./.mycc/tools/` | Current project only | Higher (shadows user) |
| **User** | `~/.mycc-store/tools/` | All projects for current user | Lower (shadowed by project) |

**Loading order**: User → Project. Project-level tools override user-level tools with the same name.

### Skill Layers

| Layer | Path | Scope | Priority |
|-------|------|-------|----------|
| **Project** | `./.mycc/skills/` | Current project only | Higher (shadows user) |
| **User** | `~/.mycc-store/skills/` | All projects for current user | Lower (shadowed by project) |

**Loading order**: User → Project. Project-level skills override user-level skills with the same name.

### Development Workflow

To add a new tool or skill:
1. **Prototype** in `.mycc/tools/` or `.mycc/skills/` (hot-reloadable, project-level)
2. **Test** manually and iterate based on feedback
3. If you want it available across all projects, move to `~/.mycc-store/tools/` or `~/.mycc-store/skills/` (user-level)

### Detection Commands

```bash
# Check if mycc project
ls .mycc/ 2>/dev/null && echo "mycc project detected"

# List project-level tools
ls .mycc/tools/ 2>/dev/null

# List project-level skills
ls .mycc/skills/ 2>/dev/null

# Check user-level tools
ls ~/.mycc-store/tools/ 2>/dev/null

# Check user-level skills
ls ~/.mycc-store/skills/ 2>/dev/null
```

On Windows PowerShell:
```powershell
# Check if mycc project
Get-ChildItem .mycc -ErrorAction SilentlyContinue

# List project-level tools
Get-ChildItem .mycc/tools -ErrorAction SilentlyContinue

# List project-level skills
Get-ChildItem .mycc/skills -ErrorAction SilentlyContinue

# Check user-level tools
Get-ChildItem "$env:USERPROFILE/.mycc-store/tools" -ErrorAction SilentlyContinue

# Check user-level skills
Get-ChildItem "$env:USERPROFILE/.mycc-store/skills" -ErrorAction SilentlyContinue
```

### Common Pitfalls

**Pitfall: Confusing tool/skill layers**
- **Problem**: Adding a tool to `.mycc/tools/` but expecting it to be available in all projects
- **Solution**: Project tools are scoped to the current project. Use `~/.mycc-store/tools/` for cross-project tools.

## Process

```bash
# Linux/macOS
pwd
echo "Home: $HOME"

# On Windows PowerShell:
# pwd
# echo "Home: $HOME"  # or $env:USERPROFILE
```

Report via `brief()`: Is this a system folder?

### Step 2: Check Git Status

```bash
# Linux/macOS
git rev-parse --is-inside-work-tree 2>/dev/null

# On Windows PowerShell:
# git rev-parse --is-inside-work-tree 2>$null
```

Report via `brief()`: Git repo status.

### Step 3: Inspect Directory Contents

```bash
# Linux/macOS
ls -la
find . -maxdepth 1 -type f | wc -l
find . -maxdepth 1 -type d | wc -l

# On Windows PowerShell:
# Get-ChildItem -Force
# (Get-ChildItem -File).Count
# (Get-ChildItem -Directory).Count
```

Report via `brief()`: Directory classification.

### Step 4: Check Available Tools

```bash
# Linux/macOS
which rg jq yq ffmpeg python node

# On Windows PowerShell:
# Get-Command rg, jq, yq, ffmpeg, python, node -ErrorAction SilentlyContinue
```

Report via `brief()`: Available executables.

### Step 5: Infer User Intention

Based on all findings, use `brief()` to report:
- Directory type (project, collection, empty, system)
- Available tools
- Inferred user intention
- Confidence level (0-10)

## Example Usage

```
User: "Help me with this project"

Agent: (loads environment-detection skill)

Agent: [runs pwd]
Agent: [runs git rev-parse --is-inside-work-tree]
Agent: [runs ls -la]

Agent uses brief():
- message: "Directory '/home/user/my-app' is a git repo (branch: main).
            Node.js project detected (package.json).
            Tools: ripgrep, jq, node available.
            Likely intention: Work on existing Node.js project."
- confidence: 9
```

## Common Pitfalls

### Pitfall 1: Assuming Project Structure

**Problem:** Assume a directory is a project without checking.

**Solution:** Always verify with `ls -la` and check for project files.

### Pitfall 2: Ignoring System Folders

**Problem:** Making changes in system folders like `/etc` or `/usr`.

**Solution:** Detect system folders and ask user for confirmation before proceeding.

### Pitfall 3: Missing Available Tools

**Problem:** Using tools that aren't available on the system.

**Solution:** Check with `which` before using specialized tools like `ripgrep` or `yq`.

### Pitfall 4: Windows File Encoding (Mojibake)

**Problem:** On Windows PowerShell 5.1, `Get-Content` / `Set-Content` / `Out-File` / `Add-Content` default to the **system ANSI codepage** (GBK on Chinese systems), not UTF-8. Reading a UTF-8 source file with non-ASCII chars (Chinese comments, emoji, etc.) produces **mojibake**, and the byte-width mismatch makes line numbers unreliable. Writing without `-Encoding` can corrupt a UTF-8 file into ANSI. The console codepage fix (`chcp 65001`, which mycc auto-injects) only affects **stdout pipe encoding** — it does **not** change how `Get-Content` decodes files.

**Solution:** On Windows, **always pass `-Encoding UTF8`** when reading/writing source files:
```powershell
Get-Content src/api/mock.js -Encoding UTF8    # NOT: Get-Content src/api/mock.js
Set-Content file.txt "内容" -Encoding UTF8
```
Even better, **prefer the built-in `read_file` / `edit_file` / `write_file` tools** — they handle UTF-8 (including BOM) automatically, so you never hit this trap. If mojibake already occurred: don't trust line numbers, use `grep`/`Select-String` to locate by English anchors, and re-read the full target range with `-Encoding UTF8` in one shot (don't re-read the same failed slice piecemeal). See the PowerShell cheat sheet's "文件编码 (Encoding)" section for full details.

## Verification Checklist

- [ ] Identified if cwd is a system folder
- [ ] Checked git repo status
- [ ] Classified directory type (project, collection, empty)
- [ ] Listed available executables
- [ ] Inferred user intention
- [ ] Reported findings via `brief()` with confidence level
- [ ] On Windows: using `-Encoding UTF8` with Get-Content/Set-Content (or built-in read_file/edit_file) for non-ASCII source files

---

## Reference: Cheat Sheets

- [PowerShell Cheat Sheet](./powershell-cheatsheet.md) -- PowerShell 踩坑速查：ANSI/UTF-8 乱码、`2>&1 | Select-Object` 挂死常驻 CLI、反引号转义与引号选择、5.1 vs 7 版本差异、`-ErrorAction Stop`、快速定位
- [Bash Cheat Sheet](./bash-cheatsheet.md) -- Bash 语法速查，涵盖基础语法、grep、sed、jq、实用管道组合等
- [CMD Cheat Sheet](./cmd-cheatsheet.md) -- CMD (Command Prompt) 语法速查，涵盖变量、文件操作、重定向、控制流、批处理、网络命令、系统管理、FINDSTR 正则等