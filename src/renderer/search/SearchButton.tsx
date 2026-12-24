import { Button, VisuallyHidden } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { Search } from 'lucide-react'
import { createContext, useCallback, useContext, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { SearchBar, scopeLabel, type SearchBarProps, type SearchScope } from './Search'
import styles from './Search.module.css'

export const SearchContext = createContext<SearchBarProps | null>(null)

/** The opener owns the dialog so a live scope (including its navigation callbacks) follows its source. */
export function SearchButton({ scope, openGlobalRef, children, showLabel }: {
  scope?: SearchScope
  openGlobalRef?: Ref<() => void>
  children?: string
  showLabel?: boolean
}) {
  const context = useContext(SearchContext)
  const [open, setOpen] = useState<'scoped' | 'global' | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const previous = useRef<Element | null>(null)
  const label = scope ? `Search ${scopeLabel(scope)}` : 'Search'
  const title = scope ? (typeof scope === 'object' && 'folder' in scope ? `Search sessions in ${scope.folder}` : label) : 'Search Orbit (⌘K)'
  const show = useCallback((mode: 'scoped' | 'global') => {
    previous.current = document.activeElement
    setOpen(mode)
  }, [])
  useImperativeHandle(openGlobalRef, () => () => show('global'), [show])
  if (!context) return children ?? null
  const openFromButton = () => show('scoped')
  return (
    <>
      {children ? (
        <button type="button" className={styles.folder} aria-haspopup="dialog" aria-label={title} onClick={openFromButton}>{children}</button>
      ) : (
        <Button hierarchy={showLabel ? 'secondary' : 'ghost'} size={scope && !showLabel ? 'xs' : 'sm'} iconOnly={!showLabel} startIcon={<Search />}
          aria-label={label} aria-haspopup="dialog" aria-keyshortcuts={openGlobalRef ? 'Meta+K Control+K' : undefined} title={title} onClick={openFromButton}>
          {showLabel && label}
        </Button>
      )}
      {open && (
        <Dialog.Root open onOpenChange={(showing) => { if (!showing) setOpen(null) }}>
          <DialogPortal>
            <Dialog.Overlay className={dialog.overlay} />
            <Dialog.Content className={styles.palette} aria-describedby={undefined}
              onOpenAutoFocus={(e) => {
                e.preventDefault()
                input.current?.focus()
              }}
              onCloseAutoFocus={(e) => {
                e.preventDefault()
                if (previous.current instanceof HTMLElement) previous.current.focus()
              }}
              onEscapeKeyDown={(e) => { if (e.isComposing) e.preventDefault() }}>
              <Dialog.Title asChild><VisuallyHidden>Search Orbit</VisuallyHidden></Dialog.Title>
              <SearchBar {...context} ref={input} initialScope={open === 'global' ? undefined : scope} onDismiss={(picked) => {
                // A result's destination owns focus. Dismissal returns it to the opener.
                if (picked) previous.current = null
                setOpen(null)
              }} />
            </Dialog.Content>
          </DialogPortal>
        </Dialog.Root>
      )}
    </>
  )
}
