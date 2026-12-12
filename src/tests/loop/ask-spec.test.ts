/**
 * ask-spec.test.ts - the ONE ask contract every surface consumes
 *
 * `toAskSpec` turns a rendered query into `{ question, mode, choices,
 * pathScope }`; `toCardWire` projects it onto the card wire. The two invariants
 * pinned here are the ones the old design could not hold:
 *
 *  - `query` on the wire is ALWAYS the question, never the question plus a
 *    surface's shorthand legend (the webui once rendered the terminal's
 *    `y`/`yy`/`n`/`<path>` legend because the legend had been glued on);
 *  - `kind` on the wire is ALWAYS the declared mode, never inferred at the
 *    browser (a missing kind degraded a pathscope card to a plain input).
 */
import { describe, it, expect } from 'vite-plus/test';
import { toAskSpec, toCardWire } from '../../loop/ask-spec';
import { pathScopeLegend, pathScopeQuestion } from '../../loop/path-scope-ask';

const SCOPE = {
  requestedPath: 'D:\\dev\\x\\file.txt',
  tool: 'edit_file',
  segments: [
    { label: 'D:\\', prefix: 'D:\\' },
    { label: 'dev\\', prefix: 'D:\\dev' },
    { label: 'x\\', prefix: 'D:\\dev\\x' },
    { label: 'file.txt', prefix: 'D:\\dev\\x\\file.txt', terminal: true }
  ]
};

describe('toAskSpec — one mode per answer surface', () => {
  it('pathscope: carries the payload, the question verbatim, and a Deny default', () => {
    const spec = toAskSpec('mycc wants to edit the file at "D:\\dev\\x\\file.txt".', {
      pathScope: SCOPE,
      onEsc: 'n'
    });
    expect(spec.mode).toBe('pathscope');
    expect(spec.question).toBe('mycc wants to edit the file at "D:\\dev\\x\\file.txt".');
    expect(spec.pathScope).toEqual(SCOPE);
    expect(spec.choices).toEqual([{ label: 'Deny', value: 'n', isDefault: true }]);
    expect(spec.onEsc).toBe('n');
  });

  it('notice: one OK button, and the shorthand bracket is stripped from the question', () => {
    const spec = toAskSpec('Save tmux session? [y/N]', { notice: true, onEnter: '' });
    expect(spec.mode).toBe('notice');
    expect(spec.question).toBe('Save tmux session?');
    expect(spec.choices).toEqual([{ label: 'OK', value: '', isDefault: true }]);
  });

  it('choice: one button per bracket token, uppercase marks the default', () => {
    const spec = toAskSpec('Commit with message: "x"? [y/N]');
    expect(spec.mode).toBe('choice');
    expect(spec.question).toBe('Commit with message: "x"?');
    expect(spec.choices).toEqual([
      { label: 'Yes', value: 'y', isDefault: false },
      { label: 'No', value: 'n', isDefault: true }
    ]);
  });

  it('confirm: Continue/Cancel from onEnter/onEsc, question untouched', () => {
    const spec = toAskSpec('Press Enter to continue', { onEnter: 'continue', onEsc: '' });
    expect(spec.mode).toBe('confirm');
    expect(spec.question).toBe('Press Enter to continue');
    expect(spec.choices).toEqual([
      { label: 'Continue', value: 'continue', isDefault: true },
      { label: 'Cancel', value: '', isDefault: false }
    ]);
  });

  it('free text: no choices, question untouched', () => {
    const spec = toAskSpec('What is your name?');
    expect(spec.mode).toBe('input');
    expect(spec.question).toBe('What is your name?');
    expect(spec.choices).toBeUndefined();
  });

  it('pathscope outranks the bracket grammar (a path ask never becomes a choice card)', () => {
    const spec = toAskSpec('Allow access? [y/N]', { pathScope: SCOPE });
    expect(spec.mode).toBe('pathscope');
  });
});

describe('toCardWire — the wire never re-derives the ask', () => {
  it('emits kind = mode and query = question for every mode', () => {
    const cases = [
      toAskSpec('q1', { pathScope: SCOPE }),
      toAskSpec('q2 [y/N]', { notice: true, onEnter: '' }),
      toAskSpec('q3 [y/N]'),
      toAskSpec('q4', { onEnter: 'ok' }),
      toAskSpec('q5')
    ];
    const wire = cases.map((spec, i) => toCardWire(spec, `c${i}`));
    expect(wire.map((w) => w.kind)).toEqual(['pathscope', 'notice', 'choice', 'confirm', 'input']);
    expect(wire.map((w) => w.query)).toEqual(cases.map((s) => s.question));
    // No question ever contains the terminal shorthand.
    for (const w of wire) expect(w.query).not.toMatch(/\[[^\]]+\]/);
  });

  it('passes the pathscope payload through and omits absent optional fields', () => {
    const wire = toCardWire(toAskSpec('q', { pathScope: SCOPE }), 'c1');
    expect(wire.pathscope).toEqual(SCOPE);
    expect('initialContent' in wire).toBe(false);
    expect('placeholder' in wire).toBe(false);
  });
});

describe('pathScopeQuestion / pathScopeLegend — the legend is a TERMINAL artefact', () => {
  it('the question never contains the legend', () => {
    const q = pathScopeQuestion('edit', SCOPE.requestedPath);
    expect(q).not.toContain('y  = allow');
    expect(q).not.toContain('yy');
    expect(q).not.toContain('deny');
  });

  it('the legend advertises exactly the four answers the terminal parser takes', () => {
    const legend = pathScopeLegend(SCOPE.requestedPath, '\\');
    expect(legend).toContain('y  = allow file.txt only');
    expect(legend).toContain('yy = allow D:\\dev\\x\\ and all subdirectories');
    expect(legend).toContain('n  = deny');
    expect(legend).toContain('<path> = allow that path and everything inside it');
    // The tokens themselves are y / yy / n / <path> — nothing the parser cannot take.
    const tokens = legend
      .split('\n')
      .map((line) => line.trim().split(/\s*=/)[0])
      .filter(Boolean);
    expect(tokens).toEqual(['y', 'yy', 'n', '<path>']);
  });
});
