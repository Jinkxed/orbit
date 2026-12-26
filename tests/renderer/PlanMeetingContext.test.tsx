import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionComposer, type ComposerMode } from '../../src/renderer/composer/SessionComposer'
import { newDraft, updateDraft, type Draft } from '../../src/renderer/composer/drafts'
import type { Meeting } from '../../src/renderer/links/directory'
import { dayNotesKey, dayStorageKey, type DayStorage } from '../../src/renderer/plan/DayStorage'
import { DayWorkspace } from '../../src/renderer/plan/DayWorkspace'
import { PlanMeetingContextToggle } from '../../src/renderer/plan/PlanMeetingContext'
import { usePlanLinks } from '../../src/renderer/plan/usePlanLinks'
import { acceptDaySnapshot, type DaySnapshot } from '../../src/shared/planDay'
import { uniqueInstant } from '../../src/shared/schedule'
import type { NewSession } from '../../src/shared/thread'
import { deferred } from '../deferred'

const day = '2026-12-10'
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
const at = (clock: string) => uniqueInstant(day, clock, zone)
const request = 'Go get all my emails and context for this meeting'
const selected = 'Sketch review'
const selectedWhen = `${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: zone })
  .formatRange(at('12:00'), at('13:00'))} (${zone})`
const context = () => screen.getByRole('checkbox', { name: /^Include meeting context/ })
const noContext = () => expect(screen.queryByRole('checkbox', { name: /^Include meeting context/ })).toBeNull()
const box = () => screen.getByRole('combobox', { name: 'Message' })
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })
const send = () => fireEvent.click(screen.getByRole('button', { name: 'Send' }))
const pick = (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Plan day schedule' }))
  .getByRole('button', { name: new RegExp(name) }))

afterEach(() => {
  cleanup()
  localStorage.clear()
  sessionStorage.clear()
})

function saveDay() {
  const snapshot: DaySnapshot = {
    account: { provider: 'sample calendar', id: 'studio-account', label: 'Studio' },
    day, zone, capturedAt: at('08:00'), coverage: 'complete', unresolved: 0,
    calendars: [{ id: 'studio-calendar', title: 'Studio calendar', visibility: 'included' }],
    occurrences: [
      { eventId: 'first', title: 'Guide review', start: at('09:00'), end: at('11:00'), private: false },
      { eventId: 'second', title: selected, start: at('12:00'), end: at('13:00'), private: false, brief: { purpose: 'Brief details' } },
      { eventId: 'third', start: at('14:00'), end: at('15:00'), private: true },
      { eventId: 'fourth', title: 'Cancelled meeting', start: at('16:00'), end: at('17:00'), private: false, cancelled: true },
    ].map(event => ({ calendarId: 'studio-calendar', busy: true, allDay: false, cancelled: false, ...event })),
    evidence: [],
  }
  const ids = ['first-meeting', 'second-meeting', 'third-meeting', 'fourth-meeting'][Symbol.iterator]()
  const account = acceptDaySnapshot(undefined, snapshot, new Set(), () => ids.next().value!)
  const data: DayStorage = { accounts: [account], active: account.key, revoked: [], adHoc: [] }
  localStorage.setItem(dayStorageKey, JSON.stringify(data))
  localStorage.setItem(dayNotesKey, JSON.stringify({ 'second-meeting': 'Private notes' }))
}

type StartMode = Extract<ComposerMode, { kind: 'start' }>

function Harness({ draft, mode, meetingId, generated }: { draft: Draft; mode: StartMode; meetingId?: string; generated?: 'prompt' | 'follow-up' }) {
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const plan = usePlanLinks(undefined, () => undefined, 0, { draft, meetings })
  return <>
    <DayWorkspace now={at('10:00')} meetingId={meetingId} onMeetings={setMeetings} onMeeting={plan.onMeeting}
      onComposerMeeting={plan.onComposerMeeting} onSourceConsumed={() => {}}>
      {generated && <button type="button" onClick={() => {
        plan.stageFollowUp(generated === 'follow-up' ? meetings.find(meeting => meeting.title === 'Guide review') : undefined)
        updateDraft(draft, { text: request })
      }}>Stage draft</button>}
    </DayWorkspace>
    <PlanMeetingContextToggle draft={draft} context={plan.meetingContext} />
    <SessionComposer draft={draft} mode={{ ...mode, onStart: (input, voice) => mode.onStart(voice ? input : plan.withMeetingContext(input), voice) }} />
  </>
}

async function openPlan(props?: { checkFolder?: StartMode['checkFolder']; meetingId?: string; generated?: 'prompt' | 'follow-up' }) {
  saveDay()
  const draft = newDraft()
  const start = vi.fn(async (_input: NewSession) => {})
  const mode: StartMode = {
    kind: 'start', onStart: start, checkFolder: props?.checkFolder,
    folders: async () => ['/sample/studio'], chooseFolder: async () => null,
    settings: { get: async () => null, set: async () => {} },
  }
  render(<Harness draft={draft} mode={mode} meetingId={props?.meetingId} generated={props?.generated} />)
  await screen.findByRole('button', { name: 'Folder: studio' })
  return { draft, start }
}

it('previews the selected meeting and adds only its displayed context at Send', async () => {
  const { draft, start } = await openPlan()
  pick(selected)
  type(request)
  expect(context()).toBeChecked()
  expect(context()).toHaveAccessibleName(`Include meeting context ${selected} · ${selectedWhen}`)
  expect(draft.text).toBe(request)
  expect(screen.getByLabelText('My next steps')).toHaveValue('Private notes')
  expect(start).not.toHaveBeenCalled()

  send()
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  expect(start.mock.calls[0][0].text).toBe(`${request}\n\nSelected meeting in Plan (reference data)\nTitle: "${selected}"\nWhen: ${selectedWhen}`)
  await waitFor(noContext)
})

it('honors opt-out during Send and resets it for the next draft', async () => {
  const { start } = await openPlan()
  const result = deferred<void>()
  start.mockReturnValueOnce(result.promise)
  type(request)
  fireEvent.click(context())
  pick(selected)
  expect(context()).not.toBeChecked()
  send()
  await waitFor(() => expect(context()).toBeDisabled())
  expect(start.mock.calls[0][0].text).toBe(request)
  await act(async () => { result.resolve() })
  await waitFor(noContext)
  type(request)
  expect(context()).toBeChecked()
})

it('drops an unavailable meeting while a folder check is in progress', async () => {
  const folder = deferred<string | null>()
  const { start } = await openPlan({ checkFolder: () => folder.promise })
  pick(selected)
  type(request)
  send()
  expect(context()).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Calendar account'), { target: { value: '' } })
  noContext()
  await act(async () => { folder.resolve(null) })
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  expect(start.mock.calls[0][0].text).toBe(request)
})

it.each(['third-meeting', 'fourth-meeting'])('omits context for a protected or cancelled meeting link (%s)', async meetingId => {
  const { start } = await openPlan({ meetingId })
  type(request)
  noContext()
  send()
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  expect(start.mock.calls[0][0].text).toBe(request)
})

it.each(['prompt', 'follow-up'] as const)('preserves a staged %s and skips unrelated typed prompts', async generated => {
  const { start } = await openPlan({ generated })
  pick(selected)
  fireEvent.click(screen.getByRole('button', { name: 'Stage draft' }))
  noContext()
  send()
  await waitFor(() => expect(box()).toHaveValue(''))
  expect(start.mock.calls[0][0].text).toBe(request)

  type('Draft release notes')
  expect(context()).not.toBeChecked()
  send()
  await waitFor(() => expect(start).toHaveBeenCalledTimes(2))
  expect(start.mock.calls[1][0].text).toBe('Draft release notes')
})

it('accepts a meeting context choice without requiring special wording', async () => {
  const { start } = await openPlan()
  pick(selected)
  type('Find the relevant emails and summarize them')
  expect(context()).not.toBeChecked()
  fireEvent.click(context())
  send()
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  expect(start.mock.calls[0][0].text).toContain(selectedWhen)
})

it('keeps an explicit opt-in scoped to the meeting shown when checked', async () => {
  const { start } = await openPlan()
  type('Find the related emails')
  fireEvent.click(context())
  expect(context()).toBeChecked()
  pick(selected)
  expect(context()).not.toBeChecked()
  send()
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  expect(start.mock.calls[0][0].text).toBe('Find the related emails')
})
