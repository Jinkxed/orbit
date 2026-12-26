import { Button, Text } from '@orbit/design-system'
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { type AgentActionResult, type AgentAuth, type AgentPresence, isUpdatable } from '../shared/agents'
import { errorMessage } from '../shared/errors'
import { PROVIDER_NAME } from '../shared/providerNames'
import { lastLine } from '../shared/text'
import type { CliProvider } from '../shared/types'
import styles from './AgentActions.module.css'
import { useAction } from './state/useAction'
import { useAgents } from './state/useAgents'

/** The one action an agent's row offers at a time. */
type ActionKind = 'install' | 'signIn' | 'update'

/**
 * One agent's status, for setup's rows and Settings > Providers': what detection found (`fallback`), or for Claude Code
 * while its status says signed out, Not signed in; then Install while it is missing, Sign in while Claude is signed
 * out, or, where asked (`updatable`), Update while it is installed, saying so while it runs, with a Stop beside it (a
 * stopped run shows no failure). `children` lays out the row around that status; a failure, with the end of what the
 * install, update or sign-in printed, or the last line a finished update printed, shows under it (`noteClassName`
 * places it).
 */
export function AgentStatus({
  provider,
  presence,
  fallback,
  noteClassName,
  updatable = false,
  children,
}: {
  provider: CliProvider
  presence: AgentPresence | undefined
  fallback: string
  noteClassName?: string
  /** Offer Update while it is installed (Settings > Providers), for the CLIs Orbit updates (isUpdatable). */
  updatable?: boolean
  children(status: ReactNode): ReactNode
}) {
  const { install, update, claudeAuth, claudeSignIn, stop, raw } = useAgents()
  const { run, busy, error } = useAction()
  const [auth, setAuth] = useState<AgentAuth>('unknown')
  // What the last update that worked said last (updated, or already current); cleared as another action starts, and by
  // a fresh detection (Check again, an install), after which it may no longer hold.
  const [updated, setUpdated] = useState<string | null>(null)
  useEffect(() => setUpdated(null), [raw])
  // The action under way, kept while it runs.
  const [running, setRunning] = useState<ActionKind | null>(null)
  // Set by Stop: the run it ends answers ok false, which is no failure to show.
  const stopped = useRef(false)
  const name = PROVIDER_NAME[provider]
  const claudeInstalled = provider === 'claude' && presence === 'installed'

  // Only Claude Code's sign-in is Orbit's to show. It is read whenever Claude turns up installed, and again after every
  // detection (`raw` is each one's answer): main keeps the answer, and forgets it on a fresh detection (Check again, an
  // install), so a sign-in made outside Orbit shows then.
  useEffect(() => {
    if (!claudeInstalled) return
    let live = true
    claudeAuth().then(
      (a) => live && setAuth(a),
      () => live && setAuth('unknown'),
    )
    return () => {
      live = false
    }
  }, [claudeInstalled, claudeAuth, raw])

  // A result that did not work, or a call that failed, throws, so useAction keeps its message to show.
  const act = (work: () => Promise<AgentActionResult>, failed: string) =>
    void run(async () => {
      stopped.current = false
      setUpdated(null)
      const result = await work().catch((err: unknown) => ({ ok: false, output: errorMessage(err) }))
      if (!result.ok && !stopped.current) throw new Error(result.output ? `${failed}\n${result.output}` : failed)
    })
  const onStop = () => {
    stopped.current = true
    void stop(provider).catch(() => {})
  }

  const signedOut = claudeInstalled && auth === 'signed-out'
  /**
   * The row's one action from its idle and running words ("Install", "Installing") and what it acts on ("Claude", "to
   * Claude"): the button's label and name, its Stop's name, the failure's first line, and its work.
   */
  const actionFor = (kind: ActionKind, idle: string, runningWord: string, target: string, work: () => Promise<AgentActionResult>) => ({
    label: busy ? runningWord : idle,
    aria: `${idle} ${target}`,
    stopAria: `Stop ${runningWord.toLowerCase()} ${target}`,
    onClick: () => {
      setRunning(kind)
      act(work, `Could not ${idle.toLowerCase()} ${target}.`)
    },
  })
  const actions: Record<ActionKind, ReturnType<typeof actionFor>> = {
    install: actionFor('install', 'Install', 'Installing', name, () => install(provider)),
    signIn: actionFor('signIn', 'Sign in', 'Signing in', `to ${name}`, async () => {
      const result = await claudeSignIn()
      if (result.ok) setAuth('signed-in')
      return result
    }),
    update: actionFor('update', 'Update', 'Updating', name, async () => {
      if (!isUpdatable(provider)) return { ok: false, output: `${name} updates with its own app.` }
      const result = await update(provider)
      if (result.ok) setUpdated(lastLine(result.output) ?? `${name} is up to date.`)
      return result
    }),
  }
  // While one runs it stays the row's action, whatever a detection or sign-in status read says meanwhile.
  const kind: ActionKind | null =
    busy && running
      ? running
      : presence === 'missing'
        ? 'install'
        : signedOut
          ? 'signIn'
          : updatable && presence === 'installed' && isUpdatable(provider)
            ? 'update'
            : null
  const action = kind && actions[kind]

  return (
    <>
      {children(
        <>
          <Text variant="body-sm" tone="tertiary">
            {signedOut ? 'Not signed in' : fallback}
          </Text>
          {action && (
            <Button hierarchy="link" size="xs" aria-label={action.aria} disabled={busy} onClick={action.onClick}>
              {action.label}
            </Button>
          )}
          {action && busy && (
            <Button hierarchy="link" size="xs" aria-label={action.stopAria} onClick={onStop}>
              Stop
            </Button>
          )}
        </>,
      )}
      {provider === 'copilot' && presence === 'installed' && (
        <Text variant="body-sm" tone="secondary" className={noteClassName}>
          To sign in to GitHub Copilot CLI, run <code>copilot login</code> in Terminal.
        </Text>
      )}
      {updated && (
        <Text variant="body-sm" tone="tertiary" role="status" className={noteClassName}>
          {updated}
        </Text>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={noteClassName ? `${styles.failure} ${noteClassName}` : styles.failure}>
          {error}
        </Text>
      )}
    </>
  )
}
