import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { DotBriefing } from '../../src/renderer/foryou/DotBriefing'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { DotProvider } from '../../src/renderer/state/useDot'
import type { DotStatus } from '../../src/shared/dot'
import type { BriefChoice, BriefDelivery, DotBriefingApi } from '../../src/shared/dotBriefing'
import { deferred } from '../deferred'
import { broadcasts } from './helpers'

const READY = { state: 'ready', name: 'Pip', roomId: 'room-one' } as const
const CHOICES: BriefChoice[] = [
  { key: 'session:1', title: 'Newest session', detail: 'Fix the editor', kind: 'session' },
  { key: 'session:2', title: 'Older session', detail: 'Review comments', kind: 'session' },
  ...['Book review', 'Send notes', 'Review budget', 'Plan kickoff', 'Call vendor'].map((title, index): BriefChoice =>
    ({ key: `task:${index + 1}`, title, detail: 'Manual commitment', kind: 'task' }),
  ),
]
const PREVIEW = { text: '  Session excerpt\n\n<script>verbatim</script>\n', token: 'reviewed-token' }

function setup(initialStatus: DotStatus = READY) {
  let status = initialStatus
  const bridge = createFixtureBridge({ dot: initialStatus })
  const emit = broadcasts(bridge)
  bridge.dot.status = async () => status
  const api = {
    choices: vi.fn(async () => CHOICES),
    preview: vi.fn<DotBriefingApi['preview']>(async () => PREVIEW),
    send: vi.fn<DotBriefingApi['send']>(async () => ({ runId: 'dot-run', unconfirmed: false })),
  }
  const onOpenRun = vi.fn()
  const view = render(
    <StrictMode>
      <DotProvider bridge={bridge}>
        <DotBriefing api={api} onOpenRun={onOpenRun} />
      </DotProvider>
    </StrictMode>,
  )
  return {
    api,
    onOpenRun,
    ...view,
    async setStatus(next: DotStatus) {
      status = next
      await emit({ kind: 'dot' })
    },
  }
}

const button = (name: string) => screen.getByRole('button', { name })
const checkbox = (name: string) => screen.getByRole('checkbox', { name: new RegExp(name) })
const search = () => screen.getByRole('searchbox', { name: 'Search briefing choices' })
const open = async () => fireEvent.click(await screen.findByRole('button', { name: 'Brief me with Pip' }))
const choose = async () => fireEvent.click(await screen.findByRole('checkbox', { name: /Newest session/ }))
const review = async () => {
  await choose()
  fireEvent.click(button('Preview'))
  return screen.findByRole('region', { name: 'Briefing preview' })
}

describe('DotBriefing', () => {
  it('offers connection guidance and reads choices only on open', async () => {
    const { api, setStatus } = setup({ state: 'off' })
    expect(screen.queryByRole('button')).toBeNull()
    await setStatus({ state: 'error', error: 'Failed' })
    expect(await screen.findByRole('status')).toHaveTextContent('Settings > Experimental')
    expect(screen.queryByRole('button', { name: /Brief me/ })).toBeNull()
    await setStatus(READY)
    await screen.findByRole('button', { name: 'Brief me with Pip' })
    expect(api.choices).not.toHaveBeenCalled()
    await open()
    const dialog = screen.getByRole('dialog', { name: 'Brief me with Pip' })
    expect(search()).toHaveFocus()
    const rows = await within(dialog).findAllByRole('checkbox')
    expect(rows[0]).toHaveAccessibleName(/Newest session/)
    expect(rows[1]).toHaveAccessibleName(/Older session/)
    for (const row of rows) expect(row).not.toBeChecked()
    expect(button('Preview')).toBeDisabled()
    expect(api.choices).toHaveBeenCalledTimes(1)
    expect(api.preview).not.toHaveBeenCalled()
    expect(api.send).not.toHaveBeenCalled()
  })

  it('keeps search local and enforces six choices across both item kinds', async () => {
    const { api } = setup()
    await open()
    await choose()
    fireEvent.change(search(), { target: { value: 'budget' } })
    expect(screen.getAllByRole('checkbox')).toHaveLength(1)
    fireEvent.click(checkbox('Review budget'))
    fireEvent.change(search(), { target: { value: '' } })
    for (const title of ['Older session', 'Book review', 'Send notes', 'Plan kickoff']) fireEvent.click(checkbox(title))
    expect(screen.getByRole('status')).toHaveTextContent('6 of 6 selected')
    expect(checkbox('Call vendor')).toBeDisabled()
    fireEvent.click(checkbox('Older session'))
    expect(checkbox('Call vendor')).toBeEnabled()
    fireEvent.click(checkbox('Call vendor'))
    fireEvent.click(button('Preview'))
    expect(await screen.findByRole('region', { name: 'Briefing preview' })).toBeInTheDocument()
    expect(api.choices).toHaveBeenCalledTimes(1)
    expect(api.preview).toHaveBeenCalledExactlyOnceWith([
      'session:1', 'task:3', 'task:1', 'task:2', 'task:4', 'task:5',
    ], READY.roomId)
    expect(api.send).not.toHaveBeenCalled()
  })

  it('shows exact plain text and opens the returned run after one explicit send', async () => {
    const { api, onOpenRun } = setup()
    const sending = deferred<BriefDelivery>()
    api.send.mockReturnValueOnce(sending.promise)
    await open()
    const excerpt = await review()
    expect(excerpt.textContent).toBe(PREVIEW.text)
    expect(excerpt.childElementCount).toBe(0)
    expect(excerpt).toHaveFocus()
    expect(screen.getByText(/shares the selected excerpts below with your ChatGPT dot/)).toBeVisible()
    expect(api.send).not.toHaveBeenCalled()
    fireEvent.click(button('Back'))
    expect(checkbox('Newest session')).toBeChecked()
    expect(search()).toHaveFocus()
    fireEvent.click(button('Preview'))
    const send = await screen.findByRole('button', { name: 'Send to Pip' })
    act(() => {
      send.click()
      send.click()
    })
    expect(button('Cancel')).toBeDisabled()
    expect(api.preview).toHaveBeenCalledTimes(2)
    expect(api.send).toHaveBeenCalledExactlyOnceWith(PREVIEW.token)
    expect(onOpenRun).not.toHaveBeenCalled()
    await act(async () => sending.resolve({ runId: 'dot-run', unconfirmed: false }))
    expect(onOpenRun).toHaveBeenCalledExactlyOnceWith('dot-run')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.choices).toHaveBeenCalledTimes(1)
  })

  it('ignores choice and preview responses that settle after cancellation', async () => {
    const { api, onOpenRun } = setup()
    const choices = deferred<BriefChoice[]>()
    api.choices.mockReturnValueOnce(choices.promise)
    await open()
    fireEvent.click(button('Cancel'))
    expect(screen.queryByRole('dialog')).toBeNull()
    await open()
    await choose()
    await act(async () => choices.resolve([]))
    expect(checkbox('Newest session')).toBeChecked()

    const preview = deferred<typeof PREVIEW>()
    api.preview.mockReturnValueOnce(preview.promise)
    fireEvent.click(button('Preview'))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => preview.resolve(PREVIEW))
    await open()
    expect(await screen.findByRole('checkbox', { name: /Newest session/ })).not.toBeChecked()
    expect(screen.queryByRole('button', { name: 'Send to Pip' })).toBeNull()
    expect(api.choices).toHaveBeenCalledTimes(3)
    expect(api.preview).toHaveBeenCalledTimes(1)
    expect(api.send).not.toHaveBeenCalled()
    expect(onOpenRun).not.toHaveBeenCalled()
  })

  it('recovers from a choice read error and requires a fresh preview after failures', async () => {
    const { api, onOpenRun } = setup()
    api.choices.mockRejectedValueOnce(new Error('Could not load choices'))
    api.preview.mockRejectedValueOnce(new Error('Excerpt unavailable'))
    api.send.mockRejectedValueOnce(new Error('Preview expired'))
    await open()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load choices')
    fireEvent.click(button('Reload choices'))
    await choose()
    fireEvent.click(button('Preview'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Excerpt unavailable')
    expect(checkbox('Newest session')).not.toBeChecked()
    await review()
    fireEvent.click(button('Send to Pip'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Preview expired')
    expect(screen.queryByRole('region', { name: 'Briefing preview' })).toBeNull()
    expect(checkbox('Newest session')).not.toBeChecked()
    expect(button('Preview')).toBeDisabled()
    expect(onOpenRun).not.toHaveBeenCalled()
    api.preview.mockResolvedValueOnce({ ...PREVIEW, token: 'fresh-token' })
    await review()
    fireEvent.click(button('Send to Pip'))
    await waitFor(() => expect(onOpenRun).toHaveBeenCalledExactlyOnceWith('dot-run'))
    expect(api.choices).toHaveBeenCalledTimes(2)
    expect(api.preview).toHaveBeenCalledTimes(3)
    expect(api.send.mock.calls).toEqual([[PREVIEW.token], ['fresh-token']])
  })

  it('routes an uncertain post to its recorded attempt without offering a fresh send', async () => {
    const { api, onOpenRun } = setup()
    api.send.mockResolvedValueOnce({ runId: 'existing', unconfirmed: true })
    await open()
    await review()
    fireEvent.click(button('Send to Pip'))
    expect(await screen.findByRole('alert')).toHaveTextContent('confirm delivery')
    expect(screen.queryByRole('button', { name: /Send to|Back/ })).toBeNull()
    expect(onOpenRun).not.toHaveBeenCalled()
    fireEvent.click(button('Open thread'))
    expect(onOpenRun).toHaveBeenCalledExactlyOnceWith('existing')
    expect(api.send).toHaveBeenCalledTimes(1)
  })

  it('invalidates a preview on room change and ignores a send response after connection loss', async () => {
    const { api, onOpenRun, setStatus } = setup()
    const preparing = deferred<typeof PREVIEW>()
    api.preview.mockReturnValueOnce(preparing.promise)
    await open()
    await choose()
    fireEvent.click(button('Preview'))
    await setStatus({ ...READY, roomId: 'room-two' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => preparing.resolve(PREVIEW))
    expect(api.choices).toHaveBeenCalledTimes(1)
    await open()
    await review()
    expect(api.preview.mock.calls).toEqual([
      [['session:1'], 'room-one'],
      [['session:1'], 'room-two'],
    ])

    const sending = deferred<BriefDelivery>()
    api.send.mockReturnValueOnce(sending.promise)
    fireEvent.click(button('Send to Pip'))
    await setStatus({ state: 'off' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Brief me with Pip' })).toBeNull()
    await act(async () => sending.resolve({ runId: 'previous-run', unconfirmed: false }))
    expect(onOpenRun).not.toHaveBeenCalled()
    expect(api.choices).toHaveBeenCalledTimes(2)
    expect(api.send).toHaveBeenCalledTimes(1)
  })
})
