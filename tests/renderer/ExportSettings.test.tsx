import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ExportSettings } from '../../src/renderer/ExportSettings'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'

const group = () => within(screen.getByRole('group', { name: 'Export' }))
const note = (label: string) => group().getByRole('note', { name: `Where ${label} are saved` })

describe('ExportSettings', () => {
  it('lists each location with its folder and how to reach it without Orbit', async () => {
    render(<ExportSettings storage={createFixtureBridge().storage} />)
    await group().findByRole('button', { name: 'Show Claude Code sessions in Finder' })
    expect(group().getByText(/saved by the CLI that ran it/)).toBeInTheDocument()
    expect(group().getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'Show Claude Code sessions in Finder',
      'Show Codex sessions in Finder',
      'Show Gemini sessions in Finder',
      'Show Orbit data in Finder',
    ])
    expect(note('Claude Code sessions')).toHaveTextContent('~/.claude/projects')
    // Claude's desktop import skips print-mode (`sdk-cli`) transcripts, which every Orbit run writes (docs/feasibility.md).
    expect(note('Claude Code sessions')).toHaveTextContent('The Claude app does not list them, and its Import Claude Code CLI Sessions skips them')
    expect(note('Claude Code sessions')).toHaveTextContent('claude --resume')
    expect(note('Codex sessions')).toHaveTextContent('~/.codex/sessions')
    expect(note('Codex sessions')).toHaveTextContent('ChatGPT app’s Codex sidebar')
    expect(note('Gemini sessions')).toHaveTextContent('~/.gemini/antigravity-cli/brain')
    expect(note('Gemini sessions')).toHaveTextContent('agy --resume')
    expect(note('Orbit data')).toHaveTextContent('~/Library/Application Support/Orbit/Data')
    expect(note('Orbit data')).toHaveTextContent('orbit.db')
  })

  it('Show in Finder asks main to open that location by kind, never by path', async () => {
    const bridge = createFixtureBridge()
    const reveal = vi.spyOn(bridge.storage, 'reveal')
    render(<ExportSettings storage={bridge.storage} />)
    fireEvent.click(await group().findByRole('button', { name: 'Show Codex sessions in Finder' }))
    expect(reveal.mock.calls).toEqual([['codex']])
    await reveal.mock.results[0]!.value
    expect(group().queryByRole('alert')).toBeNull()
  })

  it('a folder that cannot open says why under its own row, and a retry that works clears it', async () => {
    const bridge = createFixtureBridge({ missingStorage: ['codex'] })
    render(<ExportSettings storage={bridge.storage} />)
    fireEvent.click(await group().findByRole('button', { name: 'Show Codex sessions in Finder' }))
    const alert = await within(note('Codex sessions')).findByRole('alert')
    expect(alert).toHaveTextContent('Could not open it: The file couldn’t be opened because it doesn’t exist.')
    expect(within(note('Claude Code sessions')).queryByRole('alert')).toBeNull()

    vi.spyOn(bridge.storage, 'reveal').mockResolvedValue()
    fireEvent.click(group().getByRole('button', { name: 'Show Codex sessions in Finder' }))
    await waitFor(() => expect(group().queryByRole('alert')).toBeNull())
  })

  it('a failed read of the locations says so instead of an empty section', async () => {
    const bridge = createFixtureBridge()
    vi.spyOn(bridge.storage, 'locations').mockRejectedValue(new Error('ipc closed'))
    render(<ExportSettings storage={bridge.storage} />)
    expect(await group().findByRole('alert')).toHaveTextContent('Could not read: ipc closed')
    expect(group().queryAllByRole('button')).toEqual([])
  })
})
