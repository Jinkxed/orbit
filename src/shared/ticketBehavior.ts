export const TICKET_MODES = ['automatic', 'ask', 'requested', 'off'] as const
export const TICKET_COMPLETIONS = ['verified', 'ask', 'open'] as const

export type TicketMode = typeof TICKET_MODES[number]
export type TicketCompletion = typeof TICKET_COMPLETIONS[number]
