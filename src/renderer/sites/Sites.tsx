import { SearchButton } from '../search/SearchButton'
import { Button, HoverTooltip, Text, ToggleGroup } from '@orbit/design-system'
import { ArrowUpRight, Pin, RefreshCw } from 'lucide-react'
import { useContext, useMemo, useRef, useState } from 'react'
import { type CollectionSite, type SiteCollection, shownAddress, siteGroupKey } from '../../shared/siteCollections'
import { EMPTY_SITE_LAYOUT, collectionPinKey, isSiteKey, sitePinIndex, type SiteGroup, type SiteLayout, type SitePin } from '../../shared/siteGroups'
import type { Site, SiteList, SiteSession, SiteSourceId } from '../../shared/sites'
import { SITE_SOURCES } from '../../shared/sites'
import type { OrbitBridge, Provider } from '../../shared/types'
import { HOST, HOST_COLOR, HostMark } from '../board/brands'
import { HostFilter } from '../board/HostFilter'
import { ColumnHead, PinButton } from '../board/status'
import { OpenExternal } from '../openExternal'
import { useAction } from '../state/useAction'
import { useLandOn } from '../state/useFocusFlash'
import type { LandOn } from '../state/useFocusFlash'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { CollectionRow, CollectionSection, type CollectionSectionProps, useChangeAddress } from './CollectionSection'
import { GroupSection } from '../grouping/GroupSection'
import { byTitle } from './siteOrder'
import { litClass, SiteRow } from './SiteRow'
import styles from './Sites.module.css'
import { useSiteDrag } from './useSiteDrag'

export interface SitesProps {
  /** Published sites and unreadable sources, in main's order; null until the first read. */
  sites: SiteList | null
  /** Why the last read failed and why the latest refresh failed, each a line; empty when neither did. */
  errors: string[]
  /** The host filter, at the head's right: only that provider's sites (and its sources' problems) show; null shows all. */
  host: Provider | null
  /** Sets the host filter (the board's too). */
  onHost(host: Provider | null): void
  now: number
  /** A fetch of the network sources runs (arriving, or Refresh): the button spins, and the page claims no emptiness. */
  fetching: boolean
  /** Fetches the network sources again, replacing a fetch still running. */
  onRefresh(): Promise<unknown>
  /** Opens a site's address in the browser; rejects with why. */
  onOpen(key: string): Promise<unknown>
  /** Shows the session that published a site, in Orbit. */
  onGoTo(session: SiteSession): void
  /** Changes a collection site's title through its collection (site MCPs); rejects with the server's sentence. */
  onChangeTitle: CollectionSectionProps['onChangeTitle']
  /** Changes a collection site's address; `confirmed` confirms a change that breaks the old link. */
  onChangeAddress: CollectionSectionProps['onChangeAddress']
  /** Chad's groups of sites, and which group each grouped site is in; null until first read (no site lists until then). */
  layout: SiteLayout | null
  /**
   * The groups could not be read and none were before: the sites list in their own sections, with nothing to drag or
   * drop, so no change can move a site out of a group the page cannot show. Refresh reads them again.
   */
  groupsUnreadable?: boolean
  /** Changes local site groups and pins. Each action rejects with a reason. */
  groups: Pick<OrbitBridge['sites'], 'group' | 'join' | 'leave' | 'renameGroup' | 'ungroup' | 'pin'>
  /** A site to land on (a search result picked, by its key): it flashes once the tab lists it. */
  focus?: LandOn | null
  /** The landing was handled, so a later return to the tab does not repeat it. */
  onFocused?(): void
}

const SOURCE_IDS = Object.keys(SITE_SOURCES) as SiteSourceId[]

const ORDER = [
  { value: 'recent', label: 'Recent' },
  { value: 'title', label: 'Title' },
] as const

/** A site in one of Chad's groups, by the key its group holds it by: a source's, or a collection's with its collection. */
type Member = { key: string } & ({ kind: 'source'; site: Site } | { kind: 'collection'; site: CollectionSite; collection: SiteCollection })

/** A group's order: newest update first (a site that does not say when, last), then by title. */
const newestMemberFirst = (a: Member, b: Member): number =>
  (b.site.updatedAt ?? '').localeCompare(a.site.updatedAt ?? '') || a.site.title.localeCompare(b.site.title)

/**
 * Which group each listed site shows in: its group, while at least two of that group's sites are listed (one deleted at
 * its provider leaves the other in its own section, never a group of one); null for none.
 */
function shownGroups(sites: SiteList | null, membership: SiteLayout['groupOf']): (key: string) => string | null {
  const listed = [...(sites?.sites ?? []).map((s) => s.key), ...(sites?.collections ?? []).flatMap((c) => c.sites.map((s) => siteGroupKey(c, s)))]
  const counts = new Map<string, number>()
  for (const key of listed) {
    const id = membership[key]
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return (key) => {
    const id = membership[key]
    return id !== undefined && (counts.get(id) ?? 0) >= 2 ? id : null
  }
}

/**
 * Each of Chad's groups with the sites in it that show under the host filter, in the order he made them; a group with
 * none showing is left out.
 */
function groupMembers(sites: SiteList | null, groups: SiteGroup[], groupOf: (key: string) => string | null, host: Provider | null, alphabetical: boolean): { group: SiteGroup; members: Member[] }[] {
  const byGroup = new Map<string, Member[]>(groups.map((g) => [g.id, []]))
  const add = (m: Member) => byGroup.get(groupOf(m.key) ?? '')?.push(m)
  for (const site of sites?.sites ?? []) if (host === null || site.provider === host) add({ key: site.key, kind: 'source', site })
  for (const collection of sites?.collections ?? []) {
    if (host === null || collection.via === host) {
      for (const site of collection.sites) add({ key: siteGroupKey(collection, site), kind: 'collection', site, collection })
    }
  }
  const compare = alphabetical ? (a: Member, b: Member) => byTitle(a.site, b.site) : newestMemberFirst
  return groups.map((group) => ({ group, members: byGroup.get(group.id)!.sort(compare) })).filter((g) => g.members.length > 0)
}

/**
 * The Sites tab: the pages Chad's agents published. First Chad's own groups of sites, in the order he made them (a site
 * dragged onto another makes one, onto a group joins it, onto any other section leaves it: useSiteDrag); then one
 * section per site collection (an MCP server the user installed that meets Orbit's site contract: the sites the user's
 * own team publishes, the only ones Orbit manages), then one section per source in SITE_SOURCES' order, rows in main's
 * order by default (newest first). A grouped site lists only in its group, with the row and actions it has in its own section. Each source section hides
 * when it has nothing to show (one whose sites are all in groups keeps its head, and its Manage link); a source that could not be read says so in its section's place; with nothing at all, one
 * quiet line. Source sections manage nothing (each links to the provider's
 * own gallery); a collection changes a site's title or address when its server offers it.
 */
export function Sites({
  sites: read,
  errors,
  host,
  onHost,
  now,
  fetching,
  onRefresh,
  onOpen,
  onGoTo,
  onChangeTitle,
  onChangeAddress,
  layout: layoutRead,
  groupsUnreadable = false,
  groups,
  focus = null,
  onFocused,
}: SitesProps) {
  const [alphabetical, setAlphabetical] = useState(false)
  // Nothing lists before the groups are read, so a grouped site never shows in its own section first and then moves
  // (and a landing never finds it there).
  const sites = layoutRead === null && !groupsUnreadable ? null : read
  const layout = layoutRead ?? EMPTY_SITE_LAYOUT
  const canGroup = layoutRead !== null
  const openExternal = useContext(OpenExternal)
  const pageRef = useRef<HTMLDivElement>(null)
  // A drop's failure shows under the page's head; a group a drop just made opens its name.
  const dropping = useAction()
  const [naming, setNaming] = useState<string | null>(null)
  // Moving between drop targets should only change the highlight, never re-sort the lists.
  const groupOf = useMemo(() => shownGroups(sites, layout.groupOf), [sites, layout.groupOf])
  const drag = useSiteDrag({ ...groups, groupOf, run: dropping.run, onGrouped: (g) => setNaming(g.id) })
  const grouped = useMemo(() => new Set(Object.keys(layout.groupOf).filter((key) => groupOf(key) !== null)), [layout.groupOf, groupOf])
  const pinned = useMemo(() => new Set(layout.pinned), [layout.pinned])
  const hasPins = pinned.size > 0
  const resolvePins = useMemo(() => sites && hasPins ? sitePinIndex(sites) : null, [sites, hasPins])
  const shortcuts = useMemo(() => resolvePins?.(pinned, host) ?? [], [resolvePins, pinned, host])
  // A row drags as its site (by the key its group holds it by); one in no group also takes a dragged site, to make a
  // group of the two; one in a group offers Remove from group.
  const rowActions = (key: string, pinKey = key) => {
    if (!canGroup) return {}
    const group = groupOf(key)
    return {
      pinned: pinned.has(pinKey),
      onPin: isSiteKey(pinKey) ? (value: boolean) => groups.pin(pinKey, value) : undefined,
      drag: drag.source(key),
      ...(group === null ? { drop: drag.item(key) } : { onLeave: () => groups.leave(key) }),
    }
  }
  // A section takes a grouped site dropped on it, out of its group.
  const sectionDrop = (id: string) => (canGroup ? drag.section(id) : undefined)
  // Change address for a group's collection sites (each collection's own section has its own).
  const address = useChangeAddress(onChangeAddress, pageRef, (key) => sites?.collections.find((c) => c.key === key))
  const shownGroupList = useMemo(() => groupMembers(sites, layout.groups, groupOf, host, alphabetical), [sites, layout.groups, groupOf, host, alphabetical])
  // The filter goes by each site's own provider, so a source whose sites come from several providers narrows too; a
  // source's problem shows under its own provider's filter.
  const shown = useMemo(() => {
    const sections = SOURCE_IDS.map((id) => {
      const source = SITE_SOURCES[id]
      const own = (sites?.sites ?? []).filter((s) => s.source === id && (host === null || s.provider === host))
      const rows = own.filter((s) => !grouped.has(s.key))
      if (alphabetical) rows.sort(byTitle)
      return {
        id,
        source,
        rows,
        // Every site of the source is in a group: the section stays, for its Manage link and as a place to drop one back.
        allGrouped: own.length > 0 && rows.length === 0,
        problems: host === null || source.provider === host ? (sites?.problems ?? []).filter((p) => p.source === id) : [],
      }
    })
    return sections.filter((s) => s.rows.length > 0 || s.allGrouped || s.problems.length > 0)
  }, [sites, host, grouped, alphabetical])
  // The site MCPs' collections, before the sources: each its own section, narrowed by the CLI whose sign-in it uses.
  const collections = (sites?.collections ?? []).filter((c) => host === null || c.via === host)
  const collectionProblems = (sites?.collectionProblems ?? []).filter((p) => host === null || p.via === host)
  // A collection that hides it under Mine reveals it (`reveal`); App clears a host filter that hides it.
  useLandOn(pageRef, focus, sites !== null, onFocused)

  return (
    <div ref={pageRef} className={styles.page}>
      <div className={styles.head}>
        <Text variant="heading-h3" as="h1">
          Sites
        </Text>
        <SearchButton scope="sites" showLabel />
        <Button hierarchy="ghost" size="sm" startIcon={<RefreshCw className={fetching ? styles.spinning : undefined} />}
          aria-label="Refresh sites" aria-busy={fetching} onClick={() => void onRefresh()}>
          Refresh
        </Button>
        <div className={styles.filters}>
          <div className={styles.control}>
            <Text as="span" variant="body-sm">Sort by</Text>
            <ToggleGroup aria-label="Sort sites within each section" items={ORDER} value={alphabetical ? 'title' : 'recent'} onValueChange={(order) => setAlphabetical(order === 'title')} />
          </div>
          <div className={styles.control}>
            <Text as="span" variant="body-sm">Host</Text>
            <HostFilter host={host} onChange={onHost} />
          </div>
        </div>
      </div>
      {errors.map((error) => (
        <Text key={error} variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      ))}
      {dropping.error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {dropping.error}
        </Text>
      )}
      {sites !== null && !fetching && shown.length === 0 && collections.length === 0 && collectionProblems.length === 0 && shownGroupList.length === 0 && (
        <Text variant="body-sm" tone="tertiary">
          {host === null ? 'No published sites yet.' : `No published sites from ${HOST[host]}.`}
        </Text>
      )}
      {shortcuts.length > 0 && (
        <section aria-label="Pinned sites" className={styles.section}>
          <ColumnHead className={styles.sectionHead} icon={<Pin size={14} aria-hidden />} label="Pinned" count={shortcuts.length} />
          <ul className={styles.shortcuts}>
            {shortcuts.map(site => (
              <SiteShortcut key={site.pinKey} site={site} onOpen={onOpen} onPin={groups.pin} />
            ))}
          </ul>
        </section>
      )}
      {shownGroupList.map(({ group, members }) => (
        <GroupSection
          className={styles.section} headingClassName={styles.sectionHead}
          key={group.id}
          group={group}
          count={members.length}
          onRename={groups.renameGroup}
          onDissolve={groups.ungroup}
          drop={canGroup ? drag.group(group) : undefined}
          naming={naming === group.id}
          onNamed={() => setNaming(null)}
        >
          <ul className={styles.rows} aria-label={`Sites in ${group.label}`}>
            {members.map((m) =>
              m.kind === 'source' ? (
                <SiteRow key={m.site.key} site={m.site} now={now} onOpen={onOpen} onGoTo={onGoTo} {...rowActions(m.key)} />
              ) : (
                <CollectionRow
                  key={m.site.key}
                  site={m.site}
                  collection={m.collection}
                  now={now}
                  onOpen={onOpen}
                  onChangeTitle={onChangeTitle}
                  onChangeAddress={() => address.open(m.site, m.collection)}
                  {...rowActions(m.key, collectionPinKey(m.collection, m.site))}
                />
              ),
            )}
          </ul>
        </GroupSection>
      ))}
      {collections.map((c) => (
        <CollectionSection
          key={c.key}
          collection={c}
          alphabetical={alphabetical}
          now={now}
          onOpen={onOpen}
          onChangeTitle={onChangeTitle}
          onChangeAddress={onChangeAddress}
          reveal={focus?.key}
          grouped={grouped}
          rowActions={(site) => rowActions(siteGroupKey(c, site), collectionPinKey(c, site))}
          drop={sectionDrop(c.key)}
        />
      ))}
      {/* An agent CLI that could not be checked may hold collections the page cannot show: it says so. */}
      {collectionProblems.map((p) => (
        <Text key={p.via} variant="body-sm" tone="system-destructive">
          {p.message}
        </Text>
      ))}
      {shown.map(({ id, source, rows, allGrouped, problems }) => {
        const drop = sectionDrop(id)
        return (
          <section key={id} {...drop?.props} aria-label={source.name} className={litClass(styles.section, drop, styles.dropSection)}>
            <ColumnHead
              className={styles.sectionHead}
              icon={
                <span className={styles.sectionMark} style={{ color: HOST_COLOR[source.provider] }}>
                  <HostMark provider={source.provider} size={14} />
                </span>
              }
              label={source.name}
              count={rows.length}
              action={
                // Button labels are title-cased, so the provider's name rides in the tooltip and the accessible name.
                <HoverTooltip content={`Manage in ${PROVIDER_NAME[source.provider]}`} focusable={false}>
                  <Button
                    hierarchy="link"
                    size="xs"
                    endIcon={<ArrowUpRight />}
                    aria-label={`Manage in ${PROVIDER_NAME[source.provider]}`}
                    onClick={() => openExternal(source.gallery)}
                  >
                    Manage
                  </Button>
                </HoverTooltip>
              }
            />
            <ul className={styles.rows}>
              {allGrouped && problems.length === 0 && (
                <li className={styles.problem}>
                  <Text variant="body-sm" tone="tertiary">
                    Every site here is in a group
                  </Text>
                </li>
              )}
              {rows.map((site) => (
                <SiteRow key={site.key} site={site} now={now} onOpen={onOpen} onGoTo={onGoTo} {...rowActions(site.key)} />
              ))}
              {problems.map((p) => (
                <li key={p.source} className={styles.problem}>
                  <Text variant="body-sm" tone="system-destructive">
                    Couldn't read {source.name}: {p.message}
                  </Text>
                </li>
              ))}
            </ul>
          </section>
        )
      })}
      {address.dialog}
    </div>
  )
}

/** A direct link above the lists. The full row stays in its group or collection for editing and search. */
function SiteShortcut({ site, onOpen, onPin }: { site: SitePin; onOpen: SitesProps['onOpen']; onPin: SitesProps['groups']['pin'] }) {
  const { run, busy, error } = useAction()
  return (
    <li className={styles.shortcut}>
      <button type="button" className={styles.link} title={site.url} aria-label={`Open pinned site ${site.title}`}
        disabled={busy} onClick={() => void run(() => onOpen(site.key))}>
        <Text variant="body-emphasis-sm" as="span" className={styles.clip}>{site.title}</Text>
        <Text variant="body-xs" tone="tertiary" as="span" className={styles.clip}>{shownAddress(site.url)}</Text>
      </button>
      <PinButton title={`shortcut to ${site.title}`} pinned disabled={busy} onToggle={() => void run(() => onPin(site.pinKey, false))} />
      {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
    </li>
  )
}
