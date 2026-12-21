/**
 * prompt-teammate.test.ts — the teammate prompt's time-budget contract.
 *
 * The budget eta is a MANDATORY first tool call (the lead coordinates on it),
 * but the teammate loop also has an exit that does NOT need it: a contentful
 * text-only turn with no open todo is auto-mailed to lead and idles. Both facts
 * must survive in the prompt, because a teammate that believes the first one
 * without knowing the second stalls forever on a budget it cannot declare
 * (a delegation that forbids mail_to is exactly that case).
 *
 * Each assertion fails on a prompt that drops one half of the contract.
 */

import { describe, it, expect } from 'vite-plus/test';

import { buildTeammatePrompt } from '../../loop/prompts/teammate.js';

const WORK_DIR = '/tmp/mycc-prompt-test';
const PROMPT = buildTeammatePrompt(WORK_DIR, { name: 'worker', role: 'coder' });

describe('teammate prompt — time budget protocol', () => {
  it('keeps the eta requirement on the first tool call', () => {
    expect(PROMPT).toContain('Your very first tool call MUST be a mail_to to "lead" with an eta');
    expect(PROMPT).toContain('If you need more time, send another mail_to with a new eta to extend.');
  });

  it('keeps the fallback that does not depend on mail_to', () => {
    // Without this sentence a teammate whose mail_to is rejected has no stated
    // way to deliver, and the loop's terminal state looks unreachable to it.
    expect(PROMPT).toContain('If mail_to is unavailable to you');
    expect(PROMPT).toContain('deliver in your reply body instead');
    expect(PROMPT).toContain('the completion mail never requires an eta');
  });

  it('keeps the automatic completion mail on a text-only turn', () => {
    expect(PROMPT).toContain('your ending words will be mailed to "lead" automatically');
  });
});
