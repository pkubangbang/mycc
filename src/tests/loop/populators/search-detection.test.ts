/**
 * Tests for search-detection.ts — the project-context populator that names the
 * best search tool available on this machine.
 *
 * The probe reads the real machine, so the `buildToolAlternativesMessages`
 * cases assert only shape/contract. `describeBestSearchTool` is pure and is
 * pinned for every {rg, git} × {win, posix} combination.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  buildToolAlternativesMessages,
  describeBestSearchTool
} from '../../../loop/populators/search-detection.js';

describe('buildToolAlternativesMessages', () => {
  it('returns a user + assistant message pair naming the best search tool', () => {
    const messages = buildToolAlternativesMessages();
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[1].role).toBe('assistant');
    expect(messages[0].content).toContain('[System - Search]');
    expect(messages[0].content).toContain('Best search tool on this machine');
  });

  it('stays short — one verdict, not a fallback catalogue', () => {
    const [user] = buildToolAlternativesMessages();
    expect(user.content.split('\n\n')).toHaveLength(2);
    expect(user.content).not.toContain('Never call a');
  });

  it('no longer advertises a grep tool', () => {
    const [user] = buildToolAlternativesMessages();
    expect(user.content).not.toContain('[System - Tool Alternatives]');
  });
});

describe('describeBestSearchTool', () => {
  it('names rg first when ripgrep is installed', () => {
    const line = describeBestSearchTool({ rg: true, git: true }, true);
    expect(line).toContain('Best search tool on this machine');
    expect(line).toContain('rg (ripgrep)');
    expect(line).toContain('--glob "!**/node_modules/**"');
    expect(line).toContain('no grep tool');
  });

  it('warns that the default walk hides git-ignored content, and names -uuu', () => {
    // The backlog lives under .mycc/sessions/*.jsonl, which .gitignore excludes:
    // a plain `rg` from the repo root finds 0 hits where `rg -uuu` finds 32. The
    // verdict must say so, or a model reads "no matches" as "nothing there".
    const line = describeBestSearchTool({ rg: true, git: true }, true);
    expect(line).toContain('respects .gitignore by default');
    expect(line).toContain('./mycc/sessions/*.jsonl');
    expect(line).toContain('rg -uuu');
    expect(line).toContain('binary');
    expect(line).toContain('rg -uuu "pattern" ./mycc/sessions');
  });

  it('locates files with grep, never by piping into rg', () => {
    const line = describeBestSearchTool({ rg: true, git: true }, false);
    // A pipe into rg is the idiom a non-native `rg` wrapper breaks (it drops
    // stdin and searches the cwd instead), so the hint must not teach it.
    expect(line).toContain('rg --files | grep pattern');
    expect(line).not.toContain('rg --files | rg');
    expect(line).toContain('grep');
    expect(line).toContain('stdin');
  });

  it('falls back to git with a bounded content search when rg is missing', () => {
    const line = describeBestSearchTool({ rg: false, git: true }, true);
    expect(line).toContain('no rg installed');
    expect(line).toContain('Select-Object -First 100');
    expect(line).not.toContain('rg (ripgrep)');
  });

  it('uses the POSIX head bound on non-Windows shells', () => {
    const line = describeBestSearchTool({ rg: false, git: true }, false);
    expect(line).toContain('head -n 100');
    expect(line).not.toContain('Select-Object');
  });

  it('recommends read_file when neither tool exists', () => {
    const line = describeBestSearchTool({ rg: false, git: false }, true);
    expect(line).toContain('No search tool detected');
    expect(line).toContain('read_file');
  });
});
