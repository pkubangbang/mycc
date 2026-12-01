/**
 * teammate-groups.test.ts — pin the teammate grouping + retirement rule.
 *
 * `groupTeammates` is the SINGLE home of "who is retired" for the WebUI team
 * panel (front face = active, back face = retirement list). Both the floating
 * card and the drawer consume it, so the rule cannot drift between them.
 *
 * The rule under test: a teammate is retired iff its LAST message is the exit
 * notice (`@name/exit`), and `failed` iff that notice arrived as an `error`.
 * Retirement is derived from the tail, never latched — a newer non-exit
 * message reactivates the teammate.
 */
import { describe, it, expect } from 'vite-plus/test';
import type { ChatMessage } from '../../web/src/types';
import { groupTeammates, teammateName, toolTag, formatTime } from '../../web/src/teammate-groups';

/** Build a teammate message with a minimal shape. */
function tm(label: string, type: ChatMessage['type'] = 'log', timestamp?: number): ChatMessage {
  return { type, content: `content of ${label}`, label, timestamp };
}

describe('teammateName / toolTag', () => {
  it('splits @name/tool', () => {
    expect(teammateName('@alice/bash')).toBe('alice');
    expect(toolTag('@alice/bash')).toBe('bash');
  });

  it('handles a bare @name with no tool tag', () => {
    expect(teammateName('@alice')).toBe('alice');
    expect(toolTag('@alice')).toBeNull();
  });

  it('returns null for non-teammate labels', () => {
    for (const label of ['assistant', 'bash', '', undefined, '@']) {
      expect(teammateName(label)).toBeNull();
      expect(toolTag(label)).toBeNull();
    }
  });

  it('keeps everything after the FIRST slash as the tool tag', () => {
    expect(teammateName('@alice/tool/sub')).toBe('alice');
    expect(toolTag('@alice/tool/sub')).toBe('tool/sub');
  });
});

describe('formatTime', () => {
  it('returns empty string when there is no timestamp', () => {
    expect(formatTime(undefined)).toBe('');
  });

  it('formats as 24h HH:mm:ss', () => {
    // Locale/timezone independent: assert the SHAPE, not the value.
    const out = formatTime(Date.UTC(2026, 11, 1, 12, 34, 56));
    expect(out).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });
});

describe('groupTeammates', () => {
  it('ignores non-teammate messages entirely', () => {
    const groups = groupTeammates([tm('assistant'), tm('bash'), tm('@alice/bash')]);
    expect(groups.all).toHaveLength(1);
    expect(groups.all[0].name).toBe('alice');
  });

  it('groups by name in FIRST-SEEN order, not alphabetical', () => {
    const groups = groupTeammates([tm('@zoe/bash'), tm('@alice/bash'), tm('@zoe/read'), tm('@alice/grep')]);
    expect(groups.all.map((g) => g.name)).toEqual(['zoe', 'alice']);
    expect(groups.all[0].count).toBe(2);
    expect(groups.all[1].count).toBe(2);
  });

  it('reports the tool tag of the LATEST message as currentTool', () => {
    const groups = groupTeammates([tm('@alice/bash'), tm('@alice/grep'), tm('@alice/read')]);
    expect(groups.all[0].currentTool).toBe('read');
  });

  it('falls back to an em dash when the latest message has no tool tag', () => {
    const groups = groupTeammates([tm('@alice/bash'), tm('@alice')]);
    expect(groups.all[0].currentTool).toBe('—');
  });

  it('treats a trailing exit message as retirement', () => {
    const groups = groupTeammates([tm('@alice/bash'), tm('@alice/exit', 'log')]);
    expect(groups.all[0].done).toBe(true);
    expect(groups.active).toHaveLength(0);
    expect(groups.retired.map((t) => t.name)).toEqual(['alice']);
  });

  it('REACTIVATES on a newer non-exit message (retirement is not latched)', () => {
    const groups = groupTeammates([tm('@alice/exit'), tm('@alice/bash')]);
    expect(groups.all[0].done).toBe(false);
    expect(groups.active.map((t) => t.name)).toEqual(['alice']);
    expect(groups.retired).toHaveLength(0);
  });

  it('marks failed only when the exit notice is an error row', () => {
    const clean = groupTeammates([tm('@alice/exit', 'log')]);
    expect(clean.all[0].done).toBe(true);
    expect(clean.all[0].failed).toBe(false);

    const crashed = groupTeammates([tm('@alice/exit', 'error')]);
    expect(crashed.all[0].done).toBe(true);
    expect(crashed.all[0].failed).toBe(true);
  });

  it('splits active and retired while preserving first-seen order in each', () => {
    const groups = groupTeammates([
      tm('@alice/bash'),
      tm('@bob/bash'),
      tm('@bob/exit'),
      tm('@carol/bash')
    ]);
    expect(groups.all.map((g) => g.name)).toEqual(['alice', 'bob', 'carol']);
    expect(groups.active.map((g) => g.name)).toEqual(['alice', 'carol']);
    expect(groups.retired.map((g) => g.name)).toEqual(['bob']);
  });

  it('partitions all into active + retired with no overlap and no loss', () => {
    const groups = groupTeammates([tm('@a/bash'), tm('@b/exit'), tm('@c/exit', 'error')]);
    expect(groups.active.length + groups.retired.length).toBe(groups.all.length);
    const activeNames = new Set(groups.active.map((g) => g.name));
    for (const r of groups.retired) expect(activeNames.has(r.name)).toBe(false);
  });

  it('returns empty groups for no messages', () => {
    const groups = groupTeammates([]);
    expect(groups.all).toEqual([]);
    expect(groups.active).toEqual([]);
    expect(groups.retired).toEqual([]);
  });

  it('keeps each teammate messages in chronological order', () => {
    const groups = groupTeammates([tm('@alice/a'), tm('@bob/b'), tm('@alice/c')]);
    expect(groups.all[0].messages.map((m) => m.label)).toEqual(['@alice/a', '@alice/c']);
  });
});
