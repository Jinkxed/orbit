import { errorMessage } from '../../shared/errors'
import { modelRoute } from '../../shared/models'
import { keyFromPaste, OPENROUTER_ENV_KEY, type OpenRouterKeySource, type OpenRouterStatus, type OpenRouterUsage } from '../../shared/openrouter'
import { serialByKey } from '../serial'
import type { Keychain } from './keychain'
import { type CodexRoute, OPENROUTER_NO_KEY, openRouterRoute } from './route'
import { readSpend } from './spend'

/** OpenRouter for Settings > Providers (the bridge's openrouter.*) and for the Codex runs on its models. */
export interface OpenRouterService {
  /** Where OpenRouter stands as last read; the spend only once refresh, a save or a removal read it. */
  status(): Promise<OpenRouterStatus>
  /** Reads the key's spend again, and answers where OpenRouter stands then. */
  refresh(): Promise<OpenRouterStatus>
  /** Checks the key with OpenRouter, then saves it in the Keychain; rejects with why, saving nothing. */
  saveKey(key: string): Promise<OpenRouterStatus>
  /** Removes the saved key (the shell's, when set, is used again). */
  removeKey(): Promise<OpenRouterStatus>
  /** The Codex route of a run's model (ResolveRoute): none off OpenRouter; rejects with OPENROUTER_NO_KEY without a key. */
  codexRoute(model: string): Promise<CodexRoute | undefined>
}

export interface OpenRouterDeps {
  keychain: Keychain
  /** The environment the shell key is read from, at each read; default process.env (adopted from the login shell). */
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  /** Told after every change of what status() answers (a save, a removal, a read of the spend). */
  onChange: () => void
  /**
   * Whether this launch reads usage (usage/service readsUsage: not with ORBIT_USAGE=0, nor in smoke), asked at each
   * read, once the shell's environment is adopted; default always.
   * Off, refresh and a removal read no spend; a save still checks its key with OpenRouter, as Chad asked it to.
   */
  readsUsage?: () => boolean
}

/**
 * OpenRouter's key and spend. The key is the Keychain's when one is saved, else the shell's OPENROUTER_API_KEY; whether
 * one is saved is read once and then kept, as Orbit saves and removes it. The spend is read on refresh (the band asks
 * as it opens), after a save and after a removal (not at all, but a save's, when readsUsage says no), never at launch or
 * on a timer; the key itself is never kept in memory.
 */
export function createOpenRouter({ keychain, env = process.env, fetch: fetchImpl = fetch, onChange, readsUsage = () => true }: OpenRouterDeps): OpenRouterService {
  /** Whether a key is saved, as last read or set (null: not read yet, or the read failed). */
  let saved: Promise<boolean> | null = null
  let usage: OpenRouterUsage | null = null
  let error: string | null = null
  /** Moves on each save and removal, so a spend read begun before one never lands over it. */
  let generation = 0

  /** Saves and removals, one at a time, so the Keychain and `saved` always end on the last one asked for. */
  const keyChanges = serialByKey<null>()

  const shellKey = (): string | null => env[OPENROUTER_ENV_KEY]?.trim() || null
  const isSaved = (): Promise<boolean> => {
    if (saved) return saved
    const read: Promise<boolean> = keychain.read().then(
      (key) => key !== null,
      (err: unknown) => {
        // Forgotten so the next status asks again, unless a save or removal has set it since.
        if (saved === read) saved = null
        throw err
      },
    )
    saved = read
    return read
  }
  /**
   * The key in use: the saved one, else (only when none is saved) the shell's. A Keychain that cannot be read leaves
   * none, as the auth script does: it may hold a saved key, so the shell's is never used in its place unseen.
   */
  const keySource = async (): Promise<OpenRouterKeySource | null> => ((await isSaved()) ? 'keychain' : shellKey() ? 'shell' : null)
  /** Where OpenRouter stands; a Keychain that cannot be read says why. */
  const snapshot = async (): Promise<OpenRouterStatus> => {
    try {
      return { source: await keySource(), usage, error }
    } catch (err) {
      return { source: null, usage: null, error: errorMessage(err) }
    }
  }

  /** Lands what `read` gives (the spend, or why not) and says the change, unless a save or removal came since `at`. */
  const landSpend = async (at: number, read: () => Promise<OpenRouterUsage | null>): Promise<void> => {
    const next = await read().then(
      (spent): Pick<OpenRouterStatus, 'usage' | 'error'> => ({ usage: spent, error: null }),
      (err: unknown) => ({ usage: null, error: errorMessage(err) }),
    )
    if (at !== generation) return
    ;({ usage, error } = next)
    onChange()
  }

  /** Reads the spend of the key in use (read afresh, never kept), and says the change. */
  const readUsage = (): Promise<void> => {
    const at = generation
    return landSpend(at, async () => {
      // A Keychain that cannot be read leaves no key in use (keySource): why, and no spend.
      const fromKeychain = await keychain.read().then(
        (key) => {
          // A save or removal since this read began has set it already, and knows better.
          if (at === generation) saved = Promise.resolve(key !== null)
          return key
        },
        (err: unknown) => {
          // Forgotten, so status asks the Keychain again and says why it failed.
          if (at === generation) saved = null
          throw err
        },
      )
      const key = fromKeychain ?? shellKey()
      return key ? readSpend(key, fetchImpl) : null
    })
  }

  return {
    // Never reads the spend: the window reads status at launch for the pickers, and the spend is the band's to ask for.
    status: snapshot,
    async refresh() {
      if (readsUsage()) await readUsage()
      return snapshot()
    },
    saveKey: (raw) => keyChanges(null, async () => {
      // The key in what was pasted (a .env line, quoted), refused unsent when there is none; then refused when
      // OpenRouter refuses it.
      const key = keyFromPaste(raw)
      const spent = await readSpend(key, fetchImpl)
      await keychain.save(key)
      generation++
      saved = Promise.resolve(true)
      usage = spent
      error = null
      onChange()
      return snapshot()
    }),
    removeKey: () => keyChanges(null, async () => {
      await keychain.remove()
      generation++
      saved = Promise.resolve(false)
      usage = null
      error = null
      onChange()
      // The shell's key takes over: its spend, not the removed key's, read without asking the Keychain again.
      const shell = shellKey()
      if (shell && readsUsage()) void landSpend(generation, () => readSpend(shell, fetchImpl))
      return snapshot()
    }),
    async codexRoute(model) {
      if (modelRoute(model, 'codex') !== 'openrouter') return undefined
      // A Keychain that cannot be read refuses the run with why (keySource), as the auth script would each request.
      const from = await keySource()
      if (!from) throw new Error(OPENROUTER_NO_KEY)
      return openRouterRoute(from, keychain.readArgs)
    },
  }
}
