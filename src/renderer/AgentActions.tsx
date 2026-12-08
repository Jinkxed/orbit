import { Button, Text } from '@orbit/design-system'
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { AgentActionResult, AgentAuth, AgentPresence } from '../shared/agents'
import { errorMessage } from '../shared/errors'
import { PROVIDER_NAME } from '../shared/providerNames'
import type { CliProvider } from '../shared/types'
import styles from './AgentActions.module.css'
import { useAction } from './state/useAction'
import { useAgents } from './state/useAgents'

/**
 * One agent's status, for setup's rows and Settings > Providers': what detection found (`fallback`), or for Claude Code
 * while its status says signed out, Not signed in; then Install while it is missing, or Sign in while Claude is signed
 * out, saying so while it runs, with a Stop beside it (a stopped run shows no failure). `children` lays out the row around that status; a failure, with the end of what the
 * install or sign-in printed, shows under it (`failureClassName` places it).
 */
export function AgentStatus({
  provider,
  presence,
  fallback,
  failureClassName,
  children,
}: {
  provider: CliProvider
  presence: AgentPresence | undefined
  fallback: string
  failureClassName?: string
  children(status: ReactNode): ReactNode
}) {
  const { install, claudeAuth, claudeSignIn, stop, raw } = useAgents()
  const { run, busy, error } = useAction()
  const [auth, setAuth] = useState<AgentAuth>('unknown')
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
      const result = await work().catch((err: unknown) => ({ ok: false, output: errorMessage(err) }))
      if (!result.ok && !stopped.current) throw new Error(result.output ? `${failed}\n${result.output}` : failed)
    })
  const onStop = () => {
    stopped.current = true
    void stop(provider).catch(() => {})
  }

  const signedOut = claudeInstalled && auth === 'signed-out'
  const action =
    presence === 'missing'
      ? {
          label: busy ? 'Installing' : 'Install',
          aria: `Install ${name}`,
          stopAria: `Stop installing ${name}`,
          onClick: () => act(() => install(provider), `Could not install ${name}.`),
        }
      : signedOut
        ? {
            label: busy ? 'Signing in' : 'Sign in',
            aria: `Sign in to ${name}`,
            stopAria: `Stop signing in to ${name}`,
            onClick: () =>
              act(async () => {
                const result = await claudeSignIn()
                if (result.ok) setAuth('signed-in')
                return result
              }, `Could not sign in to ${name}.`),
          }
        : null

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
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={failureClassName ? `${styles.failure} ${failureClassName}` : styles.failure}>
          {error}
        </Text>
      )}
    </>
  )
}
