import { Button, HStack, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { useState } from 'react'
import { errorMessage } from '../../shared/errors'
import { plural } from '../../shared/text'
import type { KeptWorktree } from '../../shared/types'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import styles from './WorktreeConfirm.module.css'

export interface WorktreeConfirmProps {
  /** The worktree a done card left behind; the dialog is open while set. */
  kept: KeptWorktree | null
  /** Keep worktree, Escape or a click outside: the worktree stays as it is. */
  onKeep(): void
  /** Remove anyway; the caller closes the dialog once it resolves, and a rejection keeps it open with its message. */
  onRemove(): Promise<unknown>
}

/** What removing the worktree would lose, in plain words, one line per nonzero count. */
export function keptReasons({ uncommitted, unsaved, running, branch }: KeptWorktree): string[] {
  const on = branch ? ` on ${branch}` : ''
  return [
    uncommitted > 0 && plural(uncommitted, 'uncommitted file', 'uncommitted files'),
    unsaved > 0 && `${plural(unsaved, 'commit', 'commits')}${on} that ${unsaved === 1 ? 'is' : 'are'} on no other branch or remote`,
    running > 0 && `${plural(running, 'process', 'processes')} still running in it`,
  ].filter((r): r is string => r !== false)
}

/** Asks before removing a done card's worktree that still holds work. Keeping it is the default. */
export function WorktreeConfirm({ kept, onKeep, onRemove }: WorktreeConfirmProps) {
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Escape and a click outside keep the worktree, except while a removal is in flight: its outcome shows here.
  const keep = () => {
    if (removing) return
    setError(null)
    onKeep()
  }

  const remove = async () => {
    setRemoving(true)
    setError(null)
    try {
      await onRemove()
    } catch (err) {
      setError(errorMessage(err, 'Could not remove the worktree.'))
    } finally {
      setRemoving(false)
    }
  }

  return (
    <Dialog.Root open={kept !== null} onOpenChange={(open) => !open && keep()}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${styles.content}`}>
          {kept && (
            <VStack gap="padding-2xl">
              <Dialog.Title asChild>
                <Text variant="heading-h3" as="h2">
                  {`Remove worktree ${kept.name}?`}
                </Text>
              </Dialog.Title>
              <Dialog.Description asChild>
                <VStack gap="gap-lg">
                  <Text variant="body-sm">This worktree still has:</Text>
                  <ul className={styles.reasons}>
                    {keptReasons(kept).map((reason) => (
                      <Text key={reason} as="li" variant="body-sm">
                        {reason}
                      </Text>
                    ))}
                  </ul>
                  <Text variant="body-sm">Removing it deletes them.</Text>
                </VStack>
              </Dialog.Description>
              {error && (
                <Text variant="body-sm" tone="system-destructive" role="alert">
                  {error}
                </Text>
              )}
              <HStack gap="gap-lg" justify="end">
                <Button hierarchy="secondary" size="sm" autoFocus disabled={removing} onClick={keep}>
                  Keep worktree
                </Button>
                <Button hierarchy="destructive" size="sm" disabled={removing} onClick={() => void remove()}>
                  Remove anyway
                </Button>
              </HStack>
            </VStack>
          )}
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}
