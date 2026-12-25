/**
 * Orbit links Linear tickets to sessions using provider tool results.
 * Later state can also come from the periodic read-only housekeeping lookup.
 */

/** Linear's workflow state types. */
export const TICKET_STATE_TYPES = ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'] as const
export type TicketStateType = (typeof TICKET_STATE_TYPES)[number]

export const isTicketStateType = (value: unknown): value is TicketStateType => TICKET_STATE_TYPES.includes(value as TicketStateType)

export interface LinearTicket {
  /** The team-scoped identifier, like SAMPLE-7548. */
  id: string
  title: string
  /** Clipped to TICKET_DESCRIPTION_MAX characters; null when it has none. */
  description: string | null
  /**
   * The ticket's page in Linear (an https linear.app issue page); null until a result names it (get_issue and
   * list_issues results carry none; a creation always does).
   */
  url: string | null
  /** The workflow state's name, like "In Progress"; null until a result names it. */
  status: string | null
  statusType: TicketStateType | null
  /** ISO time Linear last updated it, when a result said; null otherwise. */
  updatedAt: string | null
}

export const TICKET_STATE_LABELS: Record<TicketStateType, string> = {
  triage: 'Triage', backlog: 'Backlog', unstarted: 'Todo', started: 'In progress', completed: 'Done', canceled: 'Canceled',
}

// Some connectors return only the workflow name. Match standard labels for display
// without changing the stored type or taking a ticket out of the refresh queue.
const typeByLabel = new Map(TICKET_STATE_TYPES.map(type => [TICKET_STATE_LABELS[type].toLowerCase(), type]))
typeByLabel.set('cancelled', 'canceled')
typeByLabel.set('completed', 'completed')

export type TicketStatus = Pick<LinearTicket, 'statusType'> & { status?: string | null }
export function ticketDisplayType({ statusType, status }: TicketStatus): TicketStateType | null {
  if (statusType || !status) return statusType
  return typeByLabel.get(status.trim().toLowerCase()) ?? null
}

/** How much of a description is kept: enough for a two-line preview. */
export const TICKET_DESCRIPTION_MAX = 600

/** A ticket identifier's pattern (a team key, a dash, a number), unanchored, for building the regexes below. */
export const TICKET_ID = '[A-Z][A-Z0-9]*-\\d+'

const TICKET_ID_RE = new RegExp(`^${TICKET_ID}$`)

/**
 * `pattern` (a ticket id, or TICKET_ID for any) standing whole in text: no letter or digit right before it, no digit
 * right after, so a longer issue number cannot match a shorter one with the same prefix.
 */
export const wholeTicketId = (pattern: string, flags?: string): RegExp => new RegExp(`(?<![A-Za-z0-9])${pattern}(?![0-9])`, flags)

export const isTicketId = (value: unknown): value is string => typeof value === 'string' && TICKET_ID_RE.test(value)

/** Finished either way: completed or canceled. */
export const ticketDone = (t: Pick<LinearTicket, 'statusType'>): boolean => t.statusType === 'completed' || t.statusType === 'canceled'

/** A ticket as one result line showed it. */
export interface Found {
  ticket: LinearTicket
  /** Linear's stable issue id, when the result included one. */
  uuid?: string
  /** A lookup without workspace evidence can refresh only an already verified matching identity. */
  onlyIfKnown?: true
  /** A verified link whose lookup omitted the title. Keep any name already on file. */
  fallbackTitle?: true
  /** The result line's time (epoch ms); null when the line had none. A state without Linear's updatedAt holds from it. */
  at: number | null
  /** When Linear created the issue (epoch ms), else the result line's time; null when neither is known. */
  createdAt: number | null
}

/** What one session's record showed: tickets it created, and tickets any of its Linear calls returned. */
export interface TicketFinds {
  created: Found[]
  seen: Found[]
}

/** A ticket's state as the refresh lookup reads it. */
export interface TicketState {
  id: string
  status: string | null
  statusType: TicketStateType | null
  /** Lookup key confirmed by the connector when the issue now has a different key. */
  previousId?: string
  uuid?: string
  url?: string
}

export interface TicketLookup {
  id: string
  uuid: string | null
}
