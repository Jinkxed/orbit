import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { everyAgent } from '../../src/shared/agents'
import { deferred } from '../deferred'
import { pasteFiles } from './helpers'

const ALPHA = '/synthetic/alpha'
const BETA = '/synthetic/beta'
const message = 'Review the draft'

const main = () => within(screen.getByRole('main'))
const box = () => main().getByRole('combobox', { name: 'Message' })
const send = () => main().getByRole('button', { name: 'Send' })
const enter = () => fireEvent.keyDown(box(), { key: 'Enter' })
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })

async function picture(data: string, count: number) {
  pasteFiles(box(), [new File([data], 'example.png', { type: 'image/png' })])
  await waitFor(() => expect(main().getAllByRole('img', { name: /Attached image/ })).toHaveLength(count))
}

function fixture(stay = false) {
  const bridge = createFixtureBridge({
    agents: everyAgent('installed'),
    settings: {
      'agent.preferred': 'claude',
      'composer.folder': ALPHA,
      ...(stay && { 'composer.openStarted': 'stay' }),
    },
  })
  bridge.sessions.folders = async () => [ALPHA, BETA]
  vi.spyOn(bridge.sessions, 'checkFolder').mockResolvedValue(null)
  return bridge
}

it.each([false, true])('consumes an acknowledged draft while selection persistence is pending (failure=%s)', async (fail) => {
  const bridge = fixture()
  const hostStart = bridge.sessions.start.bind(bridge.sessions)
  const accepted = deferred()
  const persisted = deferred()
  const start = vi.spyOn(bridge.sessions, 'start').mockImplementation(async (input) => {
    await accepted.promise
    return hostStart(input)
  })
  const set = bridge.settings.set.bind(bridge.settings)
  let opened = false
  const selection = vi.spyOn(bridge.settings, 'set').mockImplementation(async (key, value) => {
    if (!opened && key === 'ui.selected' && value.startsWith('session:run:')) {
      opened = true
      await persisted.promise
      if (fail) throw new Error('synthetic selection write failed')
    }
    await set(key, value)
  })

  render(<App bridge={bridge} />)
  await main().findByRole('button', { name: 'Folder: alpha' })
  await picture('first', 1)
  type(message)
  enter()
  await waitFor(() => expect(start).toHaveBeenCalledOnce())
  expect(send()).toBeDisabled()

  await act(async () => accepted.resolve())
  await waitFor(() => expect(selection).toHaveBeenCalledWith('ui.selected', expect.stringMatching(/^session:run:/)))
  fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
  await main().findByRole('button', { name: 'Folder: alpha' })
  expect(box()).toHaveValue('')
  expect(main().queryByRole('img', { name: /Attached image/ })).toBeNull()
  expect(send()).toBeDisabled()
  if (fail) {
    type('A newer draft')
    await picture('second', 1)
    expect(send()).toBeDisabled()
    enter()
  }
  expect(start).toHaveBeenCalledOnce()

  await act(async () => persisted.resolve())
  if (fail) {
    expect(await screen.findByText(/synthetic selection write failed/)).toBeInTheDocument()
    expect(box()).toHaveValue('A newer draft')
    await waitFor(() => expect(send()).toBeEnabled())
    fireEvent.click(send())
    await waitFor(() => expect(start).toHaveBeenCalledTimes(2))
    expect(start.mock.calls[1]![0]).toMatchObject({
      text: 'A newer draft', images: [{ mediaType: 'image/png', data: btoa('second') }],
    })
  } else {
    expect(send()).toBeDisabled()
    fireEvent.click(send())
  }
  expect(start.mock.calls.filter(([input]) => input.text === message)).toHaveLength(1)
  await expect(start.mock.results[0]!.value).resolves.toMatchObject({ id: expect.any(String) })
  const runs = await bridge.sessions.list()
  expect(new Set(runs.map(({ id }) => id)).size).toBe(fail ? 2 : 1)
})

it.each([false, true])('preserves in-flight edits and files on a stay-on-Home start (rejection=%s)', async (reject) => {
  const bridge = fixture(true)
  const hostStart = bridge.sessions.start.bind(bridge.sessions)
  const accepted = deferred()
  const start = vi.spyOn(bridge.sessions, 'start').mockImplementation(async (input) => {
    await accepted.promise
    if (reject) throw new Error('synthetic start failed')
    return hostStart(input)
  })
  const persist = vi.spyOn(bridge.settings, 'set')
  render(<App bridge={bridge} />)
  await main().findByRole('button', { name: 'Folder: alpha' })
  await picture('before', 1)
  type(message)
  enter()
  await waitFor(() => expect(start).toHaveBeenCalledOnce())
  type('Edits written during start')
  await picture('after', 2)
  await act(async () => accepted.resolve())
  await waitFor(() => expect(send()).toBeEnabled())
  expect(box()).toHaveValue('Edits written during start')
  expect(main().getAllByRole('img', { name: /Attached image/ })).toHaveLength(reject ? 2 : 1)
  expect(persist.mock.calls.some(([key]) => key === 'ui.selected')).toBe(false)
  expect(await bridge.sessions.list()).toHaveLength(reject ? 0 : 1)
  if (reject) expect(screen.getByText('synthetic start failed')).toBeInTheDocument()
})
