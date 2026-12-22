/**
 * provider-registry.ts - the single list of chat providers.
 *
 * Adding a chat provider means adding ONE entry here. No branch in `config.ts`,
 * `startup.ts` or `chat-provider.ts` needs to learn the new name: they read the
 * entry instead of comparing against a hardcoded provider string.
 *
 * What a provider entry does NOT carry: its transport. Providers that speak the
 * OpenAI wire share `openai-compat.ts`; a provider whose server speaks its own
 * protocol (Ollama's `/api/chat`) keeps its own module. The registry describes
 * IDENTITY and CAPABILITIES, which every other layer needs, so the layers that
 * only need identity stay provider-agnostic.
 */

/** A chat provider's identity and capability description. */
export interface ProviderEntry {
  /** Registry key, as accepted by `API_PROVIDER`. */
  id: string;
  /** Human name for banners, error messages and health-check hints. */
  label: string;
  /** Env var holding the base URL. */
  hostEnv: string;
  /** Env var holding the bearer key (may be unused by the provider). */
  keyEnv: string;
  /** Base URL used when `hostEnv` is unset. */
  defaultHost: string;
  /** Env var holding the vision model; unset means vision is disabled. */
  visionEnv: string;
  /**
   * Env var holding the model the HINT ROUND may use instead of the chat
   * model. Unset/empty means "use the chat model" — the hint round always has
   * a model. Same-provider by construction: the key names the provider, and
   * only the ACTIVE provider's key is ever read (see config.getHintModel()).
   */
  hintModelEnv: string;
  /**
   * Health-check remediation hints, printed in order when startup fails.
   */
  troubleshooting: string[];
  /**
   * Per-provider capability flags the layers above the transport branch on.
   *
   * These are facts about the SERVER, not about the code, so they belong with
   * the provider's identity rather than inside an `if (provider === ...)`.
   */
  capabilities: {
    /**
     * Does `/chat/completions` accept a `tools` schema together with a forced
     * `tool_choice: 'none'`? DeepSeek rejects the combination, so its wrap-up
     * call omits `tools` and forces `toolChoice: 'none'`; Ollama accepts the
     * schema and the flag together.
     */
    toolsWithForcedChoice: boolean;
    /**
     * Does the transport tolerate role-transition anomalies and repair them
     * (bridge messages) instead of surfacing them? Both providers currently do.
     */
    repairsRoleTransitions: boolean;
    /**
     * Is a `TypeError: terminated` / bare abort passed through raw instead of
     * being converted to a provider-labelled Error? Ollama's client owns its own
     * error shaping, so it passes the cause through untouched.
     */
    passesRawErrorsThrough: boolean;
  };
}

/**
 * Every chat provider, in the order `--api-provider` accepts them.
 *
 * Ollama is the fallback for an unrecognised `API_PROVIDER`: the local server is
 * the default deployment, and a typo should not leave the app with no provider.
 */
export const PROVIDERS = {
  ollama: {
    id: 'ollama',
    label: 'Ollama',
    hostEnv: 'OLLAMA_HOST',
    keyEnv: 'OLLAMA_API_KEY',
    defaultHost: 'http://127.0.0.1:11434',
    visionEnv: 'OLLAMA_VISION_MODEL',
    hintModelEnv: 'OLLAMA_HINT_MODEL',
    troubleshooting: [
      'Check that the Ollama server is running (ollama serve)',
      'Verify OLLAMA_MODEL is pulled (ollama list)',
      'Check network connectivity to OLLAMA_HOST'
    ],
    capabilities: {
      toolsWithForcedChoice: true,
      repairsRoleTransitions: true,
      passesRawErrorsThrough: true
    }
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    hostEnv: 'DEEPSEEK_HOST',
    keyEnv: 'DEEPSEEK_API_KEY',
    defaultHost: 'https://api.deepseek.com',
    visionEnv: 'DEEPSEEK_VISION_MODEL',
    hintModelEnv: 'DEEPSEEK_HINT_MODEL',
    troubleshooting: [
      'Check DEEPSEEK_API_KEY in .mycc/.env',
      'Verify DEEPSEEK_MODEL is correct',
      'Check network connectivity to api.deepseek.com'
    ],
    capabilities: {
      toolsWithForcedChoice: false,
      repairsRoleTransitions: true,
      passesRawErrorsThrough: false
    }
  }
} as const satisfies Record<string, ProviderEntry>;

/** A provider id accepted by `API_PROVIDER`. */
export type ProviderId = keyof typeof PROVIDERS;

/** Default provider for an unset or unrecognised `API_PROVIDER`. */
export const DEFAULT_PROVIDER_ID: ProviderId = 'ollama';

/** All provider ids, in registry order. */
export function providerIds(): ProviderId[] {
  return Object.keys(PROVIDERS) as ProviderId[];
}

/** Look up a provider entry by id. */
export function getProviderEntry(id: ProviderId): ProviderEntry {
  return PROVIDERS[id];
}

/**
 * Resolve a raw `API_PROVIDER` value to a registry id.
 *
 * Unrecognised values fall back to {@link DEFAULT_PROVIDER_ID} — a typo must not
 * leave the process without a provider.
 */
export function resolveProviderId(raw: string | undefined): ProviderId {
  if (raw && Object.prototype.hasOwnProperty.call(PROVIDERS, raw)) {
    return raw as ProviderId;
  }
  return DEFAULT_PROVIDER_ID;
}
