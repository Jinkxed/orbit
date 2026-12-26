import { Dropdown, Input, Text, ToggleGroup, useDropdown } from '@orbit/design-system'
import { Globe, LoaderCircle } from 'lucide-react'
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import { type CollectionSite, type SiteCollection, siteGroupKey, titleEditable } from '../../shared/siteCollections'
import { collectionPinKey } from '../../shared/siteGroups'
import { agoWords } from '../agents/words'
import { ColumnHead } from '../board/status'
import dialogStyles from '../dialog.module.css'
import { MenuList, type MenuItem } from '../MenuList'
import type { DropSpot } from '../state/useDragDrop'
import { useInlineEdit } from '../state/useInlineEdit'
import { ChangeAddress } from './ChangeAddress'
import own from './Collections.module.css'
import { litClass, PublishedRow, type RowActions } from './SiteRow'
import styles from './Sites.module.css'
import { createSiteEdits, type SiteEdits, useSiteEdit } from './useSiteEdit'

export interface CollectionSectionProps {
  collection: SiteCollection
  now: number
  /** Opens a site's address in the browser; rejects with why. */
  onOpen(key: string): Promise<unknown>
  /** Changes a site's title through its collection; rejects with the server's sentence. */
  onChangeTitle(collectionKey: string, id: string, title: string, expectedServer: string): Promise<unknown>
  /** Changes a site's address; `confirmed` is the explicit confirm of a change that breaks the old link. */
  onChangeAddress(collectionKey: string, id: string, name: string, confirmed: boolean, expectedServer: string): Promise<unknown>
  /** A site being landed on (a search result picked): when Mine hides it, the section switches to Everyone. */
  reveal?: string | null
  /** Sites listed in one of Chad's groups instead, by siteGroupKey: left out here. */
  grouped?: ReadonlySet<string>
  /** Grouping and pinning actions for this site. */
  rowActions?(site: CollectionSite, pinKey: string): RowActions
  /** Shared with the same rows in Pinned. */
  edits?: SiteEdits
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
export function CollectionSection({ collection: c, now, onOpen, onChangeTitle, onChangeAddress, reveal = null, grouped, rowActions, edits: shared, drop }: CollectionSectionProps) {
  const [edits] = useState(() => shared ?? createSiteEdits())
  const [chosen, setChosen] = useState<'mine' | 'everyone'>('mine')
  const listed = useMemo(() => grouped ? c.sites.filter((s) => !grouped.has(siteGroupKey(c, s))) : c.sites, [c, grouped])
  // Drawn as Everyone at once (so the landing finds the row in this render), and kept so after it.
  const revealsOther = c.hasMine && chosen === 'mine' && listed.some((s) => s.key === reveal && s.mine !== true)
  useEffect(() => {
    if (revealsOther) setChosen('everyone')
  }, [revealsOther])
  const whose = revealsOther ? 'everyone' : chosen
  const rows = useMemo(() => c.hasMine && whose === 'mine' ? listed.filter(s => s.mine === true) : listed, [listed, c.hasMine, whose])
  const sectionRef = useRef<HTMLElement>(null)
  const address = useChangeAddress(onChangeAddress, sectionRef, () => c)
  return (
    <section ref={sectionRef} {...drop?.props} aria-label={c.label} className={litClass(styles.section, drop, styles.dropSection)}>
      <ColumnHead
        className={styles.sectionHead}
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
        {rows.map((site) => {
          const pinKey = collectionPinKey(c, site)
          return (
            <CollectionRow
              key={pinKey}
              pinKey={pinKey}
              edits={edits}
              site={site}
              collection={c}
              now={now}
              onOpen={onOpen}
              onChangeTitle={onChangeTitle}
              onChangeAddress={() => address.open(site, c)}
              {...rowActions?.(site, pinKey)}
            />
          )
        })}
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
  const [of, setOf] = useState<{ collectionKey: string; id: string; pinKey: string; shortcut: boolean } | null>(null)
  // A refresh can retire the dialog and open a new one while a previous save is in flight.
  const generation = useRef(0)
  const collection = of ? collectionOf(of.collectionKey) : undefined
  const candidate = of && collection?.sites.find(s => s.id === of.id)
  const site = candidate && collection && collectionPinKey(collection, candidate) === of.pinKey ? candidate : null
  // A site no longer listed closes the dialog for good: listed again later, it does not reopen by itself.
  const gone = of !== null && site === null
  useEffect(() => {
    if (gone) {
      generation.current++
      setOf(null)
    }
  }, [gone])
  const dialog = (
    <ChangeAddress
      site={site}
      breaksLinks={collection?.addressBreaksLinks ?? false}
      onClose={() => setOf(null)}
      onChange={async (name) => {
        const submitted = generation.current
        await onChangeAddress(collection!.key, site!.id, name, collection!.addressBreaksLinks, collection!.serverIdentity ?? collection!.identity)
        if (submitted !== generation.current) return
        setOf(null)
        // The same site may also appear under Pinned. Return to the row that opened the dialog.
        const selector = `[data-site-key="${CSS.escape(site!.key)}"]${of!.shortcut ? '[data-shortcut]' : ':not([data-shortcut])'}`
        requestAnimationFrame(() => {
          if (submitted === generation.current) scope.current?.querySelector<HTMLElement>(selector)?.focus()
        })
      }}
    />
  )
  function open(site: CollectionSite, collection: SiteCollection, shortcut = false) {
    generation.current++
    setOf({ collectionKey: collection.key, id: site.id, pinKey: collectionPinKey(collection, site), shortcut })
  }
  return { open, dialog }
}

/** Only offer edits supported by this collection and site, including when it appears in a group. */
export function CollectionRow({
  edits,
  pinKey,
  site,
  collection: c,
  now,
  onOpen,
  onChangeTitle,
  onChangeAddress,
  onLeave,
  ...actions
}: {
  edits: SiteEdits
  pinKey: string
  site: CollectionSite
  collection: SiteCollection
  now: number
  onOpen(key: string): Promise<unknown>
  onChangeTitle: CollectionSectionProps['onChangeTitle']
  /** Opens Change address for this site. */
  onChangeAddress(): void
} & RowActions) {
  const changing = useSiteEdit(edits, pinKey, site.title)
  const edit = useInlineEdit(site.title, (title) => void changing.run(() => onChangeTitle(c.key, site.id, title, c.serverIdentity ?? c.identity)))
  const more = useDropdown<HTMLButtonElement>()
  const items: MenuItem[] = [
    ...(c.canChangeTitle && titleEditable(site.title) ? [{ label: 'Change title', onSelect: edit.begin }] : []),
    ...(c.canChangeAddress && site.name !== null ? [{ label: 'Change address', onSelect: onChangeAddress }] : []),
    ...(onLeave ? [{ label: 'Remove from group', onSelect: () => void changing.run(onLeave) }] : []),
  ]
  const owner = site.mine === false && site.owner
  return (
    <PublishedRow
      site={site}
      now={now}
      onOpen={onOpen}
      {...actions}
      linkKey={pinKey}
      editError={changing.error}
      editor={edit.editing ? <Input {...edit.inputProps} aria-label={`Title of ${site.title}`} /> : undefined}
      detail={owner && <span className={styles.clip} title={owner}>By <span>{owner}</span></span>}
      menu={(items.length > 0 || changing.busy) && (
        <div ref={more.rootRef} className={dialogStyles.menuRoot}>
          {changing.busy && (
            <span className={own.saving} role="status" aria-label={`Saving ${site.title}`}>
              <LoaderCircle size={14} className={styles.spinning} aria-hidden />
            </span>
          )}
          <Dropdown
            ref={more.triggerRef}
            size="xs"
            label="Manage"
            aria-label={`Manage ${site.title}`}
            disabled={changing.busy}
            aria-hidden={changing.busy || undefined}
            aria-haspopup="menu"
            aria-expanded={more.open}
            onClick={() => more.setOpen(!more.open)}
          />
          {more.open && <MenuList label={`Actions for ${site.title}`} items={items} onClose={more.close} className={own.menu} />}
        </div>
      )}
    />
  )
}
