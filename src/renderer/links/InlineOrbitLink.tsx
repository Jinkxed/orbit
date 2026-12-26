import { Bell, Bot, CalendarDays, CircleCheck, Folder, MessagesSquare, MoonStar, PanelsTopLeft } from 'lucide-react'
import { useContext, useEffect, useState, type ReactNode } from 'react'
import { desktopTarget, orbitUrl, type OrbitLink } from '../../shared/orbitLinks'
import { OpenLink } from '../openExternal'
import { SessionLinkCheck, SessionNames, sessionLinkLabel } from '../sessionNames'
import { useCovered, useSetupCovers } from '../state/covered'
import { visibleReads } from '../state/visibleReads'
import { requestOpenLink } from './LinkActions'
import { InlineName } from './InlineNames'
import styles from './InlineOrbitLink.module.css'

const icons = {
  session: MessagesSquare, task: CircleCheck, site: PanelsTopLeft, agent: Bot,
  group: Folder, meeting: CalendarDays, shift: MoonStar, reminder: Bell,
}

/** Keep the real href for copying. Only the label and icon stand in for it on screen. */
interface LinkProps {
  href: string
  children?: ReactNode
  open?: (href: string, folder: string | null) => void
  folder?: string | null
}

export function InlineOrbitLink(props: LinkProps) {
  const { href, children } = props
  const target = desktopTarget(href)
  if (!target || target.kind === 'project') return children ?? href
  if (target.kind === 'session') return <SessionLink {...props} session={target} />
  return (
    <Chip href={href} kind={target.kind} follow={() => requestOpenLink(orbitUrl(target)!)}>
      {children ?? <InlineName key={href} href={href} />}
    </Chip>
  )
}

function SessionLink({ session, href, children, open, folder = null }: LinkProps & { session: OrbitLink }) {
  const shell = useContext(OpenLink)
  const name = useContext(SessionNames)(session)
  const active = (
    <Chip href={href} kind="session" follow={() => (open ?? shell)(href, folder)}>
      {children ?? sessionLinkLabel(session, name)}
    </Chip>
  )
  if (name !== null) return active
  return <UnlistedSession key={href} href={href} fallback={children ?? 'Session unavailable'}>{active}</UnlistedSession>
}

function Chip({ kind, href, follow, children }: { kind: keyof typeof icons; href: string; follow: () => void; children: ReactNode }) {
  const Icon = icons[kind]
  return (
    <a className={styles.link} href={href} title={href} data-orbit-link={kind} onClick={e => {
      e.preventDefault()
      e.stopPropagation()
      follow()
    }}>
      <Icon aria-hidden="true" size="1em" />{children}
    </a>
  )
}

/** Mounted only for board misses, keyed by URL so a late answer cannot enable a different link. */
function UnlistedSession({ href, children, fallback }: { href: string; children: ReactNode; fallback: ReactNode }) {
  const check = useContext(SessionLinkCheck)
  const covered = useCovered()
  const setup = useSetupCovers()
  const [found, setFound] = useState<boolean>()
  useEffect(() => {
    if (!check || covered || setup || found !== undefined) return
    let current = true
    const reads = visibleReads()
    reads.request(() => {
      reads.dispose()
      void check(href).then((ok) => {
        if (current) setFound(ok)
      }, () => { /* A failed read can retry when the view returns. */ })
    })
    return () => {
      current = false
      reads.dispose()
    }
  }, [check, href, found, covered, setup])
  return found ? children : fallback
}
