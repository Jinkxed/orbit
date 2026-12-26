import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { startingChoice } from '../../src/shared/models'
import { createFixtureBridge, sampleModels } from '../../src/renderer/fixtures/orbit.fixture'
import { GoneFolders } from '../../src/renderer/composer/FolderSet'
import { SendDialog } from '../../src/renderer/foryou/SendDialog'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { everyAgent } from '../../src/shared/agents'
import { defaultsReadFailed, GROUP_FOLDERS_DAMAGED } from '../../src/shared/extraFolders'
import type { SendDialogProps } from '../../src/renderer/foryou/SendDialog'
import { NOT_SCREENED_OFF } from '../../src/shared/todos'
import type { SendPreview, SendPreviewRow, TaskGroup, TaskScreen, TaskScreenResult, Todo } from '../../src/shared/types'
import { todo } from './helpers'

const group: TaskGroup = {
  id: 'g1',
  name: 'Retry and release',
  folder: null,
  extraFolders: [],
  createdBy: 'chad',
  createdAt: '2026-11-30T10:00:00.000Z',
  boardGroupId: null,
  openCount: 5,
  kind: 'yours',
  sentCount: 0,
}
const auto = (id: string, text: string): Todo =>
  todo({ id, text, groupId: 'g1', origin: 'session', createdBy: 'for_you', source: { provider: 'claude', nativeRef: `n-${id}`, title: 'Retry work', runId: null, opens: true } })
const screenOf = (verdict: TaskScreen['verdict'], reason: string, rewrite: string | null = null): TaskScreen => ({ id: `s-${verdict}`, verdict, reason, rewrite, at: '2026-11-30T10:00:00.000Z' })

const ready = auto('a1', 'Separate PR for the retry logic')
const vague = auto('a2', 'Tidy the bakeoff output')
const done = auto('a3', 'Check the flaky watcher test')
const off = auto('a4', 'Bump the watcher timeout')
const manual = todo({ id: 'm1', text: 'Ask Morgan about the queue', groupId: 'g1' })
const ORBIT = '/Users/example/github/orbit'

const screens: Record<string, TaskScreenResult> = {
  a1: screenOf('ready', 'An agent can do this in orbit now.'),
  a2: screenOf('needs_detail', 'It does not say which output.', 'Tidy the bakeoff summary table in scripts/bakeoff.mjs'),
  a3: screenOf('not_needed', 'Fixed in DEMO-4066.'),
  a4: { error: NOT_SCREENED_OFF },
}
const JUNIPER = '/Users/example/github/juniper'
const HARBOR = '/Users/example/github/harbor'
const sourced = (todoId: string, folder = ORBIT): SendPreviewRow => ({ todoId, folder, folderState: 'source', sourceGone: false, error: null })
const unsourced = (todoId: string): SendPreviewRow => ({ todoId, folder: null, folderState: 'none', sourceGone: false, error: null })
const previewOf = (rows: SendPreviewRow[], groupFolderGone = false): SendPreview => ({ rows, groupFolderGone })
/** A promise and the function that settles it, for a call the test lands when it chooses. */
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function props(over: Partial<SendDialogProps> = {}): SendDialogProps {
  return {
    group,
    todos: [ready, vague, done, off, manual],
    choice: startingChoice('claude'),
    readPermission: vi.fn(async () => 'auto' as const),
    readFolder: vi.fn(async () => null),
    onScreen: vi.fn(async () => screens),
    onPreview: vi.fn(async () => previewOf([sourced('a1'), sourced('a2'), sourced('a3'), sourced('a4'), unsourced('m1')])),
    onSend: vi.fn(async () => ({ started: [], failed: [], boardGroupId: null })),
    onUpdate: vi.fn(async () => undefined),
    onSetFolder: vi.fn(async () => undefined),
    onSetExtraFolders: vi.fn(async (_id: string, next: string[]) => next),
    onReloadGroups: vi.fn(async () => undefined),
    folders: vi.fn(async () => [ORBIT]),
    chooseFolder: vi.fn(async () => null),
    onClose: vi.fn(),
    ...over,
  }
}

const row = (text: string) => within(screen.getByRole('listitem', { name: text }))
const tick = (text: string) => screen.getByRole('checkbox', { name: `Send ${text}` })

async function open(p: SendDialogProps) {
  render(<SendDialog {...p} />)
  await act(async () => {})
}

describe('SendDialog', () => {
  it('keeps group sends unavailable when the default model is Copilot', async () => {
    const p = props({ choice: startingChoice('copilot') })
    await open(p)
    expect(screen.getByText(/To send a task group, choose Claude, Codex or Gemini/)).toBeInTheDocument()
    expect(screen.queryByText('Extra folders for every session')).not.toBeInTheDocument()
    const send = screen.getByRole('button', { name: /^Send \d+ sessions?$/ })
    expect(send).toBeDisabled()
    fireEvent.click(send)
    expect(p.onScreen).not.toHaveBeenCalled()
    expect(p.onSend).not.toHaveBeenCalled()
  })

  it('rows read Screening... until the verdicts land', async () => {
    let land!: (r: Record<string, TaskScreenResult>) => void
    render(<SendDialog {...props({ onScreen: vi.fn(() => new Promise<Record<string, TaskScreenResult>>((r) => (land = r))) })} />)
    expect(row(ready.text).getByText('Screening...')).toBeInTheDocument()
    // A Manual task is never screened.
    expect(row(manual.text).queryByText('Screening...')).toBeNull()
    await act(async () => land(screens))
    expect(row(ready.text).queryByText('Screening...')).toBeNull()
    expect(row(ready.text).getByText('Ready')).toBeInTheDocument()
  })

  it('ticks Manual tasks and Ready Auto ones; the rest show why and start unticked', async () => {
    await open(props())
    expect(tick(ready.text)).toHaveAttribute('aria-checked', 'true')
    expect(tick(manual.text)).toHaveAttribute('aria-checked', 'true')
    expect(tick(vague.text)).toHaveAttribute('aria-checked', 'false')
    expect(tick(done.text)).toHaveAttribute('aria-checked', 'false')
    expect(tick(off.text)).toHaveAttribute('aria-checked', 'false')
    expect(row(done.text).getByText('Not needed')).toBeInTheDocument()
    expect(row(done.text).getByText('Fixed in DEMO-4066.')).toBeInTheDocument()
    expect(row(off.text).getByText('Not screened: housekeeping is off')).toBeInTheDocument()
    expect(row(ready.text).getByText('Auto')).toBeInTheDocument()
    expect(row(manual.text).getByText('Manual')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send 2 sessions' })).toBeEnabled()
  })

  it('a whole screen that fails leaves every Auto row Not screened, with why', async () => {
    await open(props({ onScreen: vi.fn(async () => Promise.reject(new Error('the housekeeping call timed out'))) }))
    expect(row(ready.text).getByText('Not screened: the housekeeping call timed out')).toBeInTheDocument()
    expect(tick(ready.text)).toHaveAttribute('aria-checked', 'false')
    expect(tick(manual.text)).toHaveAttribute('aria-checked', 'true')
  })

  it('shows the default agent: provider, model, effort and (your default)', async () => {
    await open(props())
    expect(screen.getByText(/^Claude · Opus 5\.5 · /)).toHaveTextContent(/\(your default\)$/)
  })

  it('Use rewrite saves the rewrite as the task text and ticks it, without screening the new text again', async () => {
    const p = props()
    const { rerender } = render(<SendDialog {...p} />)
    await act(async () => {})
    const rewrite = 'Tidy the bakeoff summary table in scripts/bakeoff.mjs'
    await act(async () => fireEvent.click(row(vague.text).getByRole('button', { name: 'Use rewrite' })))
    expect(p.onUpdate).toHaveBeenCalledWith('a2', { text: rewrite })
    // The edit lands: the task carries the new text and no screen of it.
    await act(async () => rerender(<SendDialog {...p} todos={[ready, { ...vague, text: rewrite }, done, off, manual]} />))
    expect(tick(rewrite)).toHaveAttribute('aria-checked', 'true')
    expect(row(rewrite).getByText('Ready')).toBeInTheDocument()
    expect(row(rewrite).queryByText('Screening...')).toBeNull()
    expect(p.onScreen).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Send 3 sessions' })).toBeEnabled()
  })

  it('a rewrite that fails to save says why and leaves the task as it was', async () => {
    const p = props({ onUpdate: vi.fn(async () => Promise.reject(new Error('It is no longer open'))) })
    await open(p)
    await act(async () => fireEvent.click(row(vague.text).getByRole('button', { name: 'Use rewrite' })))
    expect(screen.getByRole('alert')).toHaveTextContent('It is no longer open')
    expect(tick(vague.text)).toHaveAttribute('aria-checked', 'false')
    expect(row(vague.text).getByText('Needs detail')).toBeInTheDocument()
  })

  it('Send passes the ticked tasks, the held ones, the screens they showed, the default choice and the permission', async () => {
    const p = props({ readPermission: vi.fn(async () => 'full' as const) })
    await open(p)
    // Chad unticks the manual one and ticks the one screened Not needed.
    fireEvent.click(tick(manual.text))
    fireEvent.click(tick(done.text))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send 2 sessions' })))
    const choice = startingChoice('claude')
    expect(p.onSend).toHaveBeenCalledWith({
      groupId: 'g1',
      todoIds: ['a1', 'a3'],
      held: ['a2', 'a4', 'm1'],
      folder: ORBIT,
      extraFolders: [],
      choice: { provider: choice.provider, model: choice.model, effort: choice.effort, fast: choice.fast },
      permissionProfile: 'full',
      // Each Auto task's verdict as shown, sent or held; none for the one not screened or the Manual one.
      screens: { a1: 's-ready', a2: 's-needs_detail', a3: 's-not_needed' },
    })
    expect(p.onClose).toHaveBeenCalledTimes(1)
  })

  it('reads Send 1 session for one, and is disabled with none ticked', async () => {
    await open(props({ todos: [ready, vague] }))
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
    fireEvent.click(tick(ready.text))
    expect(screen.getByRole('button', { name: 'Send 0 sessions' })).toBeDisabled()
  })

  it('a ticked task whose folder is gone, with no group folder, disables Send and reads Folder gone', async () => {
    const p = props({
      todos: [manual],
      folders: vi.fn(async () => []),
      onPreview: vi.fn(async () => previewOf([{ todoId: 'm1', folder: null, folderState: 'gone', sourceGone: true, error: null }])),
    })
    await open(p)
    expect(tick(manual.text)).toHaveAttribute('aria-checked', 'true')
    expect(row(manual.text).getByText('Folder gone')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeDisabled()
    // Picking a folder for the group saves it and lets the send go.
    vi.mocked(p.chooseFolder).mockResolvedValue(ORBIT)
    fireEvent.click(screen.getByRole('button', { name: 'Folder: Choose folder' }))
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Choose folder…' })))
    expect(p.onSetFolder).toHaveBeenCalledWith('g1', ORBIT)
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
  })

  it('a recent folder picked for the group shows at once and is saved; a failed save says why', async () => {
    const p = props({ todos: [manual], folders: vi.fn(async () => [ORBIT, JUNIPER]), onSetFolder: vi.fn(async () => Promise.reject(new Error('Group is gone'))) })
    await open(p)
    expect(screen.getByRole('button', { name: 'Folder: orbit' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Folder: orbit' }))
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'juniper' })))
    expect(p.onSetFolder).toHaveBeenCalledWith('g1', JUNIPER)
    expect(screen.getByRole('button', { name: 'Folder: juniper' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Group is gone')
  })

  it('the folder picker shows only when a task needs the group folder', async () => {
    await open(props({ todos: [ready], onPreview: vi.fn(async () => previewOf([sourced('a1')])) }))
    expect(screen.queryByRole('button', { name: /^Folder:/ })).toBeNull()
    expect(row(ready.text).getByText('orbit')).toBeInTheDocument()
  })

  it('a partial failure names the failed task with its error and keeps the dialog open', async () => {
    const p = props({
      onSend: vi.fn(async () => ({ started: [{ todoId: 'a1', runId: 'r1' }], failed: [{ todoId: 'm1', error: 'It is no longer open' }], boardGroupId: null })),
    })
    await open(p)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send 2 sessions' })))
    expect(screen.getByRole('alert')).toHaveTextContent('"Ask Morgan about the queue" did not start: It is no longer open')
    expect(p.onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})

describe('SendDialog retries and failures', () => {
  it('a retry after a partial failure never records the held tasks again: only rows not yet recorded go as held', async () => {
    const onSend = vi
      .fn()
      .mockResolvedValueOnce({ started: [{ todoId: 'a1', runId: 'r1' }], failed: [{ todoId: 'm1', error: 'Folder not found' }], boardGroupId: null })
      .mockResolvedValueOnce({ started: [{ todoId: 'm1', runId: 'r2' }], failed: [], boardGroupId: null })
    const p = props({ onSend })
    const view = render(<SendDialog {...p} />)
    await act(async () => {})
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send 2 sessions' })))
    expect(onSend.mock.calls[0]![0]).toMatchObject({ todoIds: ['a1', 'm1'], held: ['a2', 'a3', 'a4'] })

    // a1 started and leaves the list; Chad sends again for m1, the held rows unchanged.
    view.rerender(<SendDialog {...p} todos={[vague, done, off, manual]} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send 1 session' })))
    expect(onSend.mock.calls[1]![0]).toMatchObject({ todoIds: ['m1'], held: [] })
  })

  it('names two failed tasks with the same text on lines of their own', async () => {
    const twin = auto('a5', ready.text)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await open(
        props({
          todos: [ready, twin],
          onScreen: vi.fn(async () => ({ a1: screens.a1!, a5: screens.a1! })),
          onPreview: vi.fn(async () => previewOf([sourced('a1'), sourced('a5')])),
          onSend: vi.fn(async () => ({
            started: [],
            failed: [
              { todoId: 'a1', error: 'Folder not found' },
              { todoId: 'a5', error: 'Not logged in' },
            ],
            boardGroupId: null,
          })),
        }),
      )
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send 2 sessions' })))
      const lines = within(screen.getByRole('alert')).getAllByText(/did not start/)
      expect(lines.map((l) => l.textContent)).toEqual([`"${ready.text}" did not start: Folder not found`, `"${ready.text}" did not start: Not logged in`])
      expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/)
    } finally {
      errors.mockRestore()
    }
  })

  it('a permission that cannot be read says why and keeps Send off, never sending as auto', async () => {
    const p = props({ readPermission: vi.fn(async () => Promise.reject(new Error('settings unreadable'))) })
    await open(p)
    expect(screen.getByRole('alert')).toHaveTextContent('Could not read the permission to send with: settings unreadable')
    const sendButton = screen.getByRole('button', { name: 'Send 2 sessions' })
    expect(sendButton).toBeDisabled()
    await act(async () => fireEvent.click(sendButton))
    expect(p.onSend).not.toHaveBeenCalled()
  })
})

describe('SendDialog live screens', () => {
  const readyScreen = { ...screenOf('ready', 'An agent can do this in orbit now.'), id: 's-a1' }

  it('a verdict landing on its task shows at once and ticks it, while the call still runs', async () => {
    const call = deferred<Record<string, TaskScreenResult>>()
    const p = props({ todos: [ready, vague], onScreen: vi.fn(() => call.promise) })
    const { rerender } = render(<SendDialog {...p} />)
    await act(async () => {})
    expect(row(ready.text).getByText('Screening...')).toBeInTheDocument()
    // One chunk's verdicts land on the todos before the call resolves.
    await act(async () => rerender(<SendDialog {...p} todos={[{ ...ready, screen: readyScreen }, vague]} />))
    expect(row(ready.text).getByText('Ready')).toBeInTheDocument()
    expect(tick(ready.text)).toHaveAttribute('aria-checked', 'true')
    expect(row(vague.text).getByText('Screening...')).toBeInTheDocument()
    expect(p.onScreen).toHaveBeenCalledTimes(1)
  })

  it('a task edited after its screen reads Screening... again and is screened once for its new text', async () => {
    const edited = 'Separate PR for the retry and backoff logic'
    const second = deferred<Record<string, TaskScreenResult>>()
    const onScreen = vi.fn<SendDialogProps['onScreen']>().mockResolvedValueOnce({}).mockReturnValueOnce(second.promise)
    const p = props({ todos: [{ ...ready, screen: readyScreen }, vague], onScreen })
    const { rerender } = render(<SendDialog {...p} />)
    await act(async () => {})
    expect(onScreen).toHaveBeenCalledTimes(1)
    expect(row(ready.text).getByText('Ready')).toBeInTheDocument()

    // The edit lands: new text, no screen of it.
    const todos = [{ ...ready, text: edited, screen: null }, { ...vague, screen: screenOf('needs_detail', 'Which output?') }]
    await act(async () => rerender(<SendDialog {...p} todos={todos} />))
    expect(row(edited).getByText('Screening...')).toBeInTheDocument()
    expect(tick(edited)).toHaveAttribute('aria-checked', 'false')
    expect(onScreen).toHaveBeenCalledTimes(2)
    // Another update with the same text asks nothing more.
    await act(async () => rerender(<SendDialog {...p} todos={[...todos]} />))
    expect(onScreen).toHaveBeenCalledTimes(2)

    await act(async () => second.resolve({ a1: screenOf('human_only', 'Needs a call with Jack.') }))
    expect(row(edited).getByText('Only you')).toBeInTheDocument()
    expect(row(edited).queryByText('Screening...')).toBeNull()
  })

  it('a tick Chad set holds for the text he saw; an edit drops it and the new verdict decides', async () => {
    const p = props({ todos: [{ ...ready, screen: readyScreen }] })
    const { rerender } = render(<SendDialog {...p} />)
    await act(async () => {})
    fireEvent.click(tick(ready.text))
    expect(tick(ready.text)).toHaveAttribute('aria-checked', 'false')
    // A newer screen of the same text leaves his untick alone.
    await act(async () => rerender(<SendDialog {...p} todos={[{ ...ready, screen: { ...readyScreen, id: 's-again' } }]} />))
    expect(tick(ready.text)).toHaveAttribute('aria-checked', 'false')
    // An edit with a Ready screen of the new text: ticked again.
    const edited = 'Separate PR for the retry logic, with tests'
    await act(async () => rerender(<SendDialog {...p} todos={[{ ...ready, text: edited, screen: { ...readyScreen, id: 's-edited' } }]} />))
    expect(tick(edited)).toHaveAttribute('aria-checked', 'true')
  })

  it('a ticked Auto task still screening blocks Send until its verdict shows; the tick stays', async () => {
    const call = deferred<Record<string, TaskScreenResult>>()
    await open(props({ todos: [vague, manual], onScreen: vi.fn(() => call.promise) }))
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
    fireEvent.click(tick(vague.text))
    expect(row(vague.text).getByText('Screening...')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send 2 sessions' })).toBeDisabled()
    await act(async () => call.resolve({ a2: screenOf('not_needed', 'Done already.') }))
    expect(tick(vague.text)).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('button', { name: 'Send 2 sessions' })).toBeEnabled()
  })

  it('a ticked task whose screen failed can still be sent once Not screened shows', async () => {
    const call = deferred<Record<string, TaskScreenResult>>()
    const p = props({ todos: [vague], onScreen: vi.fn(() => call.promise) })
    await open(p)
    fireEvent.click(tick(vague.text))
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeDisabled()
    await act(async () => call.reject(new Error('the housekeeping call timed out')))
    expect(row(vague.text).getByText('Not screened: the housekeeping call timed out')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send 1 session' })))
    expect(p.onSend).toHaveBeenCalledWith(expect.objectContaining({ todoIds: ['a2'], screens: {} }))
  })

  it('a dialog with every Auto task already screened asks for no screen', async () => {
    const p = props({ todos: [{ ...ready, screen: readyScreen }, manual] })
    await open(p)
    expect(p.onScreen).not.toHaveBeenCalled()
    expect(row(ready.text).getByText('Ready')).toBeInTheDocument()
  })
})

describe('SendDialog preview errors', () => {
  it('a row the preview cannot place shows why, and blocks Send only while ticked', async () => {
    const p = props({
      todos: [ready, manual],
      onPreview: vi.fn(async () => previewOf([{ ...sourced('a1'), error: 'Orbit cannot read ~/Desktop/notes' }, unsourced('m1')])),
    })
    await open(p)
    expect(row(ready.text).getByText('Orbit cannot read ~/Desktop/notes')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send 2 sessions' })).toBeDisabled()
    fireEvent.click(tick(ready.text))
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
    expect(row(manual.text).queryByText(/cannot read/)).toBeNull()
  })
})

describe('SendDialog default folder', () => {
  const folderButton = (name: string) => screen.getByRole('button', { name: `Folder: ${name}` })

  /** The dialog with the preview and the folders landing in the given order. */
  async function openInOrder(order: 'preview first' | 'folders first', over: Partial<SendDialogProps>, preview: SendPreview, recent: string[], remembered: string | null) {
    const pv = deferred<SendPreview>()
    const fs = deferred<string[]>()
    const p = props({ ...over, onPreview: vi.fn(() => pv.promise), folders: vi.fn(() => fs.promise), readFolder: vi.fn(async () => remembered) })
    render(<SendDialog {...p} />)
    await act(async () => {})
    if (order === 'preview first') {
      await act(async () => pv.resolve(preview))
      await act(async () => fs.resolve(recent))
    } else {
      await act(async () => fs.resolve(recent))
      await act(async () => pv.resolve(preview))
    }
    return p
  }

  for (const order of ['preview first', 'folders first'] as const) {
    describe(order, () => {
      it("the group's own folder, when it still exists", async () => {
        await openInOrder(order, { group: { ...group, folder: HARBOR }, todos: [manual] }, previewOf([unsourced('m1')]), [ORBIT], JUNIPER)
        expect(folderButton('harbor')).toBeInTheDocument()
        expect(screen.queryByText('Folder gone')).toBeNull()
      })

      it('else the folder most of its tasks run in', async () => {
        const todos = [ready, vague, done, manual]
        const rows = [sourced('a1', JUNIPER), sourced('a2', HARBOR), sourced('a3', HARBOR), unsourced('m1')]
        await openInOrder(order, { todos }, previewOf(rows), [ORBIT], ORBIT)
        expect(folderButton('harbor')).toBeInTheDocument()
      })

      it("a gone group folder reads Folder gone and gives way to its tasks' folder", async () => {
        const rows = [{ ...sourced('a1', JUNIPER), folderState: 'worktree-root' as const }, unsourced('m1')]
        await openInOrder(order, { group: { ...group, folder: HARBOR }, todos: [ready, manual] }, previewOf(rows, true), [ORBIT], null)
        expect(folderButton('juniper')).toBeInTheDocument()
        expect(screen.getByText('Folder gone')).toBeInTheDocument()
      })

      it("else Home's remembered folder, before the newest recent one", async () => {
        await openInOrder(order, { todos: [manual] }, previewOf([unsourced('m1')]), [ORBIT], JUNIPER)
        expect(folderButton('juniper')).toBeInTheDocument()
      })

      it('else the newest recent folder', async () => {
        await openInOrder(order, { todos: [manual] }, previewOf([unsourced('m1')]), [ORBIT, JUNIPER], null)
        expect(folderButton('orbit')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
      })

      it('a gone group folder with nothing to fall back on blocks Send until a folder is picked', async () => {
        const p = await openInOrder(order, { group: { ...group, folder: HARBOR }, todos: [manual] }, previewOf([unsourced('m1')], true), [], null)
        expect(screen.getByText('Folder gone')).toBeInTheDocument()
        expect(folderButton('Choose folder')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeDisabled()
        vi.mocked(p.chooseFolder).mockResolvedValue(ORBIT)
        fireEvent.click(folderButton('Choose folder'))
        await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Choose folder…' })))
        expect(p.onSetFolder).toHaveBeenCalledWith('g1', ORBIT)
        expect(screen.queryByText('Folder gone')).toBeNull()
        expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
      })
    })
  }

  it('a folder picked before the folders are read is never replaced by the default', async () => {
    const fs = deferred<string[]>()
    const p = props({ todos: [manual], folders: vi.fn(() => fs.promise), readFolder: vi.fn(async () => JUNIPER), chooseFolder: vi.fn(async () => HARBOR) })
    await open(p)
    fireEvent.click(folderButton('Choose folder'))
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Choose folder…' })))
    expect(folderButton('harbor')).toBeInTheDocument()
    await act(async () => fs.resolve([ORBIT]))
    expect(folderButton('harbor')).toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send 1 session' })))
    expect(p.onSend).toHaveBeenCalledWith(expect.objectContaining({ folder: HARBOR }))
  })
})

describe('SendDialog labels follow the catalog', () => {
  it('a default on a model main discovers once the dialog has settled shows its label, not its id', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed') })
    render(
      <ModelsProvider bridge={bridge}>
        <SendDialog {...props({ choice: { provider: 'codex', model: 'gpt-6-luna', effort: null, fast: false } })} />
      </ModelsProvider>,
    )
    await act(async () => {})
    expect(screen.getByText(/^Codex · gpt-6-luna/)).toBeInTheDocument()
    act(() => bridge.setModels(sampleModels()))
    await waitFor(() => expect(screen.getByText(/^Codex · GPT-6 Luna/)).toBeInTheDocument())
  })
})

describe('SendDialog extra folders', () => {
  const extrasList = () => screen.queryByRole('list', { name: 'Extra folders' })
  const addFolder = async (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Add folder' }))
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name })))
  }

  it("starts on the group's extras, as main gives them (its own list, else the Tasks defaults)", async () => {
    await open(props({ group: { ...group, extraFolders: [JUNIPER] } }))
    expect(within(extrasList()!).getAllByRole('listitem').map((c) => c.textContent)).toEqual(['juniper'])
  })

  it('adding one saves the list on the group and shows what main kept', async () => {
    const p = props({ folders: vi.fn(async () => [ORBIT, JUNIPER]), onSetExtraFolders: vi.fn(async (_id: string, next: string[]) => [...next, HARBOR]) })
    await open(p)
    await addFolder('juniper')
    expect(p.onSetExtraFolders).toHaveBeenCalledWith('g1', [JUNIPER])
    expect(within(extrasList()!).getByText('juniper')).toBeInTheDocument()
    expect(within(extrasList()!).getByText('harbor')).toBeInTheDocument()
  })

  it('removing one saves the shorter list', async () => {
    const p = props({ group: { ...group, extraFolders: [JUNIPER, HARBOR] } })
    await open(p)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove folder juniper' })))
    expect(p.onSetExtraFolders).toHaveBeenCalledWith('g1', [HARBOR])
    expect(within(extrasList()!).queryByText('juniper')).toBeNull()
  })

  it("a refused save shows main's error and keeps the previous list", async () => {
    const p = props({
      group: { ...group, extraFolders: [HARBOR] },
      folders: vi.fn(async () => [ORBIT, JUNIPER]),
      onSetExtraFolders: vi.fn(async () => Promise.reject(new Error('Extra folders are limited to 8'))),
    })
    await open(p)
    await addFolder('juniper')
    expect(screen.getByRole('alert')).toHaveTextContent('Extra folders are limited to 8')
    expect(within(extrasList()!).getByText('harbor')).toBeInTheDocument()
    expect(within(extrasList()!).queryByText('juniper')).toBeNull()
  })

  it('Send carries the current list', async () => {
    const p = props({ group: { ...group, extraFolders: [JUNIPER] }, todos: [manual], onPreview: vi.fn(async () => previewOf([unsourced('m1')])) })
    await open(p)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send 1 session' })))
    expect(p.onSend).toHaveBeenCalledWith(expect.objectContaining({ extraFolders: [JUNIPER] }))
  })

  it('a gone-folder refusal shows like other send errors and marks the chip main finds gone missing', async () => {
    const p = props({
      group: { ...group, extraFolders: [JUNIPER, HARBOR] },
      todos: [manual],
      onPreview: vi.fn(async () => previewOf([unsourced('m1')])),
      onSend: vi.fn(async () => Promise.reject(new Error('Extra folder ~/github/juniper is gone: remove it to send'))),
    })
    const check = vi.fn(async (folders: string[]) => folders.filter((f) => f === JUNIPER))
    render(
      <GoneFolders.Provider value={check}>
        <SendDialog {...p} />
      </GoneFolders.Provider>,
    )
    await act(async () => {})
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send 1 session' })))
    expect(screen.getByRole('alert')).toHaveTextContent('Extra folder ~/github/juniper is gone: remove it to send')
    await waitFor(() => expect(within(extrasList()!).getByText('juniper').closest('[data-missing]')).not.toBeNull())
    expect(within(extrasList()!).getByText('harbor').closest('[data-missing]')).toBeNull()
    expect(check).toHaveBeenCalledWith([JUNIPER, HARBOR])
  })

  it('a failed default read shows why and keeps Send off; Retry reads the groups again, and the list main then gives shows', async () => {
    const failed = { ...group, extraFolders: [], extraFoldersError: defaultsReadFailed('settings unreadable') }
    const p = props({ group: failed, todos: [manual], onPreview: vi.fn(async () => previewOf([unsourced('m1')])) })
    const { rerender } = render(<SendDialog {...p} />)
    await act(async () => {})
    expect(screen.getByRole('alert')).toHaveTextContent('Could not read the default extra folders: settings unreadable')
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeDisabled()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })))
    expect(p.onReloadGroups).toHaveBeenCalledTimes(1)
    // The reload brought the group back with its list read.
    rerender(<SendDialog {...p} group={{ ...group, extraFolders: [HARBOR] }} />)
    expect(within(extrasList()!).getByText('harbor')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
  })

  it('a failed default read is also cleared by an explicit edit', async () => {
    const p = props({
      group: { ...group, extraFolders: [], extraFoldersError: 'settings unreadable' },
      todos: [manual],
      folders: vi.fn(async () => [ORBIT, JUNIPER]),
      onPreview: vi.fn(async () => previewOf([unsourced('m1')])),
    })
    await open(p)
    await addFolder('juniper')
    expect(p.onSetExtraFolders).toHaveBeenCalledWith('g1', [JUNIPER])
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
  })

  it("a group whose own saved list does not read says so as main words it, keeps Send off, and a new list clears it", async () => {
    const p = props({
      group: { ...group, extraFolders: [], extraFoldersError: GROUP_FOLDERS_DAMAGED },
      todos: [manual],
      folders: vi.fn(async () => [ORBIT, JUNIPER]),
      onPreview: vi.fn(async () => previewOf([unsourced('m1')])),
    })
    await open(p)
    expect(within(screen.getByRole('alert')).getByText(GROUP_FOLDERS_DAMAGED)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeDisabled()
    await addFolder('juniper')
    expect(p.onSetExtraFolders).toHaveBeenCalledWith('g1', [JUNIPER])
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
  })

  it('a group whose list was emptied stays empty, never the Tasks defaults', async () => {
    const p = props({ group: { ...group, extraFolders: [] }, todos: [manual], onPreview: vi.fn(async () => previewOf([unsourced('m1')])) })
    await open(p)
    expect(extrasList()).toBeNull()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send 1 session' })))
    expect(p.onSend).toHaveBeenCalledWith(expect.objectContaining({ extraFolders: [] }))
  })

  it('while a save is in flight Send, Cancel and the controls are off, and the dialog stays open', async () => {
    const save = deferred<string[]>()
    const p = props({ group: { ...group, extraFolders: [HARBOR] }, todos: [manual], onSetExtraFolders: vi.fn(() => save.promise), onPreview: vi.fn(async () => previewOf([unsourced('m1')])) })
    await open(p)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove folder harbor' })))
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(p.onClose).not.toHaveBeenCalled()
    await act(async () => save.resolve([]))
    expect(extrasList()).toBeNull()
    expect(screen.getByRole('button', { name: 'Send 1 session' })).toBeEnabled()
  })
})
