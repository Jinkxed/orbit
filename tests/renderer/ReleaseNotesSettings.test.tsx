import { act, cleanup, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ReleaseNotesSettings } from '../../src/renderer/settings/ReleaseNotesSettings'
import type { ReleaseNotes } from '../../src/shared/notifications'

async function show(notes: ReleaseNotes | Error) {
  const list = vi.fn(() => (notes instanceof Error ? Promise.reject(notes) : Promise.resolve(notes)))
  const releaseNotes = { list }
  render(<ReleaseNotesSettings releaseNotes={releaseNotes} />)
  await act(async () => {})
  return releaseNotes
}

describe('Settings > Release notes', () => {
  it('lists every release newest first: version and date over its notes', async () => {
    await show({
      error: null,
      releases: [
        { version: '0.1.112', date: '2026-12-10', notes: ['A bell in the navigation', 'Release notes in Settings', 'Less work per key'] },
        { version: '0.1.111', date: '2026-12-08', notes: ['Behind-the-scenes fixes and improvements.'] },
        { version: '0.1.110', date: '2025-11-30', notes: ['OpenRouter as a provider'] },
      ],
    })
    const sections = ['0.1.112', '0.1.111', '0.1.110'].map((v) => within(screen.getByRole('region', { name: `Orbit ${v}` })))
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['0.1.112 Dec 10, 2026', '0.1.111 Dec 8, 2026', '0.1.110 Nov 30, 2025'])
    expect(sections[0]!.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['A bell in the navigation', 'Release notes in Settings', 'Less work per key'])
    expect(sections[1]!.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Behind-the-scenes fixes and improvements.'])
    expect(sections[2]!.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['OpenRouter as a provider'])
  })

  it('reads the history once: showing the section again asks main nothing more', async () => {
    const releaseNotes = await show({ error: null, releases: [{ version: '0.1.2', date: '2026-12-10', notes: ['A bell'] }] })
    cleanup()
    render(<ReleaseNotesSettings releaseNotes={releaseNotes} />)
    expect(await screen.findByRole('region', { name: 'Orbit 0.1.2' })).toBeInTheDocument()
    expect(releaseNotes.list).toHaveBeenCalledTimes(1)
  })

  it('a build without the history says the notes come with released builds', async () => {
    await show({ releases: null, error: null })
    expect(screen.getByText('Release notes come with released builds of Orbit.')).toBeInTheDocument()
    expect(screen.queryByRole('heading')).toBeNull()
  })

  it('a history that did not read says why, as an error', async () => {
    await show({ releases: null, error: 'The release notes at /app/out/release-notes.json do not read: no releases list' })
    expect(screen.getByRole('alert')).toHaveTextContent('The release notes at /app/out/release-notes.json do not read: no releases list')
    expect(screen.queryByText('Release notes come with released builds of Orbit.')).toBeNull()
  })

  it('a read that fails says so, and the next showing asks again', async () => {
    const releaseNotes = await show(new Error('No handler registered'))
    expect(screen.getByRole('alert')).toHaveTextContent('Could not read the release notes: No handler registered')
    cleanup()
    render(<ReleaseNotesSettings releaseNotes={releaseNotes} />)
    await act(async () => {})
    expect(releaseNotes.list).toHaveBeenCalledTimes(2)
  })
})
