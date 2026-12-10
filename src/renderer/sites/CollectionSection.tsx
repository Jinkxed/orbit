import { Button, HoverTooltip, Input, Text, ToggleGroup, useDropdown } from '@orbit/design-system'
import { Globe, LoaderCircle, MoreHorizontal } from 'lucide-react'
import { type RefObject, useEffect, useRef, useState } from 'react'
import { type CollectionSite, type SiteCollection, shownAddress, siteGroupKey, titleEditable } from '../../shared/siteCollections'
import { formatWhen } from '../../shared/status'
import { agoWords } from '../agents/words'
import { ColumnHead } from '../board/status'
import dialogStyles from '../dialog.module.css'
import { MenuList, type MenuItem } from '../MenuList'
import { useAction } from '../state/useAction'
import type { DropSpot } from '../state/useDragDrop'
import { useCopy } from '../state/useCopy'
import { useInlineEdit } from '../state/useInlineEdit'
import { ChangeAddress } from './ChangeAddress'
import own from './Collections.module.css'
import { litClass, RowError, type RowDrag, rowClass, SiteLinks } from './SiteRow'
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
  /** Sites listed in one of Chad's groups instead, by siteGroupKey: left out here. */
  grouped?: ReadonlySet<string>
  /** A row's part in grouping sites (useSiteDrag). */
  rowDrag?(site: CollectionSite): RowDrag
  /** Makes the section a drop target: a grouped site dropped on it leaves its group. */
  drop?: DropSpot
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
 * and, when sites say whose they are, a Mine / Everyone switch (Mine first); then its sites, newest first, less those
 * in one of Chad's groups. A collection that could not be read says why in its rows' place, above the list it kept.
 * Nothing here knows a vendor.
 */
export function CollectionSection({ collection: c, now, onOpen, onChangeTitle, onChangeAddress, reveal = null, grouped, rowDrag, drop }: CollectionSectionProps) {
  const [chosen, setChosen] = useState<'mine' | 'everyone'>('mine')
  const listed = grouped ? c.sites.filter((s) => !grouped.has(siteGroupKey(c, s))) : c.sites
  // Drawn as Everyone at once (so the landing finds the row in this render), and kept so after it.
  const revealsOther = c.hasMine && chosen === 'mine' && listed.some((s) => s.key === reveal && s.mine !== true)
  useEffect(() => {
    if (revealsOther) setChosen('everyone')
  }, [revealsOther])
  const whose = revealsOther ? 'everyone' : chosen
  const rows = c.hasMine && whose === 'mine' ? listed.filter((s) => s.mine === true) : listed
  const sectionRef = useRef<HTMLElement>(null)
  const address = useChangeAddress(onChangeAddress, sectionRef, () => c)
  return (
    <section ref={sectionRef} {...drop?.props} aria-label={c.label} className={litClass(styles.section, drop, styles.dropSection)}>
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
        {/* Every site moved to a group, or every one of mine, leaves nothing to say here. */}
        {!c.error && rows.length === 0 && (c.sites.length === 0 || (listed.length > 0 && !c.sites.some((s) => s.mine === true))) && (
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
            collection={c}
            now={now}
            onOpen={onOpen}
            onChangeTitle={onChangeTitle}
            onChangeAddress={() => address.open(site, c)}
            {...rowDrag?.(site)}
          />
        ))}
      </ul>
      {address.dialog}
    </section>
  )
}

/**
 * One Change address dialog for the rows within `scope`: open(site, collection) shows it for that site; once its change
 * is saved it closes and the site's Copy link takes the focus, the new link one keystroke from shared. The site and its
 * collection are read through `collectionOf` at each render, so a refresh while it is open (a changed link policy, say)
 * reaches the warning, the confirm and what is sent together; a site no longer listed closes it.
 */
export function useChangeAddress(
  onChangeAddress: CollectionSectionProps['onChangeAddress'],
  scope: RefObject<HTMLElement | null>,
  collectionOf: (key: string) => SiteCollection | undefined,
) {
  const [of, setOf] = useState<{ collectionKey: string; id: string } | null>(null)
  const collection = of ? collectionOf(of.collectionKey) : undefined
  const site = (of && collection?.sites.find((s) => s.id === of.id)) ?? null
  // A site no longer listed closes the dialog for good: listed again later, it does not reopen by itself.
  const gone = of !== null && site === null
  useEffect(() => {
    if (gone) setOf(null)
  }, [gone])
  const dialog = (
    <ChangeAddress
      site={site}
      breaksLinks={collection?.addressBreaksLinks ?? false}
      onClose={() => setOf(null)}
      onChange={async (name) => {
        await onChangeAddress(collection!.key, site!.id, name, collection!.addressBreaksLinks)
        setOf(null)
        requestAnimationFrame(() => scope.current?.querySelector<HTMLElement>(`[data-site-key="${CSS.escape(site!.key)}"]`)?.focus())
      }}
    />
  )
  return { open: (site: CollectionSite, collection: SiteCollection) => setOf({ collectionKey: collection.key, id: site.id }), dialog }
}

/**
 * One site of a collection on one line, in the Sites page's columns: its title, its address, whose it is (when not the
 * caller's), when it last changed, then Copy link, Open and a menu of the changes its collection offers. Change title
 * edits in place (Enter saves, Escape cancels); Change address asks for its dialog (useChangeAddress); a change being saved shows a spinner
 * where the menu was; a refusal shows the server's sentence under the row. It lists the same in one of Chad's groups.
 */
export function CollectionRow({
  site,
  collection: c,
  now,
  onOpen,
  onChangeTitle,
  onChangeAddress,
  drag,
  drop,
  onLeave,
}: {
  site: CollectionSite
  collection: SiteCollection
  now: number
  onOpen(key: string): Promise<unknown>
  onChangeTitle: CollectionSectionProps['onChangeTitle']
  /** Opens Change address for this site. */
  onChangeAddress(): void
} & RowDrag) {
  // Open and a change are apart: an Open under way neither hides the menu nor reads as saving.
  const opening = useAction()
  const changing = useAction()
  const { copied, copy } = useCopy(site.url ?? '')
  const edit = useInlineEdit(site.title, (title) => void changing.run(() => onChangeTitle(c.key, site.id, title)))
  const more = useDropdown<HTMLButtonElement>()
  const items: MenuItem[] = [
    ...(c.canChangeTitle && titleEditable(site.title) ? [{ label: 'Change title', onSelect: edit.begin }] : []),
    ...(c.canChangeAddress && site.name !== null ? [{ label: 'Change address', onSelect: onChangeAddress }] : []),
    ...(onLeave ? [{ label: 'Remove from group', onSelect: () => void changing.run(onLeave) }] : []),
  ]
  const owner = site.mine === false && site.owner ? site.owner : ''
  return (
    <li {...(edit.editing ? {} : drag)} {...drop?.props} className={rowClass(drop)} aria-label={site.title} data-land-key={site.key}>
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
