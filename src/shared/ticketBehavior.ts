export const TICKET_MODES = ['automatic', 'ask', 'requested', 'off'] as const
export const TICKET_COMPLETIONS = ['verified', 'ask', 'open'] as const

export type TicketMode = typeof TICKET_MODES[number]
export type TicketCompletion = typeof TICKET_COMPLETIONS[number]

export const AUTOMATIC_TICKETS_NOTICE =
  'All sessions can create, update, comment on, complete and delete tickets, and share conversation content with each project’s tracker. Provider restrictions still apply.'

export function ticketCompletion(mode: unknown, saved: unknown): TicketCompletion | undefined {
  return TICKET_COMPLETIONS.find(value => value === saved) ?? (mode === 'automatic' ? 'verified' : undefined)
}
