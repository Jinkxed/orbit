import { Button, HoverTooltip, Text, VisuallyHidden } from '@orbit/design-system'
import { ArrowUpRight, Pin, RefreshCw } from 'lucide-react'
import { useContext, useMemo, useRef, useState } from 'react'
import { siteGroupKey } from '../../shared/siteCollections'
import { EMPTY_SITE_LAYOUT, collectionPinKey, isSiteKey, sitePinRows, type SiteGroup, type SiteLayout, type SiteMember } from '../../shared/siteGroups'
import type { SiteList, SiteSession, SiteSourceId } from '../../shared/sites'
import { SITE_SOURCES } from '../../shared/sites'
import type { OrbitBridge, Provider } from '../../shared/types'
import { HOST, HOST_COLOR, HostMark } from '../board/brands'
import { HostFilter } from '../board/HostFilter'
import { ColumnHead } from '../board/status'
import { OpenExternal } from '../openExternal'
import { useAction } from '../state/useAction'
import { useLandOn } from '../state/useFocusFlash'
import type { LandOn } from '../state/useFocusFlash'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { CollectionRow, CollectionSection, type CollectionSectionProps, useChangeAddress } from './CollectionSection'
import { GroupSection } from '../grouping/GroupSection'
import { newestMemberFirst } from './siteOrder'
import { litClass, SiteRow } from './SiteRow'
import styles from './Sites.module.css'
import { createSiteEdits } from './useSiteEdit'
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

const groupKeyOf = (m: SiteMember) => m.kind === 'source' ? m.site.key : siteGroupKey(m.collection, m.site)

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
function groupMembers(sites: SiteList | null, groups: SiteGroup[], groupOf: (key: string) => string | null, host: Provider | null): { group: SiteGroup; members: SiteMember[] }[] {
  const byGroup = new Map<string, SiteMember[]>(groups.map((g) => [g.id, []]))
  const add = (m: SiteMember) => byGroup.get(groupOf(groupKeyOf(m)) ?? '')?.push(m)
  for (const site of sites?.sites ?? []) if (host === null || site.provider === host) add({ kind: 'source', site })
  for (const collection of sites?.collections ?? []) {
    if (host === null || collection.via === host) {
      for (const site of collection.sites) add({ kind: 'collection', site, collection })
    }
  }
  return groups.map((group) => ({ group, members: byGroup.get(group.id)!.sort(newestMemberFirst) })).filter((g) => g.members.length > 0)
}

/**
 * The Sites tab: the pages Chad's agents published. Pinned shortcuts above Chad's own groups of sites, in the order he made them (a site
 * dragged onto another makes one, onto a group joins it, onto any other section leaves it: useSiteDrag); then one
 * section per site collection (an MCP server the user installed that meets Orbit's site contract: the sites the user's
 * own team publishes, the only ones Orbit manages), then one section per source in SITE_SOURCES' order, rows in main's
 * order (newest first). A grouped site lists only in its group, with the row and actions it has in its own section. Each source section hides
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
  const resolvePins = useMemo(() => sites && hasPins ? sitePinRows(sites) : null, [sites, hasPins])
  const shortcuts = useMemo(() => resolvePins?.(pinned, host) ?? [], [resolvePins, pinned, host])
  const [hiddenErrors, setHiddenErrors] = useState<{ id: number; message: string }[]>([])
  const [edits] = useState(() => {
    let id = 0
    return createSiteEdits(message => {
      const failure = { id: ++id, message }
      setHiddenErrors(current => [...current, failure])
    })
  })
  // Both rows can group sites. Only the group itself offers removal.
  const rowActions = (key: string, pinKey = key, shortcut = false) => {
    if (!canGroup) return {}
    const pin = {
      pinned: pinned.has(pinKey),
      onPin: isSiteKey(pinKey) ? (value: boolean) => groups.pin(pinKey, value) : undefined,
      shortcut,
    }
    // An opaque collection ID may be valid in an encoded pin key but invalid in a group key.
    if (!isSiteKey(key)) return pin
    const source = { ...pin, drag: drag.source(key) }
    if (groupOf(key) === null) return { ...source, drop: drag.item(key, shortcut) }
    return shortcut ? source : { ...source, onLeave: () => groups.leave(key) }
  }
  // A section takes a grouped site dropped on it, out of its group.
  const sectionDrop = (id: string) => (canGroup ? drag.section(id) : undefined)
  // Mixed sections share the dialog. Each collection has its own.
  const address = useChangeAddress(onChangeAddress, pageRef, (key) => sites?.collections.find((c) => c.key === key))
  const shownGroupList = useMemo(() => groupMembers(sites, layout.groups, groupOf, host), [sites, layout.groups, groupOf, host])
  const memberRow = (m: SiteMember, shortcutKey?: string) => {
    const key = groupKeyOf(m)
    const pinKey = shortcutKey ?? (m.kind === 'source' ? key : collectionPinKey(m.collection, m.site))
    const actions = rowActions(key, pinKey, !!shortcutKey)
    return m.kind === 'source' ? (
      <SiteRow key={m.site.key} site={m.site} now={now} onOpen={onOpen} onGoTo={onGoTo} {...actions} />
    ) : (
      <CollectionRow
        key={JSON.stringify([pinKey, m.site.key])}
        pinKey={pinKey}
        edits={edits}
        site={m.site}
        collection={m.collection}
        now={now}
        onOpen={onOpen}
        onChangeTitle={onChangeTitle}
        onChangeAddress={() => address.open(m.site, m.collection, !!shortcutKey)}
        {...actions}
      />
    )
  }
  // The filter goes by each site's own provider, so a source whose sites come from several providers narrows too; a
  // source's problem shows under its own provider's filter.
  const shown = useMemo(() => {
    const sections = SOURCE_IDS.map((id) => {
      const source = SITE_SOURCES[id]
      const own = (sites?.sites ?? []).filter((s) => s.source === id && (host === null || s.provider === host))
      const rows = own.filter((s) => !grouped.has(s.key))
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
  }, [sites, host, grouped])
  // The site MCPs' collections, before the sources: each its own section, narrowed by the CLI whose sign-in it uses.
  const collections = (sites?.collections ?? []).filter((c) => host === null || c.via === host)
  const collectionProblems = (sites?.collectionProblems ?? []).filter((p) => host === null || p.via === host)
  // A collection that hides it under Mine reveals it (`reveal`); App clears a host filter that hides it.
  useLandOn(pageRef, focus, sites !== null, onFocused)

  return (
    <div ref={pageRef} className={styles.page}>
      <VisuallyHidden role="heading" aria-level={1}>Sites</VisuallyHidden>
      <div className={styles.head}>
        <HoverTooltip content="Refresh" focusable={false}>
          <Button hierarchy="ghost" size="sm" iconOnly startIcon={<RefreshCw className={fetching ? styles.spinning : undefined} />}
            aria-label="Refresh sites" aria-busy={fetching} onClick={() => void onRefresh()} />
        </HoverTooltip>
        <HostFilter host={host} onChange={onHost} className={styles.filters} />
      </div>
      {errors.map((error) => (
        <Text key={error} variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      ))}
      {hiddenErrors.map(failure => (
        <div role="alert" key={failure.id}>
          <Text variant="body-sm" tone="system-destructive" as="span">{failure.message}</Text>
          <Button hierarchy="ghost" size="xs" onClick={() => setHiddenErrors(current => current.filter(item => item !== failure))}>Dismiss</Button>
        </div>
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
          <ul className={styles.rows}>
            {shortcuts.map(({ row, pinKey }) => memberRow(row, pinKey))}
          </ul>
        </section>
      )}
      {shownGroupList.map(({ group, members }) => (
        <GroupSection
          className={styles.section} headingClassName={styles.sectionHead}
          key={group.id}
          group={group}
          linkKey={`site:${group.id}`}
          count={members.length}
          onRename={groups.renameGroup}
          onDissolve={groups.ungroup}
          drop={canGroup ? drag.group(group) : undefined}
          naming={naming === group.id}
          onNamed={() => setNaming(null)}
        >
          <ul className={styles.rows} aria-label={`Sites in ${group.label}`}>
            {members.map(m => memberRow(m))}
          </ul>
        </GroupSection>
      ))}
      {collections.map((c) => (
        <CollectionSection
          key={c.key}
          collection={c}
          now={now}
          onOpen={onOpen}
          onChangeTitle={onChangeTitle}
          onChangeAddress={onChangeAddress}
          reveal={focus?.key}
          grouped={grouped}
          edits={edits}
          rowActions={(site, pinKey) => rowActions(siteGroupKey(c, site), pinKey)}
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
