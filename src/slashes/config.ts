/**
 * /config command - show the configuration, and change the runtime-writable knobs
 *
 * Two kinds of value live behind one command, and they are shown in two
 * separate columns so the difference is visible rather than documented:
 *
 *   Static       — fixed at launch (CLI flags, `.env` layers, system env).
 *                  Shown read-only with the layer that supplied each value.
 *   Configurable — the hint model and the vision model. Writable for THIS
 *                  session only: the write lands in `process.env`, is invisible
 *                  to a new session, and `/reload` or a restart restores the
 *                  launch value.
 *
 * Writing goes through `agentIO.brief` so the confirmation is a labelled,
 * replayable line on both surfaces (a bare console write would be dropped by
 * the WebUI's default label filter).
 */

import chalk from 'chalk';
import type { SlashCommand } from '../types.js';
import {
  describeEffectiveConfig,
  getApiProvider,
  getChatModel,
  getHintModel,
  getVisionModel,
  isVisionEnabled
} from '../config.js';
import { getProviderEntry } from '../engine/provider-registry.js';
import { agentIO } from '../loop/agent-io.js';

/** The two knobs `/config` may write, spelled as the user types them. */
type ConfigurableAlias = 'hint' | 'vision';

const CONFIG_LABEL = 'config';

/** The value that switches vision off; mirrors config.ts's private constant. */
const VISION_DISABLE_WORD = 'none';

/**
 * The provider's vision env key holds the disable word rather than a model.
 * Written verbatim — config.ts treats an explicit "none" exactly like an
 * unset key, so the write path needs no special case.
 */
function visionStatusLine(visionEnv: string): string {
  const raw = process.env[visionEnv];
  if (!isVisionEnabled()) {
    return raw ? `${VISION_DISABLE_WORD} (disabled)` : '(not set — disabled)';
  }
  return getVisionModel();
}

/** Env key a configurable alias writes to. */
function envKeyFor(alias: ConfigurableAlias): string {
  const provider = getProviderEntry(getApiProvider());
  return alias === 'hint' ? provider.hintModelEnv : provider.visionEnv;
}

/** Current effective value of a configurable alias, formatted for display. */
function currentValueFor(alias: ConfigurableAlias): string {
  const envKey = envKeyFor(alias);
  return alias === 'hint' ? getHintModel() : visionStatusLine(envKey);
}

/** One labelled info/warn line per output row, routed through agentIO. */
function emit(level: 'info' | 'warn' | 'error', message: string): void {
  agentIO.brief(level, CONFIG_LABEL, message);
}

/** Render the two-column overview. */
function showOverview(): void {
  const configurableKeys = new Set([envKeyFor('hint'), envKeyFor('vision')]);
  const staticEntries = describeEffectiveConfig().filter((e) => !configurableKeys.has(e.key));

  emit('info', `${chalk.cyan('Static')} (fixed at launch — read-only)`);
  for (const e of staticEntries) {
    const source =
      e.source === 'cli'
        ? chalk.green(e.source)
        : e.source === 'default'
          ? chalk.gray(e.source)
          : chalk.yellow(e.source);
    emit('info', `  ${chalk.bold(e.key.padEnd(26))} ${e.value.padEnd(24)} ${source}`);
  }

  emit('info', `${chalk.cyan('Configurable')} (this session only — /reload or restart restores the launch value)`);
  for (const alias of ['hint', 'vision'] as const) {
    const envKey = envKeyFor(alias);
    emit('info', `  ${chalk.bold(alias.padEnd(26))} ${currentValueFor(alias).padEnd(24)} → ${envKey}`);
  }

  emit('info', `/config hint <model> | /config vision <model> | /config hint --unset | /config vision --unset`);
  emit('info', chalk.gray('Layers (lowest → highest): user .env → project .env → system env → CLI flags.'));
}

/**
 * Write (or clear) one configurable knob for this session.
 *
 * `--unset` deletes the key, which returns the knob to its unset semantics:
 * the hint model falls back to the chat model, the vision model becomes
 * disabled. `none` is accepted for vision as a synonym of `--unset`; for the
 * hint model it is refused, because "no hint model" is expressed by
 * `--unset` and a model literally named `none` would be a lie.
 */
function writeAlias(alias: ConfigurableAlias, value: string): void {
  const envKey = envKeyFor(alias);

  if (value === '--unset') {
    delete process.env[envKey];
    emit('info', `${envKey} unset for this session — ${alias} now reads ${currentValueFor(alias)}`);
    return;
  }

  if (value === VISION_DISABLE_WORD) {
    if (alias === 'hint') {
      emit(
        'error',
        `/config hint ${VISION_DISABLE_WORD} is not allowed — use "/config hint --unset" to fall back to the chat model.`
      );
      return;
    }
    process.env[envKey] = VISION_DISABLE_WORD;
    emit('warn', `${envKey}=${VISION_DISABLE_WORD} — vision features are disabled for this session`);
    return;
  }

  if (!value) {
    emit('error', `Missing model name. Usage: /config ${alias} <model> | /config ${alias} --unset`);
    return;
  }

  process.env[envKey] = value;
  emit('info', `${envKey}=${value} (this session only; chat model stays ${getChatModel()})`);
}

/**
 * Report a non-alias key filter (read-only path).
 *
 * The keys are upper-cased exactly like the underlying env-var spelling, so
 * `/config token_threshold` and `/config TOKEN_THRESHOLD` behave the same.
 */
function showFiltered(rest: string[]): void {
  const keys = rest.map((a) => a.toUpperCase());
  const entries = describeEffectiveConfig(keys);
  if (entries.length === 0) {
    emit('warn', 'No known configuration keys matched.');
    return;
  }
  for (const e of entries) {
    const source =
      e.source === 'cli'
        ? chalk.green(e.source)
        : e.source === 'default'
          ? chalk.gray(e.source)
          : chalk.yellow(e.source);
    emit('info', `  ${chalk.bold(e.key.padEnd(26))} ${e.value.padEnd(24)} ${source}`);
  }
}

export const configCommand: SlashCommand = {
  name: 'config',
  description: 'Show the effective configuration, or set the hint/vision model for this session (/config hint <model>)',
  handler: (context) => {
    const rest = context.args.slice(1).filter(Boolean);
    const [first, ...tail] = rest;
    const isAlias = first === 'hint' || first === 'vision';

    if (rest.length === 0) {
      showOverview();
      return;
    }

    if (!isAlias) {
      showFiltered(rest);
      return;
    }

    const alias = first as ConfigurableAlias;
    if (tail.length === 0) {
      // Read-only single-value report.
      emit('info', `${alias} = ${currentValueFor(alias)} → ${envKeyFor(alias)}`);
      return;
    }
    if (tail.length === 1) {
      writeAlias(alias, tail[0]);
      return;
    }
    emit('error', `Too many arguments. Usage: /config ${alias} <model> | /config ${alias} --unset`);
  }
};
