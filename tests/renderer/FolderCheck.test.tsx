import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import type { ComposerMode } from '../../src/renderer/composer/SessionComposer'
import { newDraft, updateDraft } from '../../src/renderer/composer/drafts'
import { VoiceDepsProvider } from '../../src/renderer/voice/deps'
import { SCRATCH } from '../../src/shared/thread'
import { deferred } from '../deferred'
import { memorySettings, pasteFiles } from './helpers'
import { FakePeer, fakeDeps, fakeVoiceBridge } from './voiceFakes'

type StartMode = Extract<ComposerMode, { kind: 'start' }>

const HARBOR = '/Users/me/work/harbor'
const NOTES = '/Users/me/notes'
const LINE = 'This reads like work in notes'

function startMode(over: Partial<StartMode> = {}): StartMode {
  return {
    kind: 'start',
    onStart: vi.fn(async () => {}),
    folders: vi.fn(async () => [HARBOR, NOTES]),
    chooseFolder: vi.fn(async () => null),
    settings: memorySettings(),
    ...over,
  }
}

/** A check that finds every message belongs in notes, unless notes is the folder already picked. */
const suggestNotes = () => vi.fn(async (folder: string, _text: string) => (folder === NOTES ? null : NOTES))

const box = () => screen.getByRole('combobox', { name: 'Message' })
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })
const thumbs = () => screen.queryAllByRole('img', { name: /^Attached image \d+$/ })
const folderLine = () => screen.queryByText(LINE)?.closest('[role="status"]') ?? null
const png = (body: string) => new File([body], 'shot.png', { type: 'image/png' })
const sentPng = (body: string) => ({ mediaType: 'image/png', data: btoa(body) })

/** Attaches the files by paste and waits until each thumbnail shows. */
async function attach(files: File[]) {
  const before = thumbs().length
  pasteFiles(box(), files)
  await waitFor(() => expect(thumbs()).toHaveLength(before + files.length))
}

/** Renders the start composer, waits for its folder, attaches a picture, types `text` and sends it with Enter. */
async function sendHeld(mode: StartMode, text = 'Fix the login bug') {
  render(<SessionComposer mode={mode} />)
  await screen.findByRole('button', { name: 'Folder: harbor' })
  await attach([png('board')])
  type(text)
  fireEvent.keyDown(box(), { key: 'Enter' })
  await waitFor(() => expect(folderLine()).not.toBeNull())
}

const menuItems = () => within(screen.getByRole('menu', { name: 'Folder' })).getAllByRole('menuitem').map((i) => i.textContent)

describe('the folder check on a new session', () => {
  it('a confident suggestion holds the start: the text and files stay, and the line offers both folders', async () => {
    const checkFolder = suggestNotes()
    const mode = startMode({ checkFolder })
    await sendHeld(mode)
    expect(checkFolder).toHaveBeenCalledTimes(1)
    expect(checkFolder).toHaveBeenCalledWith(HARBOR, 'Fix the login bug')
    expect(mode.onStart).not.toHaveBeenCalled()
    expect(box()).toHaveValue('Fix the login bug')
    expect(thumbs()).toHaveLength(1)
    expect(folderLine()).toHaveTextContent(/^This reads like work in notesStart in notesKeep harbor$/)
    expect(screen.getByRole('button', { name: 'Start in notes' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Keep harbor' })).toBeEnabled()
    // Held is not a failure: nothing wrong shows, and the folder pick has not moved.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Folder: harbor' })).toBeInTheDocument()
  })

  it('Start in notes switches the pick, remembers it, and starts the same message there', async () => {
    const checkFolder = suggestNotes()
    const settings = memorySettings()
    const mode = startMode({ checkFolder, settings })
    await sendHeld(mode)
    fireEvent.click(screen.getByRole('button', { name: 'Start in notes' }))
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(mode.onStart).toHaveBeenCalledWith(
      {
        provider: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        fast: false,
        folder: NOTES,
        permissionProfile: 'auto',
        text: 'Fix the login bug',
        images: [sentPng('board')],
      },
    )
    // Let go once, never checked again.
    expect(checkFolder).toHaveBeenCalledTimes(1)
    expect(settings.set).toHaveBeenCalledWith('composer.folder', NOTES)
    expect(screen.getByRole('button', { name: 'Folder: notes' })).toBeInTheDocument()
    await waitFor(() => expect(box()).toHaveValue(''))
    expect(thumbs()).toHaveLength(0)
    expect(folderLine()).toBeNull()
  })

  it('Keep harbor starts the same message where it was going, without checking it again', async () => {
    const checkFolder = suggestNotes()
    const settings = memorySettings()
    const mode = startMode({ checkFolder, settings })
    await sendHeld(mode)
    fireEvent.click(screen.getByRole('button', { name: 'Keep harbor' }))
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(mode.onStart).toHaveBeenCalledWith(
      expect.objectContaining({ folder: HARBOR, text: 'Fix the login bug', images: [sentPng('board')] }),
    )
    expect(checkFolder).toHaveBeenCalledTimes(1)
    expect(settings.set).not.toHaveBeenCalledWith('composer.folder', expect.anything())
    expect(screen.getByRole('button', { name: 'Folder: harbor' })).toBeInTheDocument()
    await waitFor(() => expect(box()).toHaveValue(''))
    expect(folderLine()).toBeNull()
    // Only that message was let go, and only until it started: the same words again are checked as usual.
    type('Fix the login bug')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(checkFolder).toHaveBeenCalledTimes(2))
    expect(checkFolder).toHaveBeenLastCalledWith(HARBOR, 'Fix the login bug')
    await waitFor(() => expect(folderLine()).not.toBeNull())
    expect(mode.onStart).toHaveBeenCalledTimes(1)
  })

  it('no suggestion starts at once, with no line', async () => {
    const checkFolder = vi.fn(async () => null)
    const mode = startMode({ checkFolder })
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('Fix the login bug')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(checkFolder).toHaveBeenCalledWith(HARBOR, 'Fix the login bug')
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: HARBOR, text: 'Fix the login bug' }))
    expect(screen.queryByText(/This reads like work in/)).not.toBeInTheDocument()
    await waitFor(() => expect(box()).toHaveValue(''))
  })

  it('a check that fails says so and holds the start; sending again starts it unchecked', async () => {
    const checkFolder = vi.fn(async (_folder: string, _text: string): Promise<string | null> => {
      throw new Error('the model is not signed in')
    })
    const mode = startMode({ checkFolder })
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('Fix the login bug')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Orbit could not check the folder \(the model is not signed in\)\. Send again to start anyway\.$/,
    )
    expect(mode.onStart).not.toHaveBeenCalled()
    expect(box()).toHaveValue('Fix the login bug')
    expect(folderLine()).toBeNull()
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: HARBOR, text: 'Fix the login bug' }))
    expect(checkFolder).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(box()).toHaveValue(''))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('without checkFolder, a send starts directly', async () => {
    const mode = startMode()
    expect(mode.checkFolder).toBeUndefined()
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('Fix the login bug')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: HARBOR, text: 'Fix the login bug' }))
    expect(screen.queryByText(/This reads like work in/)).not.toBeInTheDocument()
  })

  it('picking another folder by hand clears the line, and the next send is checked there', async () => {
    const checkFolder = suggestNotes()
    const mode = startMode({ checkFolder })
    await sendHeld(mode)
    fireEvent.click(screen.getByRole('button', { name: 'Folder: harbor' }))
    fireEvent.click(within(screen.getByRole('menu', { name: 'Folder' })).getByRole('menuitem', { name: 'notes' }))
    await waitFor(() => expect(folderLine()).toBeNull())
    expect(mode.onStart).not.toHaveBeenCalled()
    expect(box()).toHaveValue('Fix the login bug')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(checkFolder).toHaveBeenCalledTimes(2)
    expect(checkFolder).toHaveBeenLastCalledWith(NOTES, 'Fix the login bug')
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: NOTES, text: 'Fix the login bug' }))
  })

  it('a start held from Scratch offers to keep Scratch', async () => {
    const checkFolder = suggestNotes()
    const mode = startMode({ checkFolder, settings: memorySettings({ 'composer.folder': SCRATCH }) })
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: Scratch' })
    type('Fix the login bug')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(folderLine()).not.toBeNull())
    expect(checkFolder).toHaveBeenCalledWith(SCRATCH, 'Fix the login bug')
    fireEvent.click(screen.getByRole('button', { name: 'Keep Scratch' }))
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: SCRATCH, text: 'Fix the login bug' }))
  })

  it.each([null, NOTES])('discards a pending check (%s) after edits, even when the text is restored', async (result) => {
    const waiting = deferred<string | null>()
    const check = vi.fn((_folder: string, _text: string) => waiting.promise)
    const mode = startMode({ checkFolder: check })
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('Original text')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(check).toHaveBeenCalledExactlyOnceWith(HARBOR, 'Original text')
    type('Another draft')
    type('Original text')
    await act(async () => waiting.resolve(result))
    expect(folderLine()).toBeNull()
    expect(mode.onStart).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Folder: harbor' })).toBeInTheDocument()

    check.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledOnce())
    expect(check.mock.calls).toEqual([[HARBOR, 'Original text'], [HARBOR, 'Original text']])
  })

  it.each(['Start in notes', 'Keep harbor'])('ignores the visible %s action after a draft edit', async (label) => {
    const draft = newDraft()
    const checkFolder = suggestNotes()
    const mode = startMode({ checkFolder })
    render(<SessionComposer mode={mode} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('First draft')
    fireEvent.keyDown(box(), { key: 'Enter' })
    const stale = await screen.findByRole('button', { name: label })
    act(() => {
      updateDraft(draft, { text: 'Edited draft' })
      fireEvent.click(stale)
    })
    expect(folderLine()).toBeNull()
    expect(mode.onStart).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Folder: harbor' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(folderLine()).not.toBeNull())
    expect(checkFolder.mock.calls).toEqual([[HARBOR, 'First draft'], [HARBOR, 'Edited draft']])
    const current = screen.getByRole('button', { name: label })
    fireEvent.click(current)
    fireEvent.click(current)
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledOnce())
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({
      folder: label === 'Keep harbor' ? HARBOR : NOTES, text: 'Edited draft',
    }))
    expect(checkFolder).toHaveBeenCalledTimes(2)
  })

  it.each([null, NOTES])('drops an old check (%s) on unmount and keeps a remounted draft', async result => {
    const draft = newDraft()
    const waiting = deferred<string | null>()
    const mode = startMode({ checkFolder: vi.fn(() => waiting.promise) })
    const { rerender } = render(<SessionComposer key="before" mode={mode} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('Draft carried across navigation')
    fireEvent.keyDown(box(), { key: 'Enter' })
    rerender(<SessionComposer key="after" mode={mode} draft={draft} />)
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    await act(async () => waiting.resolve(result))
    expect(folderLine()).toBeNull()
    expect(mode.onStart).not.toHaveBeenCalled()
    expect(box()).toHaveValue('Draft carried across navigation')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })
})

describe('the folder check on a spoken start', () => {
  beforeEach(() => {
    FakePeer.made = []
  })

  it('a held voice start keeps the words, leaves the mic off, and starts by voice once a folder is picked', async () => {
    const checkFolder = suggestNotes()
    const mode = startMode({ checkFolder })
    const voice = fakeVoiceBridge()
    const env = fakeDeps()
    voice.finals.set('u1', 'draft the release notes')
    render(
      <VoiceDepsProvider value={env.deps}>
        <SessionComposer mode={mode} voice={{ voice: voice.bridge, settings: memorySettings() }} />
      </VoiceDepsProvider>,
    )
    await screen.findByRole('button', { name: 'Folder: harbor' })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Start voice' })))
    act(() => env.talk(0.2, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(folderLine()).not.toBeNull())
    expect(checkFolder).toHaveBeenCalledWith(HARBOR, 'draft the release notes')
    expect(mode.onStart).not.toHaveBeenCalled()
    expect(box()).toHaveValue('draft the release notes')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // The mic stays off while the start waits on a folder: listening again would race Chad's pick.
    expect(screen.getByRole('button', { name: 'Start voice' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start in notes' }))
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    // Still a spoken start: its thread opens and voice carries on there.
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: NOTES, text: 'draft the release notes' }), {
      said: 'draft the release notes',
    })
    expect(checkFolder).toHaveBeenCalledTimes(1)
  })
})

describe('a held spoken start sent again from the box', () => {
  beforeEach(() => {
    FakePeer.made = []
  })

  it('is still a spoken start when it is finally let go', async () => {
    const checkFolder = suggestNotes()
    const mode = startMode({ checkFolder })
    const voice = fakeVoiceBridge()
    const env = fakeDeps()
    voice.finals.set('u1', 'draft the release notes')
    render(
      <VoiceDepsProvider value={env.deps}>
        <SessionComposer mode={mode} voice={{ voice: voice.bridge, settings: memorySettings() }} />
      </VoiceDepsProvider>,
    )
    await screen.findByRole('button', { name: 'Folder: harbor' })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Start voice' })))
    act(() => env.talk(0.2, 3))
    await waitFor(() => expect(voice.bridge.sttAudio).toHaveBeenCalled())
    act(() => env.pause())
    await waitFor(() => expect(folderLine()).not.toBeNull())
    // Enter instead of a button: checked again, held again, and the voice is kept.
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(checkFolder).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(folderLine()).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Keep harbor' }))
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: HARBOR, text: 'draft the release notes' }), {
      said: 'draft the release notes',
    })
  })
})

describe('Scratch in the folder menu', () => {
  it("shows a folder of Chad's that is itself called Scratch by its path, apart from the Scratch row", async () => {
    const mine = '/Users/me/Scratch'
    render(<SessionComposer mode={startMode({ folders: vi.fn(async () => [HARBOR, mine]) })} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Folder: harbor' }))
    expect(menuItems()).toEqual(['Scratch', 'harbor', mine, 'Choose folder…'])
  })

  it('is listed first; picking it shows Scratch, is remembered, and starts with SCRATCH', async () => {
    const settings = memorySettings()
    const mode = startMode({ settings })
    render(<SessionComposer mode={mode} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Folder: harbor' }))
    expect(menuItems()).toEqual(['Scratch', 'harbor', 'notes', 'Choose folder…'])
    fireEvent.click(within(screen.getByRole('menu', { name: 'Folder' })).getByRole('menuitem', { name: 'Scratch' }))
    expect(screen.getByRole('button', { name: 'Folder: Scratch' })).toBeInTheDocument()
    expect(settings.set).toHaveBeenCalledWith('composer.folder', SCRATCH)
    // Scratch is never added to the recent folders.
    fireEvent.click(screen.getByRole('button', { name: 'Folder: Scratch' }))
    expect(menuItems()).toEqual(['Scratch', 'harbor', 'notes', 'Choose folder…'])
    fireEvent.keyDown(screen.getByRole('menu', { name: 'Folder' }), { key: 'Escape' })
    type('Try an idea')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: SCRATCH, text: 'Try an idea' }))
  })

  it('a remembered Scratch re-opens on Scratch', async () => {
    const mode = startMode({ settings: memorySettings({ 'composer.folder': SCRATCH }) })
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Folder: Scratch' })).toBeInTheDocument()
    type('Try an idea')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledTimes(1))
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: SCRATCH }))
  })
})
