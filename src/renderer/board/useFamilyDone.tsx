import { Button, HStack, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { useEffect, useRef, useState } from 'react'
import type { SessionFamily } from '../../shared/outside'
import type { OutsideRow } from '../../shared/types'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { useAction } from '../state/useAction'
import type { useOrbit } from '../state/useOrbit'
import { sideCount } from './SessionCard'

type Save = ReturnType<typeof useOrbit>['setRowDone']
export type OnMarked = (rows: readonly OutsideRow[]) => void
type Prompt = { cardKey: string; onMarked?: OnMarked }

/** A card's top check can finish the whole family, even if the parent was already marked done on its own. */
export function useFamilyDone(families: SessionFamily[], save: Save) {
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const setDone = async (row: OutsideRow, done: boolean, onMarked?: OnMarked) => {
    const top = families.find((f) => f.row.id === row.id)
    if (top?.children.some((c) => !c.placement.done)) setPrompt({ cardKey: row.cardKey, onMarked })
    else await save({ row, done }, done ? onMarked : undefined)
  }

  // Follow the card while the question is open. Its rows can change, including an outside session becoming a run.
  const family = prompt && families.find((f) => f.row.cardKey === prompt.cardKey)
  useEffect(() => {
    if (prompt && !family) setPrompt(null)
  }, [prompt, family])
  const confirm = family && <FamilyDoneConfirm family={family} save={save} close={() => setPrompt(null)} onMarked={prompt.onMarked} />
  return { setDone, confirm }
}

function FamilyDoneConfirm({ family, save, close, onMarked }: { family: SessionFamily; save: Save; close(): void; onMarked?: OnMarked }) {
  const { busy, error, run } = useAction()
  const opener = useRef(document.activeElement)
  const { row, ownPlacement } = family
  const open = family.children.filter((c) => !c.placement.done)
  const working = ownPlacement.column === 'working' || open.some((c) => c.placement.column === 'working')
  const marked: OnMarked = (rows) => {
    close()
    onMarked?.(rows)
  }
  const markAll = () => {
    const rows = open.map((c) => c.row)
    if (!ownPlacement.done) rows.unshift(row)
    void run(() => save({ rows }, marked))
  }

  return (
    <Dialog.Root open onOpenChange={(show) => !show && !busy && close()}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content
          className={`${dialog.content} ${dialog.confirm}`}
          onCloseAutoFocus={(e) => {
            if (opener.current instanceof HTMLElement && opener.current.isConnected) {
              e.preventDefault()
              opener.current.focus()
            }
          }}
        >
          <VStack gap="padding-2xl">
            <Dialog.Title asChild>
              <Text variant="heading-h3" as="h2">
                {ownPlacement.done ? 'Finish the side sessions?' : 'Mark side sessions done too?'}
              </Text>
            </Dialog.Title>
            <Dialog.Description asChild>
              <Text variant="body-sm">
                {ownPlacement.done ? 'The parent is already done. ' : ''}
                This card has {sideCount(open.length)} still open.
                {working && ' Running sessions will keep working.'}
              </Text>
            </Dialog.Description>
            {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
            <HStack gap="gap-lg" justify="end">
              <Button hierarchy="ghost" disabled={busy} onClick={close}>Cancel</Button>
              <Button hierarchy="secondary" disabled={busy} onClick={() => void run(() => save({ row, done: !ownPlacement.done }, ownPlacement.done ? close : marked))}>
                {ownPlacement.done ? 'Reopen parent' : 'Parent only'}
              </Button>
              <Button hierarchy="primary" disabled={busy || !open.length} onClick={markAll}>Mark all done</Button>
            </HStack>
          </VStack>
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}
