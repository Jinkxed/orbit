import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { ArrowUpRight, Check, CircleMinus, GripVertical, Link } from 'lucide-react'
import type { HTMLAttributes, ReactNode } from 'react'
import { type CollectionSite, shownAddress } from '../../shared/siteCollections'
import type { Site, SiteSession } from '../../shared/sites'
import { formatWhen } from '../../shared/status'
import { agoWords } from '../agents/words'
import { HOST, HOST_COLOR, HostMark } from '../board/brands'
import { PinButton } from '../board/status'
import { useAction } from '../state/useAction'
import type { DropSpot } from '../state/useDragDrop'
import { useCopy } from '../state/useCopy'
import { LinkActions } from '../links/LinkActions'
import styles from './Sites.module.css'

/**
 * A row's part in grouping sites (useSiteDrag): it drags as its site, in no group takes another site dropped on it, and
 * in a group offers Remove from group (`onLeave`), which needs no drop target to reach.
 */
export interface RowActions {
  /** Only the original row is a search landing. */
  shortcut?: boolean
  pinned?: boolean
  onPin?(pinned: boolean): Promise<unknown>
  drag?: HTMLAttributes<HTMLElement>
  drop?: DropSpot
  onLeave?(): Promise<unknown>
}

/** `base`, with `lit` added while a dragged site held over the target would be taken. */
export const litClass = (base: string, drop: DropSpot | undefined, lit: string): string => (drop?.active ? `${base} ${lit}` : base)

/** A provider site links back to its publishing session when Orbit knows it. */
export function SiteRow({
  site, now, onOpen, onGoTo, onLeave, ...drag
}: {
  site: Site
  now: number
  onOpen(key: string): Promise<unknown>
  onGoTo(session: SiteSession): void
} & RowActions) {
  const { session } = site
  return (
    <PublishedRow
      site={site}
      now={now}
      onOpen={onOpen}
      onLeave={onLeave}
      {...drag}
      detail={session && (
        <button type="button" className={styles.sessionCell} title={session.title} onClick={() => onGoTo(session)}>
          from {session.title}
        </button>
      )}
    />
  )
}

/** Shared across sources, collections and mixed groups. An edit runs independently of opening the site. */
export function PublishedRow({
  site, now, onOpen, drag, drop, onLeave, shortcut, pinned = false, onPin, editor, detail, menu, editError, linkKey = site.key,
}: {
  site: Site | CollectionSite
  now: number
  onOpen(key: string): Promise<unknown>
  /** A collection's durable key, kept across a switch of CLI. */
  linkKey?: string
  editor?: ReactNode
  detail?: ReactNode
  menu?: ReactNode
  editError?: string | null
} & RowActions) {
  const { run, busy, error } = useAction()
  const { copied, copy } = useCopy(site.url ?? '')
  const failure = editError ?? error ?? (copied === 'failed' ? 'Could not copy the link' : null)
  return (
    <li {...(editor ? {} : drag)} {...drop?.props} className={litClass(styles.row, drop, styles.dropOn)} aria-label={site.title} data-land-key={shortcut ? undefined : site.key}>
      {drag && !editor && (
        <span className={styles.grip} title="Drag onto another site to create a group, or onto a group to join it">
          <GripVertical size={15} aria-hidden />
        </span>
      )}
      <div className={styles.identity}>
        {editor ?? (
          <Text variant="body-emphasis-md" as="span" className={styles.title} title={site.title}>
            {site.title}
          </Text>
        )}
        <Text variant="body-sm" as="span" className={styles.clip} title={site.url ?? undefined}>
          {'provider' in site && (
            <span className={styles.brand} title={HOST[site.provider]} style={{ color: HOST_COLOR[site.provider] }}>
              <HostMark provider={site.provider} />
            </span>
          )}
          {site.url ? shownAddress(site.url) : 'No address'}
        </Text>
      </div>
      <Text variant="body-sm" as="div" className={styles.details}>
        {site.updatedAt && (
          <time dateTime={site.updatedAt} title={formatWhen(site.updatedAt, now)}>Updated {agoWords(site.updatedAt, now)}</time>
        )}
        {detail}
      </Text>
      <div className={styles.actions}>
        {onPin && (site.url || pinned) && (
          <PinButton title={site.title} pinned={pinned} disabled={busy} onToggle={() => void run(() => onPin(!pinned))} />
        )}
        {onLeave && (
          <HoverTooltip content="Remove from group" focusable={false}>
            <Button hierarchy="ghost" size="xs" iconOnly startIcon={<CircleMinus />} aria-label={`Remove ${site.title} from group`} disabled={busy} onClick={() => void run(onLeave)} />
          </HoverTooltip>
        )}
        {site.url && (
          <>
            <Button hierarchy="ghost" size="xs" startIcon={copied === 'yes' ? <Check /> : <Link />}
              aria-label={`${copied === 'yes' ? 'Copied' : 'Copy'} link to ${site.title}`} data-site-key={site.key} data-shortcut={shortcut || undefined} onClick={copy}>
              {copied === 'yes' ? 'Copied' : 'Copy link'}
            </Button>
            <Button hierarchy="ghost" size="xs" endIcon={<ArrowUpRight />} aria-label={`Open ${site.title}`}
              disabled={busy} onClick={() => void run(() => onOpen(site.key))}>
              Open
            </Button>
          </>
        )}
        <LinkActions kind="site" objectKey={linkKey} />
        {menu}
      </div>
      {failure && <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.rowError}>{failure}</Text>}
    </li>
  )
}
