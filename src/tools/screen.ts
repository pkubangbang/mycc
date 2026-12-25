/**
 * screen.ts - Screen reader tool: captures a screenshot and uses a vision model
 * to read/describe the content on screen.
 *
 * Detects the OS, display server (Wayland/X11), and available screenshot tools
 * to select the best capture method. Falls back through alternatives, and
 * produces detailed diagnostics on failure so the LLM can guide the user
 * toward manual alternatives.
 *
 * Supported environments:
 *   - Windows: PowerShell with .NET (System.Drawing)
 *   - Linux + Wayland/GNOME: gnome-screenshot
 *   - Linux + Wayland/wlroots (Sway, Hyprland): grim
 *   - Linux + X11: scrot, import (ImageMagick), gnome-screenshot
 *   - macOS: screencapture (built-in)
 *
 * Scope: ['main', 'child'] - Available to lead and teammate agents
 */

import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { ToolDefinition, AgentContext } from '../types.js';
import { renderVisionResult } from '../utils/vision-schema.js';
import { isCancellation } from '../loop/cancellation.js';
import { formatVisionFrameNote } from '../utils/vision-frame.js';
import {
  computePairDiff,
  DIFF_IDENTICAL_MIN_RATIO,
  getScreenBaseline,
  setScreenBaseline,
  type ScreenBaseline
} from '../utils/screen-diff.js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Default prompt for screen reading */
const DEFAULT_PROMPT =
  'You are a screen reader. Carefully examine this screenshot and describe all visible content in detail. Include: text content, UI elements, window titles, buttons, menus, icons, any open applications, and the overall layout. Be thorough and precise.';

// ---------------------------------------------------------------------------
// Environment detection
// ---------------------------------------------------------------------------

interface DetectedEnv {
  platform: string; // 'linux' | 'darwin' | 'win32' | 'unknown'
  displayServer: string; // 'wayland' | 'x11' | 'unknown'
  desktop: string; // 'gnome' | 'kde' | 'sway' | 'hyprland' | 'unknown'
  availableTools: string[]; // screenshot commands found on $PATH
}

/**
 * Detect the runtime environment: OS, display server, desktop compositor,
 * and which screenshot tools are installed.
 *
 * Memoized at the module level: the environment (OS, display server,
 * desktop compositor, and which screenshot binaries are on $PATH) is
 * stable for the lifetime of the process, and re-running `which`/`where`
 * (up to 7 child processes, each with a 3s timeout) on every `screen`
 * call is pure waste. The expensive probe (the `which`/`where` execSync
 * calls) runs only on the first call; subsequent calls return the cached
 * result. The cache lives at module level because the probe is the only
 * time-consuming part.
 *
 * The caller controls re-probing via the `probe` arg. When `probe` is
 * false (default), the cached result is reused if present — this is the
 * normal path and avoids repeated child-process spawns. When `probe` is
 * true, the cache is bypassed and the environment is re-detected (e.g.
 * after a screenshot tool was installed mid-session), refreshing the
 * cache with the new result.
 */
let cachedEnv: DetectedEnv | null = null;

/**
 * Clear the cached environment. Exported for tests so each case can start
 * from a cold cache; not part of the tool's public contract (the `probe`
 * arg is the production re-detect path — it re-runs detection AND refreshes
 * the cache, whereas this just drops it).
 */
export function resetEnvCacheForTests(): void {
  cachedEnv = null;
}

function detectEnvironment(probe = false): DetectedEnv {
  if (cachedEnv && !probe) {
    return cachedEnv;
  }
  const platform = os.platform();
  const isWin = platform === 'win32';

  // --- Display server ---
  let displayServer = 'unknown';
  const sessionType = process.env.XDG_SESSION_TYPE?.toLowerCase();
  if (sessionType === 'wayland' || process.env.WAYLAND_DISPLAY) {
    displayServer = 'wayland';
  } else if (sessionType === 'x11' || process.env.DISPLAY) {
    displayServer = 'x11';
  } else if (isWin) {
    displayServer = 'windows';
  }

  // --- Desktop / compositor ---
  let desktop = 'unknown';
  const desktopSession = (process.env.XDG_CURRENT_DESKTOP ?? '').toLowerCase();
  const sessionDesktop = (process.env.XDG_SESSION_DESKTOP ?? '').toLowerCase();
  if (desktopSession.includes('gnome') || sessionDesktop.includes('gnome')) {
    desktop = 'gnome';
  } else if (desktopSession.includes('kde') || sessionDesktop.includes('kde') || sessionDesktop.includes('plasma')) {
    desktop = 'kde';
  } else if (desktopSession.includes('sway') || sessionDesktop.includes('sway')) {
    desktop = 'sway';
  } else if (desktopSession.includes('hyprland') || sessionDesktop.includes('hyprland')) {
    desktop = 'hyprland';
  }

  // --- Available screenshot tools ---
  const candidates = isWin
    ? ['powershell'] // Windows uses PowerShell with .NET
    : [
        'gnome-screenshot', // GNOME / Wayland or X11
        'grim', // wlroots compositors (Sway, Hyprland)
        'spectacle', // KDE
        'scrot', // X11 lightweight
        'import', // ImageMagick (X11)
        'screencapture' // macOS built-in
      ];

  const availableTools: string[] = [];
  for (const cmd of candidates) {
    try {
      const checkCmd = isWin ? `where ${cmd}` : `which ${cmd}`;
      execSync(checkCmd, {
        encoding: 'utf-8',
        timeout: 3000,
        ...(isWin ? { shell: 'cmd.exe' } : {})
      });
      availableTools.push(cmd);
    } catch {
      // not found
    }
  }

  cachedEnv = { platform, displayServer, desktop, availableTools };
  return cachedEnv;
}

// ---------------------------------------------------------------------------
// Screenshot capture
// ---------------------------------------------------------------------------

interface CaptureResult {
  ok: true;
  path: string;
  method: string;
}

interface CaptureError {
  ok: false;
  error: string;
  diagnostics: string;
}

/**
 * On Windows, enumerate monitors via .NET and return a human-readable list
 * with 1-based indices and bounds. Used to (a) validate the requested
 * monitor index before capture and (b) produce an actionable error when
 * the index is out of range. Returns null if enumeration fails.
 */
function listWindowsMonitors(): string[] | null {
  const psScript =
    "$ProgressPreference='SilentlyContinue'; Add-Type -AssemblyName System.Windows.Forms; $s=[System.Windows.Forms.Screen]::AllScreens; $i=1; foreach($m in $s){ $b=$m.Bounds; Write-Output ('monitor[' + $i + '] primary=' + $m.Primary + ' bounds=' + $b.X + ',' + $b.Y + ',' + $b.Width + ',' + $b.Height); $i++ }";
  try {
    const out = execSync(`powershell -NoProfile -Command "${psScript}"`, {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: 'pipe',
      shell: 'cmd.exe'
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  } catch {
    return null;
  }
}

/**
 * Attempt to capture a screenshot, trying the best tool for the detected
 * environment first, then falling back through alternatives.
 *
 * @param monitorIndex 0-based array index into the OS monitor list
 *   (0 = primary). The handler converts the 1-based `desktop` input to
 *   this 0-based index. Out-of-range values are handled per-platform;
 *   on Windows an out-of-range index returns an error listing monitors.
 */
function captureScreenshot(env: DetectedEnv, screenshotPath: string, monitorIndex = 0): CaptureResult | CaptureError {
  // Build an ordered list of (command, description) to try
  const attempts: Array<{ cmd: string; desc: string }> = [];

  // --- Windows ---
  if (env.platform === 'win32') {
    const winPath = screenshotPath.replace(/\//g, '\\');
    // Use AllScreens indexing so a specific monitor can be captured on
    // multi-monitor setups. The source point must be the monitor's Bounds
    // origin (NOT Point.Empty), because a non-primary monitor's origin is
    // offset (e.g. 1920,0) in the virtual desktop coordinate space.
    //
    // Primary capture: raw BitBlt with CAPTUREBLT from the desktop window
    // DC. Graphics.CopyFromScreen skips layered windows (WS_EX_LAYERED /
    // UpdateLayeredWindow) by design, so HUDs/overlays drawn that way (e.g.
    // a kvm mouse crosshair) never reach the bitmap; CAPTUREBLT includes
    // them. The script is passed via -EncodedCommand (base64 UTF-16LE) so
    // the inline P/Invoke C# needs no fragile cmd.exe quoting.
    const capCsharp = `
using System;
using System.Runtime.InteropServices;
public static class Cap {
  [DllImport("user32.dll")] private static extern IntPtr GetDesktopWindow();
  [DllImport("user32.dll")] private static extern IntPtr GetWindowDC(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
  [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
  [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int w, int h);
  [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
  [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr hdc);
  [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr obj);
  [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr hdcDest, int x, int y, int w, int h, IntPtr hdcSrc, int xSrc, int ySrc, uint rop);
  public static System.Drawing.Bitmap Capture(int x, int y, int w, int h) {
    const uint SRCCOPY = 0x00CC0020u;
    const uint CAPTUREBLT = 0x40000000u;
    IntPtr desk = GetDesktopWindow();
    IntPtr src = GetWindowDC(desk);
    IntPtr dest = CreateCompatibleDC(src);
    IntPtr hbmp = CreateCompatibleBitmap(src, w, h);
    IntPtr old = SelectObject(dest, hbmp);
    bool ok = BitBlt(dest, 0, 0, w, h, src, x, y, SRCCOPY | CAPTUREBLT);
    SelectObject(dest, old);
    DeleteDC(dest);
    ReleaseDC(desk, src);
    var bmp = System.Drawing.Bitmap.FromHbitmap(hbmp);
    DeleteObject(hbmp);
    if (!ok) throw new Exception("BitBlt CAPTUREBLT failed");
    return bmp;
  }
}`;
    const psScript = `
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies 'System.Drawing.dll','System.Windows.Forms.dll' -TypeDefinition @"
${capCsharp}
"@
$screens = [System.Windows.Forms.Screen]::AllScreens
$idx = ${monitorIndex}
if ($idx -lt 0 -or $idx -ge $screens.Length) {
  $list = ($screens | ForEach-Object { $b = $_.Bounds; $n = [Array]::IndexOf($screens,$_) + 1; "monitor[$n] primary=$($_.Primary) bounds=$($b.X),$($b.Y),$($b.Width),$($b.Height)" }) -join ' | '
  [Console]::Error.Write("monitor index $($idx + 1) out of range (1..$($screens.Length)). $list")
  exit 1
}
$bounds = $screens[$idx].Bounds
$bmp = [Cap]::Capture($bounds.X, $bounds.Y, $bounds.Width, $bounds.Height)
$bmp.Save('${winPath}')
$bmp.Dispose()
`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    attempts.push({
      cmd: `powershell -NoProfile -EncodedCommand ${encoded}`,
      desc: `PowerShell/BitBlt CAPTUREBLT (layered windows incl., monitor ${monitorIndex + 1})`
    });
    // Fallback: plain CopyFromScreen (old behaviour) if the P/Invoke path fails.
    const psFallback = `
$ProgressPreference = 'SilentlyContinue';
Add-Type -AssemblyName System.Windows.Forms;
Add-Type -AssemblyName System.Drawing;
$screens = [System.Windows.Forms.Screen]::AllScreens;
$idx = ${monitorIndex};
$bounds = $screens[$idx].Bounds;
$bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height);
$graphics = [System.Drawing.Graphics]::FromImage($bitmap);
$graphics.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bitmap.Size);
$bitmap.Save('${winPath}')
`
      .trim()
      .replace(/\n/g, ' ');
    attempts.push({
      cmd: `powershell -NoProfile -Command "${psFallback}"`,
      desc: `PowerShell/.NET CopyFromScreen fallback (monitor ${monitorIndex + 1})`
    });
  }

  // --- macOS ---
  if (env.platform === 'darwin') {
    // screencapture -D <display> is 1-based; monitorIndex is 0-based, so
    // monitorIndex + 1 == the 1-based desktop number the user passed in.
    const displayNum = monitorIndex + 1;
    attempts.push({
      cmd: `screencapture -x -D ${displayNum} "${screenshotPath}"`,
      desc: `screencapture (macOS built-in, display ${displayNum})`
    });
  }

  // --- Linux + Wayland ---
  if (env.platform === 'linux' && env.displayServer === 'wayland') {
    if (env.desktop === 'gnome' || env.availableTools.includes('gnome-screenshot')) {
      attempts.push({ cmd: `gnome-screenshot -f "${screenshotPath}"`, desc: 'gnome-screenshot (GNOME/Wayland)' });
    }
    if (env.desktop === 'sway' || env.desktop === 'hyprland' || env.availableTools.includes('grim')) {
      attempts.push({ cmd: `grim "${screenshotPath}"`, desc: 'grim (wlroots/Wayland)' });
    }
  }

  // --- Linux + X11 ---
  if (env.platform === 'linux' && env.displayServer === 'x11') {
    if (env.availableTools.includes('gnome-screenshot')) {
      attempts.push({ cmd: `gnome-screenshot -f "${screenshotPath}"`, desc: 'gnome-screenshot (X11)' });
    }
    if (env.availableTools.includes('scrot')) {
      attempts.push({ cmd: `scrot "${screenshotPath}"`, desc: 'scrot (X11)' });
    }
    if (env.availableTools.includes('import')) {
      attempts.push({ cmd: `import -window root "${screenshotPath}"`, desc: 'import/ImageMagick (X11)' });
    }
  }

  // --- Cross-desktop fallbacks ---
  if (env.availableTools.includes('spectacle') && !attempts.some((a) => a.desc.includes('spectacle'))) {
    attempts.push({ cmd: `spectacle -b -n -o "${screenshotPath}"`, desc: 'spectacle (KDE)' });
  }
  if (env.availableTools.includes('gnome-screenshot') && !attempts.some((a) => a.desc.includes('gnome-screenshot'))) {
    attempts.push({ cmd: `gnome-screenshot -f "${screenshotPath}"`, desc: 'gnome-screenshot (fallback)' });
  }

  if (attempts.length === 0) {
    const diagnostics = buildDiagnostics(env, []);
    return {
      ok: false,
      error: `No compatible screenshot tool found for this environment (OS: ${env.platform}, display: ${env.displayServer}, desktop: ${env.desktop}).`,
      diagnostics
    };
  }

  // Try each method in priority order
  const failures: string[] = [];
  const isWin = env.platform === 'win32';
  for (const attempt of attempts) {
    try {
      execSync(attempt.cmd, {
        encoding: 'utf-8',
        timeout: 10000,
        stdio: 'pipe',
        ...(isWin ? { shell: 'cmd.exe' } : {})
      });
      if (fs.existsSync(screenshotPath) && fs.statSync(screenshotPath).size > 0) {
        return { ok: true, path: screenshotPath, method: attempt.desc };
      }
      failures.push(`${attempt.desc}: command ran but produced no output file`);
    } catch (err) {
      const e = err as Error & { stderr?: string };
      // Prefer stderr (PowerShell writes diagnostics there), then message.
      const detail = (e.stderr && e.stderr.trim()) || e.message;
      const msg = detail.split('\n')[0];
      failures.push(`${attempt.desc}: ${msg}`);
    }
  }

  const diagnostics = buildDiagnostics(env, failures);
  return {
    ok: false,
    error: `All screenshot capture methods failed (tried ${failures.length} method(s)).`,
    diagnostics
  };
}

// ---------------------------------------------------------------------------
// Diagnostics & user guidance
// ---------------------------------------------------------------------------

function buildDiagnostics(env: DetectedEnv, failures: string[]): string {
  const lines: string[] = [];

  lines.push('**Screen Tool Diagnostics**');
  lines.push('');
  lines.push(`- **OS:** ${env.platform}`);
  lines.push(`- **Display server:** ${env.displayServer}`);
  lines.push(`- **Desktop/compositor:** ${env.desktop}`);
  lines.push(`- **Screenshot tools found:** ${env.availableTools.length > 0 ? env.availableTools.join(', ') : 'none'}`);
  lines.push('');

  if (failures.length > 0) {
    lines.push('**Capture attempts:**');
    for (const f of failures) {
      lines.push(`  - ❌ ${f}`);
    }
    lines.push('');
  }

  lines.push('**Suggested fixes:**');

  if (env.platform === 'win32') {
    lines.push('  - Windows uses PowerShell with .NET (System.Drawing) for screenshots');
    lines.push('  - Ensure PowerShell is available in PATH');
  } else if (env.platform === 'darwin') {
    lines.push('  - macOS should have `screencapture` built-in');
  } else if (env.displayServer === 'wayland') {
    lines.push('  - Install gnome-screenshot: `sudo apt install gnome-screenshot`');
    lines.push('  - Or for wlroots (Sway/Hyprland): `sudo apt install grim`');
  } else if (env.displayServer === 'x11') {
    lines.push('  - Install scrot: `sudo apt install scrot`');
    lines.push('  - Or ImageMagick: `sudo apt install imagemagick`');
  } else {
    lines.push('  - Could not detect display server. Check that XDG_SESSION_TYPE is set.');
  }

  lines.push('');
  lines.push('**Manual alternatives:**');
  lines.push('  1. Take a screenshot manually and describe it');
  lines.push('  2. Use `bash` tool to read clipboard content');

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const screenTool: ToolDefinition = {
  name: 'screen',
  description:
    'Capture a screenshot and use a vision model to read/describe screen content. Returns a JSON document ' +
    '{description, confidence, disclaimer, annotations, coordinates, frame, warnings}: "confidence" is the ' +
    'vision model’s self-report from 0 to 10 (larger = more confident) and is NOT calibrated; "annotations" ' +
    'are labelled rectangles [x1,y1,x2,y2] in ORIGINAL monitor pixels (top-left/bottom-right). The ' +
    'disclaimer tells how far to trust the reading — verify anything load-bearing before acting on it. ' +
    'On multi-monitor setups, pass desktop to capture a specific monitor (1-based: 1 = primary); omit for the primary monitor.',
  input_schema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'Custom prompt for the vision model (e.g., "What error message is shown?").'
      },
      desktop: {
        type: 'number',
        description:
          'Monitor to capture on a multi-monitor setup, as a 1-based index (1 = primary). Omit or set 1 for the primary monitor. On Windows this selects among [System.Windows.Forms.Screen]::AllScreens (internally converted to a 0-based index); on macOS it maps to `screencapture -D <index>` (1-based display number). An out-of-range index returns the available monitors and their bounds.'
      },
      probe: {
        type: 'boolean',
        description:
          'If true, re-run environment detection (probe installed screenshot tools via `which`/`where`) instead of reusing the process-cached result. Default false — detection is cached to avoid child-process spawns. Set true after installing a screenshot tool mid-session (e.g. `sudo apt install scrot`).'
      }
    },
    required: []
  },
  scope: ['main', 'child'],

  handler: async (ctx: AgentContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
    const customPrompt = (args.prompt as string) || DEFAULT_PROMPT;

    // Monitor selection (1-based; 1 = primary). Coerce to a positive
    // integer; invalid/non-numeric input falls back to the primary monitor.
    // `monitorIndex` below is the 0-based array index into AllScreens.
    let desktopNum = 1;
    if (args.desktop !== undefined && args.desktop !== null) {
      const n = Number(args.desktop);
      if (Number.isInteger(n) && n >= 1) {
        desktopNum = n;
      } else {
        ctx.core.brief(
          'warn',
          'screen',
          `Invalid desktop value "${String(JSON.stringify(args.desktop))}" (expected positive integer, 1-based); falling back to primary monitor (1).`
        );
      }
    }
    const monitorIndex = desktopNum - 1; // 0-based for AllScreens indexing

    // Re-probe control: by default the cached environment is reused (it is
    // process-stable). `probe=true` forces a fresh `which`/`where` round,
    // e.g. after a screenshot tool was installed mid-session.
    const probe = args.probe === true;

    // Detect environment
    const env = detectEnvironment(probe);
    ctx.core.brief(
      'info',
      'screen',
      `Environment: OS=${env.platform}, display=${env.displayServer}, desktop=${env.desktop}, monitor=${desktopNum}`
    );

    // On Windows, validate the monitor index up front so an out-of-range
    // value yields an actionable error listing the available monitors,
    // rather than a generic capture failure.
    if (env.platform === 'win32' && desktopNum > 1) {
      const monitors = listWindowsMonitors();
      if (monitors && desktopNum > monitors.length) {
        const list = monitors.join('\n');
        const msg = `Monitor index ${desktopNum} is out of range. ${monitors.length} monitor(s) detected:\n${list}\nUse a desktop value in 1..${monitors.length}.`;
        ctx.core.brief('error', 'screen', msg);
        return `## ❌ Invalid Monitor Index\n\n${msg}`;
      }
    }

    const tmpDir = os.tmpdir();
    const screenshotPath = path.join(tmpDir, `mycc_screen_${Date.now()}.png`);

    try {
      // Capture screenshot
      ctx.core.brief('info', 'screen', `Capturing screenshot (monitor ${desktopNum})`);

      const capture = captureScreenshot(env, screenshotPath, monitorIndex);

      if (!capture.ok) {
        ctx.core.brief('error', 'screen', capture.error);
        return `## ❌ Screenshot Capture Failed\n\n${capture.error}\n\n${capture.diagnostics}`;
      }

      ctx.core.brief('info', 'screen', `Captured via ${capture.method}`);

      // --- Baseline & pixel diff -----------------------------------------
      // The capture file is deleted in the `finally` below, so the frame is
      // read into a Buffer HERE — the baseline is owned bytes, never a path
      // that could be deleted (or, in an earlier design, overwritten) before
      // the next call compares against it.
      //
      // Order matters twice:
      //  - the previous baseline is read BEFORE the new frame replaces it;
      //  - the new baseline is committed only AFTER a successful describe, so
      //    a failed vision call does not consume the older frame — the retry
      //    still diffs against the last screen the model actually saw.
      // Any failure in this block degrades to today's single-image behavior.
      let secondImage: string | undefined;
      let diffNote = '';
      let pendingBaseline: ScreenBaseline | undefined;
      try {
        const afterPng = fs.readFileSync(screenshotPath);
        const previous = getScreenBaseline(desktopNum);
        if (previous) {
          const diff = await computePairDiff(previous, afterPng);
          if (diff.identicalRatio >= DIFF_IDENTICAL_MIN_RATIO) {
            secondImage = diff.diffPng.toString('base64');
            const ageSeconds = Math.round((Date.now() - previous.takenAt) / 1000);
            diffNote = `_[diff: ${(diff.identicalRatio * 100).toFixed(1)}% identical vs baseline ${ageSeconds}s old — sent screen + difference]_`;
            ctx.core.brief('info', 'screen', `Diff attached (${(diff.identicalRatio * 100).toFixed(1)}% identical)`);
          }
        }
        pendingBaseline = { png: afterPng, monitor: desktopNum, takenAt: Date.now() };
      } catch (err) {
        ctx.core.brief('warn', 'screen', `Diff skipped: ${(err as Error).message}`);
      }

      // Describe via imgDescribe (handles resizing + the JSON contract). Thread
      // the handler's signal so ESC / the escAware abortController can
      // interrupt a slow cloud vision model — retryChat honors it via the
      // POST-race + collect stream watchdog.
      const vision = await ctx.core.imgDescribe(screenshotPath, customPrompt, signal, secondImage);
      if (pendingBaseline) setScreenBaseline(pendingBaseline);
      // The result is rendered as the JSON document the chat LLM reads: the
      // prose answer, the self-reported confidence (0..10), the disclaimer
      // telling it not to trust vision blindly, and the annotation rectangles
      // in ORIGINAL monitor pixels. The frame note repeats the geometry in
      // prose so a coordinate can be re-derived without parsing the JSON.
      const frameNote = formatVisionFrameNote(vision.frame);
      const suffix = [diffNote, frameNote].filter(Boolean).join('\n\n');
      return `## Screen Content\n\n\`\`\`json\n${renderVisionResult(vision)}\n\`\`\`${suffix ? `\n\n${suffix}` : ''}`;
    } catch (error: unknown) {
      // Cancellation propagates; the `finally` below still removes the temp
      // screenshot, so rethrowing does not leak the file.
      if (isCancellation(error, signal)) throw error;
      const err = error as Error;
      ctx.core.brief('error', 'screen', err.message);
      return `## ❌ Screen Tool Error\n\n${err.message}`;
    } finally {
      // Cleanup
      try {
        fs.unlinkSync(screenshotPath);
      } catch {
        /* ignore */
      }
    }
  }
};
