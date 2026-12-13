/**
 * ask-spec.ts - turn a rendered ask into the ONE shape every surface consumes
 *
 * The ask used to be a bare string whose MEANING each surface re-derived: the
 * webui card guessed its answers from a trailing `[y/N]` bracket and, for an
 * external-path permission, stripped the terminal's legend back off the front
 * of the text. This module replaces that guessing with a declared `mode`:
 *
 *   question  the sentence the user is asked, displayed verbatim by every
 *             surface (NO legend, NO bracket shorthand);
 *   mode      HOW it is answered — which is what selects the answer controls.
 *
 * Surfaces stay dumb: the terminal prints `question` plus the legend its own
 * parser accepts, the webui renders a control per `mode`. Nothing parses the
 * question text.
 *
 * Pure and framework-free (no imports beyond the ask types), so it can be
 * unit-tested in the node environment.
 */
import type { AskChoice, AskKind, AskSpec } from './question-center.js';
import type { PathScopeAsk } from './path-scope-ask.js';

/** The options an ask may carry, as `agentIO.ask` / `question()` accept them. */
export interface AskSpecOptions {
  onEnter?: string;
  onEsc?: string;
  notice?: boolean;
  pathScope?: PathScopeAsk;
  initialContent?: string;
  placeholder?: string;
}

/** Human labels for the shorthand tokens the bracket grammar expands. */
function labelFor(token: string): string {
  const lower = token.toLowerCase();
  if (lower === 'y') return 'Yes';
  if (lower === 'n') return 'No';
  if (lower === 'q') return 'Quit';
  return token;
}

/**
 * Strip the terminal's shorthand off a question so a surface with its own
 * answer controls does not print the tokens a second time next to them:
 * a trailing `[y/N]` bracket (the choices travel in `choices`) and the
 * prompt's own `>` marker.
 *
 * The bare `>` is only removed when it follows the bracket. A question can END
 * in `>` as part of a quoted path (`...\a>.txt`, legal on POSIX), and that
 * character is content, not prompt punctuation.
 */
function stripBracket(query: string): string {
  const withoutBracket = query.replace(/\s*\[[^\]]+\]\s*>?\s*$/, '').trimEnd();
  return withoutBracket === query.trimEnd() ? query.trimEnd() : withoutBracket;
}

/**
 * Build the ask spec from a rendered query plus its options.
 *
 * Precedence (unchanged from the surface classifier it replaces):
 * `pathscope` beats `notice` beats a trailing bracket beats a bare `onEnter`
 * beats free text.
 */
export function toAskSpec(query: string, options?: AskSpecOptions): AskSpec {
  const base = {
    question: query,
    onEnter: options?.onEnter,
    onEsc: options?.onEsc,
    initialContent: options?.initialContent,
    placeholder: options?.placeholder
  };

  if (options?.pathScope) {
    return {
      ...base,
      // The pathscope card is the one ask whose callers still pass a rendered
      // terminal sentence; the chips and the legend carry its answers, so the
      // trailing shorthand must come off like every other mode's.
      question: stripBracket(query),
      mode: 'pathscope',
      pathScope: options.pathScope,
      choices: [{ label: 'Deny', value: 'n', isDefault: true }]
    };
  }

  if (options?.notice) {
    return {
      ...base,
      // A notice needs no shorthand: the only answer is the default one.
      question: stripBracket(query),
      mode: 'notice',
      choices: [{ label: 'OK', value: options.onEnter ?? '', isDefault: true }]
    };
  }

  const bracket = query.replace(/\s*>\s*$/, '').match(/\[([^\]]+)\]$/);
  if (bracket) {
    const choices: AskChoice[] = bracket[1].split('/').map((tok) => ({
      label: labelFor(tok),
      value: tok.toLowerCase(),
      isDefault: tok !== tok.toLowerCase()
    }));
    return { ...base, question: stripBracket(query), mode: 'choice', choices };
  }

  if (options?.onEnter !== undefined) {
    return {
      ...base,
      mode: 'confirm',
      choices: [
        { label: 'Continue', value: options.onEnter, isDefault: true },
        { label: 'Cancel', value: options.onEsc ?? '', isDefault: false }
      ]
    };
  }

  return { ...base, mode: 'input' };
}

/** The wire form of an ask: always a declared `kind`, never inferred. */
export interface AskWire {
  type: 'card';
  cardId: string;
  /** Chat-flow questionId this card answers, so the webui can pair the card
   *  with its decision (keyed by questionId in the chat-flow log). */
  questionId?: string;
  query: string;
  kind: AskKind;
  options?: AskChoice[];
  initialContent?: string;
  placeholder?: string;
  pathscope?: PathScopeAsk;
}

/**
 * Project a spec onto the card wire. `query` is the spec's `question` — the
 * single source both the live broadcast and the /history replay use, so a card
 * can never carry a legend on one path and not the other.
 */
export function toCardWire(spec: AskSpec, cardId: string, questionId?: string): AskWire {
  return {
    type: 'card',
    cardId,
    ...(questionId !== undefined ? { questionId } : {}),
    query: spec.question,
    kind: spec.mode,
    ...(spec.choices !== undefined ? { options: spec.choices } : {}),
    ...(spec.initialContent !== undefined ? { initialContent: spec.initialContent } : {}),
    ...(spec.placeholder !== undefined ? { placeholder: spec.placeholder } : {}),
    ...(spec.pathScope !== undefined ? { pathscope: spec.pathScope } : {})
  };
}
