import { describe, it, expect } from 'vite-plus/test';

import { buildPopupEnv } from '../../tools/hand_over.js';
import { ARG_ENV_MAP } from '../../utils/arg-canonical.js';

/**
 * The popup shell a human types into must not inherit mycc's own configuration.
 *
 * `loadEnv()` fills the agent's process env from mycc's global `.env`, and it
 * ranks the real process env ABOVE a project `.env`. So any mycc-derived
 * variable that reaches the popup would silently beat the configuration of the
 * project the user runs there — the symptom being a flagless `mycc` started in
 * another folder talking to the wrong provider.
 */
describe('hand_over popup environment', () => {
  it('drops every mycc-derived configuration variable', () => {
    const base: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/home/user',
      API_PROVIDER: 'ollama',
      DEEPSEEK_API_KEY: 'sk-should-not-leak',
      OLLAMA_HOST: 'http://127.0.0.1:11434',
      TOKEN_THRESHOLD: '500000'
    };

    const env = buildPopupEnv(base);

    for (const envKey of Object.values(ARG_ENV_MAP)) {
      expect(env[envKey]).toBeUndefined();
    }
    expect(env['API_PROVIDER']).toBeUndefined();
    expect(env['DEEPSEEK_API_KEY']).toBeUndefined();
    expect(env['OLLAMA_HOST']).toBeUndefined();
  });

  it('keeps the variables a shell needs to run normally', () => {
    const base: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/home/user', LANG: 'en_US.UTF-8' };

    const env = buildPopupEnv(base);

    expect(env['PATH']).toBe('/usr/bin');
    expect(env['HOME']).toBe('/home/user');
    expect(env['LANG']).toBe('en_US.UTF-8');
  });

  it('leaves the caller-supplied object untouched', () => {
    const base: NodeJS.ProcessEnv = { API_PROVIDER: 'ollama' };

    buildPopupEnv(base);

    expect(base['API_PROVIDER']).toBe('ollama');
  });

  /**
   * The leak was observed at the OTHER end: an agent process carrying
   * `API_PROVIDER=ollama` handed a command to a popup opened in a folder whose
   * `.mycc/.env` says `deepseek`, and the popup still resolved ollama. This
   * pins the agent-side env as the realistic input (everything `loadEnv()`
   * injects) and asserts the scrubbed result carries none of it.
   */
  it('scrubs an agent env populated by loadEnv()', () => {
    const agentEnv: NodeJS.ProcessEnv = {
      PATH: 'C:\\Windows',
      API_PROVIDER: 'ollama',
      OLLAMA_HOST: 'http://127.0.0.1:11434',
      OLLAMA_MODEL: 'deepseek-v4.1-flash:cloud',
      DEEPSEEK_API_KEY: 'sk-should-not-leak',
      DEEPSEEK_MODEL: 'deepseek-flash',
      MYCC_WIRE_TOKEN: 'wire-secret',
      MYCC_FROM_SESSION: '9b1301af'
    };

    const env = buildPopupEnv(agentEnv);

    for (const envKey of Object.values(ARG_ENV_MAP)) {
      expect(env[envKey]).toBeUndefined();
    }
    expect(env['PATH']).toBe('C:\\Windows');
  });
});
