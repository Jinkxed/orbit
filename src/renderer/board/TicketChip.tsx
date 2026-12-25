import { HoverTooltip, Text, useDropdown, VisuallyHidden } from '@orbit/design-system'
import { Circle, CircleCheck, CircleDashed, CircleX, Contrast, Layers } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useContext } from 'react'
import { OpenExternal } from '../openExternal'
import type { ButtonHTMLAttributes, CSSProperties, ReactNode, Ref } from 'react'
import { TICKET_STATE_TYPES, ticketDone } from '../../shared/tickets'
import type { LinearTicket, TicketStateType } from '../../shared/tickets'
import dialogStyles from '../dialog.module.css'
import { MenuList } from '../MenuList'
import styles from './TicketChip.module.css'

const TERTIARY = 'var(--fg-tertiary)'
const WORKING = 'var(--status-working)'
const DONE = 'var(--status-done)'

const LOOK: Record<TicketStateType | 'unknown', { Icon: LucideIcon; color: string; struck: boolean; label: string }> = {
  triage: { Icon: Circle, color: TERTIARY, struck: false, label: 'Triage' },
  backlog: { Icon: CircleDashed, color: TERTIARY, struck: false, label: 'Backlog' },
  unstarted: { Icon: Circle, color: TERTIARY, struck: false, label: 'Todo' },
  // Linear's half circle, not the spinner: beside a working card's own spinner the two would read as one.
  started: { Icon: Contrast, color: WORKING, struck: false, label: 'In progress' },
  completed: { Icon: CircleCheck, color: DONE, struck: false, label: 'Done' },
  canceled: { Icon: CircleX, color: TERTIARY, struck: true, label: 'Canceled' },
  unknown: { Icon: Circle, color: TERTIARY, struck: false, label: 'state unknown' },
}

// Some connectors return only the workflow name. Match standard labels for display
// without changing the stored type or taking a ticket out of the refresh queue.
const typeByLabel = new Map(TICKET_STATE_TYPES.map(type => [LOOK[type].label.toLowerCase(), type]))
typeByLabel.set('cancelled', 'canceled')
typeByLabel.set('completed', 'completed')

type TicketStatus = Pick<LinearTicket, 'statusType'> & { status?: string | null }
function displayType({ statusType, status }: TicketStatus): TicketStateType | null {
  if (statusType || !status) return statusType
  return typeByLabel.get(status.trim().toLowerCase()) ?? null
}

/** How a ticket's state looks: a mark and a color (never color alone), struck through when canceled. */
export function ticketLook(t: TicketStatus) {
  return LOOK[displayType(t) ?? 'unknown']
}

/** Its state as Linear names it ("In Progress"), else as its type reads. */
const stateName = (t: LinearTicket, label?: string): string => t.status ?? label ?? ticketLook(t).label

/** One ticket: its state's mark, color and id. Several: the stacked mark, their aggregate color, and done of total. */
function faceOf(tickets: LinearTicket[]) {
  if (tickets.length === 1) {
    const ticket = tickets[0]!
    const { Icon, color, struck, label } = ticketLook(ticket)
    return { Icon, color, struck, text: ticket.id, name: `Linear ticket ${ticket.id}, ${stateName(ticket, label)}` }
  }
  let done = 0
  let working = false
  for (const ticket of tickets) {
    const statusType = displayType(ticket)
    if (ticketDone({ statusType })) done++
    if (statusType === 'started') working = true
  }
  const color = done === tickets.length ? DONE : working ? WORKING : TERTIARY
  return { Icon: Layers, color, struck: false, text: `${done}/${tickets.length}`, name: `${tickets.length} Linear tickets, ${done} done` }
}

/**
 * The chip's face: a mark and its text, in the face's color (set on the chip as --ticket-color). Icon only (a tab showing
 * only icons), the text is kept for screen readers alone.
 */
function Face({ face, iconOnly = false }: { face: ReturnType<typeof faceOf>; iconOnly?: boolean }) {
  return (
    <>
      <face.Icon size={12} aria-hidden />
      {iconOnly ? (
        <VisuallyHidden>{face.text}</VisuallyHidden>
      ) : (
        <Text variant="body-xs" as="span" tone="inherit" className={face.struck ? `${styles.id} ${styles.struck}` : styles.id}>
          {face.text}
        </Text>
      )}
    </>
  )
}

/** The face's color as the chip's custom property. */
const colorStyle = (face: ReturnType<typeof faceOf>): CSSProperties => ({ '--ticket-color': face.color }) as CSSProperties

/**
 * The chip's face, read only: for a place that is a button of its own (a pinned tab). No tickets, nothing. `iconOnly`,
 * as the tab around it shows: only the mark shows.
 */
export function TicketMark({ tickets, className, iconOnly }: { tickets?: LinearTicket[]; className?: string; iconOnly?: boolean }) {
  if (!tickets?.length) return null
  const face = faceOf(tickets)
  return (
    <span className={className ? `${styles.chip} ${className}` : styles.chip} style={colorStyle(face)}>
      <Face face={face} iconOnly={iconOnly} />
    </span>
  )
}

/** One ticket as the hover list and the menu show it: its mark, id and state, and its description (its title when it has none) in two lines. */
function TicketLine({ ticket: t }: { ticket: LinearTicket }) {
  const { Icon, color, struck, label } = ticketLook(t)
  return (
    <span className={styles.item}>
      <span className={styles.head}>
        <Icon size={12} color={color} aria-hidden />
        <Text variant="body-xs" as="span" tone="inherit" className={struck ? styles.struck : undefined}>
          {t.id}
        </Text>
        <Text variant="body-xs" as="span" tone="secondary">
          {stateName(t, label)}
        </Text>
      </span>
      <Text variant="body-xs" as="span" tone="tertiary" className={styles.clamp}>
        {t.description ?? t.title}
      </Text>
    </span>
  )
}

/** The hover list: one TicketLine per ticket. */
function TicketList({ tickets }: { tickets: LinearTicket[] }) {
  return (
    <ul className={styles.list}>
      {tickets.map((t) => (
        <li key={t.id}>
          <TicketLine ticket={t} />
        </li>
      ))}
    </ul>
  )
}

/**
 * The chip as a button: its face, and the hover list of its tickets (unless `listHidden`, as while its menu is open).
 * Extra button props (its click, its aria state) and refs are the caller's; `children` sit beside it (a menu).
 */
function ChipButton({
  tickets,
  rootRef,
  triggerRef,
  listHidden = false,
  children,
  ...button
}: {
  tickets: LinearTicket[]
  rootRef?: Ref<HTMLDivElement>
  triggerRef?: Ref<HTMLButtonElement>
  listHidden?: boolean
  children?: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className' | 'style' | 'type'>) {
  const face = faceOf(tickets)
  return (
    <div ref={rootRef} className={dialogStyles.menuRoot} onClick={(e) => e.stopPropagation()}>
      {/* Hover only: the button names and describes itself to the keyboard, or its menu lists the same tickets. */}
      <HoverTooltip content={listHidden ? null : <TicketList tickets={tickets} />} focusable={false} hoverDelayMs={300}>
        <button
          {...button}
          ref={triggerRef}
          type="button"
          className={`${styles.chip} ${styles.button}`}
          style={colorStyle(face)}
          aria-label={face.name}
        >
          <Face face={face} />
        </button>
      </HoverTooltip>
      {children}
    </div>
  )
}

/**
 * One ticket: a click opens it in Linear. A creation always names its page; a ticket only ever read has none (null)
 * to open, and that chip stays focusable so its name (its state) still reaches the keyboard.
 */
function OneTicketChip({ tickets }: { tickets: LinearTicket[] }) {
  const open = useContext(OpenExternal)
  const { url, title } = tickets[0]!
  return (
    <ChipButton
      tickets={tickets}
      // The hover list takes no focus, so its title reaches the keyboard here.
      aria-description={url ? `${title}. Opens in Linear` : title}
      aria-disabled={url === null || undefined}
      onClick={() => url && open(url)}
    />
  )
}

/** Several tickets: a click opens them as a menu, each row as the hover list shows it, whose items open each ticket in Linear. */
function TicketsMenuChip({ tickets }: { tickets: LinearTicket[] }) {
  const open = useContext(OpenExternal)
  const menu = useDropdown()
  return (
    <ChipButton
      tickets={tickets}
      rootRef={menu.rootRef}
      triggerRef={menu.triggerRef}
      listHidden={menu.open}
      aria-haspopup="menu"
      aria-expanded={menu.open}
      onClick={() => menu.setOpen(!menu.open)}
    >
      {menu.open && (
        <MenuList
          label="Linear tickets"
          items={tickets.map((t) => ({
            label: `${t.id} · ${stateName(t)} · ${t.title}`,
            // Each row looks as the hover list does; its name keeps the title, and the description it shows is read too.
            content: <TicketLine ticket={t} />,
            tooltip: t.description ?? undefined,
            disabled: t.url === null,
            onSelect: () => {
              if (t.url) open(t.url)
            },
          }))}
          onClose={menu.close}
          className={styles.menu}
        />
      )}
    </ChipButton>
  )
}

/**
 * The Linear tickets a session created, before its title: one ticket as its state mark and id, several as `4/9` done
 * of total. Hover lists every ticket's state and description. A click on one ticket opens it in Linear; on several it
 * opens the menu. It is a button of its own, so it sits beside a title's button, never inside one. The two are
 * separate components, so a list that changes between one and several starts the other fresh (no menu left open).
 * No tickets, nothing.
 */
export function TicketChip({ tickets }: { tickets?: LinearTicket[] }) {
  if (!tickets?.length) return null
  return tickets.length === 1 ? <OneTicketChip tickets={tickets} /> : <TicketsMenuChip tickets={tickets} />
}
