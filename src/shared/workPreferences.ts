import { HOOK_PROVIDERS } from './approvalHook'
import { STRATEGIES } from './delegation'
import { FOR_YOU_MODES } from './foryou'
import { HOUSEKEEPING_BACKENDS } from './housekeeping'
import { TICKET_COMPLETIONS, TICKET_MODES } from './ticketBehavior'
import { WORK_NOTICE_DEFAULTS } from './workNotices'
import type { WindowSettingKey } from './settingKeys'

const toggle = ['on', 'off'] as const

/** The closed set of ordinary preferences a session can propose. Never accept a storage key from a model. */
function choice<const K extends WindowSettingKey, const V extends readonly string[]>(
  key: K, label: string, values: V, labels: Record<V[number], string>, fallback: V[number],
) {
  return { key, label, values, labels: labels as Record<string, string>, fallback }
}

const onOff = { on: 'On', off: 'Off' }
export const workChoices = {
  delegation: choice('delegation', 'Delegation', STRATEGIES, {
    off: 'Only when I ask', conservative: 'Conservative', balanced: 'Balanced', economy: 'Economy',
  }, 'off'),
  crossProvider: choice('delegation', 'Cross-provider delegation', toggle, onOff, 'on'),
  tasks: choice('foryou.mode', 'Personal tasks', FOR_YOU_MODES, {
    edits: 'Edits the list', suggests: 'Suggests only', off: 'Off',
  }, 'edits'),
  tickets: choice('tickets.mode', 'External tickets', ['inherit', ...TICKET_MODES], {
    inherit: 'Follow project rules', automatic: 'Manage automatically', ask: 'Ask first', requested: 'Only when I ask', off: 'Off',
  }, 'inherit'),
  completion: choice('tickets.completion', 'Ticket completion', ['inherit', ...TICKET_COMPLETIONS], {
    inherit: 'Follow project rules', verified: 'Close once verified', ask: 'Ask before closing', open: 'Leave open',
  }, 'inherit'),
  housekeeping: choice('housekeeping.backend', 'Housekeeping', [...HOUSEKEEPING_BACKENDS, 'off'], {
    claude: 'Claude', codex: 'Codex', gemini: 'Antigravity', off: 'Off',
  }, 'off'),
  replies: choice('housekeeping.suggestedReplies', 'Suggested replies', toggle, onOff, 'on'),
  finished: choice('notices.finished', 'Work finished', toggle, onOff, WORK_NOTICE_DEFAULTS['notices.finished']),
  blocked: choice('notices.blocked', 'Work blocked', toggle, onOff, WORK_NOTICE_DEFAULTS['notices.blocked']),
  approval: choice('notices.approval', 'Approval needed', toggle, onOff, WORK_NOTICE_DEFAULTS['notices.approval']),
  newSessions: choice('composer.openStarted', 'New sessions', ['open', 'stay'], {
    open: 'Open', stay: 'Run in background',
  }, 'open'),
}

export const CROSS_NOTICE = 'Delegated tasks can share prompts and project data with other providers.'

const days = { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, uniqueItems: true, maxItems: 7 }
const time = { type: 'string', description: 'Local 24-hour HH:MM.' }
export const preferenceSchema = {
  type: 'object', additionalProperties: false, minProperties: 1,
  properties: {
    ...Object.fromEntries(Object.entries(workChoices).map(([name, choice]) =>
      [name, { type: 'string', enum: choice.values, description: choice.label }])),
    outsideApprovals: {
      type: 'string', enum: HOOK_PROVIDERS.flatMap(provider => toggle.map(state => provider + '-' + state)),
      description: 'Install or remove a provider approval hook. Request separately, one provider at a time.',
    },
    workDays: { ...days, description: 'Workdays, Sunday = 0. Empty clears workdays.' },
    workStart: time, workEnd: time,
    timeZone: { type: 'string', description: 'IANA work and Night shift time zone.' },
    nightDays: { ...days, description: 'Night shift start days, Sunday = 0. Empty disables unattended starts.' },
    nightTime: time,
    keepAwake: { type: 'boolean', description: 'Keep this Mac awake during a shift.' },
  },
}
