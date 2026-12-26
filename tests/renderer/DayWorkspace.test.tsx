import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dayAccountKey, parseDaySnapshot } from '../../src/shared/planDay'
import type { CalendarStatus } from '../../src/shared/calendarAgent'
import type { ChangeEvent } from '../../src/shared/types'
import { Covered } from '../../src/renderer/state/covered'
import { DayWorkspace, type DayWorkspaceProps } from '../../src/renderer/plan/DayWorkspace'
import { dayNotesKey, dayScrollKey, dayStorageKey, dayWorkingHoursKey } from '../../src/renderer/plan/DayStorage'
import { SHOW_LINKS } from '../../src/renderer/links/LinkActions'
import { SCHEDULE_KEY, uniqueInstant } from '../../src/shared/schedule'

const day = '2026-12-10'
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
const at = (time: string) => uniqueInstant(day, time, zone)
const iso = (time: string) => new Date(at(time)).toISOString()

function snapshot(id = 'synthetic-a', label = 'Sample Work', capturedAt = '08:30', start = '10:00', title = 'Studio briefing') {
  const event = (eventId: string, name: string, calendarId: string, from: string, to: string) => ({
    calendarId, eventId, title: name, start: iso(from), end: iso(to),
    allDay: false, busy: true, cancelled: false, private: false,
  })
  return JSON.stringify({
    version: 1, account: { provider: 'sample calendar', id, label }, day, zone, capturedAt: iso(capturedAt), coverage: 'complete',
    calendars: [{ id: 'work', title: 'Work calendar', visibility: 'included' }, { id: 'other', title: 'Other calendar', visibility: 'included' }],
    occurrences: [event('briefing-key', title, 'work', start, '12:00'), event('other-key', 'Sensitive sample event', 'other', '13:00', '14:00')],
    evidence: [{
      accountId: id, calendarId: 'work', eventId: 'briefing-key', match: 'confirmed', source: 'Sample notes',
      reference: 'synthetic-document', summary: 'Next steps discussed.', claims: [
        { action: 'Send revised draft', owner: 'Avery', side: 'mine', kind: 'commitment', quote: 'I will send the revised draft.' },
      ],
    }],
  })
}

const defaultProps = () => ({
  now: at('09:00'), onFollowUp: vi.fn(), onMeeting: vi.fn(), onMeetings: vi.fn(), onSourceConsumed: vi.fn(),
  children: <div>Attention and workflows</div>,
})

function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name }))
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear() })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('Plan day workspace', () => {
  it('stages a question for the selected block and date only when requested', () => {
    const props = defaultProps()
    render(<DayWorkspace {...props} />)
    expect(props.onFollowUp).not.toHaveBeenCalled()
    click('What needs my attention this morning?')
    expect(props.onFollowUp).toHaveBeenCalledWith(expect.stringContaining(day))
    click(/Wrap-up/)
    expect(props.onFollowUp).toHaveBeenCalledTimes(1)
    click('What’s still open today?')
    expect(props.onFollowUp.mock.lastCall![0]).toContain('What’s still open today?')
    expect(props.onFollowUp.mock.lastCall![0]).toContain(zone)
  })

  it.each(['12:00', '12:10'])('carries the same commitment across a next call starting at %s', next => {
    const onFollowUp = vi.fn()
    const props = { ...defaultProps(), onFollowUp, now: at('12:01') }
    const source = JSON.parse(snapshot())
    source.occurrences[1].start = iso(next)
    const app = render(<DayWorkspace {...props} sourceText={JSON.stringify(source)} />)
    click('Confirm and save snapshot')
    app.rerender(<DayWorkspace {...props} />)
    const adjacent = next === '12:00'
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(adjacent ? 'Sensitive sample event' : 'Focus')
    expect(onFollowUp).not.toHaveBeenCalled()
    if (adjacent) click(/Studio briefing/)
    click('Draft follow-up')
    expect(onFollowUp).toHaveBeenCalledTimes(1)
    const draft = onFollowUp.mock.calls[0][0]
    expect(draft).toContain('Send revised draft')
    expect(draft).toContain('synthetic-document')
    expect(draft).not.toContain('Sensitive sample event')
    expect(onFollowUp.mock.calls[0][1]).toEqual(
      expect.objectContaining({ id: expect.any(String), title: 'Studio briefing' }),
    )
  })

  it('uses the specific commitment’s meeting in wrap-up', () => {
    const props = { ...defaultProps(), now: at('18:30') }
    const source = JSON.parse(snapshot())
    source.occurrences[1].title = 'Sketch review'
    source.evidence.push({
      ...source.evidence[0], calendarId: 'other', eventId: 'other-key',
      reference: 'sketch-notes', claims: [
        { action: 'Share the sketches', owner: 'Avery', side: 'mine', kind: 'commitment', quote: 'I will share the sketches.' },
      ],
    })
    render(<DayWorkspace {...props} sourceText={JSON.stringify(source)} />)
    click('Confirm and save snapshot')
    expect(screen.getByRole('heading', { level: 1, name: 'Wrap-up' })).toBeVisible()
    const item = screen.getByText('Send revised draft', { selector: 'strong' }).closest('li')!
    fireEvent.click(within(item).getByRole('button', { name: 'Draft follow-up' }))
    const origin = props.onMeetings.mock.lastCall![0].find((target: { title: string }) => target.title === 'Studio briefing')
    expect(props.onFollowUp).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Send revised draft'), origin)
    expect(props.onFollowUp.mock.calls[0][0]).not.toContain('sketch-notes')
  })

  it('rechecks calendar exclusions made while a preview is open', () => {
    const props = defaultProps()
    const app = render(<DayWorkspace {...props} sourceText={snapshot()} />)
    click('Confirm and save snapshot')
    app.rerender(<DayWorkspace {...props} />)
    app.rerender(<DayWorkspace {...props} sourceText={snapshot()} />)
    const rail = screen.getByRole('complementary', { name: 'Day rail' })
    fireEvent.click(within(rail).getByText('Calendar sources'))
    const preview = screen.getByRole('region', { name: 'Review day snapshot' })
    fireEvent.click(within(preview).getByLabelText('Work calendar'))
    fireEvent.click(within(rail).getByLabelText('Other calendar'))
    expect(within(preview).getByLabelText('Work calendar')).not.toBeChecked()
    fireEvent.click(within(preview).getByLabelText('Other calendar'))
    fireEvent.click(within(rail).getByLabelText('Other calendar'))
    fireEvent.click(within(rail).getByLabelText('Other calendar'))
    expect(within(preview).getByLabelText('Work calendar')).not.toBeChecked()
    expect(within(preview).getByLabelText('Other calendar')).not.toBeChecked()
    expect(within(preview).queryByText('Sensitive sample event')).toBeNull()
    click('Confirm and save snapshot')
    expect(localStorage.getItem(dayStorageKey)).not.toContain('Sensitive sample event')
  })

  it('requires confirmation, saves private notes by opaque ID and preserves selection when the clock advances', () => {
    const props = defaultProps()
    const view = render(<DayWorkspace {...props} sourceText={snapshot()} />)
    const review = screen.getByRole('region', { name: 'Review day snapshot' })
    expect(within(review).getByText('Studio briefing', { selector: 'strong' })).toBeInTheDocument()
    expect(localStorage.getItem(dayStorageKey)).toBeNull()
    expect(props.onMeetings).toHaveBeenLastCalledWith([])
    fireEvent.click(within(review).getByRole('checkbox', { name: 'Other calendar' }))
    expect(within(review).queryByText('Sensitive sample event')).toBeNull()
    click('Confirm and save snapshot')
    expect(props.onSourceConsumed).toHaveBeenCalledTimes(1)
    view.rerender(<DayWorkspace {...props} />)
    expect(screen.getByRole('button', { name: /Protected time/ })).toBeInTheDocument()
    expect(localStorage.getItem(dayStorageKey)).not.toContain('Sensitive sample event')
    click(/Protected time/)
    expect(props.onMeeting).toHaveBeenLastCalledWith(null)
    expect(screen.queryByRole('button', { name: 'Linked work' })).toBeNull()
    click(/Studio briefing/)
    expect(screen.getByRole('heading', { level: 1, name: 'Studio briefing' })).toBeInTheDocument()
    const id = vi.mocked(props.onMeeting).mock.lastCall?.[0]?.id
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(props.onMeetings).toHaveBeenLastCalledWith([{ id, title: 'Studio briefing' }])
    fireEvent.change(screen.getByRole('textbox', { name: 'My next steps' }), { target: { value: 'My local-only thought' } })
    expect(JSON.parse(localStorage.getItem(dayNotesKey) ?? '{}')[id!]).toBe('My local-only thought')
    const link = vi.fn()
    window.addEventListener(SHOW_LINKS, link, { once: true })
    click('Linked work')
    expect(link.mock.calls[0][0].detail.address).toEqual({ kind: 'meeting', objectKey: id })

    view.rerender(<DayWorkspace {...props} now={at('14:10')} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Studio briefing' })).toBeInTheDocument()
    expect(screen.getByText('Send revised draft')).toBeInTheDocument()
    expect(screen.getByText('“I will send the revised draft.”')).toBeInTheDocument()
    const brief = screen.getByRole('region', { name: 'Day brief' })
    const workflow = screen.getByText('Attention and workflows')
    expect(brief.compareDocumentPosition(workflow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    view.unmount()
    render(<DayWorkspace {...props} now={at('16:00')} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Focus' })).toBeInTheDocument()
    expect(screen.queryByText('Back to now')).toBeNull()
    click(/Studio briefing/)
    expect(screen.getByRole('textbox', { name: 'My next steps' })).toHaveValue('My local-only thought')
    click('Back to now')
    expect(screen.getByRole('heading', { level: 1, name: 'Focus' })).toBeInTheDocument()
  })

  it('switches between saved accounts without offering offline or removal controls', () => {
    const props = defaultProps()
    const view = render(<DayWorkspace {...props} sourceText={snapshot()} />)
    click('Confirm and save snapshot')
    view.rerender(<DayWorkspace {...props} sourceText={snapshot('synthetic-b', 'Sample Studio', '08:45', '10:00', 'Alternate briefing')} />)
    click('Confirm and save snapshot')
    view.rerender(<DayWorkspace {...props} />)
    fireEvent.click(screen.getByText('Calendar sources'))
    expect(screen.queryByText(/offline|revoke|allow snapshot imports/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /Studio briefing/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Alternate briefing/ })).toBeInTheDocument()
    expect(props.onMeetings).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ title: 'Alternate briefing' })]))
    const account = screen.getByLabelText('Calendar account')
    const work = screen.getByRole<HTMLOptionElement>('option', { name: /Sample Work/ })
    fireEvent.change(account, { target: { value: work.value } })
    expect(screen.getByRole('button', { name: /Studio briefing/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Alternate briefing/ })).toBeNull()
    fireEvent.change(account, { target: { value: '' } })
    expect(screen.queryByRole('button', { name: /Studio briefing/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Enable Calendar Agent' })).toBeDisabled()
    expect(screen.getByText('Select a calendar account to enable sync.')).toBeVisible()
    expect(props.onFollowUp).not.toHaveBeenCalled()
  })

  it('marks a partial day after the review closes and clears the note on a complete import', () => {
    const props = defaultProps()
    const source = JSON.parse(snapshot())
    const view = render(<DayWorkspace {...props} sourceText={snapshot()} />)
    click('Confirm and save snapshot')
    const partial = { ...source, capturedAt: iso('08:45'), coverage: 'partial', evidence: [], occurrences: [] }
    view.rerender(<DayWorkspace {...props} sourceText={JSON.stringify(partial)} />)
    click('Confirm and save snapshot')
    view.rerender(<DayWorkspace {...props} />)
    expect(screen.getByText(/· Partial/)).toBeVisible()
    expect(screen.getByRole('button', { name: /Studio briefing/ })).toBeVisible()
    view.rerender(<DayWorkspace {...props} sourceText={snapshot('synthetic-a', 'Sample Work', '08:55')} />)
    click('Confirm and save snapshot')
    expect(screen.queryByText(/· Partial/)).toBeNull()
  })

  it('keeps a previously offline account blocked until imports are explicitly restored', () => {
    const props = defaultProps()
    const view = render(<DayWorkspace {...props} sourceText={snapshot()} />)
    click('Confirm and save snapshot')
    view.unmount()
    const saved = JSON.parse(localStorage.getItem(dayStorageKey)!)
    saved.accounts[0].offline = true
    localStorage.setItem(dayStorageKey, JSON.stringify(saved))
    render(<DayWorkspace {...props} sourceText={snapshot('synthetic-a', 'Sample Work', '08:45')} />)
    fireEvent.click(screen.getByText('Calendar sources'))
    expect(screen.getByRole('button', { name: /Studio briefing/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm and save snapshot' })).toBeDisabled()
    click('Allow snapshot imports')
    expect(screen.getByRole('button', { name: 'Confirm and save snapshot' })).toBeEnabled()
    expect(screen.queryByText(/offline|allow snapshot imports/i)).toBeNull()
  })

  it('keeps a parent-driven clock with no refresh timers even while hidden', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    const props = defaultProps()
    const view = render(<DayWorkspace {...props} />)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(vi.getTimerCount()).toBe(0)
    visibility.mockReturnValue(false)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    view.rerender(<DayWorkspace {...props} now={at('17:00')} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Wrap-up' })).toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(0)
    expect(props.onFollowUp).not.toHaveBeenCalled()
  })

  it('keeps a missing deep link selected, acknowledges repeat requests, and shows only the selected meeting’s linked work', () => {
    const props = defaultProps()
    const linkedItems = (item: { title: string }) => <p>{item.title === 'Studio briefing' ? 'Linked sample session' : 'Other work'}</p>
    const view = render(<DayWorkspace {...props} sourceText={snapshot()} linkedItems={linkedItems} />)
    click('Confirm and save snapshot')
    view.rerender(<DayWorkspace {...props} linkedItems={linkedItems} />)
    expect(screen.queryByText('Linked sample session')).toBeNull()
    expect(screen.getByText('Other work')).toBeInTheDocument()
    click(/Studio briefing/)
    const id = vi.mocked(props.onMeeting).mock.lastCall?.[0]?.id
    const heading = screen.getByRole('heading', { name: 'Linked work' })
    const related = screen.getByText('Linked sample session')
    expect(heading.parentElement?.nextElementSibling).toBe(related)

    const atMeeting = { ...props, now: at('11:00'), linkedItems }
    const missing = 'missing-synthetic-meeting'
    view.rerender(<DayWorkspace {...atMeeting} meetingId={missing} />)
    expect(screen.getByRole('heading', { name: 'Meeting unavailable' })).toBeInTheDocument()
    expect(props.onMeeting).toHaveBeenLastCalledWith(null)
    expect(screen.queryByText('Linked sample session')).toBeNull()
    expect(screen.getByRole('button', { name: /Studio briefing/ })).toHaveAttribute('aria-pressed', 'false')
    const acknowledgements = vi.mocked(props.onMeeting).mock.calls.length

    view.rerender(<DayWorkspace {...atMeeting} />)
    expect(screen.getByRole('heading', { name: 'Meeting unavailable' })).toBeInTheDocument()
    view.rerender(<DayWorkspace {...atMeeting} meetingId={missing} />)
    expect(props.onMeeting).toHaveBeenCalledTimes(acknowledgements + 1)
    view.rerender(<DayWorkspace {...atMeeting} meetingId={id} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Studio briefing' })).toBeInTheDocument()
    expect(props.onMeeting).toHaveBeenLastCalledWith({ id, title: 'Studio briefing' })
    const opened = vi.mocked(props.onMeeting).mock.calls.length
    view.rerender(<DayWorkspace {...atMeeting} />)
    view.rerender(<DayWorkspace {...atMeeting} meetingId={id} />)
    expect(props.onMeeting).toHaveBeenCalledTimes(opened + 1)
  })

  it('keeps an explicit meeting selected when a refresh removes it, until another row is chosen', () => {
    const props = defaultProps()
    const view = render(<DayWorkspace {...props} sourceText={snapshot()} />)
    click('Confirm and save snapshot')
    const next = JSON.parse(snapshot('synthetic-a', 'Sample Work', '08:45'))
    next.occurrences = next.occurrences.filter((event: { eventId: string }) => event.eventId !== 'briefing-key')
    next.evidence = []
    view.rerender(<DayWorkspace {...props} sourceText={JSON.stringify(next)} />)
    click(/Studio briefing/)
    click('Confirm and save snapshot')
    view.rerender(<DayWorkspace {...props} now={at('13:15')} />)
    expect(screen.getByRole('heading', { name: 'Meeting unavailable' })).toBeInTheDocument()
    expect(props.onMeeting).toHaveBeenLastCalledWith(null)
    click(/Sensitive sample event/)
    expect(screen.getByRole('heading', { level: 1, name: 'Sensitive sample event' })).toBeInTheDocument()
  })

  it('browses calendar dates without reading a source, then returns to the live block', () => {
    const props = defaultProps()
    const view = render(<DayWorkspace {...props} now={at('08:30')} />)
    const morning = () => screen.getByRole('button', { name: /Morning work/ })
    expect(morning()).not.toHaveAttribute('aria-current')
    const middle = screen.getByRole('region', { name: 'Day workspace' })
    middle.scrollTop = 330
    click('Next day')
    expect(middle.scrollTop).toBe(0)
    expect(props.onFollowUp).not.toHaveBeenCalled()
    expect(morning()).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Enable Calendar Agent' })).toBeDisabled()
    expect(screen.queryByText('Draft calendar read')).toBeNull()
    click('Previous day')
    view.rerender(<DayWorkspace {...props} />)
    expect(morning()).toHaveAttribute('aria-current', 'time')
    click('Previous day')
    view.rerender(<DayWorkspace {...props} now={at('18:00')} />)
    expect(morning()).toHaveAttribute('aria-pressed', 'true')
    click('Back to today')
    expect(screen.getByRole('button', { name: /Wrap-up/ })).toHaveAttribute('aria-current', 'time')
    expect(props.onFollowUp).not.toHaveBeenCalled()
  })

  it('keeps the date of a local meeting draft and the selected side of midnight', () => {
    const props = defaultProps()
    render(<DayWorkspace {...props} />)
    click('Ad hoc meeting')
    fireEvent.keyDown(screen.getByLabelText('Meeting title'), { key: 'Escape' })
    expect(screen.getByRole('button', { name: 'Ad hoc meeting' })).toHaveFocus()
    click('Next day')
    click('Ad hoc meeting')
    fireEvent.change(screen.getByLabelText('Meeting title'), { target: { value: 'Late review' } })
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '23:45' } })
    click('Previous day')
    click('Add local meeting')
    const date = () => within(screen.getByRole('complementary')).getByRole('heading').querySelector('time')
    expect(date()).toHaveAttribute('datetime', '2026-12-11')
    click('Next day')
    click(/Late review/)
    expect(date()).toHaveAttribute('datetime', '2026-12-12')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Late review')
    expect(props.onFollowUp).not.toHaveBeenCalled()
  })

  it('restores the rail and middle scroll positions independently when Plan is remounted', () => {
    const props = defaultProps()
    const view = render(<DayWorkspace {...props} />)
    const rail = screen.getByRole('complementary', { name: 'Day rail' })
    const main = screen.getByRole('region', { name: 'Day workspace' })
    const schedule = screen.getByRole('navigation', { name: 'Plan day schedule' })
    rail.scrollTop = 43
    main.scrollTop = 152
    schedule.scrollLeft = 16
    view.unmount()
    expect(JSON.parse(sessionStorage.getItem(dayScrollKey) ?? '{}')).toMatchObject({ rail: 43, middle: 152, schedule: 16 })
    render(<DayWorkspace {...props} />)
    expect(screen.getByRole('complementary', { name: 'Day rail' }).scrollTop).toBe(43)
    expect(screen.getByRole('region', { name: 'Day workspace' }).scrollTop).toBe(152)
    expect(screen.getByRole('navigation', { name: 'Plan day schedule' }).scrollLeft).toBe(16)
    expect(localStorage.getItem(dayScrollKey)).toBeNull()
  })

  it('edits and restores Plan-only hours when an Orbit schedule is unavailable', () => {
    const props = { ...defaultProps(), now: at('15:30') }
    const view = render(<DayWorkspace {...props} />)
    fireEvent.click(screen.getByLabelText(/^Working hours:/))
    expect(screen.getByLabelText('Work start')).toHaveValue('09:00')
    expect(screen.getByLabelText('Work end')).toHaveValue('17:00')
    fireEvent.change(screen.getByLabelText('Work start'), { target: { value: '16:00' } })
    fireEvent.change(screen.getByLabelText('Work end'), { target: { value: '15:00' } })
    click('Save Plan hours')
    expect(screen.getByRole('alert')).toHaveTextContent('End time must be later')
    expect(localStorage.getItem(dayWorkingHoursKey)).toBeNull()
    fireEvent.change(screen.getByLabelText('Work start'), { target: { value: '07:30' } })
    click('Save Plan hours')
    expect(screen.getByRole('heading', { level: 1, name: 'Wrap-up' })).toBeInTheDocument()
    view.unmount()
    render(<DayWorkspace {...props} />)
    fireEvent.click(screen.getByLabelText(/^Working hours:/))
    expect(screen.getByLabelText('Work start')).toHaveValue('07:30')
    expect(screen.getByLabelText('Work end')).toHaveValue('15:00')
  })

  it('reuses saved Orbit hours and its zone and coalesces schedule changes while hidden', async () => {
    const workZone = 'Asia/Tokyo'
    const props = { ...defaultProps(), now: uniqueInstant(day, '15:30', workZone) }
    localStorage.setItem(dayWorkingHoursKey, JSON.stringify({ start: '06:00', end: '22:00' }))
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    const initial = JSON.stringify({ days: [1, 2, 3, 4, 5], start: '07:30', end: '15:00', timeZone: workZone })
    const get = vi.fn(async () => initial as string | null)
    const subscribe = vi.fn<NonNullable<DayWorkspaceProps['bridge']>['onChange']>().mockReturnValue(() => {})
    const bridge = { settings: { get }, onChange: subscribe }
    await act(async () => { render(<DayWorkspace {...props} bridge={bridge} />) })
    expect(get).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(get).toHaveBeenCalledExactlyOnceWith(SCHEDULE_KEY)
    expect(screen.getByRole('heading', { level: 1, name: 'Wrap-up' })).toBeInTheDocument()
    expect(screen.getByText('07:30–15:00 - Asia/Tokyo')).toBeVisible()
    expect(screen.queryByLabelText('Work start')).toBeNull()
    const change = subscribe.mock.calls[0][0]
    hidden.mockReturnValue(true)
    act(() => {
      change({ kind: 'settings', key: SCHEDULE_KEY })
      change({ kind: 'settings', key: SCHEDULE_KEY })
    })
    expect(get).toHaveBeenCalledTimes(1)
    get.mockResolvedValueOnce(null)
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(get).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByText(`06:00–22:00 - ${zone}`))
    expect(screen.getByLabelText('Work end')).toHaveValue('22:00')
    get.mockResolvedValueOnce(JSON.stringify({ days: [], start: '06:30', end: '13:00', timeZone: workZone }))
    await act(async () => { change({ kind: 'settings', key: SCHEDULE_KEY }) })
    expect(screen.getByText('06:30–13:00 - Asia/Tokyo')).toBeVisible()
  })

  it('suspends the schedule reader behind Settings and catches up once', async () => {
    const get = vi.fn(async () => null)
    const off = vi.fn()
    const subscribe = vi.fn<NonNullable<DayWorkspaceProps['bridge']>['onChange']>().mockReturnValue(off)
    const props = { ...defaultProps(), bridge: { settings: { get }, onChange: subscribe } }
    const view = (covered: boolean) => <Covered.Provider value={covered}><DayWorkspace {...props} /></Covered.Provider>
    const app = render(view(true))
    expect(get).not.toHaveBeenCalled()
    await act(async () => app.rerender(view(false)))
    expect(get).toHaveBeenCalledTimes(1)
    app.rerender(view(true))
    expect(off).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledTimes(1)
    await act(async () => app.rerender(view(false)))
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('adds a keyboard-accessible local meeting and opens its saved ID on request', () => {
    const props = defaultProps()
    const view = render(<DayWorkspace {...props} />)
    click('Ad hoc meeting')
    expect(screen.getByRole('textbox', { name: 'Meeting title' })).toHaveFocus()
    fireEvent.change(screen.getByRole('textbox', { name: 'Meeting title' }), { target: { value: 'Local check-in' } })
    click('Add local meeting')
    expect(screen.getByRole('heading', { level: 1, name: 'Local check-in' })).toBeInTheDocument()
    const id = vi.mocked(props.onMeeting).mock.lastCall?.[0]?.id
    const later = at('11:00')
    expect(screen.queryByText('Back to now')).toBeNull()
    view.rerender(<DayWorkspace {...props} now={later} />)
    click('Back to now')
    expect(screen.getByRole('heading', { level: 1, name: 'Morning work' })).toBeInTheDocument()
    view.rerender(<DayWorkspace {...props} now={later} meetingId={id} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Local check-in' })).toBeInTheDocument()
    expect(props.onFollowUp).not.toHaveBeenCalled()
  })
})

it.each([
  { workingHours: [], label: 'Day off' },
  { workingHours: [{ start: '08:00', end: '12:00' }, { start: '13:30', end: '17:00' }], label: '08:00–12:00, 13:30–17:00' },
])('shows $label and the zone directly in the rail', ({ workingHours, label }) => {
  const source = { ...JSON.parse(snapshot()), workingHours }
  source.account.provider = 'Google Calendar'
  render(<DayWorkspace {...defaultProps()} sourceText={JSON.stringify(source)} />)
  click('Confirm and save snapshot')
  expect(screen.getByText(`${label} - ${zone}`)).toBeVisible()
  expect(screen.queryByLabelText('Work start')).toBeNull()
})

it('syncs only the linked agent, follows the clock and falls back without overwriting Orbit hours', async () => {
  const listeners = new Set<(event: ChangeEvent) => void>()
  const emit = (event: ChangeEvent) => listeners.forEach(fn => fn(event))
  const onChange = (fn: (event: ChangeEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn) }
  const get = vi.fn(async () => JSON.stringify({ timeZone: zone, days: [4], start: '07:45', end: '16:00' }))
  const source = { ...JSON.parse(snapshot()), evidence: [], workingHours: [{ start: '08:15', end: '17:30' }] }
  source.account.provider = 'Google Calendar'
  const id = 'calendar'
  let state: CalendarStatus = { enabled: false }
  const status = vi.fn(async () => state)
  const enable = vi.fn(async () => { state = { id, enabled: true, hourly: true, snapshot: parseDaySnapshot(JSON.stringify(source), 'calendar') } })
  const pause = vi.fn(async () => { state = { id, enabled: false } })
  const props = { ...defaultProps(), bridge: { onChange, settings: { get }, calendarAgent: { status, enable, pause } } }
  const app = render(<DayWorkspace {...props} />)
  await act(async () => {})
  await act(async () => click('Enable Calendar Agent'))
  expect(enable).toHaveBeenCalledExactlyOnceWith()
  expect(props.onFollowUp).not.toHaveBeenCalled()
  expect(screen.queryByText(/Calendar Agent|Snapshot from|Sync today/)).toBeNull()
  expect(screen.getByText(`08:15–17:30 - ${zone}`)).toBeVisible()
  click(/Morning work/)
  app.rerender(<DayWorkspace {...props} now={at('10:30')} />)
  expect(screen.getByRole('heading', { level: 1, name: 'Studio briefing' })).toBeInTheDocument()
  expect(screen.queryByText('Back to now')).toBeNull()
  fireEvent.click(screen.getByText('Calendar sources'))
  fireEvent.click(screen.getByLabelText('Other calendar'))
  const reads = status.mock.calls.length
  await act(async () => {
    emit({ kind: 'managed', agentId: 'other' })
    emit({ kind: 'managed', agentId: id, handedOff: true })
    emit({ kind: 'sessions', runIds: ['other'], settledAgentIds: ['other'] })
    emit({ kind: 'portable', configuredId: 'other' })
  })
  expect(status).toHaveBeenCalledTimes(reads)
  click('Next day')
  expect(status).toHaveBeenCalledTimes(reads)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const settled: ChangeEvent = { kind: 'sessions', runIds: ['run'], settledAgentIds: [id] }
  state = { ...state, snapshot: { ...state.snapshot!, workingHours: undefined, capturedAt: at('10:10') } }
  act(() => { emit(settled); emit(settled) })
  expect(status).toHaveBeenCalledTimes(reads)
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(status).toHaveBeenCalledTimes(reads + 1)
  expect(within(screen.getByRole('complementary')).getByRole('heading').querySelector('time')).toHaveAttribute('datetime', '2026-12-11')
  click('Back to today')
  expect(status).toHaveBeenCalledTimes(reads + 1)
  expect(get).toHaveBeenCalledTimes(1)
  expect(screen.getByText(`07:45–16:00 - ${zone}`)).toBeVisible()
  expect(localStorage.getItem(dayStorageKey)).not.toContain('Sensitive sample event')
  state = { ...state, snapshot: parseDaySnapshot(snapshot('second', 'Another', '10:20', '10:00', 'Wrong account')) }
  await act(async () => emit(settled))
  expect(localStorage.getItem(dayStorageKey)).not.toContain('Wrong account')
  expect(screen.getByText(/· Saved only/)).toBeVisible()
  expect(screen.queryByText(/Calendar Agent|Snapshot from/)).toBeNull()
  fireEvent.change(screen.getByLabelText('Calendar account'), { target: { value: '' } })
  expect(screen.queryByText(/· Saved only/)).toBeNull()
  expect(pause).not.toHaveBeenCalled()
  expect(screen.queryByText(/Calendar Agent|enable sync/)).toBeNull()
  state = { id, enabled: false }
  await act(async () => emit({ kind: 'portable', configuredId: id, calendar: true }))
  expect(screen.queryByText(/Calendar Agent|enable sync/)).toBeNull()
})

it('learns a late binding and hides sync errors even before the first snapshot arrives', async () => {
  const listeners = new Set<(event: ChangeEvent) => void>()
  const onChange = (fn: (event: ChangeEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn) }
  const emit = (event: ChangeEvent) => listeners.forEach(fn => fn(event))
  let state: CalendarStatus = { enabled: false }
  const status = vi.fn(async () => state)
  const calendarAgent = { status, enable: vi.fn(), pause: vi.fn() }
  const bridge = { onChange, settings: { get: async () => null }, calendarAgent }
  await act(async () => { render(<DayWorkspace {...defaultProps()} bridge={bridge} />) })
  expect(screen.getByRole('button', { name: 'Enable Calendar Agent' })).toBeEnabled()
  state = { id: 'calendar', enabled: true, error: 'Sync failed' }
  await act(async () => emit({ kind: 'portable', configuredId: 'calendar', calendar: true }))
  expect(screen.queryByText(/Calendar Agent|Sync failed|Snapshot from|No calendar snapshot|Sync today/i)).toBeNull()
  const first = parseDaySnapshot(JSON.stringify({ ...JSON.parse(snapshot()), evidence: [] }), 'calendar')
  state = { ...state, snapshot: first }
  await act(async () => emit({ kind: 'sessions', runIds: ['run'], settledAgentIds: ['calendar'] }))
  expect(status).toHaveBeenCalledTimes(3)
  expect(screen.getByRole('button', { name: /Studio briefing/ })).toBeVisible()
  expect(screen.queryByText(/Calendar Agent|Sync failed|Snapshot from|No calendar snapshot|Sync today/i)).toBeNull()
})

it.each(['google', 'google calendar'])('honors a saved revocation for %s across manual and scheduled imports', async provider => {
  const source = { ...JSON.parse(snapshot()), evidence: [] }
  source.account.provider = 'google'
  const key = dayAccountKey(source.account)
  localStorage.setItem(dayStorageKey, JSON.stringify({
    accounts: [], active: null, adHoc: [], revoked: [{ key, at: at('09:00'), identities: [] }],
  }))
  source.account.provider = provider
  const incoming = parseDaySnapshot(JSON.stringify(source), 'calendar')
  const status = async () => ({ id: 'calendar', enabled: true, enabledAt: at('08:00'), snapshot: { ...incoming, capturedAt: at('10:00') } })
  const bridge = { onChange: () => () => {}, settings: { get: async () => null }, calendarAgent: { status, enable: vi.fn(), pause: vi.fn() } }
  await act(async () => { render(<DayWorkspace {...defaultProps()} bridge={bridge} sourceText={JSON.stringify(source)} />) })
  expect(screen.getByRole('button', { name: 'Confirm and save snapshot' })).toBeDisabled()
  expect(localStorage.getItem(dayStorageKey)).not.toContain('Studio briefing')
  expect(screen.queryByRole('button', { name: /Studio briefing/ })).toBeNull()
})

it('stays on the browsed day when hourly sync moves a meeting, but follows a link to its new day', async () => {
  const listeners = new Set<(event: ChangeEvent) => void>()
  const onChange = (fn: (event: ChangeEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn) }
  let state: CalendarStatus = { enabled: true, id: 'calendar' }
  const calendarAgent = { status: async () => state, enable: vi.fn(), pause: vi.fn() }
  const props = { ...defaultProps(), bridge: { onChange, settings: { get: async () => null }, calendarAgent } }
  const future = { ...JSON.parse(snapshot()), evidence: [], day: '2026-12-11' }
  future.occurrences = [{ ...future.occurrences[0], start: new Date(uniqueInstant(future.day, '10:00', zone)).toISOString(),
    end: new Date(uniqueInstant(future.day, '11:00', zone)).toISOString() }]
  const view = render(<DayWorkspace {...props} sourceText={JSON.stringify(future)} />)
  await act(async () => {})
  click('Confirm and save snapshot')
  view.rerender(<DayWorkspace {...props} />)
  click(/Studio briefing/)
  const id = props.onMeeting.mock.lastCall![0].id
  const moved = { ...JSON.parse(snapshot()), evidence: [], capturedAt: iso('08:50') }
  state = { ...state, snapshot: parseDaySnapshot(JSON.stringify(moved), 'calendar') }
  await act(async () => listeners.forEach(fn => fn({ kind: 'sessions', runIds: ['run'], settledAgentIds: ['calendar'] })))
  const date = () => within(screen.getByRole('complementary')).getByRole('heading').querySelector('time')
  expect(date()).toHaveAttribute('datetime', future.day)
  expect(screen.getByRole('heading', { name: 'Meeting unavailable' })).toBeInTheDocument()
  view.rerender(<DayWorkspace {...props} meetingId={id} />)
  expect(date()).toHaveAttribute('datetime', day)
  expect(screen.getByRole('heading', { name: 'Studio briefing' })).toBeInTheDocument()
})

it('holds creation while resolving a Focus link and can revisit the original time after the gap moves', async () => {
  const start = Date.parse('2026-12-10T23:30Z')
  const id = 'plan-focus-' + start
  const get = vi.fn(async () => JSON.stringify({ days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00', timeZone: 'Asia/Tokyo' }))
  const bridge = { settings: { get }, onChange: vi.fn().mockReturnValue(() => {}) }
  const props = { ...defaultProps(), meetingId: id, bridge, onCreateTask: vi.fn(),
    linkedItems: (item: { id: string }) => <p>{item.id}</p> }
  render(<DayWorkspace {...props} />)
  expect(props.onMeeting).toHaveBeenLastCalledWith(undefined)
  expect(screen.queryByRole('button', { name: 'Add task' })).toBeNull()
  await screen.findByText(id)
  expect(props.onMeeting).toHaveBeenLastCalledWith(null)
  expect(screen.queryByRole('button', { name: 'Add task' })).toBeNull()
  expect(screen.getByRole('heading', { name: /^Focus ·/ })).toBeVisible()
  expect(screen.getByText('Friday, Dec 11')).toBeVisible()
})

it('keeps a task on the moment being edited when the clock advances', async () => {
  const props = { ...defaultProps(), onCreateTask: vi.fn().mockResolvedValue(undefined) }
  const view = render(<DayWorkspace {...props} />)
  click('Add task')
  fireEvent.change(screen.getByLabelText('New todo'), { target: { value: 'Review slides' } })
  click(/Morning work/)
  view.rerender(<DayWorkspace {...props} now={at('19:00')} />)
  expect(screen.getByRole('heading', { name: 'Morning work' })).toBeVisible()
  await act(async () => { fireEvent.keyDown(screen.getByLabelText('New todo'), { key: 'Enter' }) })
  expect(props.onCreateTask).toHaveBeenCalledExactlyOnceWith('plan-morning-' + day, { text: 'Review slides', dueOn: null })
  fireEvent.keyDown(screen.getByLabelText('New todo'), { key: 'Escape' })
  expect(screen.getByRole('heading', { name: 'Wrap-up' })).toBeVisible()
})
