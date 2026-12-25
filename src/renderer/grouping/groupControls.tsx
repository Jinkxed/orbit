import { useDropdown } from '@orbit/design-system'
import { useEffect } from 'react'
import { MoreMenu } from '../MenuList'
import { useAction } from '../state/useAction'
import { useInlineEdit } from '../state/useInlineEdit'

/** Open a new group's name for editing unless it is fixed, as on Night shift. */
export function useGroupCard({
  name,
  onRename,
  naming = false,
  onNamed,
  fixed = false,
}: {
  name: string
  onRename(name: string): Promise<unknown>
  naming?: boolean
  onNamed?: (() => void) | undefined
  fixed?: boolean
}) {
  const action = useAction()
  const edit = useInlineEdit(name, (next) => void action.run(() => onRename(next)), onNamed)
  useEffect(() => {
    if (naming && !fixed) edit.begin()
  }, [naming]) // eslint-disable-line react-hooks/exhaustive-deps
  return { ...action, edit }
}

/** A group card's More menu: Rename (its name opens in place) and Dissolve. */
export function GroupMenu({ name, onRename, onDissolve }: { name: string; onRename(): void; onDissolve(): void }) {
  const more = useDropdown<HTMLButtonElement>()
  return (
    <MoreMenu
      text={name}
      label={`Actions for ${name}`}
      items={[
        { label: 'Rename', onSelect: onRename },
        { label: 'Dissolve', onSelect: onDissolve },
      ]}
      dropdown={more}
    />
  )
}
