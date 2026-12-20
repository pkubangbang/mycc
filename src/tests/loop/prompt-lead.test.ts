/**
 * prompt-lead.test.ts — delegation constraints in the lead prompt.
 *
 * The lead may narrow HOW a teammate reports, but may not ban `mail_to`: the
 * teammate's loop carries the budget eta and the completion report over that
 * tool, so a forbidden tool leaves the teammate without a terminal exit and
 * the lead without a wake-up (only its own `tm_await` timeout gets it back).
 *
 * Each assertion fails on a lead prompt that drops the prohibition.
 */

import { describe, it, expect } from 'vite-plus/test';

import { buildNormalModePrompt } from '../../loop/prompts/lead.js';

const WORK_DIR = '/tmp/mycc-prompt-test';
const TEAM_PROMPT = buildNormalModePrompt(WORK_DIR, undefined, true);

describe('lead prompt — delegating to a teammate', () => {
  it('forbids writing a mail_to ban into a delegation', () => {
    expect(TEAM_PROMPT).toContain('Never write "do not call');
    expect(TEAM_PROMPT).toContain('never ban the tool');
  });

  it('still documents mail_to + tm_await as the synchronous pattern', () => {
    expect(TEAM_PROMPT).toContain('Use `mail_to` to send a task to a teammate, then `tm_await` to block until results are ready.');
  });

  it('names the reporting shape to ask for instead of a ban', () => {
    expect(TEAM_PROMPT).toContain('one mail when the phase is done');
  });
});
