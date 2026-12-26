import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { defaultSchedule, SCHEDULE_KEY } from '../../src/shared/schedule'

const migration = 'Recreate the weekly report in Orbit.'

vi.mock('../../src/renderer/agents/Agents', () => ({
  Agents: ({ timeZone, onDraft }: { timeZone: string; onDraft(text: string): void }) => (
    <button onClick={() => onDraft(migration)}>Draft migration for {timeZone}</button>
  ),
}))

it('prefills and focuses a kept Agents draft, then opens the interview on explicit send', async () => {
  const schedule = (zone: string) => JSON.stringify(defaultSchedule(zone))
  const seed = sampleSeed()
  const bridge = createFixtureBridge({
    ...seed,
    settings: { ...seed.settings, [SCHEDULE_KEY]: schedule('America/Chicago') },
  })
  const start = vi.spyOn(bridge.sessions, 'start')
  const read = vi.spyOn(bridge.settings, 'get')
  const scheduleReads = () => read.mock.calls.filter(([key]) => key === SCHEDULE_KEY).length
  render(<App bridge={bridge} />)

  const home = await screen.findByPlaceholderText('Ask Claude, Codex, Gemini or Copilot to do anything')
  fireEvent.change(home, { target: { value: 'Home draft' } })
  const agents = await screen.findByRole('tab', { name: /^Agents/ })
  fireEvent.click(agents)
  const placeholder = 'Describe the work you want to hand off'
  const box = await screen.findByPlaceholderText<HTMLTextAreaElement>(placeholder)
  fireEvent.change(box, { target: { value: 'Use the team template.' } })
  await screen.findByRole('button', { name: 'Draft migration for America/Chicago' })
  const before = scheduleReads()
  await act(() => bridge.settings.set('composer.openStarted', 'stay'))
  expect(scheduleReads()).toBe(before)
  await act(() => bridge.settings.set(SCHEDULE_KEY, schedule('Asia/Tokyo')))
  fireEvent.click(await screen.findByRole('button', { name: 'Draft migration for Asia/Tokyo' }))
  const draft = `Use the team template.\n\n${migration}`
  expect(box).toHaveValue(draft)
  await waitFor(() => expect(box).toHaveFocus())
  expect(box.selectionStart).toBe(draft.length)
  expect(start).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
  expect(await screen.findByPlaceholderText('Ask Claude, Codex, Gemini or Copilot to do anything')).toHaveValue('Home draft')
  fireEvent.click(agents)
  const restored = await screen.findByPlaceholderText(placeholder)
  expect(restored).toHaveValue(draft)
  await screen.findByRole('button', { name: 'Folder: Scratch' })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByRole('heading', { name: draft.replace(/\s+/g, ' ') })
  expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: draft, folder: 'scratch', agentInterview: true }))
  fireEvent.click(agents)
  expect(await screen.findByPlaceholderText(placeholder)).toHaveValue('')
})
