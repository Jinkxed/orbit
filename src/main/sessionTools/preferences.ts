import type { DatabaseSync } from 'node:sqlite'
import { APPROVAL_HOOK_KEYS, isHookProvider, type HookProvider } from '../../shared/approvalHook'
import { sessionRefKey } from '../../shared/board'
import { parseDelegation, type DelegationSettings } from '../../shared/delegation'
import { DAY_SHORT, isDays, isTime, parseSchedule } from '../../shared/schedule'
import { settingValueFits, type WindowSettingKey } from '../../shared/settingKeys'
import { parseShiftSettings } from '../../shared/shifts'
import { currentComposerRequest } from './directedChild'
import { AUTOMATIC_TICKETS_NOTICE, ticketCompletion } from '../../shared/ticketBehavior'
import { CROSS_NOTICE, preferenceSchema, workChoices } from '../../shared/workPreferences'
import { getRun, parentOf } from '../store/runs'
import { getSetting, setSetting } from '../store/settings'
import { transaction } from '../store/sqlite'

export interface PreferenceReview {
  confirm(detail: string, signal?: AbortSignal): Promise<boolean>
  changed(keys: WindowSettingKey[]): void
  outsideApprovals?(provider: HookProvider, enabled: boolean): Promise<string>
}

const invalid = () => new Error('Use only the listed preferences and valid choices.')
const formatDays = (value: number[]) => value.map(d => DAY_SHORT[d]).join(', ') || 'Off'
const timeValue = (value: unknown) => {
  if (!isTime(value)) throw invalid()
  return value
}
const dayValue = (value: unknown) => {
  if (!isDays(value) || value.length !== new Set(value).size) throw invalid()
  return value.slice().sort()
}

/** Read only affected settings and their dependencies. The sheet contains no free text from the agent. */
function proposal(db: DatabaseSync, args: Record<string, unknown>) {
  const before = new Map<WindowSettingKey, string | null>()
  const writes = new Map<WindowSettingKey, string>()
  const lines: string[] = []
  const read = (key: WindowSettingKey) => {
    if (!before.has(key)) before.set(key, getSetting(db, key))
    return before.get(key) ?? null
  }
  const put = (key: WindowSettingKey, value: string) => {
    if (!settingValueFits(key, value)) throw new Error('Check the work hours, time zone and 40-hour weekly limit.')
    if (read(key) !== value) writes.set(key, value)
  }
  let delegation: DelegationSettings | undefined
  for (const [name, choice] of Object.entries(workChoices)) {
    if (!Object.hasOwn(args, name)) continue
    const value = args[name]
    const next = choice.values.find(v => v === value)
    if (!next) throw invalid()
    if (choice.key === 'delegation') {
      delegation ??= parseDelegation(read('delegation'))
      if (name === 'crossProvider') delegation.crossProvider = next === 'on'
      else {
        const strategy = workChoices.delegation.values.find(v => v === next)
        if (!strategy) throw invalid()
        delegation.strategy = strategy
      }
    } else put(choice.key, next)
    lines.push(choice.label + ' → ' + choice.labels[next])
  }
  if (delegation) {
    put('delegation', JSON.stringify(delegation))
    if (delegation.crossProvider) lines.push(CROSS_NOTICE)
  }
  if (args.tasks && args.tasks !== 'off' || args.housekeeping && args.housekeeping !== 'off' || args.replies === 'on') {
    lines.push('These background features use session content with their configured models.')
  }
  if (args.tickets || args.completion) {
    const mode = args.tickets ?? read('tickets.mode')
    if (mode === 'automatic') {
      lines.push(AUTOMATIC_TICKETS_NOTICE)
      const completion = ticketCompletion(mode, args.completion ?? read('tickets.completion'))
      if (completion && (!args.completion || args.completion === 'inherit')) {
        lines.push('Ticket completion → ' + workChoices.completion.labels[completion])
      }
    }
    if (mode === 'off' && args.completion === 'verified') throw new Error('Ticket management is off. Choose a ticket mode before enabling completion.')
    if (mode === 'ask' || mode === 'requested') lines.push('Ticket mode still requires your input before closing.')
  }
  const hours = ['workDays', 'workStart', 'workEnd', 'timeZone'].some(k => Object.hasOwn(args, k))
  const shifts = ['nightDays', 'nightTime', 'keepAwake'].some(k => Object.hasOwn(args, k))
  if (hours || shifts) {
    const work = parseSchedule(read('schedule'))
    const shift = parseShiftSettings(read('shifts'))
    if (hours) {
      if ('workDays' in args) work.days = dayValue(args.workDays)
      if ('workStart' in args) work.start = timeValue(args.workStart)
      if ('workEnd' in args) work.end = timeValue(args.workEnd)
      if ('timeZone' in args) {
        if (typeof args.timeZone !== 'string' || !/^[A-Za-z0-9_+./-]{1,80}$/.test(args.timeZone)) throw invalid()
        work.timeZone = args.timeZone
      }
      put('schedule', JSON.stringify(work))
      lines.push('Work schedule → ' + formatDays(work.days) + ' · ' + work.start + '–' + work.end + ' ' + work.timeZone)
    }
    if (shifts) {
      if ('nightDays' in args) shift.nightDays = dayValue(args.nightDays)
      if ('nightTime' in args) shift.nightTime = timeValue(args.nightTime)
      if ('keepAwake' in args) {
        if (typeof args.keepAwake !== 'boolean') throw invalid()
        shift.keepAwake = args.keepAwake
      }
      put('shifts', JSON.stringify(shift))
    }
    lines.push('Night shift → ' + formatDays(shift.nightDays) + ' · ' + shift.nightTime + ' ' + work.timeZone,
      'Keep Mac awake during shifts → ' + (shift.keepAwake ? 'On' : 'Off'))
    if (shift.nightDays.length) lines.push('Queued Night shift work can run unattended.')
  }
  return { before, writes, detail: lines.join('\n') }
}

export function preferenceRequest(db: DatabaseSync, live: (id: string) => boolean, review: PreferenceReview) {
  let pending = false
  function caller(id: string) {
    const run = getRun(db, id)
    if (!run?.nativeRef || !live(id) || parentOf(db, sessionRefKey(run.provider, run.nativeRef)))
      throw new Error('Use an active top-level session to change Orbit preferences.')
    const message = currentComposerRequest(db, run)
    if (!message) throw new Error('Ask for preferences in a new turn from the Mac composer.')
    return [run.provider, run.nativeRef, message.seq, message.turnSeq].join(':')
  }
  return async (id: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    const source = caller(id)
    if (!Object.keys(args).length || Object.keys(args).some(k => !Object.hasOwn(preferenceSchema.properties, k))) throw invalid()
    if (pending) throw new Error('Another preferences request is open.')
    const canceled = 'Canceled. No preferences changed. Do not retry.'
    const confirm = async (detail: string) => {
      const accepted = await review.confirm(detail, signal)
      signal?.throwIfAborted()
      if (accepted && caller(id) !== source) throw new Error('The session changed. Nothing was saved.')
      return accepted
    }
    pending = true
    try {
      // Hook changes touch a provider's files. They have their own review and cannot
      // be batched with changes covered by the SQLite transaction.
      if (Object.hasOwn(args, 'outsideApprovals')) {
        const request = args.outsideApprovals
        if (!review.outsideApprovals || typeof request !== 'string' || Object.keys(args).length !== 1 ||
            !preferenceSchema.properties.outsideApprovals.enum.includes(request)) throw invalid()
        const [provider, action] = request.split('-')
        if (!isHookProvider(provider)) throw invalid()
        const key = APPROVAL_HOOK_KEYS[provider]
        const before = getSetting(db, key)
        const enable = action === 'on'
        const name = provider === 'codex' ? 'Codex' : 'Claude Code'
        if (!await confirm((enable ? 'Install' : 'Remove') + ' the Orbit approval hook in ' + name + ' settings on this Mac. ' +
          (enable ? 'Outside sessions can send tool requests to Needs you. You still decide each request.' :
            'Outside sessions will stop sending tool requests to Orbit.'))) return canceled
        if (getSetting(db, key) !== before) throw new Error('Approval settings changed during review. Nothing was saved.')
        return review.outsideApprovals(provider, enable)
      }
      const { before, writes, detail } = proposal(db, args)
      if (!writes.size) return 'These preferences are already saved.'
      if (!await confirm(detail)) return canceled
      transaction(db, () => {
        for (const [key, value] of before) {
          if (getSetting(db, key) !== value) throw new Error('Preferences changed during review. Nothing was saved.')
        }
        for (const [key, value] of writes) setSetting(db, key, value)
      })
      review.changed([...writes.keys()])
      return args.completion === 'verified' || args.tickets === 'automatic'
        ? 'Saved on this Mac. Check tracker_permissions. For requested automation, use request_project_tracker_approval only if needed and permitted.'
        : 'Saved on this Mac.'
    } finally {
      pending = false
    }
  }
}
