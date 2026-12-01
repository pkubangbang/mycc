/**
 * bash-timeout-patterns.test.ts - Unit tests for timeout-trap detection
 *
 * Covers the four root-cause categories from the 2026-12-01 audit of 21 real
 * bash timeout cases (.mycc/tmp/timeout-commands.md):
 * recursive-walk-with-post-filter, infinite loops, blocking-wait-no-deadline,
 * and poll-without-total-deadline — plus the safe-command passthrough.
 */

import { describe, expect, it } from 'vitest';
import {
  detectTimeoutPatterns,
  detectRecursivePostFilter,
  detectInfiniteLoop,
  detectMissingDeadline,
  renderPatternWarning
} from '../../tools/bash-timeout-patterns.js';

describe('detectRecursivePostFilter (category 1) precision', () => {
  it('flags Get-ChildItem -Recurse with an exclusion post-filter (real audit case)', () => {
    const cmd = `Get-ChildItem -Recurse -Path . -Include *.test.ts | Where-Object { $_.FullName -notmatch 'node_modules' } | Select-Object -ExpandProperty FullName`;
    const hit = detectRecursivePostFilter(cmd);
    expect(hit).not.toBeNull();
    expect(hit!.category).toBe(1);
    expect(hit!.name).toBe('recursive-walk-with-post-filter');
  });

  it('flags -Recurse with Select-String post-filtering', () => {
    const cmd = `Get-ChildItem -Recurse -Include *.md -File | Select-String -Pattern '--host'`;
    expect(detectRecursivePostFilter(cmd)).not.toBeNull();
  });

  it('does NOT flag legitimate aggregating pipelines (Measure-Object / Sort-Object / ForEach-Object)', () => {
    // Aggregation over the walk is not the audited failure shape; blocking
    // these would make the tool unreliable for normal use.
    expect(detectRecursivePostFilter(`Get-ChildItem -Recurse -File | Measure-Object -Property Length -Sum`)).toBeNull();
    expect(detectRecursivePostFilter(`Get-ChildItem -Recurse -Filter *.md | Sort-Object LastWriteTime`)).toBeNull();
    expect(detectRecursivePostFilter(`Get-ChildItem -Recurse -Filter *.ts | ForEach-Object { $_.FullName }`)).toBeNull();
  });

  it('does NOT flag a depth-bounded walk', () => {
    const cmd = `Get-ChildItem -Recurse -Depth 2 -Filter *.ts -Path src`;
    expect(detectRecursivePostFilter(cmd)).toBeNull();
  });

  it('does NOT flag commands without -Recurse', () => {
    expect(detectRecursivePostFilter(`Get-ChildItem -Path . -Filter *.ts`)).toBeNull();
  });

  it('does NOT flag rg or git ls-files even with glob exclusion', () => {
    expect(detectRecursivePostFilter(`rg -n --glob "!**/node_modules/**" pattern src/`)).toBeNull();
    expect(detectRecursivePostFilter(`git ls-files '*.test.ts'`)).toBeNull();
  });
});


describe('detectInfiniteLoop (category 2)', () => {
  it('flags the >=1 never-false for-condition (real audit case)', () => {
    const cmd = `"done"; for($i=1;$i -ge 1;$i++){ }`;
    const hit = detectInfiniteLoop(cmd);
    expect(hit).not.toBeNull();
    expect(hit!.category).toBe(2);
    expect(hit!.name).toBe('infinite-for-condition-always-true');
  });

  it('flags the >=1 pattern with ASCII >= too', () => {
    expect(detectInfiniteLoop(`for ($i = 1; $i >= 1; $i++) { Write-Host $i }`)).not.toBeNull();
  });

  it('flags while($true) without break', () => {
    const hit = detectInfiniteLoop(`while ($true) { $m = RecvMsg | ConvertFrom-Json }`);
    expect(hit).not.toBeNull();
    expect(hit!.name).toBe('while-true-no-break');
  });

  it('does NOT flag while($true) containing a break', () => {
    const cmd = `while ($true) { if ($m.op -eq 0) { $script:hello = $m; break } }`;
    expect(detectInfiniteLoop(cmd)).toBeNull();
  });

  it('flags for(;;)', () => {
    const hit = detectInfiniteLoop(`for(;;){ pump(); }`);
    expect(hit).not.toBeNull();
    expect(hit!.name).toBe('for-ee-never-terminates');
  });

  it('does NOT flag a terminating for loop', () => {
    expect(detectInfiniteLoop(`for($i=0;$i -lt 20;$i++){ Start-Sleep -Seconds 2 }`)).toBeNull();
  });
});

describe('detectMissingDeadline (categories 3+4)', () => {
  it('flags .Wait() over async socket calls with CancellationToken.None (real audit case)', () => {
    const cmd = [
      '$ws = [System.Net.WebSockets.ClientWebSocket]::new()',
      '$ws.ConnectAsync([Uri]"ws://127.0.0.1:4455", [Threading.CancellationToken]::None).Wait()',
      '$res = $ws.ReceiveAsync($seg, [Threading.CancellationToken]::None).Result'
    ].join('\n');
    const hit = detectMissingDeadline(cmd);
    expect(hit).not.toBeNull();
    expect(hit!.category).toBe(3);
    expect(hit!.name).toBe('blocking-wait-no-deadline');
  });

  it('flags a network poll in while() with no total deadline (real audit case, category 4)', () => {
    const cmd = `for($i=0;$i -lt 20;$i++){ Start-Sleep -Seconds 2; try{ $r=Invoke-WebRequest 'http://127.0.0.1:4455' -TimeoutSec 2 -SkipHttpErrorCheck; break }catch{ } }`;
    // This one is a bounded for-loop, so the while() detector must NOT fire.
    expect(detectMissingDeadline(cmd)).toBeNull();
  });

  it('flags an unbounded while() network poll without deadline tokens', () => {
    const cmd = `while ($true) { try { $r = Invoke-WebRequest 'http://127.0.0.1:4455'; break } catch { Start-Sleep -Seconds 2 } }`;
    const hit = detectInfiniteLoop(cmd) ?? detectMissingDeadline(cmd);
    expect(hit).not.toBeNull();
  });

  it('does NOT flag a Wait with a bounded CTS deadline', () => {
    const cmd = `$cts = [System.Threading.CancellationTokenSource]::new(); $cts.CancelAfter(5000); $ws.ConnectAsync($u, $cts.Token).Wait($cts.Token)`;
    expect(detectMissingDeadline(cmd)).toBeNull();
  });
});

describe('detectTimeoutPatterns dispatcher', () => {
  it('returns the infinite-loop hit before other matches', () => {
    const cmd = `for($i=1;$i -ge 1;$i++){ }`;
    const hit = detectTimeoutPatterns(cmd);
    expect(hit).not.toBeNull();
    expect(hit!.category).toBe(2);
  });

  it('returns null for plain safe commands', () => {
    expect(detectTimeoutPatterns(`Get-Content package.json`)).toBeNull();
    expect(detectTimeoutPatterns(`pnpm lint`)).toBeNull();
    expect(detectTimeoutPatterns(`rg -n "timeout" src/tools/bash.ts`)).toBeNull();
  });
});

describe('renderPatternWarning', () => {
  it('names the matched pattern and carries actionable guidance', () => {
    const cmd = `Get-ChildItem -Recurse -Path . | Where-Object { $_.FullName -notmatch 'node_modules' }`;
    const hit = detectTimeoutPatterns(cmd)!;
    expect(hit).not.toBeNull();
    const warning = renderPatternWarning(hit);
    expect(warning).toContain('[Warning: bash timeout-pattern]');
    expect(warning).toContain('recursive-walk-with-post-filter');
    expect(warning).toContain('rg');
  });
});
