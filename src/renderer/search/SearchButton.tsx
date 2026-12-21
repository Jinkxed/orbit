import { Button, VisuallyHidden } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { Search } from 'lucide-react'
import { createContext, useContext, useRef, useState, type Ref } from 'react'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { SearchBar, scopeLabel, type SearchBarProps, type SearchScope } from './Search'
import styles from './Search.module.css'

export const SearchContext = createContext<SearchBarProps | null>(null)

/** The opener owns the dialog so a live scope (including its navigation callbacks) follows its source. */
export function SearchButton({ scope, buttonRef, children }: {
  scope?: SearchScope
  buttonRef?: Ref<HTMLButtonElement>
  children?: string
}) {
  const context = useContext(SearchContext)
  const [open, setOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const previous = useRef<Element | null>(null)
  const label = scope ? `Search ${scopeLabel(scope)}` : 'Search'
  const title = scope ? (typeof scope === 'object' && 'folder' in scope ? `Search sessions in ${scope.folder}` : label) : 'Search Orbit (⌘K)'
  if (!context) return children ?? null
  const show = () => {
    previous.current = document.activeElement
    setOpen(true)
  }
  return (
    <>
      {children ? (
        <button type="button" className={styles.folder} aria-haspopup="dialog" aria-label={title} onClick={show}>{children}</button>
      ) : (
        <Button ref={buttonRef} hierarchy="ghost" size={scope ? 'xs' : 'sm'} iconOnly startIcon={<Search />}
          aria-label={label} aria-haspopup="dialog" aria-keyshortcuts={scope ? undefined : 'Meta+K Control+K'} title={title} onClick={show} />
      )}
      {open && (
        <Dialog.Root open onOpenChange={setOpen}>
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
              <SearchBar {...context} ref={input} initialScope={scope} onDismiss={(picked) => {
                // A result's destination owns focus. Dismissal returns it to the opener.
                if (picked) previous.current = null
                setOpen(false)
              }} />
            </Dialog.Content>
          </DialogPortal>
        </Dialog.Root>
      )}
    </>
  )
}
