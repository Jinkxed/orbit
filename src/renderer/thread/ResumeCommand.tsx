import { Button, HStack, Text } from '@orbit/design-system'
import { useCopy } from '../state/useCopy'
import styles from './ResumeCommand.module.css'

/** The command that resumes a session in a terminal, after its lead-in (`lead`), with a button that copies it. */
export function ResumeCommand({ command, lead }: { command: string; lead: string }) {
  const { copied, copy } = useCopy(command)
  return (
    <HStack gap="gap-sm" align="center" wrap>
      <Text variant="body-sm" tone="tertiary">
        {lead}
      </Text>
      <Text variant="body-sm" as="code" className={styles.command}>
        {command}
      </Text>
      <Button hierarchy="ghost" size="xs" aria-label={`Copy ${command}`} onClick={copy}>
        {copied === 'yes' ? 'Copied' : 'Copy'}
      </Button>
      {copied === 'failed' && (
        <Text variant="body-xs" tone="system-destructive" role="alert">
          Could not copy
        </Text>
      )}
    </HStack>
  )
}
