/**
 * teammate-groups.ts — group the WebUI's teammate messages into per-teammate
 * summaries, and split them into the ACTIVE set and the RETIRED set.
 *
 * Pure and DOM-free, so the grouping rule is unit-testable in node and lives
 * in exactly ONE place: `TeammateCard.vue` (the floating panel's front/back
 * faces) and `TeammateDrawer.vue` (the full timeline accordions) both call
 * `groupTeammates` instead of each re-deriving the same fields.
 *
 * ── The retirement rule ──
 * A teammate is RETIRED when its LAST message is the exit notice — a
 * `@<name>/exit` row, emitted by TeamManager on the child process's 'exit'
 * (src/context/parent/team.ts). That covers a clean exit, a crash and a
 * `tm_remove`, since all three route through the same handler. A newer
 * non-exit message (re-activation) makes the teammate active again, so
 * retirement is derived from the tail of the list and never latched.
 *
 * This is an APPEND-ONLY PROJECTION of the teammate message history: the rows
 * are never mutated after they are journaled, so no backend frame, store
 * field or cache migration is needed to know who retired. Do not add one —
 * `TeammateStatus` ('idle'/'holding'/…) is MUTABLE lead-side state that emits
 * no message, so it cannot be projected and is deliberately not consulted.
 */

import type { ChatMessage } from './types';

/** One teammate's derived state, shared by the card faces and the drawer. */
export interface TeammateSummary {
  /** Teammate name, without the leading `@`. */
  name: string;
  /** Number of messages in this teammate's timeline. */
  count: number;
  /** Tool tag from the most recent message's `@name/tool` label, or `—`. */
  currentTool: string;
  /** True when the last message is the exit notice (see the retirement rule). */
  done: boolean;
  /**
   * True only when that exit notice arrived as an `error` — i.e. the child
   * CRASHED rather than shut down cleanly. Meaningless unless `done` is true.
   * Drives the `异常退出` label and the alert colour on the back face.
   */
  failed: boolean;
  /** Last message time as HH:mm:ss (en-GB, 24h), or '' when it has none. */
  lastTime: string;
  /** This teammate's messages, in chronological order. */
  messages: ChatMessage[];
}

export interface TeammateGroups {
  /** Every teammate, in first-seen order. */
  all: TeammateSummary[];
  /** Not retired — the card's FRONT face. */
  active: TeammateSummary[];
  /** Retired — the card's BACK face (the "retirement list"). */
  retired: TeammateSummary[];
}

/**
 * Parse the teammate name out of an `@name/tool` (or bare `@name`) label.
 * Returns null for any label that is not teammate-routed, so a caller can use
 * it directly as the routing predicate.
 */
export function teammateName(label: string | undefined): string | null {
  if (!label || !label.startsWith('@')) return null;
  const rest = label.slice(1);
  const slashIdx = rest.indexOf('/');
  const name = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  // A bare '@' (or '@/tool') names nobody: treat it as non-teammate rather
  // than grouping unrelated rows under an empty name.
  return name === '' ? null : name;
}

/**
 * Parse the tool tag out of an `@name/tool` label. Returns null when the label
 * carries no `/` (a bare `@name` row) or is not teammate-routed at all.
 */
export function toolTag(label: string | undefined): string | null {
  if (!label || !label.startsWith('@')) return null;
  const rest = label.slice(1);
  const slashIdx = rest.indexOf('/');
  return slashIdx >= 0 ? rest.slice(slashIdx + 1) : null;
}

/** Format a message timestamp as HH:mm:ss (en-GB, 24h), '' when absent. */
export function formatTime(timestamp: number | undefined): string {
  return timestamp ? new Date(timestamp).toLocaleTimeString('en-GB', { hour12: false }) : '';
}

/**
 * Group teammate messages by name and split into active / retired.
 *
 * Ordering is first-seen, not alphabetical: a teammate's position in the
 * panel is stable for the life of the page, so rows do not jump around as
 * messages arrive. Messages whose label is not teammate-routed are skipped.
 */
export function groupTeammates(messages: ChatMessage[]): TeammateGroups {
  const order: string[] = [];
  const byName = new Map<string, ChatMessage[]>();

  for (const m of messages) {
    const name = teammateName(m.label);
    if (name === null) continue;
    const list = byName.get(name);
    if (list) {
      list.push(m);
    } else {
      order.push(name);
      byName.set(name, [m]);
    }
  }

  const all: TeammateSummary[] = order.map((name) => {
    const msgs = byName.get(name) ?? [];
    const last = msgs.length > 0 ? msgs[msgs.length - 1] : null;
    const lastTool = last ? toolTag(last.label) : null;
    return {
      name,
      count: msgs.length,
      currentTool: lastTool ?? '—',
      done: lastTool === 'exit',
      failed: lastTool === 'exit' && last?.type === 'error',
      lastTime: last ? formatTime(last.timestamp) : '',
      messages: msgs
    };
  });

  return {
    all,
    active: all.filter((t) => !t.done),
    retired: all.filter((t) => t.done)
  };
}
