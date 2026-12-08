import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { ArrowUpRight, RefreshCw } from 'lucide-react'
import { useContext, useRef } from 'react'
import type { SiteList, SiteSession, SiteSourceId } from '../../shared/sites'
import { SITE_SOURCES } from '../../shared/sites'
import type { Provider } from '../../shared/types'
import { HOST, HOST_COLOR, HostMark } from '../board/brands'
import { ColumnHead } from '../board/status'
import { OpenExternal } from '../openExternal'
import { useLandOn } from '../state/useFocusFlash'
import type { LandOn } from '../state/useFocusFlash'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { CollectionSection, type CollectionSectionProps } from './CollectionSection'
import { SiteRow } from './SiteRow'
import styles from './Sites.module.css'

export interface SitesProps {
  /** Published sites and unreadable sources, in main's order; null until the first read. */
  sites: SiteList | null
  /** Why the last read failed and why the latest refresh failed, each a line; empty when neither did. */
  errors: string[]
  /** The host filter beside search: only that provider's sites (and its sources' problems) show; null shows all. */
  host: Provider | null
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
  /** A site to land on (a search result picked, by its key): it flashes once the tab lists it. */
  focus?: LandOn | null
  /** The landing was handled, so a later return to the tab does not repeat it. */
  onFocused?(): void
}

const SOURCE_IDS = Object.keys(SITE_SOURCES) as SiteSourceId[]

/**
 * The Sites tab: the pages Chad's agents published. First one section per site collection (an MCP server the user
 * installed that meets Orbit's site contract: the sites the user's own team publishes, the only ones Orbit manages),
 * then one section per source in SITE_SOURCES' order, rows in main's order (newest first). Each source section hides
 * when it has nothing to show; a source that could not be read says so in its section's place; with nothing at all, one
 * quiet line. Source sections manage nothing (each links to the provider's
 * own gallery); a collection changes a site's title or address when its server offers it.
 */
export function Sites({ sites, errors, host, now, fetching, onRefresh, onOpen, onGoTo, onChangeTitle, onChangeAddress, focus = null, onFocused }: SitesProps) {
  const openExternal = useContext(OpenExternal)
  const pageRef = useRef<HTMLDivElement>(null)
  // The filter goes by each site's own provider, so a source whose sites come from several providers narrows too; a
  // source's problem shows under its own provider's filter.
  const sections = SOURCE_IDS.map((id) => {
    const source = SITE_SOURCES[id]
    return {
      id,
      source,
      rows: (sites?.sites ?? []).filter((s) => s.source === id && (host === null || s.provider === host)),
      problems: host === null || source.provider === host ? (sites?.problems ?? []).filter((p) => p.source === id) : [],
    }
  })
  const shown = sections.filter((s) => s.rows.length > 0 || s.problems.length > 0)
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
        <HoverTooltip content="Refresh" focusable={false}>
          <Button
            hierarchy="ghost"
            size="xs"
            iconOnly
            startIcon={<RefreshCw className={fetching ? styles.spinning : undefined} />}
            aria-label="Refresh sites"
            aria-busy={fetching}
            onClick={() => void onRefresh()}
          />
        </HoverTooltip>
      </div>
      {errors.map((error) => (
        <Text key={error} variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      ))}
      {sites !== null && !fetching && shown.length === 0 && collections.length === 0 && collectionProblems.length === 0 && (
        <Text variant="body-sm" tone="tertiary">
          {host === null ? 'No published sites yet.' : `No published sites from ${HOST[host]}.`}
        </Text>
      )}
      {collections.map((c) => (
        <CollectionSection
          key={c.key}
          collection={c}
          now={now}
          onOpen={onOpen}
          onChangeTitle={onChangeTitle}
          onChangeAddress={onChangeAddress}
          reveal={focus?.key}
        />
      ))}
      {/* An agent CLI that could not be checked may hold collections the page cannot show: it says so. */}
      {collectionProblems.map((p) => (
        <Text key={p.via} variant="body-sm" tone="system-destructive">
          {p.message}
        </Text>
      ))}
      {shown.map(({ id, source, rows, problems }) => (
        <section key={id} aria-label={source.name} className={styles.section}>
          <ColumnHead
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
            {rows.map((site) => (
              <SiteRow
                key={site.key}
                site={site}
                now={now}
                onOpen={onOpen}
                onGoTo={onGoTo}
              />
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
      ))}
    </div>
  )
}
