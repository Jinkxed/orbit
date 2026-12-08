import { onUnlessOff } from './onOff'

/**
 * The ChatGPT dot (experimental, TOOL-311): OpenAI's always-on personal agent, one long-lived conversation reached
 * through ChatGPT's own messaging with the Codex sign-in. Spec: docs/superpowers/specs/2026-12-07-dot-bridge-design.md.
 */

/** The setting that turns the dot on or off: unset (on when a dot is found), 'on', or 'off'. */
export const DOT_ENABLED_KEY = 'dot.enabled'

/** The setting for Orbit's batched updates to the dot ("Needs you", "Done" and "Agent work" lines): on unless turned off. */
export const DOT_UPDATES_KEY = 'dot.updates'

/** Codex's threadSource on a thread a ChatGPT dot created on this Mac (its local tasks). */
export const DOT_THREAD_SOURCE = 'cloud_threads.create'

/** The parent ref an outside session records when a dot created it: the board resolves it to the dot's own row. */
export const DOT_PARENT_REF = '@dot'

/** What the dot is called when ChatGPT gives it no name, or before it is found. */
export const DOT_DEFAULT_NAME = 'ChatGPT dot'

/**
 * Where the dot stands. `off`: turned off, or not wanted (no Codex sign-in). `looking`: asking the account for its dot.
 * `none`: the account has no dot. `ready`: found and connected. `error`: something failed; `error` says what.
 */
export type DotStatus =
  | {
      state: 'ready'
      /** The dot's display name ("Pip"). */
      name: string
      /** The dot's one conversation (its messaging room). */
      roomId: string
      /** The dot's profile color, as ChatGPT gives it, when it has one. */
      color?: string
      /** Whether the realtime socket is up (true) or Orbit is polling instead (false); absent until connected. */
      live?: boolean
      /**
       * What failed in a part of the dot that does not stop it (its tasks' status, Orbit's updates to it), one line each;
       * absent when nothing has.
       */
      warning?: string
    }
  | {
      state: 'error'
      /** Why it failed. */
      error: string
      /** The dot it is about, when one was found before it failed. */
      name?: string
    }
  | { state: 'off' | 'looking' | 'none' }

/** The dot's name as a status knows it (found, or failed after it was found); DOT_DEFAULT_NAME otherwise. */
export const dotDisplayName = (status: DotStatus | null): string =>
  (status?.state === 'ready' || status?.state === 'error' ? status.name : undefined) ?? DOT_DEFAULT_NAME

/** Why the dot cannot be reached while it is off: turned off, or not wanted (no Codex sign-in). */
export const DOT_NOT_CONNECTED = 'Your dot is not connected. See Settings > Experimental.'

/** Why the dot cannot be reached when the account has none. */
export const DOT_NO_DOT = 'Your ChatGPT account has no dot. See Settings > Experimental.'

/** Why a message to the dot waits while Orbit looks for it (or has not read its status yet). */
export const DOT_LOOKING = 'Orbit is looking for your dot'

/**
 * Why the dot cannot take a message now, or null once it is ready: off (DOT_NOT_CONNECTED), no dot (DOT_NO_DOT), its
 * failure as the status says it, or still being looked for (DOT_LOOKING, also before the status is read).
 */
export function dotUnavailable(status: DotStatus | null): string | null {
  switch (status?.state) {
    case 'ready':
      return null
    case 'error':
      return status.error
    case 'off':
      return DOT_NOT_CONNECTED
    case 'none':
      return DOT_NO_DOT
    default:
      return DOT_LOOKING
  }
}

/** Whether Orbit should look for the dot: on or unset with Codex signed in; never when turned off. */
export const dotWanted = (setting: string | null, codexReady: boolean): boolean => codexReady && onUnlessOff(setting)

/** Whether Orbit's updates to the dot are on: on unless turned off. */
export const dotUpdatesOn = (setting: string | null): boolean => onUnlessOff(setting)
