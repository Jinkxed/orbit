import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { ArrowUpRight, Check, Link } from 'lucide-react'
import type { Site, SiteSession } from '../../shared/sites'
import { formatWhen } from '../../shared/status'
import { agoWords } from '../agents/words'
import { HOST, HostMark } from '../board/brands'
import { useAction } from '../state/useAction'
import { useCopy } from '../state/useCopy'
import styles from './Sites.module.css'

/** A site's address as the row shows it: without its scheme, which is always https. */
const shownAddress = (url: string) => url.replace(/^https:\/\//, '')

/**
 * One published site on one line, in the Agents rows' language: the brand mark and title, its address, the Orbit session
 * that published it (when Orbit lists that session), when it was last updated, then Copy link and Open. A failed Open
 * or copy shows why under the row.
 */
export function SiteRow({
  site,
  now,
  onOpen,
  onGoTo,
}: {
  site: Site
  now: number
  onOpen(key: string): Promise<unknown>
  onGoTo(session: SiteSession): void
}) {
  const { run, busy, error } = useAction()
  const { copied, copy } = useCopy(site.url)
  const { session } = site
  return (
    <li className={styles.row} aria-label={site.title}>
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
          <HoverTooltip content={copied === 'yes' ? 'Copied' : 'Copy link'} focusable={false}>
            <Button
              hierarchy="ghost"
              size="xs"
              iconOnly
              startIcon={copied === 'yes' ? <Check /> : <Link />}
              aria-label={`Copy link to ${site.title}`}
              onClick={copy}
            />
          </HoverTooltip>
          <HoverTooltip content="Open" focusable={false}>
            <Button
              hierarchy="ghost"
              size="xs"
              iconOnly
              startIcon={<ArrowUpRight />}
              aria-label={`Open ${site.title}`}
              disabled={busy}
              onClick={() => void run(() => onOpen(site.key))}
            />
          </HoverTooltip>
        </span>
      </div>
      {(error || copied === 'failed') && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.rowError}>
          {error ?? 'Could not copy the link'}
        </Text>
      )}
    </li>
  )
}
