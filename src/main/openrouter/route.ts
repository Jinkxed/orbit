import { OPENROUTER_ENV_KEY, OPENROUTER_NAME, type OpenRouterKeySource } from '../../shared/openrouter'
import type { JsonValue } from '../providers/codex/protocol/serde_json/JsonValue'
import { SECURITY_BIN } from './keychain'

/** The model provider Orbit names for a routed Codex thread, in its config's model_providers. */
export const OPENROUTER_PROVIDER_ID = 'orbit-openrouter'
/** OpenRouter's OpenAI-compatible API; Codex posts to its /responses. */
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'

/** Why a session on OpenRouter's models cannot start or resume: Orbit has no key. */
export const OPENROUTER_NO_KEY = 'Add an OpenRouter key in Settings > Providers to use OpenRouter Auto and Auto Code'

/** What a Codex thread on a routed model is given: the provider it names, and that provider's entry in its config. */
export interface CodexRoute {
  modelProvider: string
  providerConfig: { [key: string]: JsonValue }
  /** Where the key is as the route is resolved: a shell key is the app-server's environment's (CodexAdapter checks it). */
  keySource: OpenRouterKeySource
}

/** Resolves the route of a run's model: undefined for a model on its provider's own route; rejects when it cannot run. */
export type ResolveRoute = (model: string) => Promise<CodexRoute | undefined>

/**
 * The key, as Codex's auth command prints it per request: the saved one (`security` and its arguments, the script's
 * "$@"), else, only when none is saved (security's exit 44), OPENROUTER_API_KEY in the app-server's environment. One
 * command for both, so a thread follows a key saved or removed after it started, never the source it started with. A
 * Keychain that fails otherwise (locked, denied) fails the request with security's own exit and message, never
 * falling back to another key unseen. Probed 2026-12-10 against a local stand-in.
 */
export const OPENROUTER_AUTH_SCRIPT = `"$@"; s=$?; [ "$s" -eq 44 ] || exit "$s"; printf '%s' "$${OPENROUTER_ENV_KEY}"`

/** OpenRouter as a Codex model provider on its Responses API (the plan's approach 1), its key read by the auth script. */
export function openRouterRoute(source: OpenRouterKeySource, keychainReadArgs: readonly string[]): CodexRoute {
  return {
    modelProvider: OPENROUTER_PROVIDER_ID,
    providerConfig: {
      name: OPENROUTER_NAME,
      base_url: OPENROUTER_BASE_URL,
      wire_api: 'responses',
      auth: { command: '/bin/sh', args: ['-c', OPENROUTER_AUTH_SCRIPT, OPENROUTER_PROVIDER_ID, SECURITY_BIN, ...keychainReadArgs] },
    },
    keySource: source,
  }
}
