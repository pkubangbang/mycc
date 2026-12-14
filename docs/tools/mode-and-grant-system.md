# Plan: Mode and Grant System for Child Processes

> **状态：已实施。** 模式系统和授权系统均已落地。保留为历史记录。
> **关键偏差：**
> - 授权评估器位于 `src/context/grant/grant-evaluator.ts`（非计划中的 `src/context/parent/grant.ts`），整个授权系统在 `src/context/grant/` 目录下（含 `bash-judge.ts`、`dangerous-commands.ts`、`intent-parser.ts`、`types.ts`、`index.ts`）。
> - Bash 授权使用 `judgeBash` 5 步判定流程（`bash-judge.ts`），非计划中的简单危险命令列表。支持 Intent Lang 解析、`dangerous=i_know`/`batch=i_know` 参数、`ask_user` 交互确认。
> - 计划模式（plan mode）不是一刀切拒绝：支持 `getAllowedFile()`（`plan_on` 指定的文件）和 plan-mode-writable 目录（如 `.mycc/longtext`、`.mycc/imgcache`）。
> - 子进程在 normal 模式下可写入项目目录内的任意路径；项目目录之外的路径被拒绝。
> - `GrantRequest` 类型包含 `intent` 字段（bash 必需），见 `src/context/grant/types.ts`。
> - `requestGrant` 的 `args` 参数包含 `intent` 字段，见 `ChildCore.requestGrant` 和 `ParentContext.initializeIpcHandlers` 的 `grant_request` handler。

## Executive Summary

Implement a **mode system** (`plan` / `normal`) combined with a **grant-based permission system** for child processes. In `plan` mode, all code changes are prohibited. In `normal` mode, children must request grants for sensitive operations outside the project directory.

---

## Part 1: Mode System

### Design Principle: Reading vs Writing the Mode

`CoreModule` (src/types.ts) exposes `getMode(): 'plan' | 'normal'` so any consumer holding only the interface — the hook evaluator's `seq.isPlanMode()` among them — can read the mode. **Writing** the mode is `Core`-only: `setMode(mode, allowedFile?)` and `getAllowedFile()` live on the parent `Core` class and are deliberately absent from `CoreModule`. Grant requests go through `requestGrant` on the interface, so modifying tools call it before performing code changes.

### CoreModule Interface

```typescript
// src/types.ts
export interface CoreModule {
  // ... existing methods ...

  /** Current agent mode ('plan' or 'normal'). Used by hooks to skip work during planning. */
  getMode(): 'plan' | 'normal';

  /**
   * Request grant from parent (child process only)
   * Parent's Core returns { approved: true } immediately (trusted)
   */
  requestGrant(
    tool: 'write_file' | 'edit_file' | 'bash' | 'wiki_put' | 'wiki_prepare',
    args: {
      path?: string;
      command?: string;
      intent?: string;
    }
  ): Promise<{ approved: boolean; reason?: string }>;
}
```

### Core Implementation (Parent)

```typescript
// src/context/parent/core.ts
export class Core implements CoreModule {
  private modeState: 'plan' | 'normal' = 'normal';
  private allowedFile?: string;

  // In CoreModule interface - readable by hooks and any interface-only consumer
  getMode(): 'plan' | 'normal' {
    return this.modeState;
  }

  // Implementation-only (NOT in CoreModule interface) - the parent owns the mode
  getAllowedFile(): string | undefined {
    return this.allowedFile;
  }

  // Implementation-only (NOT in CoreModule interface)
  setMode(mode: 'plan' | 'normal', allowedFile?: string): void {
    this.modeState = mode;
    this.allowedFile = allowedFile;
    this.onModeChange?.(mode, allowedFile); // WebUI mode broadcast
  }

  async requestGrant(
    tool: 'write_file' | 'edit_file' | 'bash' | 'wiki_put' | 'wiki_prepare',
    args: { path?: string; command?: string; intent?: string }
  ): Promise<{ approved: boolean; reason?: string }> {
    // The lead's verdict comes from the same evaluator the IPC path uses, so
    // parent and child get identical decisions. Every refusal is recorded at
    // this chokepoint (recordDenial) for the hint round's permission-block
    // section — a block must not be invisible to the agent it stopped.
    const verdict = await this.evaluateGrantForLead(tool, args);
    if (!verdict.approved) this.recordDenial(tool, args, verdict.reason);
    return verdict;
  }
}
```

### ChildCore Implementation

```typescript
// src/context/child/core.ts
export class ChildCore implements CoreModule {
  /**
   * No mode state stored here.
   * Child has zero knowledge of mode - always sends IPC to parent.
   */

  // In CoreModule interface - sends IPC to parent for evaluation
  async requestGrant(
    tool: 'write_file' | 'edit_file' | 'bash' | 'wiki_put' | 'wiki_prepare',
    args: { path?: string; command?: string; intent?: string }
  ): Promise<{ approved: boolean; reason?: string }> {
    // Always ask parent via IPC - parent knows the mode
    const response = await ipc.sendRequest<{ approved: boolean; reason?: string }>(
      'grant_request',
      { tool, ...args },
      5000
    );
    return response;
  }
}
```

### Child Process Mode Knowledge

Child processes **have zero knowledge of mode**:
- No mode state stored in ChildCore
- `requestGrant()` always sends IPC to parent
- Parent evaluates the request against its mode and project-directory containment
- Child just tries things and gets blocked by parent - pure "blunt" mindset

### `/mode` Slash Command

A slash command for manual mode control in the parent process:

**Usage:**
- `/mode` → "Currently in PLAN mode." or "Currently in NORMAL mode."
- `/mode plan` → "Mode changed to PLAN."
- `/mode normal` → "Mode changed to NORMAL."

### key insight: child process does not have mode or hook

There is no need to "create a read-only" child. Child processes are free to explore and request changes, only prohibited when the mode requires it. This keeps the teammate workflow simple.

## Part 2: Grant System

### Grant Flow

Note: It's the child process's responsibility to handle the permission. 
- write/edit/bash command MUST request grant;
- other tool MAY NEED grant but not required.

```
Child Process                          Main Process
     │                                      │
     │  1. Tool called (write/edit/bash)    │
     │                                      │
     │  2. requestGrant() sends IPC          │
     │─────────────────────────────────────▶│
     │                                      │
     │     3. Check mode: plan → reject      │
     │                                      │
     │     4. Check project containment:     │
     │        - Inside project → Auto-grant │
     │        - Outside project → Reject    │
     │                                      │
     │  5. grant_response(approved, reason) │
     │◀─────────────────────────────────────│
     │                                      │
     │  6. Execute or reject                │
```

### Grant Request (IPC)

Use union type for type safety.

```typescript
// Child → Main
type GrantRequest =
  | {
      type: 'grant_request';
      reqId: number;
      tool: 'write_file' | 'edit_file';
      path: string;
      contentLength?: number;
    }
  | {
      type: 'grant_request';
      reqId: number;
      tool: 'bash';
      command: string;
      intent?: string;
      isDestructive?: boolean;
    };

// Main → Child
interface GrantResponse {
  type: 'grant_result';
  reqId: number;
  approved: boolean;
  reason?: string;      // If rejected
}
```

### Grant Evaluator (Main Process)

授权评估器位于 `src/context/grant/grant-evaluator.ts`，导出 `evaluateGrant` 函数。实际实现比计划更复杂：

```typescript
// src/context/grant/grant-evaluator.ts
export async function evaluateGrant(
  sender: string,
  request: GrantRequest,
  core: Core
): Promise<{ approved: boolean; reason?: string }> {
  const mode = core.getMode();
  const isChildProcess = sender !== 'lead';

  // 1. Bash 工具：使用 judgeBash 5 步判定流程（非简单危险命令列表）
  if (request.tool === 'bash') {
    const result = await judgeBash(
      request.command,
      request.intent || '',
      mode,
      isChildProcess,
      (query, asker, options) => core.question(query, asker, options).then(r => r.answer),
      core.escAware.bind(core)
    );
    return { approved: result.decision === 'allow', reason: result.reason };
  }

  // 2. 文件操作（write_file, edit_file）
  if (mode === 'plan') {
    // 计划模式不是一刀切拒绝：
    // a) 检查 getAllowedFile()（plan_on 指定的文件）
    // b) 检查 plan-mode-writable 目录（.mycc/longtext, .mycc/imgcache 等）
    // c) 其余拒绝
    ...
  }

  // 3. Normal 模式文件操作：检查项目目录包含关系（子进程）
  if (isChildProcess) {
    const resolved = path.resolve(core.getWorkDir(), request.path);
    if (isPathContained(resolved, core.getWorkDir())) {
      return { approved: true };
    }
    // 项目目录之外 → 拒绝
  }

  // 4. Normal 模式 lead（父进程）：允许
  return { approved: true };
}
```

## Tool Handler Pattern

Modifying tools (write/edit/bash) must call `requestGrant()` before performing changes:

```typescript
// Example: write.ts
handler: async (ctx: AgentContext, args: Record<string, unknown>): Promise<string> => {
  const filePath = args.path as string;

  // Request grant - works for both parent and child
  const granted = await ctx.core.requestGrant('write_file', { path: filePath });
  if (!granted.approved) {
    return `Error: ${granted.reason}`;
  }

  // Execute the operation
  // ... existing logic ...
};
```

**Note:** No type coercion needed - `requestGrant()` is in `CoreModule` interface. Parent checks mode internally, child sends IPC to parent.

