import { AppearanceButton } from '../../src/renderer/AppearanceButton'
import { applyAppearance } from '../../src/renderer/theme/core'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { ImageViewer } from '../../src/renderer/thread/LocalImages'
import { OpenExternal } from '../../src/renderer/openExternal'
import { trackPointerFocus } from '../../src/renderer/pointerFocus'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import type { Drafts } from '../../src/renderer/composer/drafts'
import { CommandList } from '../../src/renderer/composer/useSlashMenu'
import { PATHS } from '../../src/renderer/board/brands'
import { ThreadView, type ThreadShift } from '../../src/renderer/thread/ThreadView'
import { readingPosition } from '../../src/renderer/thread/readingPosition'
import { useThreadHistory } from '../../src/renderer/thread/useThreadHistory'
import type { OutsideApproval, OutsideApprovalResult } from '../../src/shared/outsideApproval'
import { sessionKey } from '../../src/shared/thread'
import { ThreadUpdates } from '../../src/shared/threadUpdates'
import type { SessionRef, SessionThread, ThreadItem } from '../../src/shared/thread'
import type { SessionCost } from '../../src/shared/cost'
import { PROVIDER_TRAITS } from '../../src/shared/providerTraits'
import type { ChangeEvent, OrbitBridge, PendingRequest, RenameReach, StartProposal } from '../../src/shared/types'
import type { NewShiftItem, ShiftItem, ShiftLink } from '../../src/shared/shifts'
import { attachedFiles } from './attached'
import { deferred } from '../deferred'
import { memorySettings, mockClipboard, pasteFiles, run } from './helpers'
import { Covered } from '../../src/renderer/state/covered'
import type { Visit } from '../../src/renderer/state/history'
import { markBefore, readLeftOff, saveLeftOff } from '../../src/renderer/thread/leftOff'

const RUN_REF: SessionRef = { type: 'run', id: 'r1' }
const OUTSIDE_REF: SessionRef = { type: 'outside', id: 'o1' }

function thread(over: Partial<SessionThread> = {}): SessionThread {
  const { stoppable, shell } = PROVIDER_TRAITS[over.provider ?? 'claude']
  return {
    ref: RUN_REF,
    provider: 'claude',
    title: 'Tidy the release script',
    sync: null,
    renamable: true,
    folder: '~/work/harbor',
    extraFolders: [],
    status: { text: 'Finished', tone: 'tertiary' },
    working: false,
    stoppable,
    shell,
    thread: {
      items: [
        { kind: 'user', id: 'u1', text: 'Tidy the release script', at: null },
        {
          kind: 'tools',
          id: 't1',
          calls: [
            { name: 'Read', summary: 'scripts/release.sh' },
            { name: 'Bash', summary: 'pnpm test' },
            { name: 'Edit', summary: 'scripts/release.sh' },
          ],
        },
        { kind: 'assistant', id: 'a1', text: 'Done: the script now checks the tag first.', at: null },
        { kind: 'tools', id: 't2', calls: [{ name: 'Read', summary: 'README.md' }] },
      ],
    },
    run: run({ id: 'r1', provider: 'claude' }),
    pending: [],
    approvals: [],
    opensIn: null,
    resumeCommand: 'claude --resume 1234',
    reply: { mode: 'continue', message: null },
    held: [],
    shells: [],
    statusKind: null,
    sessionLink: null,
    shellsKey: 'run:r1',
    queued: [],
    tasks: null,
    ...over,
  }
}

function fakeBridge(first: SessionThread) {
  const listeners = new Set<(e: ChangeEvent) => void>()
  let current = first
  const bridge = {
    settings: memorySettings(),
    sessions: {
      thread: vi.fn(async () => current),
      watch: vi.fn(async () => {}),
      unwatch: vi.fn(async () => {}),
      reply: vi.fn(async (ref: SessionRef) => ref),
      shell: vi.fn(async () => {}),
      stopShell: vi.fn(async () => {}),
      previews: vi.fn(async () => []),
      dismissCheck: vi.fn(async () => {}),
      warmShell: vi.fn(async () => {}),
      retryHeld: vi.fn(async (_ref: SessionRef) => {}),
      rename: vi.fn(async (_ref: SessionRef, _title: string): Promise<RenameReach> => ({ orbitOnly: false })),
    },
    pending: { answer: vi.fn(async () => ({ ok: true as const })) },
    approvals: {
      answer: vi.fn(async (): Promise<OutsideApprovalResult> => ({ ok: true })),
      full: vi.fn(async (): Promise<string | null> => null),
    },
    runs: {
      interrupt: vi.fn(async () => {}),
      markSeen: vi.fn(async () => {}),
      setFast: vi.fn(async () => {}),
      setEffort: vi.fn(async () => {}),
      setModel: vi.fn(async () => {}),
      resolveDelivery: vi.fn(async (_runId: string, _action: string, _seq?: number) => ({ ok: true })),
      proposals: vi.fn(async (_runId: string): Promise<StartProposal[]> => []),
      answerProposal: vi.fn(async (_runId: string, _id: string, _accept: boolean) => false),
    },
    attachments: { url: (path: string) => `orbit-attachment://${path}` },
    outside: { open: vi.fn(async () => {}), markSeen: vi.fn(async () => {}) },
    openExternal: vi.fn(async () => {}),
    openLink: vi.fn(async (_href: string, _folder: string | null) => {}),
    openPrivacySettings: vi.fn(async () => {}),
    onChange: (cb: (e: ChangeEvent) => void) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
  }
  return {
    bridge: bridge as unknown as OrbitBridge,
    fake: bridge,
    emit: (e: ChangeEvent) => [...listeners].forEach((listener) => listener(e)),
    set: (next: SessionThread) => (current = next),
  }
}

/** Shows the thread on a bridge that can also list, choose and save a session's extra folders. */
const showFolders = (t: SessionThread, ref: SessionRef = t.ref) => {
  const f = fakeBridge(t)
  Object.assign(f.fake.sessions, {
    folders: vi.fn(async () => ['/Users/me/work/harbor', '/Users/me/work/cypress']),
    chooseFolder: vi.fn(async () => null),
    setExtraFolders: vi.fn(async (_ref: SessionRef, folders: string[]) => folders),
  })
  render(<ThreadView bridge={f.bridge} sessionRef={ref} onShow={vi.fn()} />)
  return f as typeof f & { fake: { sessions: { setExtraFolders: MockInstance } } }
}

const show = (t: SessionThread, ref: SessionRef = t.ref) => {
  const f = fakeBridge(t)
  const onShow = vi.fn()
  const view = render(<ThreadView bridge={f.bridge} sessionRef={ref} onShow={onShow} />)
  return { ...f, onShow, view }
}

it('opens the current agent request from the fixed bar without approving or re-reading it', async () => {
  const f = fakeBridge(thread())
  const answer = vi.fn()
  const draft = { id: 'a', revision: 1, definition: { schemaVersion: 2, name: 'Release check', instructions: 'Check releases.' } }
  const request = { id: 'proposal', action: 'configure', enable: true, draft,
    config: { provider: 'codex', folder: '/fixture', model: 'test', time: '09:30', cadence: 'weekdays' }, timeZone: 'America/New_York' }
  const conversation = vi.fn(async () => ({ drafts: [draft], request }))
  Object.assign(f.bridge, { portable: { managed: { answer, conversation } } })
  render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
  const shortcut = await screen.findByRole('button', { name: 'Review agent request' })
  expect(screen.getByText('Needs you')).toBeVisible()
  expect(screen.getByText(/Approve and enable ·/)).toHaveTextContent('Approve and enable · Release check')
  expect(screen.getByText(/Weekdays at/)).toHaveTextContent('Eastern Time')
  expect(screen.queryByRole('button', { name: 'Set up schedule' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Review request' })).toBeVisible()
  expect(screen.getByRole('region', { name: 'Session transcript' })).not.toContainElement(shortcut)
  fireEvent.click(shortcut)
  const dialog = within(await screen.findByRole('dialog', { name: 'Approve and enable' }))
  expect(dialog.getByText('Check releases.')).toBeVisible()
  expect(conversation).toHaveBeenCalledTimes(1)
  expect(answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve and enable' }))
  expect(answer).toHaveBeenCalledExactlyOnceWith('r1', 'proposal', true)
})

it.each([true, false])('returns keyboard focus to the fixed bar when the agent request disappears (dialog open: %s)', async (open) => {
  const f = fakeBridge(thread({ sessionLink: 'orbit://session/claude/native-1' }))
  const draft = { id: 'a', revision: 1, definition: { schemaVersion: 2, name: 'Release check', instructions: 'Check releases.' } }
  const request = { id: 'proposal', action: 'archive', draft, config: null, timeZone: 'UTC' }
  const conversation = vi.fn().mockResolvedValueOnce({ drafts: [], request }).mockResolvedValue({ drafts: [], request: null })
  Object.assign(f.bridge, { portable: { managed: { conversation } } })
  render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
  const shortcut = await screen.findByRole('button', { name: 'Review agent request' })
  shortcut.focus()
  if (open) {
    fireEvent.click(shortcut)
    await screen.findByRole('dialog')
  }
  await act(async () => { f.emit({ kind: 'managed-request', runId: 'r1' }) })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(shortcut).not.toBeInTheDocument()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Copy session ID' })).toHaveFocus())
})

it('keeps pointer focus on the transcript quiet through Shift and restores keyboard focus styling', async () => {
  onTestFinished(trackPointerFocus())
  show(thread())
  const title = await screen.findByRole('heading', { name: 'Tidy the release script' })
  const region = screen.getByRole('region', { name: 'Session transcript' })
  region.focus()
  fireEvent.click(title, { detail: 1 })
  fireEvent.keyDown(region, { key: 'Shift', shiftKey: true })
  expect(region).toHaveAttribute('data-pointer-focus')
  expect(region).toHaveFocus()
  fireEvent.keyDown(region, { key: 'Tab', shiftKey: true })
  expect(region).not.toHaveAttribute('data-pointer-focus')
  const box = screen.getByRole('combobox', { name: 'Message' })
  box.focus()
  fireEvent.click(box, { detail: 1 })
  expect(box).not.toHaveAttribute('data-pointer-focus')
})

it('reviews the right side session from its parent and keeps unrelated drafts out of the composer', async () => {
  const f = fakeBridge(thread())
  const result = deferred()
  const answer = vi.fn(() => result.promise).mockRejectedValueOnce(new Error('Stop in progress'))
  const plan = (name: string) => ({ id: name, revision: 1, definition: { schemaVersion: 2, name, instructions: 'Check releases.' } })
  const conversation = vi.fn(async (id: string) => ({
    drafts: id === 'r1' ? [] : [plan('Unrelated draft')],
    request: { id: 'proposal-' + id, action: 'archive', draft: plan('Plan ' + id), config: null, timeZone: 'UTC' },
  }))
  Object.assign(f.bridge, { portable: { managed: { answer, conversation } } })
  const sides = [{ id: 'one', title: 'Docs' }, { id: 'two', title: 'Release notes' }]
  const view = (sideReviews: typeof sides) =>
    <ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} sideReviews={sideReviews} />
  const { rerender } = render(view([]))
  await screen.findByText('Plan r1')
  rerender(view(sides))
  await screen.findByText(/Side session · Release notes/)
  expect(conversation).toHaveBeenCalledWith('two', true)
  expect(screen.queryByText('Unrelated draft')).toBeNull()
  const side = within(screen.getByRole('region', { name: 'Side session requests' }))
  const review = side.getAllByRole('button', { name: 'Review request' })[1]
  review.focus()
  fireEvent.click(review)
  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.getByText('Plan two')).toBeVisible()
  expect(answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Archive agent' }))
  expect(await dialog.findByText('Stop in progress')).toBeVisible()
  expect(screen.queryByText(/Plan two · Stop in progress/)).toBeNull()
  expect(answer).toHaveBeenCalledExactlyOnceWith('two', 'proposal-two', true)
  fireEvent.click(dialog.getByRole('button', { name: 'Archive agent' }))
  expect(answer).toHaveBeenNthCalledWith(2, 'two', 'proposal-two', true)
  rerender(view(sides.slice(0, 1)))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('Plan one')).toBeVisible()
  expect(screen.getByText('Plan r1')).toBeVisible()
  await act(async () => result.reject(new Error('Revision changed')))
  expect(await screen.findByText(/Plan two · Revision changed/)).toBeVisible()
  await waitFor(() => expect(screen.getByRole('region', { name: 'Session transcript' })).toHaveFocus())
})

it.each(['orbit', 'external'] as const)('identifies a proposed parent in a driven %s session', async (origin) => {
  const outside = { startedIn: 'claude' as const, driven: true, lastTurn: null, recordActivityAt: null, sessionStartedAt: null, processRunning: null, jobs: [] }
  const f = fakeBridge(thread({ run: run({ id: 'r1', provider: 'claude', origin, outside }) }))
  f.fake.runs.proposals.mockResolvedValue([{ id: 'p3', topLevel: true, provider: 'codex', model: 'Astra', folder: '/work', task: 'Own the export' }])
  render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
  expect(await screen.findByRole('region', { name: 'Start Codex (Astra) parent session' })).toBeVisible()
})

it('defers hidden start proposals and reads them once on return', async () => {
  const f = fakeBridge(thread())
  const conversation = vi.fn(async () => ({ drafts: [], request: null }))
  Object.assign(f.bridge, { portable: { managed: { conversation } } })
  render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
  await waitFor(() => expect(f.fake.runs.proposals).toHaveBeenCalledWith('r1'))
  f.fake.runs.proposals.mockClear()
  expect(conversation).toHaveBeenCalledExactlyOnceWith('r1', false)
  conversation.mockClear()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  onTestFinished(() => hidden.mockRestore())
  act(() => {
    f.emit({ kind: 'managed-request', runId: 'r1' })
    f.emit({ kind: 'managed-request', runId: 'r1' })
  })
  expect(f.fake.runs.proposals).not.toHaveBeenCalled()
  expect(conversation).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(f.fake.runs.proposals).toHaveBeenCalledExactlyOnceWith('r1')
  // The initial read loaded drafts. Only the pending request changed while hidden.
  expect(conversation).toHaveBeenCalledExactlyOnceWith('r1', true)
})

it('shows a side session start the agent proposed with its whole task, and Start answers it', async () => {
  const f = fakeBridge(thread())
  const proposal: StartProposal = {
    id: 'p1', provider: 'codex', model: 'GPT-5.5', folder: '/Users/example/work/billing-api',
    task: 'Read the changelog and list the breaking changes.\n\nWrite the list to notes/breaking.md and change no code.',
  }
  f.fake.runs.proposals.mockResolvedValue([proposal])
  f.fake.runs.answerProposal.mockResolvedValue(true)
  render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
  const card = within(await screen.findByRole('region', { name: 'Start Codex (GPT-5.5) side session' }))
  expect(card.getByText(proposal.folder)).toBeVisible()
  expect(card.getByText(/change no code/)).toBeVisible()
  fireEvent.click(card.getByRole('button', { name: 'Start' }))
  await waitFor(() => expect(f.fake.runs.answerProposal).toHaveBeenCalledExactlyOnceWith('r1', 'p1', true))
  f.fake.runs.proposals.mockResolvedValue([])
  act(() => f.emit({ kind: 'managed-request', runId: 'r1' }))
  await waitFor(() => expect(screen.queryByRole('region', { name: /side session$/ })).toBeNull())
})

it('shows a side session’s proposed start in its parent, named by the side session, and answers it there', async () => {
  const f = fakeBridge(thread())
  const proposal: StartProposal = { id: 'p2', provider: 'gemini', model: 'Gemini 3.5 Pro', folder: '/Users/example/work/docs', task: 'Fix the broken links.' }
  f.fake.runs.proposals.mockImplementation(async (runId: string) => runId === 'side-1' ? [proposal] : [])
  f.fake.runs.answerProposal.mockResolvedValue(true)
  render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} sideReviews={[{ id: 'side-1', title: 'Docs pass' }]} />)
  const side = within(await screen.findByRole('region', { name: 'Side session requests' }))
  const card = within(await side.findByRole('region', { name: 'Start Antigravity (Gemini 3.5 Pro) side session' }))
  expect(card.getByText('Side session · Docs pass')).toBeVisible()
  fireEvent.click(card.getByRole('button', { name: 'Dismiss' }))
  await waitFor(() => expect(f.fake.runs.answerProposal).toHaveBeenCalledExactlyOnceWith('side-1', 'p2', false))
})

const approval = (id: string, command: string): PendingRequest =>
  ({
    id,
    runId: 'r1',
    providerRequestId: id,
    kind: 'approval',
    prompt: { tool_name: 'Bash', input: { command } },
    state: 'open',
    createdAt: '2026-11-30T10:00:00.000Z',
    answeredAt: null,
  }) as unknown as PendingRequest

/** Gives a thread's scroller (which jsdom never lays out) these sizes; scrollTop stays within them, as a browser's does. */
function stubScroller(scroller: HTMLElement, size: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
  for (const k of Object.keys(size) as (keyof typeof size)[]) {
    Object.defineProperty(scroller, k, {
      configurable: true,
      get: () => size[k],
      set: (v: number) => {
        if (k === 'scrollTop') size.scrollTop = Math.max(0, Math.min(v, size.scrollHeight - size.clientHeight))
      },
    })
  }
  return size
}

function focusWindow() {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  onTestFinished(() => focus.mockRestore())
  return focus
}

describe('ThreadView', () => {
  describe('contextual replies', () => {
    const suggested = 'Compare the rollback and packaging checks before release.'
    const finished = (over: Partial<SessionThread> = {}) => thread({
      thread: { items: [
        { kind: 'user', id: 'u', text: 'Check the release script', at: null },
        { kind: 'assistant', id: 'a', text: 'I can review the release checklist.', at: null },
      ] },
      contextualReply: { id: 'a', text: suggested },
      ...over,
    })
    const message = { name: 'Message' }

    it.each(['claude', 'codex', 'gemini'] as const)('lets a %s reply be edited before sending', async (provider) => {
      const { fake } = show(finished({ provider, run: null, ref: OUTSIDE_REF, answerComplete: true }))
      expect(await screen.findByText(suggested)).toBeVisible()
      const box = screen.getByRole('combobox', message)
      expect(box).toHaveValue('')
      act(() => box.focus())
      expect(fireEvent.keyDown(box, { key: 'ArrowRight' })).toBe(false)
      expect(box).toHaveValue(suggested)
      expect(box).toHaveFocus()
      expect(fake.sessions.reply).not.toHaveBeenCalled()
      fireEvent.change(box, { target: { value: 'Review only the packaging steps.' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledWith(OUTSIDE_REF, 'Review only the packaging steps.', []))
    })

    it('Tab puts the complete visible suggestion into an editable draft and keeps focus', async () => {
      const topic = 'the release checklist for packaging desktop builds and testing updates on supported Macs'
      const prompt = `Could you review ${topic}?`
      const { fake } = show(finished({
        contextualReply: { id: 'a', text: prompt },
        thread: { items: [{ kind: 'assistant', id: 'a', text: `I can review ${topic}.`, at: null }] },
      }))
      const suggestion = await screen.findByText(prompt)
      expect(suggestion).toBeVisible()
      expect(screen.queryByRole('button', { name: /^Use\b/ })).toBeNull()
      const box = screen.getByRole('combobox', message)
      act(() => box.focus())
      expect(box).toHaveValue('')
      expect(box).toHaveAccessibleDescription(`Suggested reply. ${prompt} Press Tab or Right Arrow to edit, Enter to send, or Escape to dismiss.`)
      expect(fireEvent.keyDown(box, { key: 'Tab' })).toBe(false)
      expect(box).toHaveValue(prompt)
      expect(box).toHaveFocus()
      expect(box).toHaveProperty('selectionStart', prompt.length)
      expect(box).not.toHaveAttribute('aria-description')
      expect(suggestion).not.toBeInTheDocument()
      expect(fake.sessions.reply).not.toHaveBeenCalled()
      expect(fireEvent.keyDown(box, { key: 'Tab' })).toBe(true)
    })

    it('Enter sends the visible suggestion once and leaves a rejected reply ready to edit and retry', async () => {
      const { fake } = show(finished())
      const sent = deferred<SessionRef>()
      fake.sessions.reply.mockReturnValueOnce(sent.promise)
      const suggestion = await screen.findByText(suggested)
      const box = screen.getByRole('combobox', message)
      act(() => box.focus())
      fireEvent.keyDown(box, { key: 'Enter' })
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(fake.sessions.reply).toHaveBeenCalledExactlyOnceWith(RUN_REF, suggested, [])
      expect(suggestion).not.toBeInTheDocument()
      await act(async () => sent.reject(new Error('Reply failed')))
      expect(await screen.findByRole('alert')).toHaveTextContent('Reply failed')
      expect(box).toHaveValue(suggested)
      expect(box).toHaveFocus()
      fireEvent.keyDown(box, { key: 'Enter', repeat: true })
      expect(fake.sessions.reply).toHaveBeenCalledOnce()
      fireEvent.change(box, { target: { value: 'Review the packaging steps.' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      await waitFor(() => expect(box).toHaveValue(''))
      expect(fake.sessions.reply).toHaveBeenNthCalledWith(2, RUN_REF, 'Review the packaging steps.', [])
      expect(screen.queryByText(suggested)).toBeNull()
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(fake.sessions.reply).toHaveBeenCalledTimes(2)
    })

    it('respects an existing draft, IME keys, dismissal and later turns', async () => {
      const { set, emit, fake } = show(finished())
      await screen.findByText(suggested)
      const box = screen.getByRole('combobox', message)
      fireEvent.change(box, { target: { value: ' ' } })
      expect(screen.queryByText(suggested)).toBeNull()
      fireEvent.keyDown(box, { key: 'ArrowRight' })
      expect(fireEvent.keyDown(box, { key: 'Tab' })).toBe(true)
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(box).toHaveValue(' ')
      fireEvent.change(box, { target: { value: '' } })
      expect(screen.getByText(suggested)).toBeVisible()
      fireEvent.keyDown(box, { key: 'ArrowRight', isComposing: true })
      fireEvent.keyDown(box, { key: 'ArrowRight', shiftKey: true })
      expect(fireEvent.keyDown(box, { key: 'Tab', isComposing: true })).toBe(true)
      expect(fireEvent.keyDown(box, { key: 'Tab', shiftKey: true })).toBe(true)
      fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 })
      fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
      fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
      expect(fake.sessions.reply).not.toHaveBeenCalled()
      expect(box).toHaveValue('')
      expect(fireEvent.keyDown(box, { key: 'Escape', isComposing: true })).toBe(true)
      expect(screen.getByText(suggested)).toBeVisible()
      expect(fireEvent.keyDown(box, { key: 'Escape' })).toBe(false)
      expect(screen.queryByText(suggested)).toBeNull()
      fireEvent.keyDown(box, { key: 'Enter' })
      set(finished({ contextualReply: { id: 'b', text: 'Could you draft a welcome email?' }, thread: { items: [{ kind: 'assistant', id: 'b', text: 'I can draft a welcome email.', at: null }] } }))
      act(() => emit({ kind: 'thread', key: 'run:r1' }))
      await screen.findByText('Could you draft a welcome email?')
      fireEvent.keyDown(box, { key: 'ArrowRight' })
      expect(box).toHaveValue('Could you draft a welcome email?')
      expect(fake.sessions.reply).not.toHaveBeenCalled()
    })

    it('shows no template for old records and rejects stale or malformed replies', async () => {
      const { set, emit, fake } = show(finished({ contextualReply: undefined }))
      const box = await screen.findByRole('combobox', message)
      expect(screen.queryByText(suggested)).toBeNull()
      expect(screen.queryByText('Could you review the release checklist?')).toBeNull()
      for (const hint of [
        { id: 'old-answer', text: suggested },
        { id: 'a', text: '/deploy' },
        { id: 'a', text: 'Review packaging.\nDeploy now.' },
      ]) {
        set(finished({ contextualReply: hint }))
        await act(async () => emit({ kind: 'thread', key: 'run:r1' }))
        expect(box).not.toHaveAttribute('aria-description')
        fireEvent.keyDown(box, { key: 'Enter' })
      }
      expect(fake.sessions.reply).not.toHaveBeenCalled()
      set(finished())
      act(() => emit({ kind: 'sessions' }))
      expect(await screen.findByText(suggested)).toBeVisible()
    })

    it('retires the hint on a setting change before the refreshed thread arrives', async () => {
      const { fake, emit } = show(finished())
      await screen.findByText(suggested)
      const reply = deferred<SessionThread>()
      fake.sessions.thread.mockReturnValueOnce(reply.promise)
      act(() => emit({ kind: 'settings', key: 'housekeeping.suggestedReplies' }))
      const box = screen.getByRole('combobox', message)
      expect(screen.queryByText(suggested)).toBeNull()
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(fake.sessions.reply).not.toHaveBeenCalled()
      await act(async () => reply.resolve(finished({ contextualReply: undefined })))
      expect(screen.queryByText(suggested)).toBeNull()
    })

    it('does not accept a suggestion while a file is being read or attached', async () => {
      const { fake } = show(finished())
      await screen.findByText(suggested)
      const box = screen.getByRole('combobox', message)
      pasteFiles(box, [new File(['notes'], 'notes.txt', { type: 'text/plain' })])
      expect(screen.queryByText(suggested)).toBeNull()
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(fake.sessions.reply).not.toHaveBeenCalled()
      await screen.findByRole('button', { name: 'Remove notes.txt' })
      expect(screen.queryByText(suggested)).toBeNull()
      expect(fireEvent.keyDown(box, { key: 'Tab' })).toBe(true)
      fireEvent.keyDown(box, { key: 'Enter' })
      await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledExactlyOnceWith(RUN_REF, '', [
        expect.objectContaining({ name: 'notes.txt' }),
      ]))
    })

    it('retires the old suggestion as soon as a handwritten reply succeeds, before the thread refresh', async () => {
      const { fake } = show(finished())
      await screen.findByText(suggested)
      const box = screen.getByRole('combobox', message)
      fireEvent.change(box, { target: { value: 'Check the rollback steps instead.' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      await waitFor(() => expect(box).toHaveValue(''))
      expect(fake.sessions.reply).toHaveBeenCalledOnce()
      expect(screen.queryByText(suggested)).toBeNull()
    })

    it.each<Partial<SessionThread>>([
      { working: true },
      { run: null, ref: OUTSIDE_REF, answerComplete: false },
      { run: run({ id: 'r1', provider: 'claude', status: 'failed' }) },
      { pending: [approval('p1', 'git push')] },
      { reply: { mode: 'blocked', message: 'Paused' } },
      { queued: [{ id: 'q1', text: 'Review it', at: null }] },
    ])('gives work in progress and pending actions precedence (%o)', async (over) => {
      show(finished(over))
      await screen.findByText('I can review the release checklist.')
      expect(screen.queryByText(suggested)).toBeNull()
    })
  })

  // The box shows a recalled prompt once its draft subscription is live: that subscribes in a passive effect, which can
  // run a macrotask after the box first appears (findByRole resolves, then waits one zero timer; on a loaded machine the
  // timer comes due first). Until then the recall lands in the draft and shows a tick later, so each press waits on what
  // it shows.
  it("Up in the reply box recalls the session's own earlier messages", async () => {
    show(thread())
    // The box is there before the thread (and its earlier messages) has loaded.
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    const box = await screen.findByRole('combobox', { name: 'Message' })
    fireEvent.keyDown(box, { key: 'ArrowUp' })
    await waitFor(() => expect(box).toHaveValue('Tidy the release script'))
  })

  it('a reply still queued is the first Up recalls', async () => {
    show(thread({ queued: [{ id: 'q1', text: 'also update the changelog', at: null }] }))
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    const box = await screen.findByRole('combobox', { name: 'Message' })
    fireEvent.keyDown(box, { key: 'ArrowUp' })
    await waitFor(() => expect(box).toHaveValue('also update the changelog'))
    fireEvent.keyDown(box, { key: 'ArrowUp' })
    await waitFor(() => expect(box).toHaveValue('Tidy the release script'))
  })

  it('names each folder macOS blocked and opens Privacy settings through main; none shows without blocks', async () => {
    const { fake, view } = show(thread({ blockedFolders: ['~/Documents', '~/Downloads'] }))
    const notice = await screen.findByRole('region', { name: 'Folder access' })
    expect(within(notice).getByText('macOS blocked Orbit from reading ~/Documents. Allow it in Privacy & Security > Files and Folders.')).toBeInTheDocument()
    expect(within(notice).getByText('macOS blocked Orbit from reading ~/Downloads. Allow it in Privacy & Security > Files and Folders.')).toBeInTheDocument()
    fireEvent.click(within(notice).getByRole('button', { name: 'Open Privacy settings' }))
    await waitFor(() => expect(fake.openPrivacySettings).toHaveBeenCalledTimes(1))
    view.unmount()
    show(thread())
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByRole('region', { name: 'Folder access' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open Privacy settings' })).toBeNull()
  })

  it('says why Privacy settings did not open', async () => {
    const { fake } = show(thread({ blockedFolders: ['~/Desktop'] }))
    fake.openPrivacySettings.mockRejectedValueOnce(new Error('System Settings did not open'))
    fireEvent.click(await screen.findByRole('button', { name: 'Open Privacy settings' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('System Settings did not open')
  })

  it("an Orbit run's model switches from its model menu to another of its provider's, from the next turn", async () => {
    const { fake } = show(thread())
    fireEvent.click(await screen.findByRole('button', { name: 'Model: Opus 5.5' }))
    expect(screen.getAllByRole('menuitemradio').map((o) => o.textContent)).toEqual(['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5'])
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Haiku 5.5' }))
    await waitFor(() => expect(fake.runs.setModel).toHaveBeenCalledWith('r1', 'claude-haiku-5-5'))
    expect(fake.runs.setEffort).not.toHaveBeenCalled()
    expect(fake.runs.setFast).not.toHaveBeenCalled()
  })

  it('keeps a live Codex reply bound to its terminal', async () => {
    const t = thread({ ref: OUTSIDE_REF, provider: 'codex', run: null, codexTerminal: 'external' })
    const { fake } = show(t)
    const input = await screen.findByRole('combobox', { name: 'Message' })
    fireEvent.change(input, { target: { value: 'Try tea' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledWith(OUTSIDE_REF, 'Try tea', [], undefined, true))
  })

  it('a model switch that fails says why beside the menu, and the box still sends', async () => {
    const { fake } = show(thread())
    fake.runs.setModel.mockRejectedValueOnce(new Error('Gemini model gemini-9 is not available on this account'))
    fireEvent.click(await screen.findByRole('button', { name: 'Model: Opus 5.5' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Sonnet 5.5' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Gemini model gemini-9 is not available on this account')
    // The run never moved, so the menu still names its model.
    expect(screen.getByRole('button', { name: 'Model: Opus 5.5' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Go on' } })
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Message' }), { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalled())
  })

  it('an Orbit run on a model with fast mode shows a Fast toggle beside its model and effort', async () => {
    const { fake } = show(thread())
    const fast = await screen.findByRole('button', { name: 'Fast mode' })
    expect(screen.getByRole('button', { name: 'Model: Opus 5.5' })).toBeInTheDocument()
    expect(fast).toHaveAttribute('aria-pressed', 'false')
    expect(fast).toHaveAttribute('aria-description', 'Fast mode: faster replies at a higher cost, from the next turn')
    fireEvent.click(fast)
    await waitFor(() => expect(fake.runs.setFast).toHaveBeenCalledWith('r1', true))
    expect(fake.runs.setEffort).not.toHaveBeenCalled()
  })

  it("an Orbit run's effort changes from its effort menu beside the model, by pointer or keyboard", async () => {
    const { fake } = show(thread())
    const menu = await screen.findByRole('button', { name: 'Effort: High' })
    fireEvent.click(menu)
    expect(screen.getAllByRole('menuitemradio').map((o) => o.textContent)).toEqual(['Low', 'Medium', 'High', 'Extra high', 'Max'])
    expect(screen.getByRole('menuitemradio', { name: 'High' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Max' }))
    await waitFor(() => expect(fake.runs.setEffort).toHaveBeenCalledWith('r1', 'max'))
    expect(screen.queryByRole('menu', { name: 'Effort' })).toBeNull()
    expect(fake.runs.setFast).not.toHaveBeenCalled()

    // From the keyboard: the menu opens on the current level; ArrowUp then Enter picks the one above it.
    fireEvent.click(menu)
    const list = screen.getByRole('menu', { name: 'Effort' })
    fireEvent.keyDown(list, { key: 'ArrowUp' })
    fireEvent.keyDown(list, { key: 'Enter' })
    await waitFor(() => expect(fake.runs.setEffort).toHaveBeenLastCalledWith('r1', 'medium'))
  })

  it('an effort change that fails says why beside the menu', async () => {
    const { fake } = show(thread())
    fake.runs.setEffort.mockRejectedValueOnce(new Error('Effort ultra is not one claude-opus-5-5 takes'))
    fireEvent.click(await screen.findByRole('button', { name: 'Effort: High' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Low' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Effort ultra is not one claude-opus-5-5 takes')
  })

  it("a run's speed notice shows in the thread as Orbit's quiet line, not the agent's words", async () => {
    const text = 'Claude Code keeps its current speed until this turn and any background jobs end.'
    show(
      thread({
        thread: {
          items: [
            { kind: 'user', id: 'u1', text: 'Tidy the release script', at: null },
            { kind: 'notice', id: 'speed-3', text, at: '2026-12-03T10:00:00.000Z' },
          ],
        },
      }),
    )
    expect(await screen.findByRole('note')).toHaveTextContent(text)
  })

  it('a speed change that fails says why beside the toggle, and the box still sends', async () => {
    const { fake } = show(thread())
    fake.runs.setFast.mockRejectedValueOnce(new Error('Fast mode is not available on claude-opus-5-5'))
    fireEvent.click(await screen.findByRole('button', { name: 'Fast mode' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Fast mode is not available on claude-opus-5-5')
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Go on' } })
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Message' }), { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalled())
  })

  it('a run that is fast shows it, and turning it off sends false', async () => {
    const { fake } = show(thread({ run: run({ id: 'r1', provider: 'claude', fast: true }) }))
    const fast = await screen.findByRole('button', { name: 'Fast mode' })
    expect(fast).toHaveAttribute('aria-pressed', 'true')
    expect(fast).toHaveAttribute('aria-description', 'Fast mode on, from the next turn')
    fireEvent.click(fast)
    await waitFor(() => expect(fake.runs.setFast).toHaveBeenCalledWith('r1', false))
  })

  it('a model without fast mode offers only its effort menu; a session started outside Orbit shows the model as words', async () => {
    const haiku = show(thread({ run: run({ id: 'r1', provider: 'claude', model: 'claude-haiku-5-5' }) }))
    expect(await screen.findByRole('button', { name: 'Effort: High' })).toBeInTheDocument()
    expect(screen.getByText('Haiku 5.5')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Fast mode' })).toBeNull()
    haiku.view.unmount()
    show(thread({ run: run({ id: 'r1', provider: 'claude', origin: 'external' }) }))
    expect(await screen.findByText('Opus 5.5')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Model:/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Effort:/ })).toBeNull()
  })

  it('a session started in a worktree shows the branch mark first in the host corner; one outside a worktree has none', async () => {
    const { view } = show(thread({ worktree: { name: 'fix-login', path: '~/work/harbor/.claude/worktrees/fix-login' } }))
    const header = (await screen.findByRole('heading', { name: 'Tidy the release script' })).closest('header')!
    const mark = header.querySelector('[data-worktree="fix-login"]')!
    expect(mark.parentElement!.firstElementChild).toBe(mark)
    expect(mark.parentElement).toHaveTextContent('Anthropic')
    view.unmount()
    show(thread())
    expect((await screen.findByRole('heading', { name: 'Tidy the release script' })).closest('header')!.querySelector('[data-worktree]')).toBeNull()
  })

  it('a session with extra folders shows +N after the folder name, every folder in the hover title', async () => {
    show(thread({ extraFolders: ['~/work/orbit', '~/work/cypress'] }))
    const header = (await screen.findByRole('heading', { name: 'Tidy the release script' })).closest('header')!
    const label = header.querySelector('[title^="~/work/harbor"]')!
    expect(label).toHaveAttribute('title', '~/work/harbor\n~/work/orbit\n~/work/cypress')
    expect(label).toHaveTextContent(/^· harbor \+2$/)
  })

  it("a run's composer shows its extra folders as chips, and adding one from + saves the run's new list", async () => {
    const { fake } = showFolders(thread({ extraFolders: ['~/work/orbit'], run: run({ id: 'r1', provider: 'claude', folder: '/Users/me/work/harbor', extraFolders: ['/Users/me/work/orbit'] }) }))
    const list = await screen.findByRole('list', { name: 'Extra folders' })
    expect(within(list).getByRole('listitem')).toHaveAttribute('title', '/Users/me/work/orbit')
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add folder' }))
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'cypress' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('menuitem', { name: 'cypress' }))
    await waitFor(() => expect(fake.sessions.setExtraFolders).toHaveBeenCalledWith(RUN_REF, ['/Users/me/work/orbit', '/Users/me/work/cypress']))
    await waitFor(() => expect(within(list).getAllByRole('listitem').map((c) => c.textContent)).toEqual(['orbit', 'cypress']))
  })

  it('a session Orbit does not run offers no Add folder', async () => {
    showFolders(thread({ ref: OUTSIDE_REF, run: null }), OUTSIDE_REF)
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByRole('menuitem', { name: 'Attach files' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Paste last screenshot' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Add folder' })).not.toBeInTheDocument()
  })

  it('a session whose folder git has read shows the git chip on the meta line after the folder', async () => {
    const git = { branch: 'fix-login', head: 'a1b2c3d', state: 'committed' as const, changed: 0, ahead: 2, base: 'main', gone: false }
    show(thread({ worktree: { name: 'fix-login', path: '~/work/harbor/.claude/worktrees/fix-login' }, git }))
    const header = (await screen.findByRole('heading', { name: 'Tidy the release script' })).closest('header')!
    const chip = header.querySelector('[data-git="committed"]')!
    expect(chip.querySelector('[data-git-face]')!.textContent).toBe('fix-login · committed')
    // Status · folder · chip, all on the status line (a paragraph, the chip inline in it); the title row keeps its
    // worktree badge.
    const meta = chip.parentElement!
    expect(meta.tagName).toBe('P')
    expect(meta.textContent).toMatch(/ · harbor · fix-login · committedBranch fix-login, committed$/)
    expect(meta).not.toContainElement(screen.getByRole('button', { name: 'Connect in Terminal' }))
    expect(header.querySelector('[data-worktree="fix-login"]')).not.toBeNull()
    expect(header.querySelector('h1')!.parentElement!.contains(chip)).toBe(false)
    fireEvent.mouseEnter(chip)
    expect([...screen.getByRole('tooltip').children].map((line) => line.textContent)).toEqual(['Branch fix-login', '2 commits not on main'])
  })

  it('a session that created tickets leads its title with the ticket chip, whose items open the ticket', async () => {
    const tickets = (['SAMPLE-5001', 'SAMPLE-5002'] as const).map((id) => ({
      id,
      title: `${id} title`,
      description: null,
      url: `https://linear.app/example-workspace/issue/${id}/x`,
      status: 'Done',
      statusType: 'completed' as const,
      updatedAt: null,
    }))
    // The shell provides how a ticket opens (App: the bridge's, its failure on the error line).
    const open = vi.fn()
    const f = fakeBridge(thread({ tickets }))
    render(
      <OpenExternal.Provider value={open}>
        <ThreadView bridge={f.bridge} sessionRef={thread({ tickets }).ref} onShow={vi.fn()} />
      </OpenExternal.Provider>,
    )
    const heading = await screen.findByRole('heading', { name: 'Tidy the release script' })
    const chip = within(heading.closest('header')!).getByRole('button', { name: '2 Linear tickets, 2 done' })
    expect(chip.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(chip)
    fireEvent.click(screen.getByRole('menuitem', { name: 'SAMPLE-5002 · Done · SAMPLE-5002 title' }))
    expect(open).toHaveBeenCalledWith('https://linear.app/example-workspace/issue/SAMPLE-5002/x')
  })

  it('a session with no tickets has no chip', async () => {
    show(thread())
    const heading = await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(within(heading.closest('header')!).queryByRole('button', { name: /Linear ticket/ })).toBeNull()
  })

  it("a run on OpenRouter's route shows OpenRouter's mark in the host corner; a plain Codex run, OpenAI's", async () => {
    const header = async () => within((await screen.findByRole('heading', { name: 'Tidy the release script' })).closest('header')!)
    const routed = show(thread({ provider: 'codex', run: run({ id: 'r1', provider: 'codex', model: 'openrouter/auto-code' }) }))
    // The host corner: the mark beside its screen-reader name.
    const corner = (await header()).getByText('OpenRouter').parentElement!
    expect(corner).toHaveTextContent(/^OpenRouter$/)
    expect(corner.querySelector('path')!.getAttribute('d')).toBe(PATHS.openrouter)
    expect((await header()).queryByText('OpenAI')).toBeNull()
    routed.view.unmount()
    show(thread({ provider: 'codex', run: run({ id: 'r1', provider: 'codex' }) }))
    const plain = (await header()).getByText('OpenAI').parentElement!
    expect(plain).toHaveTextContent(/^OpenAI$/)
    expect(plain.querySelector('path')!.getAttribute('d')).toBe(PATHS.codex)
  })

  it('a session outside a worktree has no branch mark', async () => {
    show(thread())
    const heading = await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(heading.closest('header')!.querySelector('[data-worktree]')).toBeNull()
  })

  it('shows the header, the user and assistant text, and tool calls folded into one line that expands', async () => {
    show(thread())
    expect(await screen.findByRole('heading', { name: 'Tidy the release script' })).toBeInTheDocument()
    expect(screen.getByText('Finished')).toBeInTheDocument()
    expect(screen.getByText('Anthropic')).toBeInTheDocument()
    expect(screen.getByText('Done: the script now checks the tag first.')).toBeInTheDocument()
    const fold = screen.getByRole('button', { name: 'Read 1 file, edited 1 file, ran 1 command' })
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('pnpm test')).not.toBeInTheDocument()
    fireEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    const calls = screen.getByRole('list', { name: 'Tools' })
    expect(within(calls).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Readscripts/release.sh',
      'Bashpnpm test',
      'Editscripts/release.sh',
    ])
    // Tool rows take the text theme's colors: Text sets no tone color of its own, so the class's --text-color wins.
    for (const el of [within(calls).getByText('Read'), within(calls).getByText('pnpm test')]) {
      expect(el.className).toMatch(/callName|mono/)
      expect(el.style.getPropertyValue('--text-color')).toBe('')
    }
    expect(screen.getByRole('button', { name: 'Read 1 file' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Home' })).toBeNull()
  })

  it('ends the thread with what the agent is on while its turn runs, after its commands; nothing of it without a step', async () => {
    const { view } = show(thread())
    expect(await screen.findByText('Done: the script now checks the tag first.')).toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: 'Working now' })).toBeNull()
    view.unmount()

    show(
      thread({
        working: true,
        status: { text: 'Working', tone: 'tertiary' },
        step: { tool: { name: 'Bash', summary: 'pnpm test' }, text: null, thought: 'Checking why the release tag test fails' },
        shells: [{ id: 's1', command: 'git status', stdout: '', stderr: '', exitCode: 0, signal: null, stopped: false, error: null, running: false }],
      }),
    )
    const live = await screen.findByRole('listitem', { name: 'Working now' })
    const items = within(screen.getByRole('list', { name: 'Thread' })).getAllByRole('listitem').filter((li) => li.parentElement?.getAttribute('aria-label') === 'Thread')
    expect(items.at(-1)).toBe(live)
    expect(live).toHaveTextContent(/^Checking why the release tag test failsBash pnpm test$/)
  })

  it('shows the images a step read on its folded line, and none for a non-image or a path a link would misread', async () => {
    show(
      thread({
        thread: {
          items: [
            {
              kind: 'tools',
              id: 't1',
              calls: [
                { name: 'Read', summary: '/Users/me/icon/orrery.png' },
                { name: 'Read', summary: 'renders/eclipse.webp' },
                { name: 'Read', summary: 'README.md' },
                { name: 'Bash', summary: 'cat /Users/me/icon/planet.png' },
                // A link would read these as another file: `#` ends it, `%20` is a space.
                { name: 'Read', summary: '/Users/me/icon/run#2.png' },
                { name: 'Read', summary: '/Users/me/icon/a%20b.png' },
              ],
            },
          ],
        },
      }),
    )
    const fold = await screen.findByRole('button', { name: 'Read 5 files, ran 1 command' })
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    const thumbs = fold.closest('li')!.querySelectorAll<HTMLElement>('button[data-image-href]')
    expect([...thumbs].map((t) => [t.dataset.imageHref, t.dataset.imageFolder])).toEqual([
      ['/Users/me/icon/orrery.png', '~/work/harbor'],
      ['renders/eclipse.webp', '~/work/harbor'],
    ])
  })

  it("shows the image a Codex step viewed (view_image) on its folded line", async () => {
    show(thread({ provider: 'codex', thread: { items: [{ kind: 'tools', id: 't1', calls: [{ name: 'view_image', summary: '/repo/shot.png' }] }] } }))
    const fold = await screen.findByRole('button', { name: /Explored 1 file/ })
    const thumbs = fold.closest('li')!.querySelectorAll<HTMLElement>('button[data-image-href]')
    expect([...thumbs].map((t) => t.dataset.imageHref)).toEqual(['/repo/shot.png'])
  })

  it("renders the agent's Markdown, keeps Chad's text as typed, and opens web links in the browser", async () => {
    const { fake } = show(
      thread({
        thread: {
          items: [
            { kind: 'user', id: 'u', text: 'Keep **this** as typed', at: null },
            {
              kind: 'assistant',
              id: 'a',
              text: '**Reading:** it works.\n\n- first `step`\n- see [the docs](https://example.com/docs), [a file](src/a.ts#L12), [the draft](/Users/example/drafts/front-door.md) and [mail](mailto:a@b.co)\n\n```sh\npnpm test\n```',
              at: null,
            },
          ],
        },
      }),
    )
    expect(await screen.findByText('Keep **this** as typed')).toBeInTheDocument()
    expect(screen.getByText('Reading:').tagName).toBe('STRONG')
    expect(screen.queryByText(/\*\*Reading/)).not.toBeInTheDocument()
    expect(screen.getByText('step').tagName).toBe('CODE')
    expect(screen.getByRole('generic', { name: 'sh code' }).tagName).toBe('PRE')
    expect(screen.getByRole('generic', { name: 'sh code' })).toHaveTextContent('pnpm test')
    fireEvent.click(screen.getByRole('link', { name: 'the docs' }))
    expect(fake.openLink).toHaveBeenCalledWith('https://example.com/docs', '~/work/harbor')
    // File links open through the same opener with the session's folder, which a relative one is in.
    fireEvent.click(screen.getByRole('link', { name: 'the draft' }))
    expect(fake.openLink).toHaveBeenLastCalledWith('/Users/example/drafts/front-door.md', '~/work/harbor')
    fireEvent.click(screen.getByRole('link', { name: 'a file' }))
    expect(fake.openLink).toHaveBeenLastCalledWith('src/a.ts#L12', '~/work/harbor')
    expect(fake.openExternal).not.toHaveBeenCalled()
    // Another scheme has nowhere to open: its text shows without a link.
    expect(screen.queryByRole('link', { name: 'mail' })).not.toBeInTheDocument()
    expect(screen.getByText('mail')).toBeInTheDocument()
  })

  it("a shell block runs its command in the session's folder through the ! shell and copies its text; other code only copies", async () => {
    const writeText = vi.fn(async () => {})
    Object.assign(navigator, { clipboard: { writeText } })
    const t = thread({
      thread: {
        items: [{ kind: 'assistant', id: 'a', text: '```sh\npnpm build\n```\n\n```console\n$ ls\n```\n\n```ts\nconst a = 1\n```', at: null }],
      },
    })
    const { fake } = show(t)
    const runs = await screen.findAllByRole('button', { name: 'Run command' })
    expect(runs).toHaveLength(1)
    fireEvent.click(runs[0]!)
    expect(fake.sessions.shell).toHaveBeenCalledWith(t.ref, 'pnpm build')
    const copies = screen.getAllByRole('button', { name: 'Copy code' })
    expect(copies).toHaveLength(3)
    fireEvent.click(copies[2]!)
    expect(writeText).toHaveBeenCalledWith('const a = 1')
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
  })

  it('offers no Run for a shell block holding characters that would make it run other than it reads, or a $ prompt', async () => {
    const text = '```sh\nls \u202e-la\n```\n\n```bash\n$ pnpm test\n42 passed\n```'
    const t = thread({ thread: { items: [{ kind: 'assistant', id: 'a', text, at: null }] } })
    show(t)
    expect(await screen.findAllByRole('button', { name: 'Copy code' })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Run command' })).not.toBeInTheDocument()
  })

  it("says why a shell block's command did not start", async () => {
    const t = thread({ thread: { items: [{ kind: 'assistant', id: 'a', text: '```bash\nmake\n```', at: null }] } })
    const { fake } = show(t)
    fake.sessions.shell.mockRejectedValueOnce(new Error('The session folder is gone'))
    fireEvent.click(await screen.findByRole('button', { name: 'Run command' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The session folder is gone')
  })

  it("drops the blank lines around Chad's text but keeps its indent, and shows no text for whitespace alone", async () => {
    show(
      thread({
        thread: {
          items: [
            { kind: 'user', id: 'u0', text: '\r\n  \r\n    const x = 1\n  y\n\n', at: null },
            { kind: 'user', id: 'u1', text: '\n\n', at: null, images: ['data:image/png;base64,AAAA'] },
          ],
        },
      }),
    )
    const exact = (want: string) => (_: string, el: Element | null) => el?.children.length === 0 && el.textContent === want
    expect(await screen.findByText(exact('    const x = 1\n  y'))).toBeInTheDocument()
    const thumbnail = screen.getByRole('img', { name: 'Attached image 1' })
    expect(thumbnail).toHaveAttribute('loading', 'lazy')
    expect(thumbnail).toHaveAttribute('decoding', 'async')
    const imageOnly = thumbnail.closest('li')!
    expect(imageOnly.textContent).toBe('')
  })

  it("shows a Codex reply's file citations as file names that open the file", async () => {
    const text = ':codex-file-citation{path="/out/Northwind - Responses.xlsx" artifact_kind="workbook" purpose="output"}\n\n1. **Reports.** Done.'
    const { fake } = show(thread({ thread: { items: [{ kind: 'assistant', id: 'a', text, at: null }] } }))
    const file = await screen.findByText('Northwind - Responses.xlsx')
    expect(file.tagName).toBe('CODE')
    const link = screen.getByRole('link', { name: 'Northwind - Responses.xlsx' })
    expect(link).toHaveAttribute('title', '/out/Northwind - Responses.xlsx')
    fireEvent.click(link)
    expect(fake.openLink).toHaveBeenCalledWith('/out/Northwind - Responses.xlsx', '~/work/harbor')
    expect(screen.getByText('Reports.')).toBeInTheDocument()
    expect(screen.queryByText(/codex-file-citation/)).not.toBeInTheDocument()
  })

  it('says why a link did not open', async () => {
    const { fake } = show(thread({ thread: { items: [{ kind: 'assistant', id: 'a', text: 'See https://example.com/x', at: null }] } }))
    fake.openLink.mockRejectedValueOnce(new Error('No file at /x'))
    fireEvent.click(await screen.findByRole('link', { name: 'https://example.com/x' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('No file at /x')
  })

  it("a slow earlier link's failure does not show after a later click", async () => {
    const { fake } = show(thread({ thread: { items: [{ kind: 'assistant', id: 'a', text: 'https://a.example/x and https://b.example/y', at: null }] } }))
    let fail: (err: Error) => void = () => {}
    fake.openLink.mockImplementationOnce(() => new Promise<void>((_, reject) => (fail = reject)))
    fireEvent.click(await screen.findByRole('link', { name: 'https://a.example/x' }))
    fireEvent.click(screen.getByRole('link', { name: 'https://b.example/y' }))
    await act(async () => fail(new Error('Refused')))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it("shows a Codex thread's tool calls in the Codex app's words", async () => {
    show(
      thread({
        provider: 'codex',
        thread: {
          items: [
            {
              kind: 'tools',
              id: 't',
              calls: [
                { name: 'shell', summary: 'rg -n "release" scripts' },
                { name: 'shell', summary: 'sed -n 1,80p scripts/release.sh' },
                { name: 'apply_patch', summary: 'scripts/release.sh' },
                { name: 'shell', summary: 'pnpm test' },
              ],
            },
          ],
        },
      }),
    )
    const fold = await screen.findByRole('button', { name: 'Explored 1 file, 1 search, edited 1 file, ran 1 command' })
    fireEvent.click(fold)
    expect(within(screen.getByRole('list', { name: 'Tools' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Searchrg -n "release" scripts',
      'Readsed -n 1,80p scripts/release.sh',
      'Editedscripts/release.sh',
      'Ranpnpm test',
    ])
  })

  it('keeps transcript order through tail edits, inserts, moves and removals', async () => {
    const snapshot = (...texts: string[]) => thread({
      thread: { items: texts.map((text) => ({ kind: 'user', id: text[0]!, text, at: null })) },
    })
    const { set, emit } = show(snapshot('Alpha', 'Beta'))
    const list = await screen.findByRole('list', { name: 'Thread' })
    for (const texts of [['Alpha', 'Bravo'], ['Alpha', 'Bravo', 'Charlie'], ['Charlie', 'Alpha', 'Bravo'], ['Charlie']]) {
      set(snapshot(...texts))
      await act(async () => { emit({ kind: 'sessions' }) })
      expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(texts)
    }
  })

  it('replaces attachments even when the item ID, text and attachment counts stay the same', async () => {
    const snapshot = (name: string, base64: string) => thread({
      thread: { items: [{ kind: 'user', id: 'u', text: 'Review', at: null, files: [name], images: [`data:image/png;base64,${base64}`] }] },
    })
    const { set, emit } = show(snapshot('before.txt', 'AAAA'))
    await screen.findByText('before.txt')
    set(snapshot('after.txt', 'BBBB'))
    act(() => emit({ kind: 'sessions' }))
    expect(await screen.findByText('after.txt')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Attached image 1' })).toHaveAttribute('src', 'data:image/png;base64,BBBB')
  })

  it('says how many images a message had that the thread leaves out, and keeps an image-only message', async () => {
    show(
      thread({
        provider: 'gemini',
        thread: {
          items: [
            { kind: 'user', id: 'u0', text: '', at: null, imagesOmitted: 1 },
            { kind: 'user', id: 'u1', text: 'And these', at: null, images: ['data:image/png;base64,AAAA'], imagesOmitted: 2 },
          ],
        },
      }),
    )
    expect(await screen.findByText('Image not shown')).toBeInTheDocument()
    expect(screen.getByText('2 images not shown')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Attached image 1' })).toBeInTheDocument()
  })

  it("shows a message's attached images, and a reply held until the turn ends", async () => {
    show(
      thread({
        thread: { items: [{ kind: 'user', id: 'u', text: 'This screen', at: null, images: ['data:image/png;base64,AAAA'] }] },
        reply: { mode: 'hold', message: 'Still working in Claude: your reply sends when this turn ends' },
        held: [{ text: 'Then fix the reply box', images: [], shells: [], error: null }],
      }),
    )
    expect(await screen.findByRole('img', { name: 'Attached image 1' })).toHaveAttribute('src', 'data:image/png;base64,AAAA')
    const held = screen.getByRole('region', { name: 'Held reply' })
    expect(within(held).getByText('Then fix the reply box')).toBeInTheDocument()
    expect(within(held).getByText('Still working in Claude: your reply sends when this turn ends')).toBeInTheDocument()
    // Holding is not blocking: the box still sends.
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'And this' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('shows each held entry on its own, in order, with a failed one saying why on that entry only', async () => {
    show(
      thread({
        reply: { mode: 'hold', message: 'Still working in Claude: your reply sends when this turn ends' },
        held: [
          { text: '/compact', images: [], shells: [], error: 'Spawn failed' },
          { text: 'Then summarize', images: [], shells: [], error: null },
        ],
      }),
    )
    const held = await screen.findAllByRole('region', { name: 'Held reply' })
    expect(held.map((h) => within(h).getByText(/compact|summarize/).textContent)).toEqual(['/compact', 'Then summarize'])
    expect(within(held[0]!).getByText('Not sent: Spawn failed')).toBeInTheDocument()
    expect(within(held[1]!).queryByText(/Not sent/)).toBeNull()
    // Behind a failed one, an entry waits for it, never shown as on its way (B2).
    expect(within(held[1]!).getByText('Waits for the failed reply above')).toBeInTheDocument()
  })

  it('Send again on a failed held reply sends it, then those behind it (B2)', async () => {
    const { fake } = show(
      thread({
        reply: { mode: 'continue', message: null },
        held: [
          { text: 'First', images: [], shells: [], error: 'Spawn failed' },
          { text: 'Second', images: [], shells: [], error: null },
        ],
      }),
    )
    const held = await screen.findAllByRole('region', { name: 'Held reply' })
    expect(within(held[1]!).queryByRole('button', { name: 'Send again' })).toBeNull()
    fireEvent.click(within(held[0]!).getByRole('button', { name: 'Send again' }))
    await waitFor(() => expect(fake.sessions.retryHeld).toHaveBeenCalledWith(RUN_REF))
  })

  it("shows a dot message that was not sent, with its file, and Send again resends that delivery", async () => {
    const image = { mediaType: 'image/png' as const, path: '/data/attachments/a.png' }
    const { fake, set, emit } = show(
      thread({ provider: 'dot', run: run({ id: 'r1', provider: 'dot' }), delivery: { seq: 7, text: 'Book lunch for Friday', images: [image], canResend: true } }),
    )
    const notSent = await screen.findByRole('region', { name: 'Not sent' })
    expect(within(notSent).getByText('Book lunch for Friday')).toBeInTheDocument()
    expect(within(notSent).getByText('Orbit cannot confirm this was delivered')).toBeInTheDocument()
    expect(within(notSent).getByRole('img', { name: 'Attached image 1' })).toHaveAttribute('src', 'orbit-attachment:///data/attachments/a.png')
    fireEvent.click(within(notSent).getByRole('button', { name: 'Send again' }))
    await waitFor(() => expect(fake.runs.resolveDelivery).toHaveBeenCalledWith('r1', 'resend', 7))
    // Settled, the thread reloads without it.
    set(thread({ provider: 'dot', run: run({ id: 'r1', provider: 'dot' }) }))
    act(() => emit({ kind: 'thread', key: sessionKey(RUN_REF) }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Not sent' })).toBeNull())
  })

  it('Dismiss on a not-sent message names its delivery, and one only Dismiss can settle offers no Send again', async () => {
    const { fake } = show(thread({ delivery: { seq: 4, text: 'Shorter', images: [], canResend: false } }))
    const notSent = await screen.findByRole('region', { name: 'Not sent' })
    expect(within(notSent).queryByRole('button', { name: 'Send again' })).toBeNull()
    fireEvent.click(within(notSent).getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(fake.runs.resolveDelivery).toHaveBeenCalledWith('r1', 'dismiss', 4))
  })

  it('says why Send again failed under the not-sent message', async () => {
    const { fake } = show(thread({ delivery: { seq: 4, text: 'Shorter', images: [], canResend: true } }))
    fake.runs.resolveDelivery.mockRejectedValueOnce(new Error("Your dot isn't connected"))
    const notSent = await screen.findByRole('region', { name: 'Not sent' })
    fireEvent.click(within(notSent).getByRole('button', { name: 'Send again' }))
    expect(await within(notSent).findByRole('alert')).toHaveTextContent("Your dot isn't connected")
  })

  it("shows what waits behind a slash command in Orbit's run as waiting for the turn before it", async () => {
    show(thread({ held: [{ text: '/compact', images: [], shells: [], error: null }] }))
    const held = await screen.findByRole('region', { name: 'Held reply' })
    expect(within(held).getByText('/compact')).toBeInTheDocument()
    expect(within(held).getByText('Waits for the turn before it to end')).toBeInTheDocument()
  })

  it('shows a message queued into the running turn after the thread, marked queued, until the turn takes it', async () => {
    const items = [{ kind: 'user' as const, id: 'u', text: 'Fix the login bug', at: null }]
    const f = show(thread({ thread: { items }, queued: [{ id: 'q', text: 'Also check logout', at: null }] }))
    const queued = await screen.findByRole('region', { name: 'Queued message' })
    expect(within(queued).getByText('Also check logout')).toBeInTheDocument()
    expect(within(queued).getByText('Queued: the session reads it when its current step ends')).toBeInTheDocument()
    // Beside the thread, never one of its items.
    expect(within(screen.getByRole('list', { name: 'Thread' })).queryByText('Also check logout')).toBeNull()
    // Taken by the turn: the record now holds it as a message, and nothing is queued.
    f.set(thread({ thread: { items: [...items, { kind: 'user', id: 'u2', text: 'Also check logout', at: null }] }, queued: [] }))
    act(() => f.emit({ kind: 'thread', key: 'run:r1' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Queued message' })).toBeNull())
    expect(within(screen.getByRole('list', { name: 'Thread' })).getByText('Also check logout')).toBeInTheDocument()
  })

  it("a session's Wide toggle goes with it to where a held reply moved it", async () => {
    const from: SessionRef = { type: 'outside', id: 'o-wide' }
    const to: SessionRef = { type: 'run', id: 'fork-wide' }
    const { emit, view } = show(thread({ ref: from, held: [{ text: 'x', images: [], shells: [], error: null }] }), from)
    fireEvent.click(await screen.findByRole('button', { name: 'Wide' }))
    act(() => emit({ kind: 'thread', key: 'outside:o-wide', movedTo: to }))
    view.unmount()
    show(thread({ ref: to }), to)
    expect(await screen.findByRole('button', { name: 'Wide' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('moves to where a held reply went once it is sent', async () => {
    const { emit, onShow } = show(thread({ ref: OUTSIDE_REF, held: [{ text: 'x', images: [], shells: [], error: null }] }), OUTSIDE_REF)
    await screen.findByRole('region', { name: 'Held reply' })
    act(() => emit({ kind: 'thread', key: 'outside:o1', movedTo: { type: 'run', id: 'fork1' } }))
    expect(onShow).toHaveBeenCalledWith({ type: 'run', id: 'fork1' })
  })

  it("a failed run says why at the thread's end, after its last item and before later commands, not only as Failed in the header", async () => {
    const error = 'codex app-server did not answer on run/codex.sock within 15s'
    const items: ThreadItem[] = [
      { kind: 'assistant', id: 'a1', text: 'I rewrote the doc.', at: null },
      { kind: 'user', id: 'u2', text: 'continue', at: null },
    ]
    // A command Chad ran after the failure follows it.
    const later = { id: 's1', command: 'git status', stdout: 'clean', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false }
    show(
      thread({
        thread: { items },
        shells: [later],
        run: run({ id: 'r1', provider: 'codex', status: 'failed', error }),
      }),
    )
    const list = await screen.findByRole('list', { name: 'Thread' })
    const failure = within(list).getByText(error)
    const follows = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    expect(follows(within(list).getByText('continue'), failure)).toBe(true)
    expect(follows(failure, within(list).getByText('! git status'))).toBe(true)
  })

  it('says why a failed run failed when its record cannot be read, and nothing for a run that is not failed', async () => {
    const error = 'codex app-server exited (code 1) before it answered. Its output:\nError: control socket is already in use'
    const failed = show(thread({ thread: null, run: run({ id: 'r1', provider: 'codex', status: 'failed', error }) }))
    expect(await screen.findByText("Orbit cannot read this session's record")).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Thread' })).getByText((_, el) => el?.tagName === 'P' && el.textContent === error)).toBeInTheDocument()
    failed.view.unmount()
    show(thread({ run: run({ id: 'r1', provider: 'codex', status: 'idle', error }) }))
    expect(await screen.findByText('Done: the script now checks the tag first.')).toBeInTheDocument()
    expect(screen.queryByText(/control socket is already in use/)).toBeNull()
  })

  it('says when the record cannot be read', async () => {
    show(thread({ title: 'Unreadable', thread: null }))
    expect(await screen.findByText("Orbit cannot read this session's record")).toBeInTheDocument()
  })

  it('waits for a reply still arriving in an open thread', async () => {
    vi.stubGlobal('CSS', { escape: (key: string) => key })
    onTestFinished(() => { vi.unstubAllGlobals() })
    const f = fakeBridge(thread())
    const props = { bridge: f.bridge, sessionRef: RUN_REF, onShow: vi.fn() }
    const view = render(<ThreadView {...props} />)
    await screen.findByText('Done: the script now checks the tag first.')
    f.fake.sessions.thread.mockRejectedValueOnce(new Error('Retry this read'))
    act(() => f.emit({ kind: 'thread', key: 'run:r1' }))
    await screen.findByText('Retry this read')
    const reply = deferred<SessionThread>()
    f.fake.sessions.thread.mockReturnValueOnce(reply.promise)
    act(() => f.emit({ kind: 'thread', key: 'run:r1' }))
    await waitFor(() => expect(f.fake.sessions.thread).toHaveBeenCalledTimes(3))
    view.rerender(<ThreadView {...props} searchMessage={{ role: 'assistant', snippet: 'Just arrived' }} />)
    expect(screen.queryByText(/matching message is unavailable/)).toBeNull()
    // Another broadcast queues a fourth read. The third already has the match.
    const next = deferred<SessionThread>()
    f.fake.sessions.thread.mockReturnValueOnce(next.promise)
    act(() => f.emit({ kind: 'thread', key: 'run:r1' }))
    const arrived = thread({ thread: { items: [{ id: 'late', kind: 'assistant', text: 'Just arrived', at: null }] } })
    await act(async () => reply.resolve(arrived))
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(4)
    expect(screen.getByText('Just arrived').closest('li')).toHaveAttribute('data-search-match')
    await act(async () => next.resolve(arrived))
  })

  it('resolves a deferred search when the pending read leaves the transcript unchanged', async () => {
    const answerText = 'Done: the script now checks the tag first.'
    const original = thread()
    const f = fakeBridge(original)
    const props = { bridge: f.bridge, sessionRef: RUN_REF, onShow: vi.fn() }
    const view = render(<ThreadView {...props} />)
    const answer = await screen.findByText(answerText)
    const reading = deferred<SessionThread>()
    f.fake.sessions.thread.mockReturnValueOnce(reading.promise)
    await act(async () => f.emit({ kind: 'sessions' }))

    const searchMessage = { role: 'assistant', snippet: 'A missing reply' } as const
    const handled = vi.fn()
    view.rerender(<ThreadView {...props} searchMessage={searchMessage} onSearchMessageHandled={handled} />)
    expect(handled).not.toHaveBeenCalled()
    await act(async () => reading.resolve(structuredClone(original)))

    expect(handled).toHaveBeenCalledExactlyOnceWith(searchMessage)
    expect(screen.getByText('The matching message is unavailable in this transcript.')).toBeVisible()
    expect(screen.getByText(answerText)).toBe(answer)
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(2)
  })

  it('can land on a recorded prompt still in the queue', async () => {
    vi.stubGlobal('CSS', { escape: (key: string) => key })
    onTestFinished(() => { vi.unstubAllGlobals() })
    const f = fakeBridge(thread({ queued: [{ id: 'q', text: 'Also check logout', at: null }] }))
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()}
      searchMessage={{ role: 'user', snippet: 'check logout' }} />)
    expect(await screen.findByRole('region', { name: 'Queued message' })).toHaveAttribute('data-search-match')
  })

  it.each(['missing', 'unreadable', 'failed'])('reports when the matching message is %s', async (reason) => {
    const f = fakeBridge(thread(reason === 'unreadable' ? { thread: null } : {}))
    if (reason === 'failed') f.fake.sessions.thread.mockRejectedValueOnce(new Error('Record is unavailable'))
    const searchMessage = { role: 'user', snippet: 'A message that is no longer there' } as const
    const handled = vi.fn()
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()}
      searchMessage={searchMessage} onSearchMessageHandled={handled} />)

    expect(await screen.findByText('The matching message is unavailable in this transcript.')).toBeVisible()
    expect(handled).toHaveBeenCalledExactlyOnceWith(searchMessage)
    expect(document.querySelector('[data-search-match]')).toBeNull()
    if (reason === 'missing') expect(screen.getByText('Done: the script now checks the tag first.')).toBeVisible()
  })

  it('shows an open approval and answers it', async () => {
    const { fake } = show(thread({ pending: [approval('p1', 'rm -rf build')], status: { text: 'Waiting for you', tone: 'tertiary' } }))
    const card = await screen.findByRole('group', { name: 'Needs you' })
    fireEvent.click(within(card).getByRole('button', { name: 'Allow once' }))
    await waitFor(() => expect(fake.pending.answer).toHaveBeenCalledWith('p1', { kind: 'approval', decision: 'accept' }))
  })

  it('offers only a single-use decision on Copilot approvals', async () => {
    const request = approval('copilot-approval', 'git status')
    request.prompt = { tool_name: 'Bash', input: { command: 'git status' }, always: { scope: 'git status', generation: 'fixture' } }
    const { fake } = show(thread({
      provider: 'copilot',
      pending: [request],
      run: run({ id: RUN_REF.id, provider: 'copilot', model: 'copilot-default' }),
    }))
    const card = within(await screen.findByRole('group', { name: 'Needs you' }))
    expect(card.queryByRole('button', { name: 'Allow for session' })).not.toBeInTheDocument()
    expect(card.queryByRole('button', { name: 'Always allow' })).not.toBeInTheDocument()
    expect(card.getByRole('button', { name: 'Deny' })).toBeEnabled()
    fireEvent.click(card.getByRole('button', { name: 'Allow once' }))
    await waitFor(() => expect(fake.pending.answer).toHaveBeenCalledExactlyOnceWith(request.id, { kind: 'approval', decision: 'accept' }))
  })

  describe('where it opens', () => {
    // jsdom lays nothing out (and tests/setup.ts's scrollIntoView does nothing): the scroller is 500px tall over 3000px of
    // thread, and the approvals start `approvals` px above its end, so scrolling them to the top stops at the end when
    // they fit. `grow` is a thumbnail arriving with no read: the thread grows and the view hears only the resize.
    const resized = new Set<ResizeObserverCallback>()
    const observed: Element[] = []
    beforeEach(() => {
      resized.clear()
      observed.length = 0
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(private callback: ResizeObserverCallback) {
            resized.add(callback)
          }
          observe(el: Element) {
            observed.push(el)
          }
          unobserve() {}
          disconnect() {
            resized.delete(this.callback)
          }
        },
      )
    })
    afterEach(() => {
      vi.unstubAllGlobals()
      delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView
    })
    const layout = (view: ReturnType<typeof render>, approvals = 1000) => {
      const scroller = view.container.firstElementChild!.children[1] as HTMLElement
      const size = stubScroller(scroller, { scrollHeight: 3000, clientHeight: 500, scrollTop: 0 })
      const into = vi.fn(() => void (scroller.scrollTop = size.scrollHeight - approvals))
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: into })
      const grow = (by: number) => {
        size.scrollHeight += by
        act(() => resized.forEach((fire) => fire([], {} as ResizeObserver)))
      }
      // A scroll the view did not make (a wheel, keys, find in page): it lands where the view did not put it.
      const scrollTo = (top: number) => {
        size.scrollTop = top
        fireEvent.scroll(scroller)
      }
      return { scroller, size, into, grow, scrollTo }
    }
    const addItem = (t: SessionThread, text: string, set: (t: SessionThread) => void, emit: (e: ChangeEvent) => void) => {
      set({ ...t, thread: { items: [...t.thread!.items, { kind: 'assistant', id: text, text, at: null }] } })
      act(() => emit({ kind: 'thread', key: 'run:r1' }))
      return screen.findByText(text)
    }

    it('reveals the newest exact hit of the requested role and leaves later reading and focus alone', async () => {
      vi.stubGlobal('CSS', { escape: (key: string) => key })
      const items: ThreadItem[] = Array.from({ length: 500 }, (_, i) => ({
        id: `search-${i}`, kind: 'assistant', text: `Message ${i}`, at: null,
      }))
      const snippet = '**Matching text**\n\nNext line'
      const match = (index: number, kind: 'user' | 'assistant', text: string) => {
        items[index] = { id: `search-${index}`, kind, text, at: null }
      }
      match(90, 'assistant', `Earlier hit ${snippet}`)
      match(180, 'assistant', `Newest hit ${snippet}. Repeated ${snippet}`)
      match(380, 'assistant', `Only a partial hit ${snippet}`)
      match(470, 'user', `Other role ${snippet}`)
      const t = thread({ thread: { items } })
      const f = fakeBridge(t)
      const visit: Visit = { key: 'session:run:r1' }
      const props = { bridge: f.bridge, sessionRef: RUN_REF, visit, onShow: vi.fn() }
      const view = render(<ThreadView {...props} />)
      const { scroller, size, into, scrollTo, grow } = layout(view)
      const tail = await screen.findByText('Message 499')
      expect(screen.queryByText(/Newest hit/)).toBeNull()

      const searchMessage = { role: 'assistant' as const, snippet, remaining: ['newest'] }
      view.rerender(<ThreadView {...props} searchMessage={searchMessage} />)
      const highlighted = screen.getByText(/Newest hit/).closest('li')
      expect(highlighted).toHaveAttribute('data-search-match')
      expect(into.mock.contexts).toEqual([highlighted])
      expect(into).toHaveBeenCalledWith({ block: 'start', container: 'nearest' })
      expect(screen.queryByText(/Earlier hit/)).toBeNull()
      expect(screen.getByText('Message 499')).toBe(tail)
      expect(scroller).toHaveFocus()
      expect(visit).toMatchObject({ scroll: 2000, threadStart: { id: 'search-100', index: 100 } })

      const composer = screen.getByRole('combobox', { name: 'Message' })
      composer.focus()
      scrollTo(900)
      await addItem(t, 'New live output', f.set, f.emit)
      grow(80)
      expect(into).toHaveBeenCalledTimes(1)
      expect(size.scrollTop).toBe(900)
      expect(composer).toHaveFocus()
      expect(f.fake.sessions.thread).toHaveBeenCalledTimes(2)

      // The browser must see the old highlight cleared at scroll time to replay the same match.
      into.mockImplementationOnce(() => {
        expect(highlighted).not.toHaveAttribute('data-search-match')
        return undefined
      })
      view.rerender(<ThreadView {...props} searchMessage={{ ...searchMessage }} />)
      expect(into.mock.contexts).toEqual([highlighted, highlighted])
      expect(highlighted).toHaveAttribute('data-search-match')
      expect(scroller).toHaveFocus()
    })

    it('leaves bottom following to resize when a streaming snapshot needs no new placement', async () => {
      const t = thread()
      const { view, set, emit } = show(t)
      const { scroller, size, grow } = layout(view)
      await screen.findByRole('heading', { name: t.title })
      const height = vi.spyOn(scroller, 'scrollHeight', 'get')
      await addItem(t, 'Next step', set, emit)
      expect(height).not.toHaveBeenCalled()
      grow(60)
      expect(size.scrollTop).toBe(2560)
      height.mockRestore()
    })

    const replies = (length: number) =>
      Array.from({ length }, (_, i) => ({ id: 'id' + i, kind: 'assistant' as const, text: 'Reply ' + i, at: null }))

    function watchHistory() {
      let latest: IntersectionObserverCallback
      const disconnect = vi.fn()
      vi.stubGlobal('IntersectionObserver', class {
        constructor(callback: IntersectionObserverCallback) { latest = callback }
        observe() {}
        disconnect = disconnect
      })
      const intersect = (isIntersecting = true) => act(() => {
        latest([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver)
      })
      const enter = () => {
        intersect(false)
        intersect()
      }
      return { intersect, enter, disconnect }
    }

    it.each([true, false])('keeps earlier images reachable after the opener disappears (duplicate remaining: %s)', async (duplicate) => {
      const items = replies(500)
      items[0]!.text = '![first](out/first.png)'
      if (duplicate) items[498]!.text = '![last](out/last.png)'
      items[499]!.text = '![last](out/last.png)'
      const f = fakeBridge(thread({ thread: { items } }))
      render(<ImageViewer><ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} /></ImageViewer>)
      const thumb = (await screen.findAllByAltText('last.png')).at(-1)!
      expect(screen.queryByAltText('first.png')).toBeNull()
      fireEvent.click(thumb)
      f.set(thread({ thread: { items: items.slice(0, -1) } }))
      act(() => f.emit({ kind: 'thread', key: 'run:r1' }))
      await waitFor(() => expect(thumb).not.toBeInTheDocument())
      expect(screen.queryByAltText('first.png')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Show earlier images' }))
      expect(await screen.findByText('2 of 2')).toBeInTheDocument()
    })

    it('keeps the beginning of a shorter replacement mounted when it grows again', async () => {
      const items = replies(500)
      const { set, emit } = show(thread({ thread: { items } }))
      await screen.findByText('Reply 499')
      const shorter = thread({ thread: { items: items.slice(0, 70) } })
      set(shorter)
      act(() => emit({ kind: 'thread', key: 'run:r1' }))
      const first = await screen.findByText('Reply 0')
      await addItem(thread({ thread: { items: items.slice(0, 100) } }), 'More', set, emit)
      expect(screen.getByText('Reply 0')).toBe(first)
    })

    it('preserves a focused first row through removals and notice insertions above it', async () => {
      const { intersect } = watchHistory()
      const items: ThreadItem[] = replies(500)
      items[420] = { kind: 'tools', id: 'tools', calls: [{ name: 'Read', summary: 'notes.md' }] }
      const { view, set, emit } = show(thread({ thread: { items } }))
      layout(view)
      await screen.findByText('Reply 499')
      const fold = view.container.querySelector<HTMLButtonElement>('ol[aria-label="Thread"] button[aria-expanded]')!
      fireEvent.click(fold)
      fold.focus()
      set(thread({ thread: { items: [...items.slice(1), { kind: 'assistant', id: 'tail', text: 'New tail', at: null }] } }))
      act(() => emit({ kind: 'thread', key: 'run:r1' }))
      await screen.findByText('New tail')
      expect(fold).toHaveFocus()
      intersect()
      fireEvent.click(screen.getByRole('button', { name: 'Show all messages' }))
      fold.focus()
      set(thread({ thread: { items: [{ kind: 'notice', id: 'slow', text: 'Changing speed', at: '2026-12-17T00:00:00Z' }, ...items] } }))
      act(() => emit({ kind: 'thread', key: 'run:r1' }))
      await screen.findByText('Changing speed')
      expect(fold).toHaveFocus()
      expect(fold).toHaveAttribute('aria-expanded', 'true')
    })

    it('keeps a focused tool open when a large block arrives inside its page', async () => {
      const items: ThreadItem[] = replies(80)
      items[0] = { kind: 'tools', id: 'tools', calls: [{ name: 'Read', summary: 'notes.md' }] }
      const { view, set, emit } = show(thread({ thread: { items } }))
      await screen.findByText('Reply 79')
      const fold = view.container.querySelector<HTMLButtonElement>('ol[aria-label="Thread"] button[aria-expanded]')!
      fireEvent.click(fold)
      fold.focus()
      const inserted = replies(81).map((item) => ({ ...item, id: 'new-' + item.id, text: 'Added ' + item.id }))
      set(thread({ thread: { items: [items[0]!, ...inserted, ...items.slice(1)] } }))
      act(() => emit({ kind: 'thread', key: 'run:r1' }))
      await screen.findByText('Added id80')
      expect(fold).toHaveFocus()
      expect(fold).toHaveAttribute('aria-expanded', 'true')
    })

    it('restores the saved start when only a few messages remain after it', async () => {
      const f = fakeBridge(thread({ thread: { items: replies(500) } }))
      const visit: Visit = { key: 'session:run:r1', scroll: 500, threadStart: { id: 'id460', index: 460 } }
      const view = render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} visit={visit} onShow={vi.fn()} />)
      const { size } = layout(view)
      await screen.findByText('Reply 460')
      expect(screen.queryByText('Reply 459')).toBeNull()
      expect(size.scrollTop).toBe(500)
    })

    it('restores near the saved row when that row has been removed while away', async () => {
      const items = replies(500).filter((item) => item.id !== 'id420')
      const f = fakeBridge(thread({ thread: { items } }))
      const visit: Visit = { key: 'session:run:r1', scroll: 500, threadStart: { id: 'id420', index: 420 } }
      const view = render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} visit={visit} onShow={vi.fn()} />)
      const { size } = layout(view)
      await screen.findByText('Reply 421')
      expect(screen.queryByText('Reply 419')).toBeNull()
      expect(size.scrollTop).toBe(500)
    })

    it('keeps history bounded while typing and streaming, and catches up on request without disturbing the draft', async () => {
      const { intersect, enter } = watchHistory()
      const { view, set, emit } = show(thread({ thread: { items: replies(1100) } }))
      layout(view)
      await screen.findByText('Reply 1099')
      const box = screen.getByRole('combobox', { name: 'Message' }) as HTMLTextAreaElement
      box.focus()
      for (let i = 0; i < 8; i++) {
        fireEvent.input(box, { target: { value: 'draft ' + i } })
        box.setSelectionRange(2, 2)
        if (i === 3) {
          set(thread({ thread: { items: replies(1101) } }))
          act(() => emit({ kind: 'thread', key: 'run:r1' }))
          await screen.findByText('Reply 1100')
        }
        intersect(i === 7)
        if (!i) expect(screen.queryByText('Reply 1019')).toBeNull()
      }
      expect(screen.getByText('Reply 940')).toBeInTheDocument()
      expect(screen.queryByText('Reply 939')).toBeNull()
      for (let i = 0; i < 6; i++) enter()
      expect(screen.getByText('Reply 460')).toBeInTheDocument()
      expect(box).toHaveFocus()
      expect(box).toHaveValue('draft 7')
      expect(box.selectionStart).toBe(2)
    })

    it('opens long history at the tail, keeps streamed items mounted and cancels pending batches on navigation', async () => {
      const { intersect, enter, disconnect } = watchHistory()
      const items = replies(1100)
      const t = thread({ thread: { items } })
      const f = fakeBridge(t)
      const visit: Visit = { key: 'session:run:r1' }
      const open = () => render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} visit={visit} onShow={vi.fn()} />)
      const view = open()
      const { scrollTo } = layout(view)
      const tail = await screen.findByText('Reply 1099')
      expect(screen.queryByText('Reply 0')).toBeNull()
      scrollTo(1200)
      const start = visit.threadStart!
      expect(start).toEqual({ id: 'id1020', index: 1020 })
      await addItem(t, 'Streaming now', f.set, f.emit)
      expect(screen.getByText('Reply 1020')).toBeInTheDocument()
      for (let i = 0; i < 6; i++) enter()
      expect(visit.threadStart).toBe(start) // No scroll event for the new layout yet.
      expect(screen.getByText('Reply 1099')).toBe(tail)
      scrollTo(1000)
      const partial = visit.threadStart
      expect(partial).toEqual({ id: 'id540', index: 540 })
      for (let i = 0; i < 6; i++) enter()
      expect(screen.getByText('Reply 100')).toBeInTheDocument()
      disconnect.mockClear()
      view.unmount()
      expect(disconnect).toHaveBeenCalled()
      intersect()
      expect(visit.threadStart).toBe(partial)

      const back = open()
      const { size, scrollTo: scrollBack } = layout(back)
      await screen.findByText('Streaming now')
      expect(visit.threadStart).toBe(partial)
      expect(size.scrollTop).toBe(1000)
      expect(screen.queryByText('Reply 0')).toBeNull()
      for (let i = 0; i < 7; i++) enter()
      scrollBack(1000)
      expect(visit.threadStart).toBeUndefined()
      expect(screen.getByText('Reply 0')).toBeInTheDocument()
      expect(screen.getByText('Streaming now')).toBeInTheDocument()
      back.unmount()

      // A saved position in the fully loaded view restores against every row on the very first frame.
      const restored = open()
      const restoredLayout = layout(restored)
      await screen.findByText('Reply 0')
      expect(restoredLayout.size.scrollTop).toBe(1000)
    })

    it('bounds a 12,000-row thread and reveals a left-off marker without changing a mounted selection', async () => {
      const { intersect } = watchHistory()
      const items = replies(12_000)
      saveLeftOff('run:r1', { item: 'id11917', size: items[11917]!.text.length })
      const { view } = show(thread({ thread: { items } }))
      layout(view)
      const tail = await screen.findByText('Reply 11999')
      const transcript = screen.getByRole('list', { name: 'Thread' })
      expect(transcript.querySelectorAll('[role="listitem"]')).toHaveLength(80)
      expect(screen.queryByRole('listitem', { name: 'Where you left off' })).toBeNull()
      const selection = window.getSelection()!
      selection.removeAllRanges()
      const range = document.createRange()
      range.selectNodeContents(tail)
      selection.addRange(range)
      try {
        expect(selection.toString()).toBe('Reply 11999')
        intersect(false)
        expect(transcript.querySelectorAll('[role="listitem"]')).toHaveLength(80)
        intersect()
        expect(transcript.querySelectorAll('[role="listitem"]')).toHaveLength(161)
        expect(screen.getByRole('listitem', { name: 'Where you left off' })).toBeInTheDocument()
        expect(screen.getByText('Reply 11999')).toBe(tail)
        expect(selection.toString()).toBe('Reply 11999')
      } finally {
        selection.removeAllRanges()
      }
    })

    it('restores an expanded page at the very top without another scroll event', async () => {
      const { intersect } = watchHistory()
      const f = fakeBridge(thread({ thread: { items: replies(500) } }))
      const visit: Visit = { key: 'session:run:r1' }
      const open = () => render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} visit={visit} onShow={vi.fn()} />)
      const view = open()
      const { scrollTo } = layout(view)
      const earlier = await screen.findByRole('button', { name: 'Load earlier messages' })
      earlier.focus()
      scrollTo(0)
      intersect()
      fireEvent.click(earlier)
      expect(visit.threadStart).toEqual({ id: 'id340', index: 340 })
      view.unmount()

      const { size } = layout(open())
      await screen.findByText('Reply 340')
      intersect()
      expect(screen.queryByText('Reply 339')).toBeNull()
      expect(size.scrollTop).toBe(0)
    })

    it('leaves a covered thread laid out in its original style until Settings closes', async () => {
      const { bridge } = fakeBridge(thread())
      const tree = (covered: boolean) => (
        <Covered.Provider value={covered}>
          <ThreadView bridge={bridge} sessionRef={RUN_REF} onShow={vi.fn()} />
        </Covered.Provider>
      )
      const view = render(tree(false))
      const transcript = await screen.findByRole('region', { name: 'Session transcript' })
      const changes = new MutationObserver(() => {})
      changes.observe(transcript, { attributes: true, attributeFilter: ['data-transcript', 'data-timestamps'] })
      try {
        view.rerender(tree(true))
        act(() => applyAppearance({ conversation: 'shell' }))
        act(() => applyAppearance({ conversation: 'trace', timestamps: 'off' }))
        expect(changes.takeRecords()).toHaveLength(0)
        expect(transcript.dataset.transcript).toBe('chat')
        expect(transcript.dataset.timestamps).toBe('on')
        view.rerender(tree(false))
        expect(changes.takeRecords()).toHaveLength(2)
        expect(transcript.dataset.timestamps).toBe('off')
        expect(transcript.dataset.transcript).toBe('trace')
      } finally {
        changes.disconnect()
        act(() => applyAppearance({}))
      }
    })

    it('anchors to the next visible turn when the left-off marker is at the top of a page', () => {
      const { container } = render(
        <ol data-transcript-list="">
          <li data-thread-page=""><ol><li>Where you left off</li><li data-thread-message="after">Next</li></ol></li>
        </ol>,
      )
      stubScroller(container, { scrollTop: 500, scrollHeight: 1000, clientHeight: 200 })
      const page = container.querySelector<HTMLElement>('[data-thread-page]')!
      page.getBoundingClientRect = () => new DOMRect(0, -5, 300, 100)
      screen.getByText('Where you left off').getBoundingClientRect = () => new DOMRect(0, -5, 300, 20)
      screen.getByText('Next').getBoundingClientRect = () => new DOMRect(0, 30, 300, 65)
      expect(readingPosition(container)).toEqual({ id: 'after', offset: 30 })
    })

    it('tracks the request being read when a style change moves the approval list', async () => {
      vi.stubGlobal('CSS', { escape: (key: string) => key })
      const pending = [approval('p1', 'git status'), approval('p2', 'git diff')]
      const { bridge } = fakeBridge(thread({ pending }))
      const view = render(<ThreadView bridge={bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
      const { size, scrollTo, scroller } = layout(view)
      await screen.findByText('git diff')
      const requests = screen.getAllByRole('group', { name: 'Needs you' })
      expect(requests).toHaveLength(2)
      requests.forEach((request, i) => {
        request.getBoundingClientRect = () => {
          const start = scroller.dataset.transcript === 'trace' ? 1500 : 1200
          return new DOMRect(0, start + i * 300 - size.scrollTop, 400, 280)
        }
      })
      try {
        scrollTo(1510)
        act(() => applyAppearance({ conversation: 'trace' }))
        expect(size.scrollTop).toBe(1810)
      } finally {
        act(() => applyAppearance({}))
      }
    })

    it('keeps the visible turn across style and timestamp changes and a different width on return', async () => {
      vi.stubGlobal('CSS', { escape: (key: string) => key })
      const visit: Visit = { key: 'session:run:r1' }
      const { bridge, fake } = fakeBridge(thread({ thread: { items: replies(60) } }))
      const open = () => render(<StrictMode><ThreadView bridge={bridge} sessionRef={RUN_REF} visit={visit} onShow={vi.fn()} /></StrictMode>)
      let clockLine = 0
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const row = this.dataset.threadMessage
        const el = this.closest<HTMLElement>('[data-transcript]')
        if (!row || !el) return new DOMRect()
        const text = el.dataset.transcript === 'shell' ? 30 : el.dataset.transcript === 'trace' ? 40 : 50
        const above = el.dataset.timestamps === 'on' && !el.hasAttribute('data-time-margin')
        const height = text + (above ? clockLine : 0)
        return new DOMRect(0, Number(row.slice(2)) * height - el.scrollTop, 500, height)
      })
      try {
        act(() => applyAppearance({}))
        const view = open()
        const first = layout(view)
        await screen.findByText('Reply 59')
        const reads = fake.sessions.thread.mock.calls.length
        first.scrollTo(1007)
        act(() => applyAppearance({ conversation: 'shell' }))
        expect(first.size.scrollTop).toBe(607)
        expect(fake.sessions.thread).toHaveBeenCalledTimes(reads)
        first.scrollTo(607)
        view.unmount()
        expect(visit.readingPosition).toEqual({ id: 'id20', offset: -7 })
        act(() => applyAppearance({ conversation: 'trace' }))
        const returned = open()
        const second = layout(returned)
        await screen.findByText('Reply 59')
        expect(second.size.scrollTop).toBe(807)
        second.scrollTo(807)
        returned.unmount()
        // The same style in a narrow pane now has a separate line for each timestamp.
        clockLine = 24
        const narrow = layout(open())
        await screen.findByText('Reply 59')
        expect(narrow.size.scrollTop).toBe(1287)
        narrow.scrollTo(1287)
        const beforeToggle = fake.sessions.thread.mock.calls.length
        const content = narrow.scroller.firstElementChild as HTMLElement
        const margin = vi.spyOn(content, 'offsetLeft', 'get').mockReturnValue(120)
        const resize = (target: Element) => act(() => {
          resized.forEach(fire => fire([{ target } as ResizeObserverEntry], {} as ResizeObserver))
        })
        resize(content)
        expect(margin).not.toHaveBeenCalled()
        resize(narrow.scroller)
        expect(margin).toHaveBeenCalledTimes(1)
        expect(narrow.size.scrollTop).toBe(807)
        margin.mockReturnValue(0)
        resize(narrow.scroller)
        expect(narrow.size.scrollTop).toBe(1287)
        act(() => applyAppearance({ conversation: 'trace', timestamps: 'off' }))
        expect(narrow.size.scrollTop).toBe(807)
        expect(fake.sessions.thread).toHaveBeenCalledTimes(beforeToggle)
      } finally {
        rect.mockRestore()
        act(() => applyAppearance({}))
      }
    })

    it('holds the first approval through Back and resize until the reader moves', async () => {
      const f = fakeBridge(thread({ thread: { items: replies(500) }, pending: [approval('p1', 'git push')] }))
      const visit: Visit = { key: 'session:run:r1' }
      const open = () => render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} visit={visit} onShow={vi.fn()} />)
      const view = open()
      const first = layout(view)
      await screen.findByText('git push')
      expect(screen.getByText('Reply 420')).toBeInTheDocument()
      expect(screen.queryByText('Reply 419')).toBeNull()
      first.scrollTo(first.size.scrollTop)
      expect(visit.scroll).toBeUndefined()
      view.unmount()

      const { size, grow, scrollTo } = layout(open())
      await screen.findByText('git push')
      grow(60)
      expect(size.scrollTop).toBe(2060)
      scrollTo(1000)
      expect(visit.scroll).toBe(1000)
      grow(60)
      expect(size.scrollTop).toBe(1000)
    })

    it('provides keyboard-accessible controls to load pages and reveal the beginning', async () => {
      const { intersect } = watchHistory()
      const { view } = show(thread({ thread: { items: replies(500) } }))
      layout(view)
      const earlier = await screen.findByRole('button', { name: 'Load earlier messages' })
      earlier.focus()
      intersect()
      expect(screen.queryByText('Reply 419')).toBeNull()
      fireEvent.click(earlier)
      expect(earlier).toHaveFocus()
      expect(screen.getByText('Reply 340')).toBeInTheDocument()
      expect(screen.queryByText('Reply 339')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Show all messages' }))
      expect(screen.getByRole('region', { name: 'Session transcript' })).toHaveFocus()
      expect(screen.getByText('Reply 0')).toBeInTheDocument()
    })

    it('loads once when the controls stay visible at the exact top and lets the reader load again', async () => {
      const { intersect, enter, disconnect } = watchHistory()
      const { view } = show(thread({ thread: { items: replies(12_000) } }))
      const { size, grow, scrollTo } = layout(view)
      await screen.findByText('Reply 11999')
      scrollTo(0)
      intersect()
      expect(screen.getByText('Reply 11840')).toBeInTheDocument()
      for (let i = 0; i < 10; i++) {
        grow(10)
        intersect()
      }
      expect(size.scrollTop).toBe(0)
      expect(disconnect).not.toHaveBeenCalled()
      expect(screen.queryByText('Reply 11839')).toBeNull()
      enter()
      expect(screen.getByText('Reply 11760')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Load earlier messages' }))
      expect(screen.getByText('Reply 11680')).toBeInTheDocument()
    })

    it('leaves the scroll offset alone when Chromium can anchor the old rows', async () => {
      const { intersect } = watchHistory()
      const { view } = show(thread({ thread: { items: replies(500) } }))
      const { size, grow, scrollTo } = layout(view)
      await screen.findByText('Reply 499')
      scrollTo(120)
      intersect()
      grow(1500)
      expect(screen.getByText('Reply 340')).toBeInTheDocument()
      expect(size.scrollTop).toBe(120)
    })

    it('fills an underfilled viewport a page at a time and stops once it can scroll', async () => {
      const { view } = show(thread({ thread: { items: replies(500) } }))
      const { size, grow } = layout(view)
      size.clientHeight = 3500
      await screen.findByText('Reply 499')
      grow(0)
      expect(screen.getByText('Reply 340')).toBeInTheDocument()
      expect(screen.queryByText('Reply 339')).toBeNull()
      grow(250)
      expect(screen.getByText('Reply 260')).toBeInTheDocument()
      grow(500)
      expect(screen.queryByText('Reply 259')).toBeNull()
      expect(size.scrollTop).toBe(250)
    })

    const selectStart = (target: Element) => fireEvent(target, new Event('selectstart', { bubbles: true, cancelable: true }))

    it('reveals history before Chromium selects all from the keyboard or native menu, leaving drags alone', async () => {
      show(thread({ thread: { items: replies(500) } }))
      const tail = await screen.findByText('Reply 499')
      const transcript = screen.getByRole('region', { name: 'Session transcript' })
      transcript.focus()
      expect(selectStart(tail)).toBe(true)
      expect(screen.queryByText('Reply 0')).toBeNull()
      const nextListener = vi.fn(() => screen.queryByText('Reply 0'))
      window.addEventListener('selectstart', nextListener, { once: true })
      try {
        expect(selectStart(document.body)).toBe(true)
        expect(nextListener).toHaveReturnedWith(screen.getByText('Reply 0'))
        expect(transcript).toHaveFocus()
      } finally {
        window.removeEventListener('selectstart', nextListener)
      }
    })

    it('leaves global search and Select All in editors, dialogs and terminals alone', async () => {
      const { view } = show(thread({ thread: { items: replies(500) } }))
      await screen.findByText('Reply 499')
      const transcript = screen.getByRole('region', { name: 'Session transcript' })
      const box = screen.getByRole('combobox', { name: 'Message' }) as HTMLTextAreaElement
      box.focus()
      fireEvent.input(box, { target: { value: 'Existing draft' } })
      box.setSelectionRange(1, 6)
      expect(fireEvent.keyDown(box, { key: 'a', metaKey: true })).toBe(true)
      expect(selectStart(box)).toBe(true)
      expect(fireEvent.keyDown(box, { key: 'f', metaKey: true })).toBe(true)
      expect(box.selectionStart).toBe(1)
      expect(box.selectionEnd).toBe(6)
      expect(screen.queryByText('Reply 0')).toBeNull()
      transcript.focus()
      expect(fireEvent.keyDown(transcript, { key: 'k', metaKey: true })).toBe(true)
      expect(screen.queryByText('Reply 0')).toBeNull()

      const editor = document.createElement('input')
      transcript.append(editor)
      const terminal = document.createElement('div')
      terminal.className = 'xterm'
      terminal.tabIndex = 0
      transcript.append(terminal)
      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      try {
        for (const target of [editor, terminal]) {
          target.focus()
          expect(fireEvent.keyDown(target, { key: 'a', ctrlKey: true })).toBe(true)
          expect(selectStart(document.body)).toBe(true)
          expect(screen.queryByText('Reply 0')).toBeNull()
        }
        view.container.append(dialog)
        transcript.focus()
        expect(selectStart(document.body)).toBe(true)
        expect(fireEvent.keyDown(transcript, { key: 'a', metaKey: true })).toBe(true)
        expect(fireEvent.keyDown(transcript, { key: 'f', metaKey: true })).toBe(true)
        expect(screen.queryByText('Reply 0')).toBeNull()
      } finally {
        editor.remove()
        terminal.remove()
        dialog.remove()
      }
    })

    it('reuses the committed boundary index for tail updates and finds a shifted boundary once', () => {
      const items = replies(12_000)
      const scrollRef = { current: null }
      const { result, rerender } = renderHook(({ rows }) => useThreadHistory(rows, undefined, scrollRef),
        { initialProps: { rows: items } })
      expect(result.current.from).toBe(11_920)
      const append = (rows: typeof items, id: string) => [...rows, { ...items[0]!, id }]
      const updated = append(items, 'live')
      const updatedLookup = vi.spyOn(updated, 'findIndex')
      rerender({ rows: updated })
      expect(result.current.from).toBe(11_920)
      expect(updatedLookup).not.toHaveBeenCalled()
      const shifted = [{ ...items[0]!, id: 'inserted' }, ...updated]
      rerender({ rows: shifted })
      expect(result.current.from).toBe(11_921)
      const later = append(shifted, 'later')
      const laterLookup = vi.spyOn(later, 'findIndex')
      rerender({ rows: later })
      expect(result.current.from).toBe(11_921)
      expect(laterLookup).not.toHaveBeenCalled()
    })

    it('with approvals waiting, opens on the first one, not the end, and keeps it there until Chad scrolls', async () => {
      const t = thread({ pending: [approval('p1', 'rm -rf build'), approval('p2', 'git push')] })
      const { view, emit, set } = show(t)
      const { scroller, size, into, grow, scrollTo } = layout(view)
      await screen.findByText('rm -rf build')
      // It hears the thread's content grow and the view itself resize.
      expect(observed).toContain(scroller)
      expect(observed).toContain(screen.getByRole('list', { name: 'Thread' }).parentElement)
      expect(into.mock.contexts[0]).toBe(screen.getByRole('region', { name: 'Approvals' }))
      expect(into).toHaveBeenCalledWith({ block: 'start', container: 'nearest' })
      expect(size.scrollTop).toBe(2000)
      // A re-read that adds to the thread above the approvals keeps the first one at the top rather than following the end.
      size.scrollHeight = 3200
      await addItem(t, 'Waiting on two approvals.', set, emit)
      expect(size.scrollTop).toBe(2200)
      // So does a screenshot above it arriving after the view opened; the scroll that placing it makes releases nothing.
      grow(120)
      expect(size.scrollTop).toBe(2320)
      fireEvent.scroll(scroller)
      grow(120)
      expect(size.scrollTop).toBe(2440)
      // Once Chad scrolls, the view is his: what arrives later leaves it where he put it.
      scrollTo(1000)
      grow(120)
      expect(size.scrollTop).toBe(1000)
    })

    it('a reply from the composer leaves the approvals for the end', async () => {
      const t = thread({ pending: [approval('p1', 'rm -rf build')] })
      const { view, fake } = show(t)
      const { size, grow } = layout(view)
      await screen.findByText('rm -rf build')
      expect(size.scrollTop).toBe(2000)
      const box = screen.getByRole('combobox', { name: 'Message' })
      fireEvent.change(box, { target: { value: 'Hold on, use the other folder' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalled())
      await waitFor(() => {
        grow(100)
        expect(size.scrollTop).toBe(size.scrollHeight - 500)
      })
    })

    it.each(['bottom', 'history'])('follows a local reply sent from %s through composer resize and delayed output', async (from) => {
      const t = thread()
      const { view, fake, set, emit } = show(t)
      const { scroller, size, grow, scrollTo } = layout(view)
      const sent = deferred<SessionRef>()
      fake.sessions.reply.mockReturnValueOnce(sent.promise)
      const box = await screen.findByRole('combobox', { name: 'Message' })
      if (from === 'history') scrollTo(1000)
      const replyText = 'Review the changes.\nInclude a summary.'
      fireEvent.change(box, { target: { value: replyText } })
      size.clientHeight = 420
      grow(0)
      expect(size.scrollTop).toBe(from === 'history' ? 1000 : 2580)
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(fake.sessions.reply).toHaveBeenCalledExactlyOnceWith(RUN_REF, replyText, [])
      expect(size.scrollTop).toBe(from === 'history' ? 1000 : 2580)

      await act(async () => sent.resolve(RUN_REF))
      expect(box).toHaveValue('')
      expect(size.scrollTop).toBe(2580)
      size.clientHeight = 500
      size.scrollTop = 2500 // Chromium clamps the previous end when the composer clears.

      const withReply: SessionThread = { ...t, thread: { items: [
        ...t.thread!.items, { kind: 'user', id: 'sent', text: replyText, at: null },
      ] } }
      set(withReply)
      act(() => emit({ kind: 'thread', key: 'run:r1' }))
      await screen.findByText(/Include a summary\./)
      size.scrollHeight += 180
      fireEvent.scroll(scroller)
      grow(0)
      expect(size.scrollTop).toBe(2680)
      await addItem(withReply, 'Reviewing the changes', set, emit)
      size.scrollHeight += 140
      // The event from the last placement can arrive after new output has changed the scroll range.
      fireEvent.scroll(scroller)
      grow(0)
      expect(size.scrollTop).toBe(2820)

      scrollTo(900)
      grow(160)
      expect(size.scrollTop).toBe(900)
    })

    it('reveals a reply that rendered before the send was acknowledged', async () => {
      const t = thread()
      const { view, fake, set, emit } = show(t)
      const { scroller, size, grow, scrollTo } = layout(view)
      const sent = deferred<SessionRef>()
      fake.sessions.reply.mockReturnValueOnce(sent.promise)
      const box = await screen.findByRole('combobox', { name: 'Message' })
      scrollTo(1000)
      expect(scroller).not.toHaveAttribute('data-follow-end')
      fireEvent.change(box, { target: { value: 'Check the build.' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(scroller).toHaveAttribute('data-follow-end')
      grow(90) // A thumbnail above the viewport finishes loading while the send is pending.
      set({ ...t, thread: { items: [
        ...t.thread!.items, { kind: 'user', id: 'sent', text: 'Check the build.', at: null },
      ] } })
      act(() => emit({ kind: 'thread', key: 'run:r1' }))
      await screen.findByText('Check the build.')
      grow(180)
      expect(size.scrollTop).toBe(1000)
      await act(async () => sent.resolve(RUN_REF))
      expect(size.scrollTop).toBe(2770)
    })

    it.each(['history', 'approval', 'moved from approval'])('keeps the reader at %s when a reply is refused', async (from) => {
      const t = thread(from === 'history' ? {} : { pending: [approval('p1', 'pwd')] })
      const { view, fake } = show(t)
      const { scroller, size, grow, scrollTo } = layout(view)
      const sent = deferred<SessionRef>()
      fake.sessions.reply.mockReturnValueOnce(sent.promise)
      const box = await screen.findByRole('combobox', { name: 'Message' })
      if (from === 'history') scrollTo(1000)
      const before = from === 'history' ? 1000 : 2000
      fireEvent.change(box, { target: { value: 'Check the build.' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(size.scrollTop).toBe(before)
      if (from === 'moved from approval') scrollTo(900)
      await act(async () => sent.reject(new Error('Reply refused')))
      expect(await screen.findByText('Reply refused')).toBeInTheDocument()
      expect(scroller).not.toHaveAttribute('data-follow-end')
      expect(box).toHaveValue('Check the build.')
      grow(180)
      expect(size.scrollTop).toBe(from === 'approval' ? 2180 : from === 'history' ? 1000 : 900)
    })

    it.each([true, false])('keeps a scroll up before reply acknowledgement (scroll event delivered: %s)', async (delivered) => {
      const t = thread()
      const { view, fake, set, emit } = show(t)
      const { size, grow, scrollTo } = layout(view)
      const sent = deferred<SessionRef>()
      fake.sessions.reply.mockReturnValueOnce(sent.promise)
      const box = await screen.findByRole('combobox', { name: 'Message' })
      fireEvent.change(box, { target: { value: 'Keep going.' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      expect(fake.sessions.reply).toHaveBeenCalledOnce()
      if (delivered) scrollTo(900)
      else size.scrollTop = 900
      await act(async () => sent.resolve(RUN_REF))
      expect(box).toHaveValue('')
      await addItem(t, 'The next response', set, emit)
      grow(180)
      expect(size.scrollTop).toBe(900)
    })

    it('follows a shorter transcript when carried shells disappear before the reply renders', async () => {
      const shell = { id: 's1', command: 'pwd', stdout: '/work/project', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false }
      const t = thread({ shells: [shell] })
      const { view, set, emit } = show(t)
      const { scroller, size, grow } = layout(view)
      await screen.findByText('! pwd')
      expect(size.scrollTop).toBe(2500)
      size.scrollHeight = 2760
      size.scrollTop = 2260 // Layout clamps the offset before delivering scroll or resize.
      act(() => emit({ kind: 'shells', key: 'run:r1', shells: [] }))
      expect(screen.queryByText('! pwd')).toBeNull()
      await addItem({ ...t, shells: [] }, 'The next response', set, emit)
      size.scrollHeight += 400
      fireEvent.scroll(scroller)
      grow(0)
      expect(size.scrollTop).toBe(2660)

      size.scrollHeight -= 180
      size.scrollTop = 2480
      fireEvent.scroll(scroller)
      grow(0)
      expect(size.scrollTop).toBe(2480)
      grow(120)
      expect(size.scrollTop).toBe(2600)
    })

    it('once the approvals it opened on are answered, a later one does not take the view', async () => {
      const t = thread({ pending: [approval('p1', 'rm -rf build')] })
      const { view, emit, set } = show(t)
      const { size, into } = layout(view)
      await screen.findByText('rm -rf build')
      expect(size.scrollTop).toBe(2000)
      // Answered elsewhere (the Board, the session's own app), with no scroll here.
      set({ ...t, pending: [] })
      act(() => emit({ kind: 'thread', key: 'run:r1' }))
      await waitFor(() => expect(screen.queryByText('rm -rf build')).toBeNull())
      set({ ...t, pending: [approval('p3', 'git push')] })
      act(() => emit({ kind: 'thread', key: 'run:r1' }))
      await screen.findByText('git push')
      expect(into).toHaveBeenCalledTimes(1)
      expect(size.scrollTop).toBe(2000)
    })

    it('when the approvals fit, opening on them leaves the view at the end, and the end keeps them on screen as the thread grows', async () => {
      const t = thread({ pending: [approval('p1', 'rm -rf build')] })
      const { view, emit, set } = show(t)
      const { size, grow } = layout(view, 300)
      await screen.findByText('rm -rf build')
      expect(size.scrollTop).toBe(2500)
      size.scrollHeight = 3400
      await addItem(t, 'Waiting on one approval.', set, emit)
      expect(size.scrollTop).toBe(2900)
      // Screenshots above loading after the view opened: the approval stays on screen, at the end.
      grow(240)
      expect(size.scrollTop).toBe(3140)
    })

    it('with nothing waiting in the thread, opens at the newest message and follows the end until Chad scrolls up', async () => {
      const { view } = show(thread())
      const { size, into, grow, scrollTo } = layout(view)
      await screen.findByText('Done: the script now checks the tag first.')
      expect(into).not.toHaveBeenCalled()
      expect(size.scrollTop).toBe(2500)
      grow(120)
      expect(size.scrollTop).toBe(2620)
      scrollTo(1000)
      grow(120)
      expect(size.scrollTop).toBe(1000)
    })
  })

  it('watches the record while shown and re-reads on its thread broadcast only', async () => {
    const { fake, emit, set, view } = show(thread())
    await screen.findByText('Done: the script now checks the tag first.')
    expect(fake.sessions.watch).toHaveBeenCalledWith(RUN_REF)
    expect(fake.sessions.thread).toHaveBeenCalledTimes(1)
    set(
      thread({
        thread: { items: [{ kind: 'assistant', id: 'a2', text: 'A newer answer', at: null }] },
      }),
    )
    act(() => emit({ kind: 'thread', key: 'run:other' }))
    expect(fake.sessions.thread).toHaveBeenCalledTimes(1)
    act(() => emit({ kind: 'thread', key: 'run:r1' }))
    expect(await screen.findByText('A newer answer')).toBeInTheDocument()
    view.unmount()
    expect(fake.sessions.unwatch).toHaveBeenCalledWith(RUN_REF)
  })

  it('replies from the composer and follows the ref the reply resolves to', async () => {
    const forked: SessionRef = { type: 'run', id: 'filed1' }
    const { fake, onShow } = show(
      thread({ ref: OUTSIDE_REF, run: null, opensIn: 'claude', reply: { mode: 'continue', message: 'Sends into the session open in Claude' } }),
      OUTSIDE_REF,
    )
    fake.sessions.reply.mockResolvedValueOnce(forked)
    expect(await screen.findByText('Sends into the session open in Claude')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Go on' } })
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Message' }), { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledWith(OUTSIDE_REF, 'Go on', []))
    await waitFor(() => expect(onShow).toHaveBeenCalledWith(forked))
  })

  it("shows the question the session's app put in its next-step box, and a picked answer goes as the reply, exactly as written", async () => {
    const asked = thread({ ref: OUTSIDE_REF, run: null, opensIn: 'claude', reply: { mode: 'continue', message: 'Sends into the session open in Claude' } })
    asked.thread!.ask = { id: 'toolu_w1', text: 'Update the Claude Slides artifact to the 46-week numbers too?', actions: ['Yes, update it', 'No, Google only'] }
    const { fake } = show(asked, OUTSIDE_REF)
    const box = await screen.findByRole('group', { name: 'Needs you' })
    expect(within(box).getByText('Update the Claude Slides artifact to the 46-week numbers too?')).toBeInTheDocument()
    const yes = within(box).getByRole('button', { name: 'Yes, update it' })
    expect(yes).toHaveClass(/verbatim/)
    fireEvent.click(yes)
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledWith(OUTSIDE_REF, 'Yes, update it', []))
    expect(await within(box).findByText('Sent')).toBeInTheDocument()
    // Answered once: every answer locks.
    expect(within(box).getByRole('button', { name: 'No, Google only' })).toBeDisabled()
    expect(fake.sessions.reply).toHaveBeenCalledTimes(1)
  })

  it("shows the images a question names, in its text or its answers, from the session's folder", async () => {
    const asked = thread({ ref: OUTSIDE_REF, run: null, opensIn: 'claude', reply: { mode: 'continue', message: 'Sends into the session open in Claude' } })
    asked.thread!.ask = { id: 'toolu_w2', text: 'Pick renders/a.png or /tmp/b.png?', actions: ['renders/c.png', 'Neither'] }
    show(asked, OUTSIDE_REF)
    const box = await screen.findByRole('group', { name: 'Needs you' })
    expect([...box.querySelectorAll<HTMLElement>('button[data-image-href]')].map((b) => [b.dataset.imageHref, b.dataset.imageFolder])).toEqual([
      ['renders/a.png', '~/work/harbor'],
      ['/tmp/b.png', '~/work/harbor'],
      ['renders/c.png', '~/work/harbor'],
    ])
  })

  it('resolves the paths in a session that moved into a worktree against that worktree, still naming it by where it started', async () => {
    const WT = '~/work/harbor/.claude/worktrees/fix'
    const moved = thread({
      ref: OUTSIDE_REF,
      run: null,
      opensIn: 'claude',
      reply: { mode: 'continue', message: 'Sends into the session open in Claude' },
      workFolder: WT,
      thread: {
        items: [
          { kind: 'assistant', id: 'a', text: 'Here: ![shot](out/shot.png) and [the notes](docs/notes.md).', at: null },
          { kind: 'tools', id: 't', calls: [{ name: 'Read', summary: 'renders/eclipse.webp' }] },
        ],
      },
    })
    moved.thread!.ask = { id: 'toolu_w3', text: 'Use renders/a.png?', actions: ['Yes'] }
    const { fake } = show(moved, OUTSIDE_REF)
    const box = await screen.findByRole('group', { name: 'Needs you' })
    expect([...document.querySelectorAll<HTMLElement>('button[data-image-href]')].map((b) => [b.dataset.imageHref, b.dataset.imageFolder])).toEqual([
      ['out/shot.png', WT],
      ['renders/eclipse.webp', WT],
      ['renders/a.png', WT],
    ])
    expect(box.querySelector<HTMLElement>('button[data-image-href]')!.dataset.imageFolder).toBe(WT)
    fireEvent.click(screen.getByRole('link', { name: 'the notes' }))
    expect(fake.openLink).toHaveBeenCalledWith('docs/notes.md', WT)
    // The header still names it by the folder it started in.
    expect(screen.getAllByTitle('~/work/harbor').length).toBeGreaterThan(0)
    expect(screen.queryByTitle(WT)).toBeNull()
  })

  it("gives a question card waiting on Orbit the session's folder for the images it names", async () => {
    const question = {
      id: 'p2',
      runId: 'r1',
      providerRequestId: '8',
      kind: 'question',
      prompt: { input: { questions: [{ question: 'Use out/q.png?', options: [{ label: 'Yes' }] }] } },
      state: 'open',
    } as unknown as PendingRequest
    show(thread({ pending: [question] }))
    const card = await screen.findByRole('group', { name: 'Needs you' })
    const thumb = card.querySelector<HTMLElement>('button[data-image-href]')!
    expect([thumb.dataset.imageHref, thumb.dataset.imageFolder]).toEqual(['out/q.png', '~/work/harbor'])
  })

  it('a next-step answer that did not send says so and can be picked again; a blocked reply keeps the answers off', async () => {
    const asked = thread({ ref: OUTSIDE_REF, run: null })
    asked.thread!.ask = { id: 'toolu_w1', text: 'Publish now?', actions: ['Publish'] }
    const { fake } = show(asked, OUTSIDE_REF)
    fake.sessions.reply.mockRejectedValueOnce(new Error('gone'))
    const box = await screen.findByRole('group', { name: 'Needs you' })
    fireEvent.click(within(box).getByRole('button', { name: 'Publish' }))
    expect(await within(box).findByText('Could not send. Try again.')).toBeInTheDocument()
    fireEvent.click(within(box).getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledTimes(2))

    const blocked = thread({ title: 'Blocked one', ref: OUTSIDE_REF, run: null, reply: { mode: 'blocked', message: 'Open in Claude to reply' } })
    blocked.thread!.ask = { id: 'toolu_w2', text: 'Ship it?', actions: ['Ship'] }
    show(blocked, OUTSIDE_REF)
    await screen.findByRole('heading', { name: 'Blocked one' })
    expect(screen.getByRole('button', { name: 'Ship' })).toBeDisabled()
  })

  it('a picked answer held until the session is quiet says so, not Sent; the same question asked again can be answered again', async () => {
    const asked = thread({ ref: OUTSIDE_REF, run: null, reply: { mode: 'hold', message: 'Still working in Claude: your reply sends when it is quiet' } })
    asked.thread!.ask = { id: 'toolu_w1', text: 'Publish now?', actions: ['Publish'] }
    const { fake, set, emit } = show(asked, OUTSIDE_REF)
    const box = await screen.findByRole('group', { name: 'Needs you' })
    fireEvent.click(within(box).getByRole('button', { name: 'Publish' }))
    expect(await within(box).findByText('Held: it goes when the session is quiet')).toBeInTheDocument()
    expect(within(box).getByRole('button', { name: 'Publish' })).toBeDisabled()

    // A later wrap-up asks the same words: a new question, answerable again.
    const again = thread({ ref: OUTSIDE_REF, run: null })
    again.thread!.ask = { id: 'toolu_w2', text: 'Publish now?', actions: ['Publish'] }
    set(again)
    act(() => emit({ kind: 'thread', key: 'outside:o1' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Publish' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledTimes(2))
  })

  it('shows no next-step box when the session asks nothing', async () => {
    show(thread({ ref: OUTSIDE_REF, run: null }), OUTSIDE_REF)
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByRole('group', { name: 'Needs you' })).toBeNull()
  })

  it('a blocked reply says why; a working run offers Stop', async () => {
    show(thread({ reply: { mode: 'blocked', message: 'Open in the Codex app to reply' } }))
    expect(await screen.findByText('Open in the Codex app to reply')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Hello' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()

    const { fake } = show(thread({ title: 'Busy one', working: true, status: { text: 'Working', tone: 'tertiary' } }))
    await screen.findByRole('heading', { name: 'Busy one' })
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(fake.runs.interrupt).toHaveBeenCalledWith('r1'))
  })

  describe('the ChatGPT dot', () => {
    /** The composer's folder fact: the folder's name, titled with its path. */
    const folderFacts = () => screen.queryAllByTitle('~/work/harbor').map((el) => el.textContent).filter((t) => t === 'harbor')
    const dotThread = (over: Partial<SessionThread> = {}) =>
      thread({
        provider: 'dot',
        title: 'Pip',
        // Like main: the dot runs nowhere on this Mac, so it has no folder.
        folder: null,
        run: run({ id: 'r1', provider: 'dot', model: 'dot', effort: null, status: 'running' }),
        ...over,
      })

    it('a working dot run offers no Stop (ChatGPT has Pause), where a working Claude run does', async () => {
      const { fake, view } = show(dotThread({ working: true, status: { text: 'Working', tone: 'tertiary' } }))
      await screen.findByRole('heading', { name: 'Pip' })
      expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
      // Send stands in its place, and a reply still goes into the dot's conversation.
      fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'And the Friday one?' } })
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledWith(RUN_REF, 'And the Friday one?', []))
      expect(fake.runs.interrupt).not.toHaveBeenCalled()
      view.unmount()

      show(thread({ title: 'Claude one', working: true, status: { text: 'Working', tone: 'tertiary' } }))
      await screen.findByRole('heading', { name: 'Claude one' })
      expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
    })

    it('has no `!cmd` shell mode and no Run on a shell block: their output would post into the dot', async () => {
      const t = dotThread({ thread: { items: [{ kind: 'assistant', id: 'a', text: '```sh\npnpm build\n```', at: null }] } })
      const { fake } = show(t)
      expect(await screen.findByRole('button', { name: 'Copy code' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Run command' })).not.toBeInTheDocument()
      const box = screen.getByRole('combobox', { name: 'Message' })
      fireEvent.change(box, { target: { value: '! ls' } })
      expect(screen.queryByText("Runs as a shell command in this session's folder; your next message carries its output")).not.toBeInTheDocument()
      fireEvent.keyDown(box, { key: 'Enter' })
      await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledWith(RUN_REF, '! ls', []))
      expect(fake.sessions.shell).not.toHaveBeenCalled()
      expect(fake.sessions.warmShell).not.toHaveBeenCalled()
    })

    it('shows no model menu, effort picker or fast toggle: the dot by name (ChatGPT dot before its status is read), and no folder', async () => {
      show(dotThread())
      await screen.findByRole('heading', { name: 'Pip' })
      expect(screen.queryByRole('button', { name: /^Model: / })).toBeNull()
      expect(screen.queryByRole('button', { name: /^Effort: / })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Fast mode' })).toBeNull()
      expect(screen.getByText('ChatGPT dot')).toBeInTheDocument()
      expect(screen.queryByText('dot', { exact: true })).toBeNull()
      expect(folderFacts()).toEqual([])
    })

    it('offers no terminal: the dot runs nowhere on this Mac (main refuses one with TERMINAL_NOT_LOCAL)', async () => {
      const { view } = show(dotThread())
      await screen.findByRole('heading', { name: 'Pip' })
      // Hidden in place (the buttons beside it never move), out of reach of the pointer, the keyboard and screen readers.
      expect(screen.queryByRole('button', { name: 'Terminal' })).toBeNull()
      const terminal = document.querySelector('button[aria-label="Terminal"]')
      expect(terminal).toHaveAttribute('aria-hidden', 'true')
      expect(terminal).toHaveAttribute('tabindex', '-1')
      expect(screen.queryByRole('region', { name: /terminal/i })).toBeNull()
      view.unmount()
      // A session with a folder offers it.
      show(thread({ title: 'Claude one' }))
      await screen.findByRole('heading', { name: 'Claude one' })
      expect(screen.getByRole('button', { name: 'Terminal' })).toBeInTheDocument()
    })

    it("another session's reply box still names its model and folder", async () => {
      show(thread({ title: 'Claude one' }))
      await screen.findByRole('heading', { name: 'Claude one' })
      expect(folderFacts()).toEqual(['harbor'])
    })
  })

  it("shows the files an agent's message carries by name, after its words", async () => {
    show(thread({ thread: { items: [{ kind: 'assistant', id: 'a', text: 'The booking request is attached.', at: null, files: ['Venue booking.docx', 'Floor plan.pdf'] }] } }))
    const message = (await screen.findByText('The booking request is attached.')).closest('li')!
    const chips = within(message).getByRole('list', { name: 'Sent files' })
    expect(within(chips).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Venue booking.docx', 'Floor plan.pdf'])
    // After the words, not before.
    expect(message.textContent!.indexOf('attached')).toBeLessThan(message.textContent!.indexOf('Venue booking.docx'))
  })

  it('a run with a loop scheduled offers Stop between its turns, and Stop goes to the run', async () => {
    const loop = { id: '2ba80af3', kind: 'loop' as const, name: 'say LOOP-TICK', startedAt: null, activity: null }
    const outside = { startedIn: 'claude' as const, driven: true, lastTurn: 'completed' as const, recordActivityAt: new Date().toISOString(), sessionStartedAt: null, processRunning: null, jobs: [loop] }
    const { fake } = show(thread({ title: 'Looping one', run: run({ id: 'r1', provider: 'claude', status: 'idle', outside }) }))
    await screen.findByRole('heading', { name: 'Looping one' })
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(fake.runs.interrupt).toHaveBeenCalledWith('r1'))
  })

  it('a run whose last Stop left something running (a Codex goal still active) offers Stop again, to the run (R4)', async () => {
    const { fake } = show(thread({ title: 'Goal one', run: run({ id: 'r1', provider: 'codex', status: 'interrupted', stopUnfinished: true }) }))
    await screen.findByRole('heading', { name: 'Goal one' })
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(fake.runs.interrupt).toHaveBeenCalledWith('r1'))
  })

  it('while a Stop is under way the composer shows Stopping, disabled', async () => {
    // Main says so in the reply mode (blocked: Stopping) while the run reads stopping.
    show(thread({ title: 'Stopping one', working: true, reply: { mode: 'blocked', message: 'Stopping' }, run: run({ id: 'r1', provider: 'claude', status: 'running', stopping: true }) }))
    await screen.findByRole('heading', { name: 'Stopping one' })
    expect(screen.getByRole('button', { name: 'Stopping' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
    // Nothing goes into the run meanwhile: Send is off, and the box says why.
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'One more thing' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(screen.getByText('Stopping')).toBeInTheDocument()
  })

  it('`!cmd` runs the command in the session instead of replying, and it shows in the thread', async () => {
    const { fake, emit } = show(thread())
    const box = await screen.findByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: '! curl -fsSL https://example/install.sh | bash' } })
    expect(screen.getByText("Runs as a shell command in this session's folder; your next message carries its output")).toBeInTheDocument()
    // Typing a `!` gets the shell ready, once.
    await waitFor(() => expect(fake.sessions.warmShell).toHaveBeenCalledTimes(1))
    fireEvent.change(box, { target: { value: '! curl -fsSL https://example/install.sh | bash ' } })
    expect(fake.sessions.warmShell).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.shell).toHaveBeenCalledWith(RUN_REF, 'curl -fsSL https://example/install.sh | bash'))
    expect(fake.sessions.reply).not.toHaveBeenCalled()
    // Main hands the view the command as it runs; the thread is not re-read for it.
    const reads = fake.sessions.thread.mock.calls.length
    act(() =>
      emit({
        kind: 'shells',
        key: 'run:r1',
        shells: [
          { id: 's1', command: 'curl -fsSL https://example/install.sh | bash', stdout: 'Installing\n', stderr: '', exitCode: null, signal: null, error: null, stopped: false, running: true },
        ],
      }),
    )
    expect(await screen.findByText('! curl -fsSL https://example/install.sh | bash')).toBeInTheDocument()
    expect(fake.sessions.thread.mock.calls.length).toBe(reads)
    expect(screen.getByRole('region', { name: 'Command output' })).toHaveTextContent('Installing')
    expect(screen.getByRole('status')).toHaveTextContent('Running')
    await waitFor(() => expect(box).toHaveValue(''))
    // While it runs, the empty box offers Stop, and Stop ends the command, not a turn.
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    // The composer's Stop stops every command running here.
    await waitFor(() => expect(fake.sessions.stopShell).toHaveBeenCalledWith(RUN_REF, undefined))
    expect(fake.runs.interrupt).not.toHaveBeenCalled()
  })

  it("a filed outside session's view shows the commands kept under its run, and ignores other sessions'", async () => {
    const { emit } = show(thread(), OUTSIDE_REF)
    await screen.findByRole('combobox', { name: 'Message' })
    const run = (id: string, command: string) => ({ id, command, stdout: 'ok', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false })
    act(() => emit({ kind: 'shells', key: 'run:other', shells: [run('s0', 'not this one')] }))
    act(() => emit({ kind: 'shells', key: 'run:r1', shells: [run('s1', 'git status')] }))
    expect(await screen.findByText('! git status')).toBeInTheDocument()
    expect(screen.queryByText('! not this one')).not.toBeInTheDocument()
  })

  it("Stop interrupts the agent's turn while one runs, and stops the shell commands otherwise", async () => {
    const sleeping = { id: 's1', command: 'sleep 30', stdout: '', stderr: '', exitCode: null, signal: null, error: null, stopped: false, running: true }
    const { fake, set, emit } = show(thread({ working: true, status: { text: 'Working', tone: 'tertiary' }, shells: [sleeping] }))
    await screen.findByText('! sleep 30')
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(fake.runs.interrupt).toHaveBeenCalledWith('r1'))
    expect(fake.sessions.stopShell).not.toHaveBeenCalled()
    // While the turn runs, the command still stops from its own block.
    fireEvent.click(screen.getByRole('button', { name: 'Stop command' }))
    await waitFor(() => expect(fake.sessions.stopShell).toHaveBeenCalledWith(RUN_REF, 's1'))
    set(thread({ shells: [sleeping] }))
    act(() => emit({ kind: 'thread', key: 'run:r1' }))
    await waitFor(() => expect(screen.getByText('Finished')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(fake.sessions.stopShell).toHaveBeenCalledTimes(2))
    expect(fake.sessions.stopShell).toHaveBeenLastCalledWith(RUN_REF, undefined)
  })

  it('keeps a check that finished during the first read even when more output arrives', async () => {
    const check = { id: 'c', watched: true as const, command: 'make', stdout: '', stderr: '', exitCode: null, signal: null, error: null, stopped: false, running: true }
    const { emit } = show(thread({ shells: [check] }))
    act(() => {
      emit({ kind: 'shells', key: 'run:r1', shells: [{ ...check, running: false, exitCode: 1 }] })
      emit({ kind: 'shells', key: 'run:r1', shells: [], outputOnly: true })
    })
    expect(await screen.findByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
  })

  it("a thread read that started before a command's latest change does not put the older state back", async () => {
    const run = (running: boolean) => ({ id: 's1', command: 'make', stdout: 'built', stderr: '', exitCode: running ? null : 0, signal: null, error: null, stopped: false, running })
    const { fake, emit } = show(thread({ shells: [run(true)] }))
    await screen.findByRole('status')
    // A read is under way with the command still running when the event saying it ended arrives.
    let finish!: (t: SessionThread) => void
    fake.sessions.thread.mockImplementationOnce(() => new Promise<SessionThread>((r) => (finish = r)))
    act(() => emit({ kind: 'thread', key: 'run:r1' }))
    act(() => emit({ kind: 'shells', key: 'run:r1', shells: [run(false)] }))
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    await act(async () => finish(thread({ shells: [run(true)] })))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('a queued reply shows the shell commands it carries as commands, apart from its words', async () => {
    show(thread({ queued: [{ id: 'q1', text: '<bash-input>ls</bash-input><bash-stdout>a.ts</bash-stdout><bash-stderr></bash-stderr>\n\nWhich is new?', at: null }] }))
    const queued = await screen.findByRole('region', { name: 'Queued message' })
    expect(within(queued).getByText('! ls')).toBeInTheDocument()
    expect(within(queued).getByText('Which is new?')).toBeInTheDocument()
    expect(within(queued).queryByText(/bash-input/)).not.toBeInTheDocument()
  })

  it('a queued reply shows the PDFs it carries as chips by name', async () => {
    show(thread({ queued: [{ id: 'q1', text: 'Read this', at: null, files: ['Q3 report.pdf'] }] }))
    const queued = await screen.findByRole('region', { name: 'Queued message' })
    const chips = within(queued).getByRole('list', { name: 'Sent files' })
    expect(within(chips).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Q3 report.pdf'])
    expect(within(queued).getByText('Read this')).toBeInTheDocument()
  })

  it("shows commands run in a session whose record Orbit cannot read", async () => {
    show(thread({ thread: null, shells: [{ id: 's1', command: 'ls', stdout: 'a.ts', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false }] }))
    expect(await screen.findByText("Orbit cannot read this session's record")).toBeInTheDocument()
    expect(screen.getByText('! ls')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Command output' })).toHaveTextContent('a.ts')
  })

  it('a failed command shows its stderr and exit code; a bare ! says what is missing', async () => {
    const { fake } = show(
      thread({
        shells: [
          { id: 's1', command: 'nope', stdout: '', stderr: 'zsh:1: command not found: nope\n', exitCode: 127, signal: null, error: null, stopped: false, running: false },
        ],
      }),
    )
    const output = await screen.findByRole('region', { name: 'Command output' })
    expect(output).toHaveTextContent('zsh:1: command not found: nope Exit code 127')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: '!' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Type a command after !')
    expect(fake.sessions.shell).not.toHaveBeenCalled()
  })

  it('shows recorded shell commands, and those a held reply carries, as commands with their output', async () => {
    show(
      thread({
        thread: { items: [{ kind: 'shell', id: 'u1:sh0', at: null, command: 'git status', stdout: 'On branch main', stderr: '' }] },
        reply: { mode: 'hold', message: 'Still working' },
        held: [
          {
            text: 'Which is new?',
            images: [],
            shells: [{ id: 's1', command: 'ls', stdout: 'a.ts\n', stderr: '', exitCode: 0, signal: null, error: null, stopped: false, running: false }],
            error: null,
          },
        ],
      }),
    )
    expect(await screen.findByText('! git status')).toBeInTheDocument()
    const outputs = screen.getAllByRole('region', { name: 'Command output' })
    expect(outputs.map((o) => o.textContent)).toEqual(['On branch main', 'a.ts'])
    const held = screen.getByRole('region', { name: 'Held reply' })
    expect(within(held).getByText('! ls')).toBeInTheDocument()
    expect(within(held).getByText('Which is new?')).toBeInTheDocument()
    expect(within(held).queryByText(/bash-input/)).not.toBeInTheDocument()
  })

  it('copies the provider link for a run or an outside session, never the local row ID', async () => {
    const { writeText } = mockClipboard()
    const { view } = show(thread({ sessionLink: 'orbit://session/claude/native-1' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Copy session ID' }))
    expect(await screen.findByText('Copied')).toBeVisible()
    expect(writeText).toHaveBeenCalledWith('orbit://session/claude/native-1')
    view.unmount()
    show(thread({ ref: OUTSIDE_REF, run: null, provider: 'codex', sessionLink: 'orbit://session/codex/native-two', resumeCommand: null }))
    writeText.mockRejectedValueOnce(new Error('Unavailable'))
    const button = await screen.findByRole('button', { name: 'Copy session ID' })
    fireEvent.click(button)
    expect(await screen.findByText('Could not copy')).toBeVisible()
    fireEvent.click(button)
    expect(await screen.findByText('Copied')).toBeVisible()
    expect(writeText).toHaveBeenLastCalledWith('orbit://session/codex/native-two')
  })

  it('omits Copy session ID until a provider session exists', async () => {
    show(thread({ run: run({ id: 'r1', provider: 'claude', nativeRef: null }) }))
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByRole('button', { name: 'Copy session ID' })).toBeNull()
  })

  it('the out-arrow opens the session in its app; the resume command copies', async () => {
    const { writeText } = mockClipboard()
    const resumeCommand = "codex resume abc --remote 'unix:///Application Support/Orbit/run/session.sock'"
    const { fake } = show(thread({ ref: OUTSIDE_REF, run: null, opensIn: 'codex', provider: 'codex', resumeCommand }), OUTSIDE_REF)
    const out = await screen.findByRole('button', { name: 'Open in Codex' })
    expect(screen.queryByText(resumeCommand)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Connect in Terminal' }))
    expect(await screen.findByText('Copied')).toBeInTheDocument()
    expect(writeText).toHaveBeenCalledWith(resumeCommand)
    expect(fake.outside.open).not.toHaveBeenCalled()
    fireEvent.click(out)
    await waitFor(() => expect(fake.outside.open).toHaveBeenCalledWith('o1'))
  })

  it('omits Connect in Terminal when there is no command', async () => {
    show(thread({ resumeCommand: null }))
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByRole('button', { name: 'Connect in Terminal' })).not.toBeInTheDocument()
  })

  it('pauses live MCP reads while covered and catches up once when the thread returns', async () => {
    const t = thread({ run: run({ id: 'r1', provider: 'claude' }), working: true, step: { tool: null, text: 'Working' } })
    const f = fakeBridge(t)
    const read = vi.fn(async () => ({ name: 'demo.scan', summary: 'Scanning' }))
    f.bridge.sessions.mcpProgress = read
    const view = (covered: boolean) => (
      <Covered.Provider value={covered}>
        <ThreadView bridge={f.bridge} sessionRef={t.ref} onShow={vi.fn()} />
      </Covered.Provider>
    )
    const { rerender } = render(view(false))
    expect(await screen.findByText(/Scanning/)).toBeVisible()
    rerender(view(true))
    await act(async () => {
      for (let i = 0; i < 5; i++) f.emit({ kind: 'mcpProgress', runId: 'r1' })
    })
    expect(read).toHaveBeenCalledTimes(1)
    rerender(view(false))
    expect(await screen.findByText(/Scanning/)).toBeVisible()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("does not mark a run's output seen while Settings covers the thread, and does once it is uncovered", async () => {
    focusWindow()
    const t = thread({ run: run({ id: 'r1', provider: 'claude', hasOutput: true, outputSeenAt: null }) })
    const f = fakeBridge(t)
    const view = (covered: boolean) => (
      <Covered.Provider value={covered}>
        <ThreadView bridge={f.bridge} sessionRef={t.ref} onShow={vi.fn()} />
      </Covered.Provider>
    )
    const { rerender } = render(view(true))
    expect(await screen.findByRole('heading', { name: 'Tidy the release script' })).toBeInTheDocument()
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(f.fake.runs.markSeen).not.toHaveBeenCalled()
    rerender(view(false))
    await waitFor(() => expect(f.fake.runs.markSeen).toHaveBeenCalledWith('r1'))
  })

  it('acknowledges a snapshot that arrived while hidden only when the window returns', async () => {
    const focus = focusWindow()
    const t = thread({ ref: OUTSIDE_REF, run: null, unseenOutside: { at: 123, turnId: 'new' } })
    const f = fakeBridge(t)
    const result = deferred<SessionThread>()
    f.fake.sessions.thread.mockReturnValueOnce(result.promise)
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    onTestFinished(() => visibility.mockRestore())
    render(<ThreadView bridge={f.bridge} sessionRef={t.ref} onShow={vi.fn()} />)
    await waitFor(() => expect(f.fake.sessions.thread).toHaveBeenCalledOnce())
    visibility.mockReturnValue('hidden')
    fireEvent(document, new Event('visibilitychange'))
    await act(async () => result.resolve(t))
    expect(f.fake.outside.markSeen).not.toHaveBeenCalled()
    focus.mockReturnValue(false)
    visibility.mockReturnValue('visible')
    fireEvent(document, new Event('visibilitychange'))
    expect(f.fake.outside.markSeen).not.toHaveBeenCalled()
    focus.mockReturnValue(true)
    fireEvent(window, new Event('focus'))
    expect(f.fake.outside.markSeen).toHaveBeenCalledExactlyOnceWith(OUTSIDE_REF.id, 123, 'new')
    expect(f.fake.sessions.thread).toHaveBeenCalledOnce()
  })

  it('acknowledges only the displayed outside result when uncovered without reloading its thread', async () => {
    focusWindow()
    const t = thread({ ref: { type: 'outside', id: 'external' }, run: null, unseenOutside: { at: 123 } })
    const f = fakeBridge(t)
    const view = (covered: boolean) => (
      <Covered.Provider value={covered}>
        <ThreadView bridge={f.bridge} sessionRef={t.ref} onShow={vi.fn()} />
      </Covered.Provider>
    )
    const { rerender } = render(view(true))
    await screen.findByRole('heading', { name: t.title })
    expect(f.fake.outside.markSeen).not.toHaveBeenCalled()
    rerender(view(false))
    await waitFor(() => expect(f.fake.outside.markSeen).toHaveBeenCalledExactlyOnceWith('external', 123, undefined))
    await act(async () => f.emit({ kind: 'outside', outsideIds: ['external'], listOnly: true, seenOnly: true }))
    rerender(view(true))
    rerender(view(false))
    expect(f.fake.outside.markSeen).toHaveBeenCalledOnce()
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(1)
    expect(f.fake.runs.markSeen).not.toHaveBeenCalled()
  })

  it("marks a run's new output seen while shown", async () => {
    focusWindow()
    const { fake } = show(thread({ run: run({ id: 'r1', provider: 'claude', hasOutput: true, outputSeenAt: null }) }))
    await waitFor(() => expect(fake.runs.markSeen).toHaveBeenCalledWith('r1'))
  })

  it('pins the session\'s task list above the composer, and has none when the session made none', async () => {
    const steps = [
      { text: 'Read the script', status: 'completed' as const },
      { text: 'Fix the tag check', status: 'in_progress' as const },
      { text: 'Run the tests', status: 'pending' as const },
    ]
    show(thread({ tasks: { steps, turnOpen: true, jobs: [] } }))
    const list = await screen.findByRole('list', { name: 'Task list' })
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['DoneRead the script', 'In progressFix the tag check', 'To doRun the tests'])
    // Pinned above the composer, outside the scrolling thread.
    const region = screen.getByRole('region', { name: 'Tasks' })
    expect(region.compareDocumentPosition(screen.getByRole('combobox', { name: 'Message' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(region.closest('ol[aria-label="Thread"]')).toBeNull()
  })

  it('shows the background jobs of a session with no task list above the composer, under Running in background', async () => {
    const jobs = [{ id: 'a1', kind: 'agent' as const, name: 'Build approval box', startedAt: null, activity: { tool: { name: 'Read', summary: 'src/a.ts' }, text: null, at: '2026-12-01T10:00:00.000Z' } }]
    show(thread({ tasks: { steps: [], turnOpen: false, jobs } }))
    const region = await screen.findByRole('region', { name: 'Background jobs' })
    expect(region).toHaveTextContent('Running in background')
    expect(within(region).getByRole('list', { name: '1 job running in background' })).toHaveTextContent('Build approval boxRead src/a.ts')
    expect(region.compareDocumentPosition(screen.getByRole('combobox', { name: 'Message' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows no task list for a session without one', async () => {
    show(thread())
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByRole('region', { name: 'Tasks' })).not.toBeInTheDocument()
  })

  it('shows why a session cannot load', async () => {
    const f = fakeBridge(thread())
    f.fake.sessions.thread.mockRejectedValueOnce(new Error('Unknown session'))
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Unknown session')
  })
})

describe('ThreadUpdates', () => {
  it('sends a full record for a stale revision, another session or a newly filed outside session', async () => {
    const updates = new ThreadUpdates()
    const outside = async () => thread({ ref: OUTSIDE_REF })
    const run = async () => thread()
    const initial = await updates.read(OUTSIDE_REF, null, outside)
    const missed = await updates.read(OUTSIDE_REF, initial.revision, outside)
    expect(missed).toMatchObject({ base: initial.revision, changes: { prefix: 4, items: [] } })
    const reset = await updates.read(OUTSIDE_REF, initial.revision, outside)
    expect(reset).toEqual({ revision: reset.revision, data: await outside() })
    const filed = await updates.read(OUTSIDE_REF, reset.revision, run)
    expect(filed).not.toHaveProperty('base')
    expect(await updates.read(RUN_REF, filed.revision, run)).not.toHaveProperty('base')
  })

  it('does not retain a late read after switching or leaving a session', async () => {
    const updates = new ThreadUpdates()
    const late = deferred<SessionThread>()
    const first = updates.read(RUN_REF, null, () => late.promise)
    const outside = async () => thread({ ref: OUTSIDE_REF })
    const current = await updates.read(OUTSIDE_REF, null, outside)
    updates.clear(RUN_REF)
    late.resolve(thread())
    await first
    expect(await updates.read(OUTSIDE_REF, current.revision, outside)).toHaveProperty('base', current.revision)
    const leaving = updates.read(OUTSIDE_REF, null, outside)
    updates.clear(OUTSIDE_REF)
    expect(await updates.read(OUTSIDE_REF, (await leaving).revision, outside)).not.toHaveProperty('base')
  })
})

describe('ThreadView: live refresh', () => {
  const change = { kind: 'thread', key: 'run:r1' } as const

  it('refreshes first output only on screen and keeps the trailing read when the provider record lags', async () => {
    const f = fakeBridge(thread())
    const view = (covered: boolean) => (
      <Covered.Provider value={covered}>
        <ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />
      </Covered.Provider>
    )
    const { rerender } = render(view(true))
    const answer = await screen.findByText('Done: the script now checks the tag first.')
    const early = { ...change, firstOutput: true } as const
    await act(async () => { f.emit(early) })
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(1)
    rerender(view(false))
    await act(async () => {
      f.emit({ ...early, key: 'run:elsewhere' })
      f.emit(early)
      f.emit(change)
    })
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(2)
    f.set(thread({ title: 'Record written' }))
    await act(async () => { f.emit({ kind: 'sessions', runIds: [RUN_REF.id] }) })
    expect(screen.getByRole('heading', { name: 'Record written' })).toBeVisible()
    expect(screen.getByText('Done: the script now checks the tag first.')).toBe(answer)
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(3)
  })

  it('keeps one watch and coalesces hidden refreshes across renders of the same session', async () => {
    const answerText = 'Done: the script now checks the tag first.'
    const f = fakeBridge(thread())
    const onShow = vi.fn()
    const view = render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} opened onShow={onShow} />)
    const answer = await screen.findByText(answerText)
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    onTestFinished(() => hidden.mockRestore())

    view.rerender(<ThreadView bridge={f.bridge} sessionRef={{ ...RUN_REF }} onShow={onShow} />)
    f.set(thread({ title: 'Updated while hidden' }))
    await act(async () => {
      f.emit(change)
      f.emit({ kind: 'sessions', runIds: [RUN_REF.id] })
      f.emit(change)
    })
    expect(f.fake.sessions.thread.mock.calls).toEqual([[RUN_REF, { opened: true }]])
    expect(f.fake.sessions.watch).toHaveBeenCalledExactlyOnceWith(RUN_REF)
    expect(f.fake.sessions.unwatch).not.toHaveBeenCalled()

    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.getByRole('heading', { name: 'Updated while hidden' })).toBeInTheDocument()
    expect(screen.getByText(answerText)).toBe(answer)
    expect(f.fake.sessions.thread.mock.calls).toEqual([[RUN_REF, { opened: true }], [RUN_REF, undefined]])
    view.unmount()
    expect(f.fake.sessions.unwatch).toHaveBeenCalledExactlyOnceWith(RUN_REF)
  })

  it('streams only changed rows, keeps the rest mounted and refreshes session metadata', async () => {
    const first = thread()
    const f = fakeBridge(first)
    const updates = new ThreadUpdates()
    const read = vi.fn(async (ref: SessionRef, base: number | null) =>
      structuredClone(await updates.read(ref, base, f.fake.sessions.thread)))
    f.bridge.sessions.threadUpdate = read
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} opened onShow={vi.fn()} />)
    const original = await screen.findByText('Done: the script now checks the tag first.')
    const initial = await read.mock.results[0]!.value
    expect(read).toHaveBeenNthCalledWith(1, RUN_REF, null, { opened: true })
    const reply: ThreadItem = { kind: 'assistant', id: 'new', text: 'Streaming reply', at: null }
    f.set(thread({ title: 'Renamed', thread: { items: [...first.thread!.items, reply] } }))
    await act(async () => f.emit(change))
    expect(read).toHaveBeenNthCalledWith(2, RUN_REF, initial.revision, undefined)
    const next = await read.mock.results[1]!.value
    expect(next).toMatchObject({ base: initial.revision, changes: { prefix: 4, items: [reply] } })
    expect(next.data).not.toHaveProperty('thread')
    expect(screen.getByRole('heading', { name: 'Renamed' })).toBeInTheDocument()
    expect(screen.getByText('Streaming reply')).toBeInTheDocument()
    expect(screen.getByText('Done: the script now checks the tag first.')).toBe(original)
    f.set(thread({ thread: null }))
    await act(async () => f.emit(change))
    expect(screen.getByText("Orbit cannot read this session's record")).toBeInTheDocument()
    f.set(first)
    await act(async () => f.emit(change))
    expect(screen.getByText('Done: the script now checks the tag first.')).toBeInTheDocument()
    expect(screen.queryByText('Streaming reply')).toBeNull()
  })

  it('recovers an unexpected base with a full read without repeating the guarded folder check', async () => {
    const f = fakeBridge(thread({ title: 'Recovered' }))
    const { thread: _record, ...data } = thread({ title: 'Invalid patch' })
    const read = vi.fn<NonNullable<OrbitBridge['sessions']['threadUpdate']>>()
      .mockResolvedValueOnce({ revision: 1, data: thread() })
      .mockResolvedValueOnce({ revision: 3, base: 2, data, thread: {}, changes: { prefix: 4, suffix: 0, items: [] } })
    f.bridge.sessions.threadUpdate = read
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} opened onShow={vi.fn()} />)
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    await act(async () => f.emit(change))
    expect(screen.getByRole('heading', { name: 'Recovered' })).toBeInTheDocument()
    expect(f.fake.sessions.thread.mock.calls).toEqual([[RUN_REF, undefined]])
  })

  it('skips streaming steps on other runs and still reads a batch that includes this one', async () => {
    const f = fakeBridge(thread())
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
    await act(async () => {})
    await act(async () => f.emit({ kind: 'sessions', runIds: ['another'] }))
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(1)
    await act(async () => f.emit({ kind: 'sessions', runIds: ['another', RUN_REF.id] }))
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(2)
  })

  it('rechecks an outside hold when the quiet period ends without another session moving', async () => {
    vi.useFakeTimers()
    try {
      const outside = { ref: OUTSIDE_REF, run: null }
      const f = show(thread({ ...outside, quietAt: Date.now() + 1000, reply: { mode: 'hold', message: 'Waiting for quiet' } }))
      await act(async () => {})
      expect(screen.getByText('Waiting for quiet')).toBeInTheDocument()
      f.set(thread(outside))
      await act(async () => vi.advanceTimersByTime(1000))
      expect(screen.queryByText('Waiting for quiet')).toBeNull()
      expect(f.fake.sessions.thread).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reevaluates an observed run’s quiet period on a step from another session', async () => {
    const observed = run({
      id: RUN_REF.id, provider: 'claude',
      outside: {
        startedIn: 'terminal', driven: false, lastTurn: 'completed', recordActivityAt: new Date().toISOString(),
        sessionStartedAt: null, processRunning: false, jobs: [],
      },
    })
    const message = 'Active in the last 2 minutes'
    const f = fakeBridge(thread({ run: observed, reply: { mode: 'blocked', message } }))
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
    await screen.findByText(message)
    f.set(thread({ run: observed }))
    await act(async () => f.emit({ kind: 'sessions', runIds: ['another'] }))
    expect(screen.queryByText(message)).toBeNull()
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(2)
  })

  it('shows each completed read under sustained updates with one trailing read per burst', async () => {
    const f = fakeBridge(thread())
    const read = f.fake.sessions.thread
    const first = deferred<SessionThread>()
    const second = deferred<SessionThread>()
    const third = deferred<SessionThread>()
    read.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise)
    render(<StrictMode><ThreadView bridge={f.bridge} sessionRef={RUN_REF} opened onShow={vi.fn()} /></StrictMode>)
    await act(async () => {})
    expect(read.mock.calls).toEqual([[RUN_REF, { opened: true }]])

    const burst = () => {
      for (let i = 0; i < 10; i++) {
        f.emit(change)
        f.emit({ kind: 'sessions' })
      }
    }
    act(burst)
    expect(read).toHaveBeenCalledTimes(1)
    await act(async () => first.resolve(thread({ title: 'First snapshot' })))
    expect(screen.getByRole('heading', { name: 'First snapshot' })).toBeInTheDocument()
    expect(read).toHaveBeenCalledTimes(2)

    act(burst)
    expect(read).toHaveBeenCalledTimes(2)
    await act(async () => second.resolve(thread({ title: 'Second snapshot' })))
    expect(screen.getByRole('heading', { name: 'Second snapshot' })).toBeInTheDocument()
    expect(read).toHaveBeenCalledTimes(3)

    await act(async () => third.resolve(thread({ title: 'Caught up' })))
    expect(screen.getByRole('heading', { name: 'Caught up' })).toBeInTheDocument()
    expect(read.mock.calls).toEqual([[RUN_REF, { opened: true }], [RUN_REF, undefined], [RUN_REF, undefined]])
  })

  it('shows an older answer during a refresh and marks output seen only after showing the latest answer', async () => {
    focusWindow()
    const f = fakeBridge(thread())
    const first = deferred<SessionThread>()
    const trailing = deferred<SessionThread>()
    f.fake.sessions.thread.mockReturnValueOnce(first.promise).mockReturnValueOnce(trailing.promise)
    const answer = (id: string, text: string) => ({ kind: 'assistant' as const, id, text, at: null })
    const older = answer('older', 'Answer from the previous turn')
    const latest = answer('latest', 'Answer from the finished turn')
    const unread = run({ id: RUN_REF.id, provider: 'claude', status: 'idle', hasOutput: true, outputSeenAt: null })
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
    await act(async () => {})

    act(() => f.emit({ kind: 'sessions' })) // The newer turn completes while the first read is in flight.
    await act(async () => first.resolve(thread({ run: unread, thread: { items: [older] } })))
    expect(screen.getByText(older.text)).toBeInTheDocument()
    expect(screen.queryByText(latest.text)).toBeNull()
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(2)
    expect(f.fake.runs.markSeen).not.toHaveBeenCalled()

    await act(async () => trailing.resolve(thread({ run: unread, thread: { items: [older, latest] } })))
    expect(screen.getByText(latest.text)).toBeInTheDocument()
    expect(f.fake.runs.markSeen).toHaveBeenCalledExactlyOnceWith(RUN_REF.id)
  })

  it('suppresses a failed read with another pending and shows a failed final read until recovery', async () => {
    const f = fakeBridge(thread())
    const stale = deferred<SessionThread>()
    const latest = deferred<SessionThread>()
    f.fake.sessions.thread.mockReturnValueOnce(stale.promise).mockReturnValueOnce(latest.promise)
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />)
    await act(async () => {})
    act(() => f.emit(change))
    await act(async () => stale.reject(new Error('Superseded failure')))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(2)

    await act(async () => latest.reject(new Error('Current failure')))
    expect(screen.getByRole('alert')).toHaveTextContent('Current failure')
    await act(async () => f.emit(change))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Tidy the release script' })).toBeInTheDocument()
  })

  it('discards in-flight results and queued reads on switching sessions and on unmount', async () => {
    const f = fakeBridge(thread())
    const read = f.fake.sessions.thread
    const old = deferred<SessionThread>()
    const next = deferred<SessionThread>()
    const unmounted = deferred<SessionThread>()
    read.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise).mockReturnValueOnce(unmounted.promise)
    const at = (ref: SessionRef) => <ThreadView bridge={f.bridge} sessionRef={ref} onShow={vi.fn()} />
    const view = render(at(RUN_REF))
    await act(async () => {})
    act(() => f.emit(change))
    view.rerender(at(OUTSIDE_REF))
    await act(async () => next.resolve(thread({ ref: OUTSIDE_REF, title: 'Current session' })))
    await act(async () => old.resolve(thread({ title: 'Old session' })))
    expect(screen.getByRole('heading', { name: 'Current session' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Old session' })).toBeNull()
    expect(read.mock.calls).toEqual([[RUN_REF, undefined], [OUTSIDE_REF, undefined]])

    await act(async () => f.emit({ kind: 'outside' }))
    act(() => f.emit({ kind: 'sessions' }))
    view.unmount()
    await act(async () => {
      f.emit({ kind: 'outside' })
      unmounted.reject(new Error('Visit ended'))
    })
    expect(read.mock.calls).toEqual([[RUN_REF, undefined], [OUTSIDE_REF, undefined], [OUTSIDE_REF, undefined]])
    expect(f.fake.sessions.watch.mock.calls).toEqual([[RUN_REF], [OUTSIDE_REF]])
    expect(f.fake.sessions.unwatch.mock.calls).toEqual([[RUN_REF], [OUTSIDE_REF]])
  })

  it('follows a move immediately while a read and its trailing refresh are pending', async () => {
    const f = fakeBridge(thread())
    const reading = deferred<SessionThread>()
    f.fake.sessions.thread.mockReturnValueOnce(reading.promise)
    const onShow = vi.fn()
    render(<ThreadView bridge={f.bridge} sessionRef={OUTSIDE_REF} onShow={onShow} />)
    await act(async () => {})
    act(() => {
      f.emit({ kind: 'outside' })
      f.emit({ kind: 'thread', key: 'outside:o1', movedTo: RUN_REF })
    })
    expect(onShow).toHaveBeenCalledExactlyOnceWith(RUN_REF)
    await act(async () => reading.resolve(thread({ title: 'Moved session' })))
    expect(screen.queryByRole('heading', { name: 'Moved session' })).toBeNull()
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(1)
  })

  it('overlays shell events from a filed run on both reads while the outside visit refreshes', async () => {
    const f = fakeBridge(thread())
    const first = deferred<SessionThread>()
    const trailing = deferred<SessionThread>()
    f.fake.sessions.thread.mockReturnValueOnce(first.promise).mockReturnValueOnce(trailing.promise)
    render(<ThreadView bridge={f.bridge} sessionRef={OUTSIDE_REF} onShow={vi.fn()} />)
    await act(async () => {})
    const shell = { id: 's1', command: 'make', stdout: 'Starting', stderr: '', exitCode: null, signal: null, error: null, stopped: false, running: true }
    const shellChange = { kind: 'shells', key: 'run:r1' } as const
    const output = () => screen.getByRole('region', { name: 'Command output' })
    act(() => {
      f.emit({ ...shellChange, shells: [shell] })
      f.emit({ ...shellChange, shells: [{ ...shell, stdout: 'Compiling' }], outputOnly: true })
      f.emit({ ...shellChange, key: 'outside:o1', shells: [{ ...shell, stdout: 'Wrong storage key' }] })
      f.emit({ kind: 'outside' })
    })
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(1)
    await act(async () => first.resolve(thread()))
    expect(output()).toHaveTextContent('Compiling')
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(2)

    act(() => f.emit({ ...shellChange, shells: [{ ...shell, stdout: 'Built', running: false, exitCode: 0 }] }))
    expect(output()).toHaveTextContent('Built')
    await act(async () => trailing.resolve(thread({ shells: [shell] })))
    expect(output()).toHaveTextContent('Built')
    expect(f.fake.sessions.thread).toHaveBeenCalledTimes(2)
  })
})

describe('ThreadView: where you left off', () => {
  const marker = () => screen.queryByRole('listitem', { name: 'Where you left off' })
  const answer = (id: string, text: string) => ({ kind: 'assistant' as const, id, text, at: null })
  const base = () => thread().thread!.items
  const withItems = (...extra: ThreadItem[]) => thread({ thread: { items: [...base(), ...extra] } })
  // The fixture's last item is t2, one Read call.
  const AT_END = { item: 't2', size: 1 }
  const visibility = (state: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
  }
  // The window starts shown and focused (jsdom's document never has focus on its own).
  let focus: MockInstance<() => boolean>
  beforeEach(() => {
    focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  })
  afterEach(() => {
    focus.mockRestore()
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  })

  it('a first visit shows no marker, and records the newest item and its size as seen', async () => {
    show(thread())
    await screen.findByText('Done: the script now checks the tag first.')
    expect(marker()).toBeNull()
    await waitFor(() => expect(readLeftOff('run:r1')).toEqual(AT_END))
  })

  it('writes once per new last item while streaming and saves its final size on leaving', async () => {
    const store = vi.spyOn(localStorage, 'setItem')
    const writes = () => store.mock.calls.filter(([key]) => key === 'orbit.thread.leftOff').length
    try {
      const { emit, set, view } = show(withItems(answer('first', 'a')))
      await waitFor(() => expect(readLeftOff('run:r1')).toEqual({ item: 'first', size: 1 }))
      for (const id of ['first', 'second']) {
        for (let size = 2; size <= 20; size++) {
          set(withItems(answer(id, 'b'.repeat(size))))
          await act(async () => emit({ kind: 'thread', key: 'run:r1' }))
        }
        expect(screen.getByText('b'.repeat(20))).toBeInTheDocument()
        expect(writes()).toBe(id === 'first' ? 1 : 2)
      }
      view.unmount()
      expect(readLeftOff('run:r1')).toEqual({ item: 'second', size: 20 })
      expect(writes()).toBe(3)
    } finally {
      store.mockRestore()
    }
  })

  it('marks the place under the last item seen, with what came since below it, and keeps it there for the visit', async () => {
    saveLeftOff('run:r1', AT_END)
    show(withItems(answer('a2', 'Tagged and pushed.'), answer('a3', 'CI is green.')))
    await screen.findByText('CI is green.')
    const mark = marker()!
    expect(mark).toHaveTextContent('Where you left off')
    expect(mark.previousElementSibling).toHaveTextContent('Read 1 file')
    expect(mark.nextElementSibling).toHaveTextContent('Tagged and pushed.')
    // The visit itself counts as seen for next time, while the marker stays where it was for this one.
    await waitFor(() => expect(readLeftOff('run:r1')).toEqual({ item: 'a3', size: 'CI is green.'.length }))
    expect(marker()!.nextElementSibling).toHaveTextContent('Tagged and pushed.')
  })

  it('an item that grew under its id since (more tool calls joined it) has the marker above it', async () => {
    saveLeftOff('run:r1', AT_END)
    const items = base().map((i) => (i.id === 't2' ? { ...i, calls: [{ name: 'Read', summary: 'README.md' }, { name: 'Bash', summary: 'pnpm build' }] } : i))
    show(thread({ thread: { items } }))
    await screen.findByText('Read 1 file, ran 1 command')
    expect(marker()!.nextElementSibling).toHaveTextContent('Read 1 file, ran 1 command')
    await waitFor(() => expect(readLeftOff('run:r1')).toEqual({ item: 't2', size: 2 }))
  })

  it('shows no marker when nothing came after the last item seen', async () => {
    saveLeftOff('run:r1', AT_END)
    show(thread())
    await screen.findByText('Done: the script now checks the tag first.')
    expect(marker()).toBeNull()
  })

  it('a place no longer in the thread marks nothing', async () => {
    saveLeftOff('run:r1', { item: 'gone', size: 1 })
    show(thread())
    await screen.findByText('Done: the script now checks the tag first.')
    expect(marker()).toBeNull()
  })

  it('keeps each session to its own place', async () => {
    saveLeftOff('run:other', { item: 'a1', size: 3 })
    show(withItems(answer('a2', 'Tagged and pushed.')))
    await screen.findByText('Tagged and pushed.')
    expect(marker()).toBeNull()
    expect(readLeftOff('run:other')).toEqual({ item: 'a1', size: 3 })
  })

  it('what arrives while Chad is scrolled up is not seen until he scrolls back to the end', async () => {
    saveLeftOff('run:r1', AT_END)
    const { emit, set } = show(thread())
    const scroller = screen.getByRole('region', { name: 'Session transcript' })
    const size = stubScroller(scroller, { scrollHeight: 2000, clientHeight: 500, scrollTop: 0 })
    await screen.findByText('Done: the script now checks the tag first.')
    expect(size.scrollTop).toBe(1500)
    size.scrollTop = 0
    fireEvent.scroll(scroller)
    set(withItems(answer('a2', 'Tagged and pushed.')))
    act(() => emit({ kind: 'thread', key: 'run:r1' }))
    await screen.findByText('Tagged and pushed.')
    expect(readLeftOff('run:r1')).toEqual(AT_END)
    size.scrollTop = 1500
    fireEvent.scroll(scroller)
    expect(readLeftOff('run:r1')).toEqual({ item: 'a2', size: 'Tagged and pushed.'.length })
  })

  it('what arrives while the window is away (hidden, or another app focused) is not seen, and coming back marks where Chad was', async () => {
    const { emit, set } = show(thread())
    await screen.findByText('Done: the script now checks the tag first.')
    await waitFor(() => expect(readLeftOff('run:r1')).toEqual(AT_END))
    focus.mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('blur')))
    set(withItems(answer('a2', 'Tagged and pushed.')))
    act(() => emit({ kind: 'thread', key: 'run:r1' }))
    await screen.findByText('Tagged and pushed.')
    expect(readLeftOff('run:r1')).toEqual(AT_END)
    expect(marker()).toBeNull()
    focus.mockReturnValue(true)
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(marker()!.nextElementSibling).toHaveTextContent('Tagged and pushed.')
    expect(readLeftOff('run:r1')).toEqual({ item: 'a2', size: 'Tagged and pushed.'.length })
    // A hidden window is away too.
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    visibility('hidden')
    set(withItems(answer('a2', 'Tagged and pushed.'), answer('a3', 'CI is green.')))
    act(() => emit({ kind: 'thread', key: 'run:r1' }))
    await act(async () => {})
    expect(screen.queryByText('CI is green.')).toBeNull()
    expect(readLeftOff('run:r1')).toEqual({ item: 'a2', size: 'Tagged and pushed.'.length })
    hidden.mockRestore()
    visibility('visible')
    await screen.findByText('CI is green.')
    expect(marker()!.nextElementSibling).toHaveTextContent('CI is green.')
  })

  it('keeps the pre-hide marker when an older read finishes just after showing', async () => {
    const { fake, emit, set } = show(thread())
    await waitFor(() => expect(readLeftOff('run:r1')).toEqual(AT_END))
    const previous = deferred<SessionThread>()
    fake.sessions.thread.mockReturnValueOnce(previous.promise)
    await act(async () => emit({ kind: 'sessions' }))
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    visibility('hidden')
    set(withItems(answer('after', 'New while hidden')))
    await act(async () => emit({ kind: 'thread', key: 'run:r1' }))
    hidden.mockRestore()
    visibility('visible')
    await act(async () => previous.resolve(thread()))
    expect(marker()!.nextElementSibling).toHaveTextContent('New while hidden')
  })

  it('coming back with nothing new keeps the marker where it was', async () => {
    saveLeftOff('run:r1', AT_END)
    show(withItems(answer('a2', 'Tagged and pushed.')))
    await screen.findByText('Tagged and pushed.')
    expect(marker()!.nextElementSibling).toHaveTextContent('Tagged and pushed.')
    focus.mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('blur')))
    focus.mockReturnValue(true)
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(marker()!.nextElementSibling).toHaveTextContent('Tagged and pushed.')
  })

  it('nothing counts as seen while Settings covers the thread', async () => {
    const f = fakeBridge(thread())
    const view = (covered: boolean) => (
      <Covered.Provider value={covered}>
        <ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={vi.fn()} />
      </Covered.Provider>
    )
    const { rerender } = render(view(true))
    await screen.findByText('Done: the script now checks the tag first.')
    expect(readLeftOff('run:r1')).toBeNull()
    rerender(view(false))
    await waitFor(() => expect(readLeftOff('run:r1')).toEqual(AT_END))
  })

  it('keeps the most recent 500 sessions, and reads a damaged store as nothing seen, saying so', () => {
    for (let i = 0; i < 501; i++) saveLeftOff(`run:${i}`, { item: `item${i}`, size: i })
    expect(readLeftOff('run:0')).toBeNull()
    expect(readLeftOff('run:1')).toEqual({ item: 'item1', size: 1 })
    expect(readLeftOff('run:500')).toEqual({ item: 'item500', size: 500 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    localStorage.setItem('orbit.thread.leftOff', '{not json')
    expect(readLeftOff('run:1')).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cannot be read'))
    localStorage.setItem('orbit.thread.leftOff', '[]')
    expect(readLeftOff('run:1')).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('damaged'))
    warn.mockRestore()
  })
})

describe('markBefore', () => {
  const items: ThreadItem[] = [
    { kind: 'user', id: 'u1', text: 'Go', at: null },
    { kind: 'tools', id: 't1', calls: [{ name: 'Read', summary: 'a.ts' }] },
    { kind: 'assistant', id: 'a1', text: 'Done', at: null },
  ]
  it('is the item after the place, none at the end or without a place', () => {
    expect(markBefore({ item: 'u1', size: 2 }, items)).toBe('t1')
    expect(markBefore({ item: 'a1', size: 4 }, items)).toBeNull()
    expect(markBefore(null, items)).toBeNull()
  })
  it('is the place itself when it grew since, even at the end', () => {
    expect(markBefore({ item: 't1', size: 0 }, items)).toBe('t1')
    expect(markBefore({ item: 'a1', size: 2 }, items)).toBe('a1')
  })
  it('is none when the place is no longer in the thread', () => {
    expect(markBefore({ item: 'gone', size: 1 }, items)).toBeNull()
  })
})

describe("ThreadView: a session's unsent reply", () => {
  const OTHER: SessionRef = { type: 'outside', id: 'o2' }
  // As App shows a thread: one view per session, keyed by it, with the drafts held above it.
  function showSessions(drafts: Drafts) {
    const f = fakeBridge(thread())
    const at = (ref: SessionRef) => (
      <ThreadView key={sessionKey(ref)} bridge={f.bridge} sessionRef={ref} onShow={() => {}} drafts={drafts} />
    )
    const view = render(at(RUN_REF))
    const box = () => screen.findByRole('combobox', { name: 'Message' })
    return { ...f, view, box, open: async (ref: SessionRef) => (view.rerender(at(ref)), box()) }
  }

  const THIRD: SessionRef = { type: 'outside', id: 'o3' }
  /** Each held draft's text, by session key. */
  const texts = (drafts: Drafts) => Object.fromEntries([...drafts].map(([k, d]) => [k, d.text]))

  it('retires the suggestion when a reply finishes on a different mount', async () => {
    const { box, open, emit, set, fake } = showSessions(new Map())
    const sent = deferred<SessionRef>()
    fake.sessions.reply.mockReturnValueOnce(sent.promise)
    const suggested = 'Could you review the release checklist?'
    set(thread({
      contextualReply: { id: 'a', text: suggested },
      thread: { items: [{ kind: 'assistant', id: 'a', text: 'I can review the release checklist.', at: null }] },
    }))
    act(() => emit({ kind: 'thread', key: 'run:r1' }))
    await screen.findByText(suggested)
    fireEvent.change(await box(), { target: { value: 'Check the other items.' } })
    fireEvent.keyDown(await box(), { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledOnce())
    await open(OTHER)
    expect(await open(RUN_REF)).toHaveValue('Check the other items.')
    await act(async () => sent.resolve(RUN_REF))
    expect(await box()).toHaveValue('')
    expect(screen.queryByText(suggested)).toBeNull()
  })

  it('keeps a posted live reply from being suggested again after its draft is pruned', async () => {
    const drafts: Drafts = new Map()
    const { box, open, emit, set, fake, view } = showSessions(drafts)
    const initial = thread({
      contextualReply: { id: 'a', text: 'Could you review the release checklist?' },
      thread: { items: [{ kind: 'assistant', id: 'a', text: 'I can review the release checklist.', at: null }] },
      reply: { mode: 'continue', message: 'Sends into the live Claude session' },
    })
    const note = 'Waiting for the live session record'
    const posted: SessionThread = { ...initial, reply: { mode: 'continue', message: note, unconfirmedLiveReply: true } }
    const suggested = 'Could you review the release checklist?'
    fake.sessions.reply.mockImplementationOnce(async (ref) => {
      set(posted)
      return ref
    })
    set(initial)
    act(() => emit({ kind: 'thread', key: 'run:r1' }))
    await screen.findByText(suggested)
    const composer = await box()
    fireEvent.keyDown(composer, { key: 'Enter' })
    await waitFor(() => expect(composer).toHaveValue(''))
    expect(fake.sessions.reply).toHaveBeenCalledExactlyOnceWith(RUN_REF, suggested, [])

    const other = thread({
      ref: OTHER, run: null, answerComplete: true,
      contextualReply: { id: 'b', text: 'Could you draft a welcome email?' },
      thread: { items: [{ kind: 'assistant', id: 'b', text: 'I can draft a welcome email.', at: null }] },
    })
    view.rerender(<div />)
    set(other)
    await open(OTHER)
    await screen.findByText('Could you draft a welcome email?')
    expect(drafts.has(sessionKey(RUN_REF))).toBe(false)

    set(posted)
    const reopened = await open(RUN_REF)
    await screen.findByText(note)
    expect(screen.queryByText(suggested)).toBeNull()
    fireEvent.keyDown(reopened, { key: 'Enter' })
    expect(fake.sessions.reply).toHaveBeenCalledOnce()
    fireEvent.change(reopened, { target: { value: 'Check the packaging steps.' } })
    fireEvent.keyDown(reopened, { key: 'Enter' })
    await waitFor(() => expect(reopened).toHaveValue(''))
    expect(fake.sessions.reply).toHaveBeenNthCalledWith(2, RUN_REF, 'Check the packaging steps.', [])

    set({
      ...initial,
      contextualReply: { id: 'c', text: 'Could you verify the update flow?' },
      thread: { items: [{ kind: 'assistant', id: 'c', text: 'I can verify the update flow.', at: null }] },
    })
    act(() => emit({ kind: 'thread', key: 'run:r1' }))
    await screen.findByText('Could you verify the update flow?')
  })

  it("each session's box keeps its own unsent text across switching between them, and none shows in another's", async () => {
    const drafts: Drafts = new Map()
    const { box, open } = showSessions(drafts)
    fireEvent.change(await box(), { target: { value: 'For the run' } })
    expect(await open(OTHER)).toHaveValue('')
    fireEvent.change(await box(), { target: { value: 'For the other' } })
    expect(await open(RUN_REF)).toHaveValue('For the run')
    expect(await open(OTHER)).toHaveValue('For the other')
    // A box emptied and left holds nothing, and its entry goes once another session is opened: only the box on screen
    // and those left with something unsent are held.
    fireEvent.change(await box(), { target: { value: '' } })
    expect(await open(RUN_REF)).toHaveValue('For the run')
    expect(await open(THIRD)).toHaveValue('')
    expect(texts(drafts)).toEqual({ 'run:r1': 'For the run', 'outside:o3': '' })
  })

  it("a file attached in one session's box stays with that session", async () => {
    const drafts: Drafts = new Map()
    const { box, open } = showSessions(drafts)
    pasteFiles(await box(), [new File(['%PDF-1.7 report'], 'report.pdf', { type: 'application/pdf' })])
    await waitFor(() => expect(attachedFiles()).toEqual(['Remove report.pdf']))
    await open(OTHER)
    expect(attachedFiles()).toEqual([])
    await open(RUN_REF)
    expect(attachedFiles()).toEqual(['Remove report.pdf'])
  })

  it('a reply still out shows again in a box opened before it lands but cannot go twice; sent, it leaves nothing; failed, it stays', async () => {
    const drafts: Drafts = new Map()
    const { box, open, fake } = showSessions(drafts)
    const settle: Array<(err?: Error) => void> = []
    fake.sessions.reply.mockImplementation(
      (ref: SessionRef) => new Promise<SessionRef>((resolve, reject) => settle.push((err) => (err ? reject(err) : resolve(ref)))),
    )
    fireEvent.change(await box(), { target: { value: 'Ship it' } })
    fireEvent.keyDown(await box(), { key: 'Enter' })
    await waitFor(() => expect(settle).toHaveLength(1))
    await open(OTHER)
    // Back while the reply is still out: it shows, and Enter does not send it a second time.
    expect(await open(RUN_REF)).toHaveValue('Ship it')
    fireEvent.keyDown(await box(), { key: 'Enter' })
    expect(fake.sessions.reply).toHaveBeenCalledTimes(1)
    // It lands while another session is on screen; back, the box is empty.
    await open(OTHER)
    await act(async () => settle[0]!())
    expect(await open(RUN_REF)).toHaveValue('')

    fireEvent.change(await box(), { target: { value: 'Try again' } })
    fireEvent.keyDown(await box(), { key: 'Enter' })
    await waitFor(() => expect(settle).toHaveLength(2))
    await open(OTHER)
    await act(async () => settle[1]!(new Error('The session is not running')))
    expect(await open(RUN_REF)).toHaveValue('Try again')
  })

  it('a session that moves to a new ref takes its unsent text with it', async () => {
    const drafts: Drafts = new Map()
    const { box, open, emit } = showSessions(drafts)
    fireEvent.change(await box(), { target: { value: 'A follow-up' } })
    act(() => emit({ kind: 'thread', key: 'run:r1', movedTo: OTHER }))
    expect(texts(drafts)).toEqual({ 'outside:o2': 'A follow-up' })
    expect(await open(OTHER)).toHaveValue('A follow-up')
  })
})

describe('ThreadView: a new session in this card', () => {
  const TOP: SessionRef = { type: 'outside', id: 'top' }
  function showWithParent(parent: SessionRef | null = TOP, over: Partial<SessionThread> = {}, drafts?: Drafts) {
    const f = fakeBridge(thread(over))
    const extra = {
      childDefaults: vi.fn(async (ref: SessionRef) => ({
        parent: ref,
        provider: 'claude' as const,
        model: 'claude-opus-5-5',
        folder: '/Users/me/work/harbor',
        extraFolders: [] as string[],
        forkBlocked: { claude: null, codex: "Orbit cannot read this session's record to fork it" },
        live: false,
      })),
      start: vi.fn(async () => run({ id: 'child-1', provider: 'claude' })),
      folders: vi.fn(async () => ['/Users/me/notes']),
      chooseFolder: vi.fn(async () => null),
    }
    Object.assign(f.fake.sessions, extra)
    Object.assign(f.fake, { settings: { get: vi.fn(async () => null), set: vi.fn(async () => {}) } })
    const onShow = vi.fn()
    render(
      <CommandList.Provider value={async () => ({ commands: [{ name: 'compact', description: 'Compact the conversation', source: 'builtin' }], heldElsewhere: false })}>
        <ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={onShow} parent={parent} drafts={drafts} />
      </CommandList.Provider>,
    )
    return { ...f, extra, onShow }
  }

  it("the reply box's unsent text stays out of the New Child Session box and is back on Cancel", async () => {
    const drafts: Drafts = new Map()
    showWithParent(TOP, {}, drafts)
    fireEvent.change(await screen.findByRole('combobox', { name: 'Message' }), { target: { value: 'Half a reply' } })
    fireEvent.click(screen.getByRole('button', { name: 'New child session' }))
    await screen.findByText('New child session in this card')
    const childBox = screen.getByRole('combobox', { name: 'Message' })
    expect(childBox).toHaveValue('')
    fireEvent.change(childBox, { target: { value: 'A child prompt' } })
    expect(drafts.get('run:r1')?.text).toBe('Half a reply')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByText('New child session in this card')).not.toBeInTheDocument())
    expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue('Half a reply')
  })

  it('shows no New Child Session button when the session is on no card', async () => {
    showWithParent(null)
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByRole('button', { name: 'New child session' })).not.toBeInTheDocument()
  })

  it('keeps New Child Session out of the scrolling thread, so a long thread pinned to its end never hides it', async () => {
    showWithParent()
    const button = await screen.findByRole('button', { name: 'New child session' })
    const scroller = (el: Element) => el.closest('[class*="scroll"]')
    expect(scroller(await screen.findByRole('list', { name: 'Thread' }))).not.toBeNull()
    expect(scroller(button)).toBeNull()
  })

  it("hides this session's task list while the composer starts a new session", async () => {
    const steps = [{ text: 'Only step', status: 'in_progress' as const }]
    showWithParent(TOP, { tasks: { steps, turnOpen: true, jobs: [] } })
    expect(await screen.findByRole('region', { name: 'Tasks' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'New child session' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Message' })).toHaveAttribute('placeholder', 'Start a new child session in this card'))
    expect(screen.queryByRole('region', { name: 'Tasks' })).not.toBeInTheDocument()
  })

  it('opens the composer on the card top session, sends under it, and switches to the new tab', async () => {
    const { extra, fake, onShow } = showWithParent()
    fireEvent.click(await screen.findByRole('button', { name: 'New child session' }))
    await screen.findByText('New child session in this card')
    expect(extra.childDefaults).toHaveBeenCalledWith(TOP)
    expect(await screen.findByRole('button', { name: 'Folder: harbor' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Fork' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Fix the flaky test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() =>
      expect(extra.start).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Fix the flaky test', folder: '/Users/me/work/harbor', parent: { ref: TOP, fork: true } }),
      ),
    )
    expect(fake.sessions.reply).not.toHaveBeenCalled()
    await waitFor(() => expect(onShow).toHaveBeenCalledWith({ type: 'run', id: 'child-1' }))
  })

  it('consumes a child start before navigation settles and shows its focus error separately', async () => {
    const { extra, onShow } = showWithParent()
    const navigation = deferred()
    onShow.mockReturnValueOnce(navigation.promise)
    fireEvent.click(await screen.findByRole('button', { name: 'New child session' }))
    await screen.findByRole('button', { name: 'Folder: harbor' })
    const box = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'A child prompt' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(box).toHaveValue(''))
    expect(onShow).toHaveBeenCalledExactlyOnceWith({ type: 'run', id: 'child-1' })
    fireEvent.change(box, { target: { value: 'Another draft' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    await act(async () => navigation.reject(new Error('Could not focus the child thread')))
    expect(screen.getByText('Could not focus the child thread')).toBeInTheDocument()
    expect(box).toHaveValue('Another draft')
    expect(extra.start).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it("a new child session starts with the top session's extra folders", async () => {
    const { extra } = showWithParent()
    extra.childDefaults.mockResolvedValueOnce({ ...(await extra.childDefaults(TOP)), extraFolders: ['/Users/me/work/cypress'] })
    extra.childDefaults.mockClear()
    fireEvent.click(await screen.findByRole('button', { name: 'New child session' }))
    await screen.findByText('New child session in this card')
    expect(within(screen.getByRole('list', { name: 'Extra folders' })).getByRole('listitem')).toHaveTextContent('cypress')
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Carry on there' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(extra.start).toHaveBeenCalledWith(expect.objectContaining({ text: 'Carry on there', extraFolders: ['/Users/me/work/cypress'] })))
  })

  it('/clear opens a Fresh new child session in this card; on no card it is not offered', async () => {
    const { extra, fake } = showWithParent()
    await screen.findByRole('button', { name: 'New child session' })
    const box = () => screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box(), { target: { value: '/' } })
    await screen.findByRole('listbox', { name: 'Commands' })
    fireEvent.change(box(), { target: { value: '/clear' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByText('New child session in this card')
    expect(extra.childDefaults).toHaveBeenCalledWith(TOP)
    expect(screen.getByRole('radio', { name: 'Fresh' })).toHaveAttribute('aria-checked', 'true')
    expect(box()).toHaveValue('')
    expect(fake.sessions.reply).not.toHaveBeenCalled()
  })

  it('/clear on a session on no card goes as text', async () => {
    const { fake } = showWithParent(null)
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    const box = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: '/clear' } })
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledWith(RUN_REF, '/clear', []))
  })

  it('Cancel goes back to replying; a failed load says why', async () => {
    const { extra } = showWithParent()
    fireEvent.click(await screen.findByRole('button', { name: 'New child session' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('New child session in this card')).not.toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Message' })).toHaveAttribute('placeholder', 'Reply')
    extra.childDefaults.mockRejectedValueOnce(new Error('Unknown outside session top'))
    fireEvent.click(screen.getByRole('button', { name: 'New child session' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Unknown outside session top')
  })

  describe('an approval the session waits on where it runs', () => {
    const approval = (over: Partial<OutsideApproval> = {}): OutsideApproval => ({
      id: 'ap1',
      provider: 'claude',
      sessionId: 'sess-1',
      tool: 'Bash',
      details: ['rm -rf node_modules'],
      reason: 'Remove node_modules directory',
      cwd: '~/work/harbor',
      always: 'Bash(rm -rf node_modules) in this project (local settings)',
      cut: null,
      expandable: false,
      at: '2026-12-01T12:00:00.000Z',
      expiresAt: '2026-12-01T12:30:00.000Z',
      ...over,
    })

    it('shows the box above the composer with the exact command, and Always allow spelled out', async () => {
      show(thread({ ref: OUTSIDE_REF, run: null, approvals: [approval()] }), OUTSIDE_REF)
      const box = await screen.findByRole('region', { name: 'Waiting on you in the session' })
      expect(within(box).getByText('rm -rf node_modules')).toBeInTheDocument()
      expect(within(box).getByText('Remove node_modules directory')).toBeInTheDocument()
      expect(within(box).getByTestId('always-scope')).toHaveTextContent('Always allow: Bash(rm -rf node_modules) in this project (local settings)')
      expect(within(box).getByRole('button', { name: 'Allow once' })).toBeInTheDocument()
      expect(within(box).getByRole('button', { name: 'Always allow' })).toBeInTheDocument()
      expect(within(box).getByRole('button', { name: 'Deny' })).toBeInTheDocument()
      // Above the composer: in the dock, before the reply box.
      const composer = screen.getByRole('combobox', { name: 'Message' })
      expect(box.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('answers once: the choice goes to main, every button locks, and it says it was sent', async () => {
      const { fake } = show(thread({ ref: OUTSIDE_REF, run: null, approvals: [approval()] }), OUTSIDE_REF)
      fireEvent.click(await screen.findByRole('button', { name: 'Always allow' }))
      expect(await screen.findByText('Sent')).toBeInTheDocument()
      expect(fake.approvals.answer).toHaveBeenCalledWith('ap1', 'always', false)
      for (const name of ['Allow once', 'Always allow', 'Deny']) expect(screen.getByRole('button', { name })).toBeDisabled()
    })

    it('a Codex approval offers Allow once and Deny only; one no longer waiting says where to answer it', async () => {
      const { fake } = show(thread({ ref: OUTSIDE_REF, run: null, provider: 'codex', approvals: [approval({ provider: 'codex', always: null })] }), OUTSIDE_REF)
      expect(await screen.findByRole('button', { name: 'Allow once' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull()
      fake.approvals.answer.mockResolvedValueOnce({ ok: false, reason: 'gone' })
      fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
      expect(await screen.findByText('No longer waiting: answer it in Codex')).toBeInTheDocument()
      expect(fake.approvals.answer).toHaveBeenCalledWith('ap1', 'deny', false)
    })

    it('a cut input says so, and Allow stays off until the full input is open; Deny works at once', async () => {
      const { fake } = show(
        thread({
          ref: OUTSIDE_REF,
          run: null,
          approvals: [approval({ details: ['x'.repeat(20)], cut: 'Input truncated, 1000 more characters', expandable: true })],
        }),
        OUTSIDE_REF,
      )
      fake.approvals.full.mockResolvedValueOnce(`${'x'.repeat(1020)}\n\nRemove node_modules directory`)
      expect(await screen.findByRole('note')).toHaveTextContent('Input truncated, 1000 more characters')
      expect(screen.getByRole('button', { name: 'Allow once' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Always allow' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()
      fireEvent.click(screen.getByRole('button', { name: 'Show full input' }))
      // Fetched from main only now, not with every thread read.
      const fullInput = await screen.findByTestId('full-input')
      expect(fullInput.textContent).toBe(`${'x'.repeat(1020)}\n\nRemove node_modules directory`)
      // Shown as code in a box that scrolls from the keyboard, read as the input itself (no label over it).
      expect(fullInput.tagName).toBe('PRE')
      expect(fullInput).toHaveAttribute('tabindex', '0')
      expect(fullInput).not.toHaveAttribute('aria-label')
      expect(fake.approvals.full).toHaveBeenCalledWith('ap1')
      expect(screen.queryByRole('note')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
      expect(await screen.findByText('Sent')).toBeInTheDocument()
      expect(fake.approvals.answer).toHaveBeenCalledWith('ap1', 'allow', true)
    })

    it('keeps a session-only grant disabled until the complete request is visible', async () => {
      const a = approval({ always: 'Mode acceptEdits for this session', sessionOnly: true, cut: 'Input truncated', expandable: true })
      const { fake } = show(thread({ ref: OUTSIDE_REF, run: null, approvals: [a] }), OUTSIDE_REF)
      fake.approvals.full.mockResolvedValueOnce('Full request')
      const session = await screen.findByRole('button', { name: 'Allow for session' })
      expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull()
      expect(session).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: 'Show full input' }))
      await screen.findByTestId('full-input')
      fireEvent.click(session)
      expect(fake.approvals.answer).toHaveBeenCalledWith('ap1', 'always', true)
    })

    it('an input too long to show offers only Deny, and says to allow it in the app', async () => {
      show(thread({ ref: OUTSIDE_REF, run: null, approvals: [approval({ cut: 'Input too long to show in full (300000 more characters)', expandable: false })] }), OUTSIDE_REF)
      expect(await screen.findByRole('note')).toHaveTextContent('Input too long to show in full (300000 more characters). Allow it in Claude')
      expect(screen.queryByRole('button', { name: 'Show full input' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Allow once' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()
    })

    it('a full input that is gone by the time it is asked for says so, and Allow stays off', async () => {
      const { fake } = show(thread({ ref: OUTSIDE_REF, run: null, approvals: [approval({ cut: 'Input truncated, 5 more characters', expandable: true })] }), OUTSIDE_REF)
      fake.approvals.full.mockResolvedValueOnce(null)
      fireEvent.click(await screen.findByRole('button', { name: 'Show full input' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('No longer waiting: answer it in Claude')
      expect(screen.getByRole('button', { name: 'Allow once' })).toBeDisabled()
    })

    it('a failed send unlocks the box to try again', async () => {
      const { fake } = show(thread({ ref: OUTSIDE_REF, run: null, approvals: [approval()] }), OUTSIDE_REF)
      fake.approvals.answer.mockRejectedValueOnce(new Error('ipc down'))
      fireEvent.click(await screen.findByRole('button', { name: 'Allow once' }))
      expect(await screen.findByText('Could not send. Try again.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Allow once' })).toBeEnabled()
    })

    it('shows untrusted text as text, never as markup', async () => {
      show(thread({ ref: OUTSIDE_REF, run: null, approvals: [approval({ details: ['echo <img src=x onerror=alert(1)>'] })] }), OUTSIDE_REF)
      expect(await screen.findByText('echo <img src=x onerror=alert(1)>')).toBeInTheDocument()
      expect(document.querySelector('img[src="x"]')).toBeNull()
    })

    it('goes when the session moves on (main stops listing it)', async () => {
      const { emit, set } = show(thread({ ref: OUTSIDE_REF, run: null, approvals: [approval()] }), OUTSIDE_REF)
      expect(await screen.findByRole('region', { name: 'Waiting on you in the session' })).toBeInTheDocument()
      set(thread({ ref: OUTSIDE_REF, run: null, approvals: [] }))
      act(() => emit({ kind: 'sessions' }))
      await waitFor(() => expect(screen.queryByRole('region', { name: 'Waiting on you in the session' })).toBeNull())
    })
  })
})

describe('ThreadView rename', () => {
  const SYNC_TEXT = /Syncs to|Renaming in|Not renamed in|Renamed in Orbit only/

  /** Clicks the title and returns the field it turned into. */
  const openEdit = async (title = 'Tidy the release script') => {
    const heading = await screen.findByRole('heading', { name: title })
    fireEvent.click(within(heading).getByRole('button', { name: title }))
    return screen.getByRole('textbox', { name: 'Session name' }) as HTMLInputElement
  }

  it('clicking the title opens a field holding it, all selected, at the heading type; Enter saves through the bridge', async () => {
    const { fake } = show(thread())
    const field = await openEdit()
    expect(field.value).toBe('Tidy the release script')
    expect(document.activeElement).toBe(field)
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 'Tidy the release script'.length])
    expect(field.closest('[data-size]')!.className).toMatch(/titleField/)
    // The heading is gone while the field is open.
    expect(screen.queryByRole('heading', { name: 'Tidy the release script' })).toBeNull()
    fireEvent.change(field, { target: { value: '  Release script cleanup  ' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.rename).toHaveBeenCalledTimes(1))
    expect(fake.sessions.rename).toHaveBeenCalledWith(RUN_REF, 'Release script cleanup')
    expect(screen.queryByRole('textbox', { name: 'Session name' })).toBeNull()
  })

  it('leaving the field saves too, once', async () => {
    const { fake } = show(thread({ ref: OUTSIDE_REF, run: null }), OUTSIDE_REF)
    const field = await openEdit()
    fireEvent.change(field, { target: { value: 'Release script cleanup' } })
    fireEvent.blur(field)
    await waitFor(() => expect(fake.sessions.rename).toHaveBeenCalledWith(OUTSIDE_REF, 'Release script cleanup'))
    expect(fake.sessions.rename).toHaveBeenCalledTimes(1)
  })

  it('Escape cancels: no rename, and the heading is back with the old title', async () => {
    const { fake } = show(thread())
    const field = await openEdit()
    fireEvent.change(field, { target: { value: 'Something else' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Session name' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'Tidy the release script' })).toBeInTheDocument()
    expect(fake.sessions.rename).not.toHaveBeenCalled()
  })

  it('an empty, blank or unchanged name cancels without calling rename', async () => {
    const { fake } = show(thread())
    for (const value of ['', '   ', 'Tidy the release script', '  Tidy the release script ']) {
      const field = await openEdit()
      fireEvent.change(field, { target: { value } })
      fireEvent.keyDown(field, { key: 'Enter' })
      expect(screen.getByRole('heading', { name: 'Tidy the release script' })).toBeInTheDocument()
    }
    expect(fake.sessions.rename).not.toHaveBeenCalled()
  })

  it('a rename that fails says why under the header', async () => {
    const { fake } = show(thread())
    fake.sessions.rename.mockRejectedValueOnce(new Error('A session name is at most 200 characters'))
    const field = await openEdit()
    fireEvent.change(field, { target: { value: 'New name' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('A session name is at most 200 characters')
    // The title stays a button to try again.
    expect(within(screen.getByRole('heading', { name: 'Tidy the release script' })).getByRole('button')).toBeEnabled()
  })

  it('a session with no provider session yet has a plain title, not a rename button', async () => {
    show(thread({ renamable: false }))
    const heading = await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(within(heading).queryByRole('button')).toBeNull()
  })

  it.each([
    ['claude', { state: 'queued', error: null }, 'Syncs to Claude when the session is next open', 'tertiary'],
    ['claude', { state: 'sending', error: null }, 'Renaming in Claude\u2026', 'tertiary'],
    ['codex', { state: 'sending', error: null }, 'Renaming in Codex\u2026', 'tertiary'],
    ['claude', { state: 'failed', error: 'Claude did not confirm the rename' }, 'Not renamed in Claude: Claude did not confirm the rename', 'destructive'],
    ['codex', { state: 'failed', error: 'app-server closed' }, 'Not renamed in Codex: app-server closed', 'destructive'],
  ] as const)('a %s session whose rename is %o reads "%s" under the title', async (provider, sync, text, tone) => {
    show(thread({ provider, sync }))
    const line = await screen.findByText(text)
    expect(line.tagName).toBe('P')
    expect(line.style.getPropertyValue('--text-color')).toContain(tone)
    // One line only, between the title row and the status line.
    expect(screen.getAllByText(SYNC_TEXT)).toHaveLength(1)
    const header = line.closest('header')!
    const lines = Array.from(header.querySelectorAll(':scope > p')).map((p) => p.textContent)
    expect(lines[0]).toBe(text)
    expect(lines[1]).toMatch(/^Finished/)
  })

  it('no sync line when the name is where it should be', async () => {
    show(thread())
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByText(SYNC_TEXT)).toBeNull()
  })

  it('says Orbit only right after a rename that returned orbitOnly, and only then', async () => {
    const { fake } = show(thread())
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByText(SYNC_TEXT)).toBeNull()
    // A rename the app took says nothing.
    let field = await openEdit()
    fireEvent.change(field, { target: { value: 'First name' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.rename).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(SYNC_TEXT)).toBeNull()
    // One kept in Orbit says so.
    fake.sessions.rename.mockResolvedValueOnce({ orbitOnly: true, why: 'this session is not in Claude desktop' })
    field = await openEdit()
    fireEvent.change(field, { target: { value: 'Second name' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(await screen.findByText('Renamed in Orbit only: this session is not in Claude desktop')).toBeInTheDocument()
    // The next rename that reaches the app clears it.
    field = await openEdit()
    fireEvent.change(field, { target: { value: 'Third name' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.rename).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.queryByText(SYNC_TEXT)).toBeNull())
  })

  it("says the why main gave for a rename kept in Orbit (Gemini's, not Claude desktop's)", async () => {
    const { fake } = show(thread({ provider: 'gemini' }))
    fake.sessions.rename.mockResolvedValueOnce({ orbitOnly: true, why: PROVIDER_TRAITS.gemini.renameStaysInOrbit! })
    const field = await openEdit()
    fireEvent.change(field, { target: { value: 'Second name' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(await screen.findByText('Renamed in Orbit only: Gemini takes no renames from Orbit')).toBeInTheDocument()
  })
})

describe('ThreadView: pinning its card', () => {
  const TOP: SessionRef = { type: 'outside', id: 'top' }
  function showWithCard(pinned: boolean, onPin = vi.fn(async (_pinned: boolean) => {})) {
    const f = fakeBridge(thread())
    const card = { done: false, onSetDone: vi.fn(async () => {}), pinned, onPin }
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={() => {}} parent={TOP} card={card} />)
    return { card, onPin }
  }

  it('sits between New child session and the done check', async () => {
    showWithCard(false)
    const child = await screen.findByRole('button', { name: 'New child session' })
    const pin = screen.getByRole('button', { name: 'Pin Tidy the release script' })
    const done = screen.getByRole('button', { name: 'Mark done' })
    expect(child.compareDocumentPosition(pin) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(pin.compareDocumentPosition(done) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('pins an unpinned card', async () => {
    const { onPin } = showWithCard(false)
    const pin = await screen.findByRole('button', { name: 'Pin Tidy the release script' })
    expect(pin).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(pin)
    await waitFor(() => expect(onPin).toHaveBeenCalledWith(true))
  })

  it('shows a pinned card as pressed and unpins it', async () => {
    const { onPin } = showWithCard(true)
    const pin = await screen.findByRole('button', { name: 'Unpin Tidy the release script' })
    expect(pin).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(pin)
    await waitFor(() => expect(onPin).toHaveBeenCalledWith(false))
  })

  it('says why a pin failed', async () => {
    showWithCard(false, vi.fn(async () => Promise.reject(new Error('Could not save the board'))))
    fireEvent.click(await screen.findByRole('button', { name: 'Pin Tidy the release script' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the board')
  })

  it('shows the latest failure: a done check that fails after a failed pin says its own reason', async () => {
    const f = fakeBridge(thread())
    const card = {
      done: false,
      onSetDone: vi.fn(async () => Promise.reject(new Error('Could not mark it done'))),
      pinned: false,
      onPin: vi.fn(async () => Promise.reject(new Error('Could not save the board'))),
    }
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={() => {}} parent={TOP} card={card} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Pin Tidy the release script' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the board')
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not mark it done'))
  })

  it("names the group when the pin is its group's card", async () => {
    const f = fakeBridge(thread())
    const card = { done: false, onSetDone: vi.fn(async () => {}), pinTitle: 'Ops', pinned: false, onPin: vi.fn(async () => {}) }
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={() => {}} parent={TOP} card={card} />)
    expect(await screen.findByRole('button', { name: 'Pin Ops' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pin Tidy the release script' })).not.toBeInTheDocument()
  })

  it("shows no done check for a card that is never done (the dot's), and keeps its pin", async () => {
    const f = fakeBridge(thread())
    const card = { done: false, pinned: true, onPin: vi.fn(async () => {}) }
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={() => {}} parent={TOP} card={card} />)
    expect(await screen.findByRole('button', { name: 'Unpin Tidy the release script' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark done' })).not.toBeInTheDocument()
  })

  it('shows no pin when the session is on no card', async () => {
    const f = fakeBridge(thread())
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={() => {}} />)
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByRole('button', { name: /^(Un)?[Pp]in / })).not.toBeInTheDocument()
  })
})

describe("ThreadView's session cost", () => {
  const cost = (usd: number): SessionCost => ({ usd, unpriced: [], partial: false })
  const costChip = () => screen.findByRole('group', { name: /^Session cost/ })

  it("shows the session's cost in its composer, its side sessions' added as its card adds them", async () => {
    const f = fakeBridge(thread({ cost: cost(5.2) }))
    render(<ThreadView bridge={f.bridge} sessionRef={RUN_REF} onShow={() => {}} sideCosts={[cost(1.6), undefined]} />)
    expect(await costChip()).toHaveTextContent(/^\$6\.80$/)
    expect(await costChip()).toHaveAccessibleName('Session cost: $6.80 at API prices, side sessions included')
  })

  it('shows none while the session has no cost read', async () => {
    show(thread())
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByRole('group', { name: /^Session cost/ })).toBeNull()
  })

  // Main tells a cost change as row data: 'outside' (the board lists) and 'sessions' (a run's thread view).
  it("reads a run's cost again on a sessions broadcast", async () => {
    const { set, emit } = show(thread({ cost: cost(1) }))
    expect(await costChip()).toHaveTextContent(/^\$1\.00$/)
    set(thread({ cost: cost(2.5) }))
    act(() => emit({ kind: 'sessions' }))
    await waitFor(async () => expect(await costChip()).toHaveTextContent(/^\$2\.50$/))
  })

  it("reads an outside session's cost again on an outside broadcast", async () => {
    const { set, emit } = show(thread({ ref: OUTSIDE_REF, run: null }), OUTSIDE_REF)
    await screen.findByRole('heading', { name: 'Tidy the release script' })
    expect(screen.queryByRole('group', { name: /^Session cost/ })).toBeNull()
    set(thread({ ref: OUTSIDE_REF, run: null, cost: cost(0.004) }))
    act(() => emit({ kind: 'outside' }))
    await waitFor(async () => expect(await costChip()).toHaveTextContent(/^<\$0\.01$/))
  })
})

describe('ThreadView: Add to a shift', () => {
  const link = (role: ShiftLink['role'], label = 'Night shift: Working'): ShiftLink => ({ shiftRunId: 'run-night', role, label })
  const noLink = (): ThreadShift => ({ link: null, onView: vi.fn(), onOpenShifts: vi.fn() })
  const showWith = (t: SessionThread, shift: ThreadShift | null = noLink()) => {
    const f = fakeBridge(t)
    const add = vi.fn(async ({ sourceRunId: _, ...item }: NewShiftItem): Promise<ShiftItem> => ({ ...item, id: 'item-new' }))
    Object.assign(f.fake, { shifts: { add } })
    const view = render(<ThreadView bridge={f.bridge} sessionRef={t.ref} onShow={vi.fn()} shift={shift} />)
    return { ...f, add, view, shift }
  }
  const addButton = () => screen.queryByRole('button', { name: 'Add to a shift' })
  const box = () => screen.getByRole('combobox', { name: 'Message' })

  it('is offered beside Stop while a turn runs, a tab stop like the rest, and Enter still sends', async () => {
    const { fake } = showWith(thread({ title: 'Busy one', working: true, status: { text: 'Working', tone: 'tertiary' } }))
    await screen.findByRole('heading', { name: 'Busy one' })
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
    const button = addButton()!
    expect(button).toBeEnabled()
    expect(button).not.toHaveAttribute('tabindex', '-1')
    fireEvent.change(box(), { target: { value: 'One more thing' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(fake.sessions.reply).toHaveBeenCalledTimes(1))
  })

  it('adds the box’s words to Night shift in the session’s folder, linked to it, empties the box and says so with a link to Shifts', async () => {
    const { add, shift } = showWith(thread({ title: 'Fresh one' }))
    await screen.findByRole('heading', { name: 'Fresh one' })
    fireEvent.change(box(), { target: { value: '  Finish the export tests  ' } })
    fireEvent.click(addButton()!)
    await waitFor(() =>
      expect(add).toHaveBeenCalledExactlyOnceWith({
        task: 'Finish the export tests',
        folder: '/work/project',
        model: null,
        effort: null,
        check: '',
        sourceRunId: 'r1',
        groupId: 'night',
      }),
    )
    await waitFor(() => expect(box()).toHaveValue(''))
    const added = await screen.findByRole('status')
    expect(added).toHaveTextContent('Added to Night shift')
    fireEvent.click(within(added).getByRole('button', { name: 'Open Shifts' }))
    expect(shift!.onOpenShifts).toHaveBeenCalledTimes(1)
  })

  it('with an empty box, asks the shift to continue the work in this session', async () => {
    const { add } = showWith(thread({ title: 'Fresh one', thread: { items: [] } }))
    await screen.findByRole('heading', { name: 'Fresh one' })
    fireEvent.click(addButton()!)
    await waitFor(() => expect(add).toHaveBeenCalledWith(expect.objectContaining({ task: 'Continue the work in this session', sourceRunId: 'r1' })))
  })

  it('a refused add says why and keeps the words in the box', async () => {
    const { add } = showWith(thread({ title: 'Fresh one' }))
    add.mockRejectedValueOnce(new Error('Choose a folder'))
    await screen.findByRole('heading', { name: 'Fresh one' })
    fireEvent.change(box(), { target: { value: 'Finish the export tests' } })
    fireEvent.click(addButton()!)
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a folder')
    expect(box()).toHaveValue('Finish the export tests')
    expect(screen.queryByText('Added to Night shift')).toBeNull()
  })

  it.each([
    ['a shift’s own session', thread({ title: 'No shift' }), { ...noLink(), link: link('worker') }],
    ['the dot', thread({ title: 'No shift', provider: 'dot', run: run({ id: 'r1', provider: 'dot' }) }), noLink()],
    // An item links back to its thread by the run Orbit drives: one from a session Orbit only observes would link to nothing.
    ['a session Orbit only observes', thread({ title: 'No shift', ref: OUTSIDE_REF, run: null }), noLink()],
    ['no shift context at all', thread({ title: 'No shift' }), null],
  ] as const)('is not offered on %s', async (_, t, shift) => {
    showWith(t, shift)
    await screen.findByRole('heading', { name: 'No shift' })
    expect(box()).toBeInTheDocument()
    expect(addButton()).toBeNull()
  })

  it('a shift’s own session says so with its run’s state, and View shift opens the run', async () => {
    const shift = { ...noLink(), link: link('worker') }
    showWith(thread({ title: 'Worker' }), shift)
    const strip = await screen.findByRole('region', { name: 'Shift' })
    expect(strip).toHaveTextContent('Shift session·Night shift: Working')
    fireEvent.click(within(strip).getByRole('button', { name: 'View shift' }))
    expect(shift.onView).toHaveBeenCalledExactlyOnceWith('run-night')
    expect(within(strip).queryByRole('button', { name: 'Take over' })).toBeNull()
  })

  it('the thread work was added from says so, and still offers Add to a shift', async () => {
    showWith(thread({ title: 'Source' }), { ...noLink(), link: link('source', 'Night shift: Done') })
    const strip = await screen.findByRole('region', { name: 'Shift' })
    expect(strip).toHaveTextContent('Added to a shift·Night shift: Done')
    expect(addButton()).toBeInTheDocument()
  })
})

it('runs a watched command explicitly and keeps the failure available for a handoff', async () => {
  const { fake, emit } = show(thread())
  const box = await screen.findByRole('combobox', { name: 'Message' })
  fireEvent.change(box, { target: { value: '!npm test' } })
  fireEvent.click(screen.getByRole('button', { name: 'Watch' }))
  await waitFor(() => expect(fake.sessions.shell).toHaveBeenCalledWith(RUN_REF, 'npm test', true))
  const check = { watched: true as const, command: 'npm test', id: 'test', running: false, exitCode: 7, stdout: '', stderr: 'fail', stopped: false, signal: null, error: null }
  act(() => emit({ kind: 'shells', key: 'run:r1', shells: [check] }))
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
  expect(fake.sessions.dismissCheck).toHaveBeenCalledWith(RUN_REF, 'test')
  expect(fake.sessions.reply).not.toHaveBeenCalled()
})

it('switches the transcript style without a history read, losing draft text or closing tools', async () => {
  const data = thread()
  const at = '2026-01-01T08:01:02.000Z'
  const user = data.thread!.items[0]!
  if (user.kind !== 'user') throw new Error('expected user message')
  user.at = at
  const { bridge, fake } = fakeBridge(data)
  const set = vi.fn(async (_key: string, value: string) => applyAppearance(JSON.parse(value)))
  Object.assign(bridge, { settings: { get: vi.fn(async () => JSON.stringify({ text: 'paper' })), set } })
  applyAppearance({ text: 'paper' })
  try {
    render(
      <>
        <AppearanceButton settings={bridge.settings} />
        <ThreadView bridge={bridge} sessionRef={RUN_REF} onShow={vi.fn()} />
      </>,
    )
    const list = await screen.findByRole('list', { name: 'Thread' })
    const message = list.querySelector('[data-thread-message="u1"]')!
    expect(message).toHaveAttribute('data-clock', new Date(at).toTimeString().slice(0, 8))
    expect(list.querySelector('[data-thread-message="a1"]')).not.toHaveAttribute('data-clock')
    const fold = within(list).getAllByRole('button', { expanded: false })[0]!
    fireEvent.click(fold)
    const box = screen.getByRole('combobox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Keep my draft' } })
    const width = screen.getByRole('button', { name: 'Wide' }).getAttribute('aria-pressed')
    const reads = fake.sessions.thread.mock.calls.length
    expect(screen.queryByRole('combobox', { name: 'Conversation style' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Appearance' }))
    const picker = screen.getByRole('combobox', { name: 'Conversation style' })
    for (const conversation of ['trace', 'shell', 'chat']) {
      fireEvent.change(picker, { target: { value: conversation } })
      await waitFor(() => expect(document.documentElement.dataset.conversation).toBe(conversation))
      expect(picker).toHaveValue(conversation)
      expect(set).toHaveBeenLastCalledWith('appearance', JSON.stringify({ text: 'paper', conversation }))
      expect(screen.getByRole('list', { name: 'Thread' })).toBe(list)
      expect(fold).toHaveAttribute('aria-expanded', 'true')
      expect(box).toHaveValue('Keep my draft')
      expect(screen.getByRole('button', { name: 'Wide' })).toHaveAttribute('aria-pressed', width)
    }
    expect(fake.sessions.thread.mock.calls).toHaveLength(reads)
  } finally {
    act(() => applyAppearance({}))
  }
})
