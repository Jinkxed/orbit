import { Button, Text } from '@orbit/design-system'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import type { CoworkResults, CoworkSetup } from '../shared/cowork'
import { errorMessage } from '../shared/errors'
import { plural } from '../shared/text'
import type { OrbitBridge } from '../shared/types'
import styles from './CoworkSetup.module.css'
import { SettingsError } from './HousekeepingPicker'
import settingsStyles from './Settings.module.css'
import { useAction } from './state/useAction'

type Action = 'plugins' | 'tasks'

/**
 * What Cowork has that Claude Code does not yet (`plugins` plugins and `tasks` scheduled tasks), in one line. With
 * nothing left it says all is in Claude Code only when every part was read (`complete`); otherwise null, for the errors
 * to speak.
 */
function summary(plugins: number, tasks: number, complete: boolean): string | null {
  if (!plugins && !tasks) return complete ? 'Your Cowork plugins and scheduled tasks are in Claude Code.' : null
  const parts = [plugins && plural(plugins, 'plugin', 'plugins'), tasks && plural(tasks, 'scheduled task', 'scheduled tasks')].filter(Boolean)
  return `${parts.join(' and ')} ${plugins + tasks === 1 ? 'is' : 'are'} not in Claude Code yet.`
}

/**
 * Bring my Cowork setup: what Cowork has that Claude Code does not, with "Add plugins to Claude Code" and "Move scheduled
 * tasks" while there is any, each part that could not be read, and each item's result once one ran. Shows nothing
 * until Cowork's data is read, and nothing at all on a Mac without it; a read that fails shows why. `layout`: setup's
 * column, or a line among a Settings provider's lines.
 */
export function CoworkSetupBlock({ cowork, layout }: { cowork: OrbitBridge['cowork']; layout: 'setup' | 'settings' }) {
  const [setup, setSetup] = useState<CoworkSetup | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [running, setRunning] = useState<Action | null>(null)
  const [results, setResults] = useState<Partial<Record<Action, CoworkResults>>>({})
  const { run, busy, error } = useAction()

  const read = useCallback(
    () =>
      cowork.setup().then(
        (next) => {
          setSetup(next)
          setReadError(null)
        },
        (err: unknown) => setReadError(`Cowork could not be read: ${errorMessage(err)}`),
      ),
    [cowork],
  )
  useEffect(() => {
    void read()
  }, [read])

  if (readError !== null && !setup?.found) return frame(layout, <SettingsError error={readError} />, null, null)
  if (!setup?.found) return null

  const bring = (action: Action) => {
    setRunning(action)
    void run(async () => {
      const done = await (action === 'plugins' ? cowork.importPlugins() : cowork.moveTasks())
      setResults((r) => ({ ...r, [action]: done }))
      await read()
    })
  }

  const pluginsLeft = setup.plugins.filter((p) => !p.inClaudeCode).length
  const tasksLeft = setup.tasks.filter((t) => !t.inClaudeCode).length
  const buttons = (pluginsLeft > 0 || tasksLeft > 0) && (
    <span className={styles.buttons}>
      {pluginsLeft > 0 && (
        <Button hierarchy="secondary" size="xs" disabled={busy} onClick={() => bring('plugins')}>
          {busy && running === 'plugins' ? 'Adding plugins' : 'Add plugins to Claude Code'}
        </Button>
      )}
      {tasksLeft > 0 && (
        <Button hierarchy="secondary" size="xs" disabled={busy} onClick={() => bring('tasks')}>
          {busy && running === 'tasks' ? 'Moving tasks' : 'Move scheduled tasks'}
        </Button>
      )}
    </span>
  )
  const errors = [...setup.errors, ...(readError ? [readError] : [])]
  const line = summary(pluginsLeft, tasksLeft, errors.length === 0)
  const left = line && (
    <Text variant="body-sm" tone="tertiary">
      {line}
    </Text>
  )
  const outcomes = [...(results.plugins ?? []), ...(results.tasks ?? [])]
  const after = (
    <>
      {outcomes.length > 0 && (
        <ul aria-label="Cowork results" className={styles.results}>
          {outcomes.map((r) => (
            <li key={r.id}>
              <Text variant="body-sm" tone={r.outcome === 'failed' ? 'system-destructive' : 'tertiary'}>
                {r.id}: {r.message}
              </Text>
            </li>
          ))}
        </ul>
      )}
      {errors.map((e) => (
        <SettingsError key={e} error={e} />
      ))}
      {error && <SettingsError error={error} />}
    </>
  )
  return frame(layout, left, buttons, after)
}

/** The block's frame: its name over what is left, its buttons, then what came after (results and errors). */
function frame(layout: 'setup' | 'settings', left: ReactNode, buttons: ReactNode, after: ReactNode) {
  if (layout === 'settings')
    return (
      <>
        <div className={settingsStyles.line}>
          <Text variant="body-sm" tone="tertiary">
            Cowork
          </Text>
          <div className={styles.settingsBody}>
            {left}
            {buttons}
          </div>
        </div>
        {after}
      </>
    )
  return (
    <div role="group" aria-label="Cowork" className={styles.block}>
      <Text variant="body-sm" tone="secondary">
        Cowork
      </Text>
      {left}
      {buttons}
      {after}
    </div>
  )
}
