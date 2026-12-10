import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { ArrowUpRight, Check, CircleMinus, Link } from 'lucide-react'
import type { HTMLAttributes } from 'react'
import { shownAddress } from '../../shared/siteCollections'
import type { Site, SiteSession } from '../../shared/sites'
import { formatWhen } from '../../shared/status'
import { agoWords } from '../agents/words'
import { HOST, HostMark } from '../board/brands'
import { useAction } from '../state/useAction'
import type { DropSpot } from '../state/useDragDrop'
import { useCopy } from '../state/useCopy'
import styles from './Sites.module.css'

/**
 * A row's part in grouping sites (useSiteDrag): it drags as its site, in no group takes another site dropped on it, and
 * in a group offers Remove from group (`onLeave`), which needs no drop target to reach.
 */
export interface RowDrag {
  drag?: HTMLAttributes<HTMLElement>
  drop?: DropSpot
  onLeave?(): Promise<unknown>
}

/** `base`, with `lit` added while a dragged site held over the target would be taken. */
export const litClass = (base: string, drop: DropSpot | undefined, lit: string): string => (drop?.active ? `${base} ${lit}` : base)

/** A row's class, lit while a dragged site held over it would make a group with it. */
export const rowClass = (drop: DropSpot | undefined): string => litClass(styles.row, drop, styles.dropOn)

/**
 * One published site on one line, in the Agents rows' language: the brand mark and title, its address, the Orbit session
 * that published it (when Orbit lists that session), when it was last updated, then Copy link and Open. A failed Open
 * or copy shows why under the row. It drags (`drag`) and takes a dragged site (`drop`) to group them (useSiteDrag); in a
 * group, Remove from group comes before Copy link.
 */
export function SiteRow({
  site,
  now,
  onOpen,
  onGoTo,
  drag,
  drop,
  onLeave,
}: {
  site: Site
  now: number
  onOpen(key: string): Promise<unknown>
  onGoTo(session: SiteSession): void
} & RowDrag) {
  const { run, busy, error } = useAction()
  const { copied, copy } = useCopy(site.url)
  const { session } = site
  return (
    <li {...drag} {...drop?.props} className={rowClass(drop)} aria-label={site.title} data-land-key={site.key}>
      <div className={styles.line}>
        <span className={styles.name}>
          <span className={styles.mark} title={HOST[site.provider]}>
            <HostMark provider={site.provider} />
          </span>
          <Text variant="body-md" as="span" tone="primary" className={styles.clip} title={site.title}>
            {site.title}
          </Text>
        </span>
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.clip} title={site.url}>
          {shownAddress(site.url)}
        </Text>
        {/* The whole cell is the link, "from <session>", clipped as one line. */}
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.clip}>
          {session && (
            <button type="button" className={styles.sessionCell} title={session.title} onClick={() => onGoTo(session)}>
              from {session.title}
            </button>
          )}
        </Text>
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.clip} title={site.updatedAt ? formatWhen(site.updatedAt, now) : undefined}>
          {site.updatedAt && `Updated ${agoWords(site.updatedAt, now)}`}
        </Text>
        <span className={styles.actions}>
          {onLeave && (
            <HoverTooltip content="Remove from group" focusable={false}>
              <Button hierarchy="ghost" size="xs" iconOnly startIcon={<CircleMinus />} aria-label={`Remove ${site.title} from group`} disabled={busy} onClick={() => void run(onLeave)} />
            </HoverTooltip>
          )}
          <SiteLinks siteKey={site.key} title={site.title} copied={copied} busy={busy} onCopy={copy} onOpen={() => void run(() => onOpen(site.key))} />
        </span>
      </div>
      <RowError error={error} copied={copied} />
    </li>
  )
}

/** A site row's Copy link and Open, shared by every row on the page; Open waits while the row's action runs. */
export function SiteLinks({
  siteKey,
  title,
  copied,
  busy,
  onCopy,
  onOpen,
}: {
  /** The site's key, on Copy link as `data-site-key`, so a row can be told to take the focus. */
  siteKey: string
  title: string
  copied: 'yes' | 'failed' | null
  busy: boolean
  onCopy(): void
  onOpen(): void
}) {
  return (
    <>
      <HoverTooltip content={copied === 'yes' ? 'Copied' : 'Copy link'} focusable={false}>
        <Button hierarchy="ghost" size="xs" iconOnly startIcon={copied === 'yes' ? <Check /> : <Link />} aria-label={`Copy link to ${title}`} data-site-key={siteKey} onClick={onCopy} />
      </HoverTooltip>
      <HoverTooltip content="Open" focusable={false}>
        <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ArrowUpRight />} aria-label={`Open ${title}`} disabled={busy} onClick={onOpen} />
      </HoverTooltip>
    </>
  )
}

/** Why a row's last action failed, under it: the action's error, or a copy that failed. */
export function RowError({ error, copied }: { error: string | null; copied: 'yes' | 'failed' | null }) {
  return error || copied === 'failed' ? (
    <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.rowError}>
      {error ?? 'Could not copy the link'}
    </Text>
  ) : null
}
