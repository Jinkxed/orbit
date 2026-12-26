import type { DayMeeting } from '../../shared/planDay'
import { useDraftSnapshot, useDraftValue, type Draft } from '../composer/drafts'
import styles from './DayWorkspace.module.css'

export type PlanComposerMeeting = { id: string; title: string; when: string }
type MeetingContextChoice = { meeting: PlanComposerMeeting; included: boolean | undefined; setIncluded(value: boolean): void }

export function planComposerMeeting(meeting: DayMeeting | undefined, timeZone: string): PlanComposerMeeting | null {
  if (meeting?.kind !== 'meeting' && meeting?.kind !== 'adhoc') return null
  const { title, start, end, allDay } = meeting
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: allDay ? undefined : 'short', timeZone })
  // An all-day event's end is exclusive. Display only the dates it occupies.
  const range = format.formatRange(start, allDay ? end - 1 : end)
  return { id: meeting.id, title, when: `${range} (${allDay ? 'all day' : timeZone})` }
}

// Explicit meeting references default on. Other requests can opt in without any special phrasing.
export function includeMeeting(text: string, choice?: boolean): boolean | null {
  if (!text.trim() || text.trimStart().startsWith('/')) return null
  return choice ?? /\b(?:this|the\s+(?:selected|current))\s+meeting\b/i.test(text)
}

export function PlanMeetingContextToggle({ draft, context }: { draft: Draft; context?: MeetingContextChoice }) {
  const checked = useDraftSnapshot(draft, () => context ? includeMeeting(draft.text, context.included) : null)
  const sending = useDraftValue(draft, 'sending')
  if (!context || checked === null) return null
  const { meeting, setIncluded } = context
  return <label className={styles.composerMeeting}>
    <input type="checkbox" checked={checked} disabled={sending} onChange={event => setIncluded(event.target.checked)} />
    <span>Include meeting context <small>{meeting.title} · {meeting.when}</small></span>
  </label>
}
