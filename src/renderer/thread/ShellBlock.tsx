import { Button, HStack, Text } from '@orbit/design-system'
import { memo } from 'react'
import { shellOutput, type ShellRun } from '../../shared/shell'
import md from './Markdown.module.css'
import styles from './ThreadView.module.css'

export interface ShellBlockProps {
  /** As Chad typed it, after the `!`; null for output recorded without its command. */
  command: string | null
  stdout: string
  /** Stderr, with how a failed command ended (shellOutput). */
  stderr: string
  /** Still running: its output so far shows, and a line says it runs. */
  running?: boolean
  /** Stops it while it runs (a Stop beside "Running"), whatever the composer's Stop does meanwhile. */
  onStop?: (() => void) | undefined
}

/**
 * A shell command Chad ran himself (`!cmd`, here or in Claude Code) and its output: the command on the right as he
 * typed it, like his messages, and the output under it as an agent's code block shows (stdout, then stderr).
 * Memoized: a finished command's block stays put while another streams.
 */
export const ShellBlock = memo(function ShellBlock({ command, stdout, stderr, running = false, onStop }: ShellBlockProps) {
  return (
    <div className={styles.shell}>
      {command !== null && (
        <div className={styles.user}>
          <div className={styles.userMessage}>
            <Text variant="body-md" tone="inherit" className={styles.userText}>
              {`! ${command}`}
            </Text>
          </div>
        </div>
      )}
      <ShellOutput stdout={stdout} stderr={stderr} />
      {running && (
        <HStack gap="gap-xs" align="center">
          <Text variant="body-xs" tone="tertiary" role="status">
            Running
          </Text>
          {onStop && (
            <Button hierarchy="ghost" size="xs" onClick={onStop}>
              Stop command
            </Button>
          )}
        </HStack>
      )}
    </div>
  )
})

/** A command Orbit keeps (running, or waiting for the next message), as the agent will read it. Memoized on the run. */
export const RunBlock = memo(function RunBlock({ run, onStop }: { run: ShellRun; onStop?: (runId: string) => void }) {
  return <ShellBlock command={run.command} {...shellOutput(run)} running={run.running} onStop={onStop && (() => onStop(run.id))} />
})

/** A command's output as an agent's code block shows: stdout, then stderr; nothing when it printed none. */
export function ShellOutput({ stdout, stderr }: { stdout: string; stderr: string }) {
  const output = [stdout, stderr].filter(Boolean).join('\n')
  if (!output) return null
  return (
    <div className={md.markdown}>
      <pre className={`${md.pre} ${styles.shellOutput}`} tabIndex={0} role="region" aria-label="Command output">
        <code>{output}</code>
      </pre>
    </div>
  )
}
