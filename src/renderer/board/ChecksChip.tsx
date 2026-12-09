import { Button, DropdownMenu, DropdownMenuList, HoverTooltip, Text, useDropdown } from '@orbit/design-system'
import { Check, ListChecks, X } from 'lucide-react'
import { plural } from '../../shared/text'
import type { CheckRef } from '../../shared/types'
import { useAction } from '../state/useAction'
import styles from './ChecksChip.module.css'

/**
 * The checks a session made ("after the update, try X"), on that session's card: a mark and a count in the foot line's
 * own quiet color. Hover lists each one's text. A click opens a list, one row per check, with a tick (close) and a cross
 * (dismiss, it was not needed). No checks, nothing.
 */
export function ChecksChip({
  checks,
  compact = false,
  onClose,
  onDismiss,
}: {
  checks?: CheckRef[]
  /** Only the count shows (a side-session row, where the title needs the room); the name and the hover stay full. */
  compact?: boolean
  onClose(id: string): void
  onDismiss(id: string): void
}) {
  const menu = useDropdown()
  if (!checks?.length) return null
  const name = plural(checks.length, 'check', 'checks')
  return (
    <span ref={menu.rootRef} className={styles.chip} onClick={(e) => e.stopPropagation()}>
      <HoverTooltip
        inline
        focusable={false}
        hoverDelayMs={300}
        content={
          menu.open ? null : (
            <ul className={styles.list}>
              {checks.map((c) => (
                <li key={c.id}>{c.text}</li>
              ))}
            </ul>
          )
        }
      >
        <button
          ref={menu.triggerRef}
          type="button"
          className={styles.face}
          aria-haspopup="menu"
          aria-expanded={menu.open}
          aria-label={name}
          onClick={() => menu.setOpen(!menu.open)}
        >
          <ListChecks size={12} aria-hidden />
          <Text variant="body-xs" as="span" tone="inherit" className={styles.words}>
            {compact ? checks.length : name}
          </Text>
        </button>
      </HoverTooltip>
      {menu.open && (
        <DropdownMenu className={styles.menu} onKeyDown={menu.onMenuKeyDown}>
          <DropdownMenuList role="list" aria-label="Checks">
            {checks.map((c) => (
              <li key={c.id} className={styles.row}>
                <Text variant="body-xs" as="span" className={styles.line}>
                  {c.text}
                </Text>
                <HoverTooltip content="Close" focusable={false}>
                  <Button hierarchy="ghost" size="xs" iconOnly startIcon={<Check />} aria-label={`Close ${c.text}`} onClick={() => { menu.close(); onClose(c.id) }} />
                </HoverTooltip>
                <HoverTooltip content="Dismiss" focusable={false}>
                  <Button hierarchy="ghost" size="xs" iconOnly startIcon={<X />} aria-label={`Dismiss ${c.text}`} onClick={() => { menu.close(); onDismiss(c.id) }} />
                </HoverTooltip>
              </li>
            ))}
          </DropdownMenuList>
        </DropdownMenu>
      )}
    </span>
  )
}

/**
 * A card's checks chip, wired to the bridge: a tick closes the check, a cross dismisses it; main then tells every window.
 * One that fails says why beside the chip (useAction), so the check is not left on the card unexplained. Shown only for
 * a row with checks (its callers leave it out otherwise).
 */
export function CardChecks({ checks, compact }: { checks: CheckRef[]; compact?: boolean }) {
  const { run, error } = useAction()
  return (
    <>
      <ChecksChip
        checks={checks}
        compact={compact}
        onClose={(id) => void run(() => window.orbit.todos.close(id, 'closed'))}
        onDismiss={(id) => void run(() => window.orbit.todos.close(id, 'dismissed'))}
      />
      {error && (
        <Text variant="body-xs" as="span" tone="system-destructive" role="alert" className={styles.error} title={error}>
          {error}
        </Text>
      )}
    </>
  )
}
