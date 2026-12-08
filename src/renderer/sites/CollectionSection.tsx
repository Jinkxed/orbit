import { Button, HoverTooltip, Input, Text, ToggleGroup, useDropdown } from '@orbit/design-system'
import { Globe, LoaderCircle, MoreHorizontal } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { type CollectionSite, type SiteCollection, shownAddress, titleEditable } from '../../shared/siteCollections'
import { formatWhen } from '../../shared/status'
import { agoWords } from '../agents/words'
import { ColumnHead } from '../board/status'
import dialogStyles from '../dialog.module.css'
import { MenuList, type MenuItem } from '../MenuList'
import { useAction } from '../state/useAction'
import { useCopy } from '../state/useCopy'
import { useInlineEdit } from '../state/useInlineEdit'
import { ChangeAddress } from './ChangeAddress'
import own from './Collections.module.css'
import { RowError, SiteLinks } from './SiteRow'
import styles from './Sites.module.css'

export interface CollectionSectionProps {
  collection: SiteCollection
  now: number
  /** Opens a site's address in the browser; rejects with why. */
  onOpen(key: string): Promise<unknown>
  /** Changes a site's title through its collection; rejects with the server's sentence. */
  onChangeTitle(collectionKey: string, id: string, title: string): Promise<unknown>
  /** Changes a site's address; `confirmed` is the explicit confirm of a change that breaks the old link. */
  onChangeAddress(collectionKey: string, id: string, name: string, confirmed: boolean): Promise<unknown>
  /** A site being landed on (a search result picked): when Mine hides it, the section switches to Everyone. */
  reveal?: string | null
}

const WHOSE = [
  { value: 'mine', label: 'Mine' },
  { value: 'everyone', label: 'Everyone' },
] as const

const THROUGH: Record<SiteCollection['via'], string> = { claude: 'through Claude Code', codex: 'through Codex' }

/**
 * The head's note: which agent's sign-in makes the calls, and how fresh the list is (when it was read, or how old the
 * list kept after a failed read is).
 */
function headNote(c: SiteCollection, now: number): string {
  if (!c.readAt) return THROUGH[c.via]
  return `${c.error ? `as of ${agoWords(c.readAt, now)}` : `Updated ${agoWords(c.readAt, now)}`} · ${THROUGH[c.via]}`
}

/**
 * One site collection (an MCP server's sites, through the CLI that has it): its head with the count, how fresh it is
 * and, when sites say whose they are, a Mine / Everyone switch (Mine first); then its sites, newest first. A collection
 * that could not be read says why in its rows' place, above the list it kept. Nothing here knows a vendor.
 */
export function CollectionSection({ collection: c, now, onOpen, onChangeTitle, onChangeAddress, reveal = null }: CollectionSectionProps) {
  const [chosen, setChosen] = useState<'mine' | 'everyone'>('mine')
  // Drawn as Everyone at once (so the landing finds the row in this render), and kept so after it.
  const revealsOther = c.hasMine && chosen === 'mine' && c.sites.some((s) => s.key === reveal && s.mine !== true)
  useEffect(() => {
    if (revealsOther) setChosen('everyone')
  }, [revealsOther])
  const whose = revealsOther ? 'everyone' : chosen
  const [addressOf, setAddressOf] = useState<CollectionSite | null>(null)
  const sectionRef = useRef<HTMLElement>(null)
  const rows = c.hasMine && whose === 'mine' ? c.sites.filter((s) => s.mine === true) : c.sites
  return (
    <section ref={sectionRef} aria-label={c.label} className={styles.section}>
      <ColumnHead
        icon={
          <span className={`${styles.sectionMark} ${own.quiet}`}>
            <Globe size={14} aria-hidden />
          </span>
        }
        label={c.label}
        count={rows.length}
        note={headNote(c, now)}
        action={
          c.hasMine ? (
            <ToggleGroup aria-label={`Whose sites in ${c.label}`} items={WHOSE} value={whose} onValueChange={(v) => setChosen(v as 'mine' | 'everyone')} />
          ) : undefined
        }
      />
      <ul className={styles.rows}>
        {c.error && (
          <li className={styles.problem}>
            <Text variant="body-sm" tone="system-destructive">
              {c.error}
            </Text>
          </li>
        )}
        {!c.error && rows.length === 0 && (
          <li className={styles.problem}>
            <Text variant="body-sm" tone="tertiary">
              {c.sites.length === 0 ? 'No sites yet' : 'None of these are yours yet'}
            </Text>
          </li>
        )}
        {rows.map((site) => (
          <CollectionRow
            key={site.key}
            site={site}
            now={now}
            canChangeTitle={c.canChangeTitle}
            canChangeAddress={c.canChangeAddress && site.name !== null}
            onOpen={onOpen}
            onChangeTitle={(title) => onChangeTitle(c.key, site.id, title)}
            onChangeAddress={() => setAddressOf(site)}
          />
        ))}
      </ul>
      <ChangeAddress
        site={addressOf}
        breaksLinks={c.addressBreaksLinks}
        onClose={() => setAddressOf(null)}
        onChange={async (name) => {
          const site = addressOf!
          await onChangeAddress(c.key, site.id, name, c.addressBreaksLinks)
          setAddressOf(null)
          // The new link is one keystroke from shared: its row's Copy link takes the focus.
          requestAnimationFrame(() => sectionRef.current?.querySelector<HTMLElement>(`[data-site-key="${CSS.escape(site.key)}"]`)?.focus())
        }}
      />
    </section>
  )
}

/**
 * One site on one line, in the Sites page's columns: its title, its address, whose it is (when not the caller's), when
 * it last changed, then Copy link, Open and a menu of the changes its collection offers. Change title edits in place
 * (Enter saves, Escape cancels); a change being saved shows a spinner where the menu was; a refusal shows the server's
 * sentence under the row.
 */
function CollectionRow({
  site,
  now,
  canChangeTitle,
  canChangeAddress,
  onOpen,
  onChangeTitle,
  onChangeAddress,
}: {
  site: CollectionSite
  now: number
  canChangeTitle: boolean
  canChangeAddress: boolean
  onOpen(key: string): Promise<unknown>
  onChangeTitle(title: string): Promise<unknown>
  onChangeAddress(): void
}) {
  // Open and a change are apart: an Open under way neither hides the menu nor reads as saving.
  const opening = useAction()
  const changing = useAction()
  const { copied, copy } = useCopy(site.url ?? '')
  const edit = useInlineEdit(site.title, (title) => void changing.run(() => onChangeTitle(title)))
  const more = useDropdown<HTMLButtonElement>()
  const items: MenuItem[] = [
    ...(canChangeTitle && titleEditable(site.title) ? [{ label: 'Change title', onSelect: edit.begin }] : []),
    ...(canChangeAddress ? [{ label: 'Change address', onSelect: onChangeAddress }] : []),
  ]
  const owner = site.mine === false && site.owner ? site.owner : ''
  return (
    <li className={styles.row} aria-label={site.title} data-land-key={site.key}>
      <div className={styles.line}>
        <span className={styles.name}>
          <span className={styles.mark}>
            <Globe size={14} aria-hidden />
          </span>
          {edit.editing ? (
            <Input {...edit.inputProps} aria-label={`Title of ${site.title}`} />
          ) : (
            <Text variant="body-md" as="span" tone="primary" className={styles.clip} title={site.title}>
              {site.title}
            </Text>
          )}
        </span>
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.clip} title={site.url ?? undefined}>
          {site.url ? shownAddress(site.url) : 'No address'}
        </Text>
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.clip} title={owner || undefined}>
          {owner}
        </Text>
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.clip} title={formatWhen(site.updatedAt, now)}>
          Updated {agoWords(site.updatedAt, now)}
        </Text>
        <span className={styles.actions}>
          {site.url && <SiteLinks siteKey={site.key} title={site.title} copied={copied} busy={opening.busy} onCopy={copy} onOpen={() => void opening.run(() => onOpen(site.key))} />}
          {changing.busy ? (
            <span className={own.more} role="status" aria-label={`Saving ${site.title}`}>
              <LoaderCircle size={14} className={styles.spinning} aria-hidden />
            </span>
          ) : (
            items.length > 0 && (
              <div ref={more.rootRef} className={dialogStyles.menuRoot}>
                <HoverTooltip content="More" focusable={false}>
                  <Button
                    ref={more.triggerRef}
                    hierarchy="ghost"
                    size="xs"
                    iconOnly
                    startIcon={<MoreHorizontal />}
                    aria-label={`More actions for ${site.title}`}
                    aria-haspopup="menu"
                    aria-expanded={more.open}
                    onClick={() => more.setOpen(!more.open)}
                  />
                </HoverTooltip>
                {more.open && <MenuList label={`Actions for ${site.title}`} items={items} onClose={more.close} className={own.menu} />}
              </div>
            )
          )}
        </span>
      </div>
      <RowError error={changing.error ?? opening.error} copied={copied} />
    </li>
  )
}
