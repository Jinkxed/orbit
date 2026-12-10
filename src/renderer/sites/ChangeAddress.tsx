import { Button, Field, HStack, Input, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { useEffect, useState } from 'react'
import { type CollectionSite, previewAddress, shownAddress } from '../../shared/siteCollections'
import { DialogPortal } from '../DialogPortal'
import { useAction } from '../state/useAction'
import dialog from '../dialog.module.css'
import own from './Collections.module.css'

export interface ChangeAddressProps {
  /** The site whose address changes; the dialog is open while set. */
  site: CollectionSite | null
  /** Whether the change breaks the old link: the dialog says so and the confirm says it outright. */
  breaksLinks: boolean
  onClose(): void
  /** Changes the address; the dialog closes when it resolves and shows why when it rejects. */
  onChange(name: string): Promise<unknown>
}

/**
 * Change address: a field holding the site's current name, the new address it makes beneath (when the address holds the
 * name exactly once), and, when the old link stops working, a warning and a confirm that names it. The confirm is
 * disabled until the name changes.
 */
export function ChangeAddress({ site, breaksLinks, onClose, onChange }: ChangeAddressProps) {
  // While a change is saved, Escape and a click outside leave the dialog open: its outcome shows here.
  const [saving, setSaving] = useState(false)
  return (
    <Dialog.Root open={site !== null} onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${own.dialog}`}>
          {site && <Form key={site.key} site={site} breaksLinks={breaksLinks} onClose={onClose} onChange={onChange} onSaving={setSaving} />}
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}

function Form({
  site,
  breaksLinks,
  onClose,
  onChange,
  onSaving,
}: {
  site: CollectionSite
  breaksLinks: boolean
  onClose(): void
  onChange(name: string): Promise<unknown>
  onSaving(saving: boolean): void
}) {
  const current = site.name ?? ''
  // Untouched, the field follows the site's name (renamed elsewhere while open, it shows the new one and stays
  // unchanged, so Enter never sends the old one back); once typed in, it keeps what was typed.
  const [draft, setName] = useState<string | null>(null)
  const name = draft ?? current
  const { run, busy: saving, error } = useAction()
  useEffect(() => onSaving(saving), [saving, onSaving])
  const next = name.trim()
  const changed = next !== '' && next !== current
  const preview = changed ? previewAddress(site.url, site.name, next) : null
  const save = () => (changed ? run(() => onChange(next)) : Promise.resolve(false))

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <VStack gap="padding-2xl">
        <Dialog.Title asChild>
          <Text variant="heading-h3" as="h2">
            Change address
          </Text>
        </Dialog.Title>
        <VStack gap="gap-lg">
          <Field label="Address name">
            <Input value={name} autoFocus disabled={saving} spellCheck={false} onChange={(e) => setName(e.target.value)} />
          </Field>
          {preview && (
            <Text variant="body-sm" tone="tertiary" className={own.preview}>
              {shownAddress(preview)}
            </Text>
          )}
          <Dialog.Description asChild>
            <Text variant="body-sm">
              {breaksLinks ? 'The old link will stop working. Anyone who has it will need the new one.' : 'The old link keeps working.'}
            </Text>
          </Dialog.Description>
          {error && (
            <Text variant="body-sm" tone="system-destructive" role="alert">
              {error}
            </Text>
          )}
        </VStack>
        <HStack gap="gap-lg" justify="end">
          <Button hierarchy="secondary" size="sm" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" hierarchy={breaksLinks ? 'destructive' : 'primary'} size="sm" disabled={!changed || saving}>
            {breaksLinks ? 'Change Address and Break Old Link' : 'Change Address'}
          </Button>
        </HStack>
      </VStack>
    </form>
  )
}
