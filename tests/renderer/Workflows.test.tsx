import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { deferred } from '../deferred'
import { newDraft, updateDraft } from '../../src/renderer/composer/drafts'
import { LINKS_CHANGED } from '../../src/renderer/links/changeLink'
import { Covered } from '../../src/renderer/state/covered'
import { Workflows } from '../../src/renderer/plan/Workflows'
import { outsideRow } from './helpers'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { usePlanLinks } from '../../src/renderer/plan/usePlanLinks'
import { bindReplySession, reserveReviewedReply, reviewedReplyLocked, type WorkflowDraftHandler } from '../../src/renderer/plan/WorkflowState'
import type { InboxReply, ReplyOriginal } from '../../src/shared/planWorkflows'

const meeting = { id: 'morning', title: 'Guide review' }
const session = 'orbit://session/codex/reply-test'
const inbox: InboxReply[] = [
  {
    source: 'fixture-mail', account: 'guide@example.test', conversationId: 'guide',
    recipient: 'editor@example.test', originalVersion: 'v1',
    subject: 'Field guide', excerpt: 'Please review the draft.', draft: 'I can review this week.',
  },
  {
    source: 'fixture-mail', account: 'personal@example.test', conversationId: 'guide',
    recipient: 'friend@example.test', originalVersion: 'v4',
    subject: 'Books for Friday', excerpt: 'Would you bring them?', draft: 'Yes, I will bring the books.',
  },
  {
    source: 'fixture-mail', account: 'guide@example.test', conversationId: 'images',
    recipient: 'illustrator@example.test', originalVersion: 'v1',
    subject: 'Illustrations', excerpt: 'Which size?', draft: 'Please use the smaller size.',
  },
]

const envelope = (payload: object) => JSON.stringify({ protocol: 'orbit-plan/v1', ...payload })
const inboxResult = (conversations: InboxReply[] = inbox, note = '') => envelope({ kind: 'inbox', conversations, note })
const choice = ({ source, account, conversationId }: ReplyOriginal) => JSON.stringify([source, account, conversationId])
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const disclosure = (name: string) => fireEvent.click(screen.getByText(name, { selector: 'summary' }))

const rows = [
  outsideRow({ provider: 'codex', id: 'reply-test', title: 'Reply test' }),
  outsideRow({ provider: 'codex', id: 'manual-choice', title: 'Manual choice' }),
  outsideRow({ provider: 'claude', id: 'other-reply', title: 'Other reply' }),
]
const sessions = {
  rows,
  sessionName: ({ ref }: { ref: string }) => rows.find(row => row.id === ref)?.title ?? null,
}
function choose(title = 'Reply test') {
  if (screen.queryByRole('button', { name: 'Change session' })) click('Change session')
  fill('Find a session', title)
  click(new RegExp('^' + title + ' ·'))
}

function setup(links?: ReturnType<typeof createFixtureBridge>['links']) {
  const onDraft = vi.fn<WorkflowDraftHandler>()
  const onSourceConsumed = vi.fn()
  const view = (sourceText?: string, selected = meeting, sourceUrl = session, meetings = [meeting, selected]) => (
    <Workflows links={links} sessions={sessions} onDraft={onDraft} meeting={selected} meetings={meetings} sourceText={sourceText} sourceUrl={sourceUrl} onSourceConsumed={onSourceConsumed} />
  )
  const app = render(view())
  return { ...app, view, onDraft, onSourceConsumed }
}

/** The fixture can return access failures or a changed original. It never calls any provider. */
function mockOriginalCheck(prompt: string, current: ReplyOriginal | null) {
  const shape = JSON.parse(prompt.split('\n\n').at(-2)!)
  expect(shape.kind).toBe('original-check')
  return envelope({ kind: shape.kind, requestId: shape.requestId, current })
}

beforeEach(() => localStorage.clear())
afterEach(() => vi.unstubAllGlobals())

it('binds a late ID once to the exact original without replacing a manual choice', () => {
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  click('Draft a new session')
  const target = app.onDraft.mock.lastCall![2]
  if (typeof target !== 'object') throw new Error('Missing reply target')
  const api = createFixtureBridge({}).links!
  const resolve = vi.fn((_id: string) => undefined as ReturnType<typeof outsideRow> | undefined)
  const hook = renderHook(revision => usePlanLinks(api, resolve, revision), { initialProps: 0 })
  // Before the picker, an incomplete pasted link could be saved after each keystroke.
  const storageKey = 'orbit.plan.workflows.v1.reply.' + target.key
  localStorage.setItem(storageKey, JSON.stringify({ ...JSON.parse(localStorage.getItem(storageKey)!), session: 'orbit://session/' }))
  act(() => hook.result.current.started('first', target))
  expect(resolve).toHaveBeenCalledExactlyOnceWith('first')
  expect(screen.getByLabelText('Find a session')).toHaveValue('')
  resolve.mockReturnValue(outsideRow({ provider: 'codex', id: 'reply-test' }))
  hook.rerender(1)
  hook.rerender(2)
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('button', { name: 'Reply test' })).toBeVisible()
  choose('Manual choice')
  act(() => hook.result.current.started('second', target))
  expect(screen.getByRole('button', { name: 'Manual choice' })).toBeVisible()
  expect(hook.result.current.error).toMatch(/reply changed/)
})

it('imports three independent drafts explicitly, revises one, and preserves offline edits and the selected meeting link', () => {
  const app = setup()
  expect(screen.queryByRole('button')).toBeNull()
  app.rerender(app.view(inboxResult()))
  expect(screen.queryByLabelText('Reply draft')).toBeNull()
  click('Import selected result')
  expect(app.onSourceConsumed).toHaveBeenCalledTimes(1)
  expect(screen.getAllByRole('option')).toHaveLength(3)
  const write = vi.spyOn(localStorage, 'setItem')
  try {
    fill('Reply draft', 'I will review it Thursday.')
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.lastCall![0]).toContain('fixture-mail')
    expect(write.mock.lastCall![1]).not.toContain('Would you bring them?')
  } finally {
    write.mockRestore()
  }
  click('Link to Guide review')
  choose()
  disclosure('Request a revision')
  fill('Revision instructions', 'Ask when the final version is due.')
  click('Draft revision request')
  click('Change session')
  click('Cancel')
  choose()
  expect(screen.getByText('Waiting for a revision result.')).toBeVisible()
  const [revision, revisionSession] = app.onDraft.mock.lastCall!
  expect(revisionSession).toBe(session)
  const shape = JSON.parse(revision.split('\n\n').at(-2)!)
  const data = JSON.parse(revision.split('\n\n').at(-1)!)
  expect(data).toMatchObject({ session, draft: 'I will review it Thursday.', instructions: 'Ask when the final version is due.' })
  expect(revision).not.toContain('Would you bring them?')
  fill('Conversation', choice(inbox[1]!))
  expect(screen.getByLabelText('Reply draft')).toHaveValue(inbox[1]!.draft)
  app.rerender(app.view(envelope({ kind: 'revision', requestId: shape.requestId, draft: 'Thursday works. When is the final due?' })))
  click('Import selected result')
  expect(screen.getByLabelText('Reply draft')).toHaveValue('Thursday works. When is the final due?')
  expect(screen.getByText('Linked in Plan to Guide review')).toBeVisible()
  fill('Conversation', choice(inbox[1]!))
  choose()
  expect(screen.getByText(/This session belongs to another reply/)).toBeVisible()
  disclosure('Request a revision')
  fill('Revision instructions', 'Use a shorter reply.')
  expect(screen.getByRole('button', { name: 'Draft revision request' })).toBeDisabled()
  choose('Other reply')
  expect(screen.getByRole('button', { name: 'Draft revision request' })).toBeEnabled()
  fill('Conversation', choice(inbox[0]!))
  app.rerender(app.view(inboxResult([], 'Fixture email access is unavailable.')))
  click('Import selected result')
  expect(screen.getByRole('status')).toHaveTextContent('Fixture email access is unavailable.')
  app.unmount()
  render(app.view(inboxResult()))
  click('Import selected result')
  expect(screen.getByLabelText('Reply draft')).toHaveValue('Thursday works. When is the final due?')
  disclosure('Request a revision')
  expect(screen.getByLabelText('Revision instructions')).toHaveValue('Ask when the final version is due.')
  expect(app.onDraft).toHaveBeenCalledTimes(1)
})

it('requires a new check after a change or cancellation, and stages one reviewed approval per original', () => {
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  choose()
  disclosure('Review send')
  const freshCheck = (current: ReplyOriginal | null) => {
    click('Draft original check')
    app.rerender(app.view(mockOriginalCheck(app.onDraft.mock.lastCall![0], current)))
    click('Import selected result')
  }
  click('Draft original check')
  const unavailable = mockOriginalCheck(app.onDraft.mock.lastCall![0], null)
  app.rerender(app.view(unavailable, meeting, 'orbit://session/codex/unrelated'))
  click('Import selected result')
  expect(screen.getByRole('alert')).toHaveTextContent('linked reply session')
  expect(screen.queryByRole('button', { name: 'Draft send approval request' })).toBeNull()
  app.rerender(app.view(unavailable))
  click('Import selected result')
  expect(screen.getByRole('alert')).toHaveTextContent('could not verify the original')
  expect(screen.queryByRole('button', { name: 'Draft send approval request' })).toBeNull()

  const changed = { ...inbox[0]!, originalVersion: 'v2', excerpt: 'Please review the revised guide.' }
  freshCheck(changed)
  expect(screen.getByRole('alert')).toHaveTextContent('changed')
  expect(screen.getByRole('button', { name: 'Draft original check' })).toBeDisabled()
  app.rerender(app.view(inboxResult([changed])))
  click('Import selected result')
  click('Use this original and keep my draft')
  expect(screen.getByLabelText('Reply draft')).toHaveValue(inbox[0]!.draft)

  freshCheck(changed)
  expect(screen.getByRole('button', { name: 'Draft send approval request' })).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'I reviewed this reply, account and recipient.' }))
  click('Cancel review')
  expect(screen.queryByRole('button', { name: 'Draft send approval request' })).toBeNull()

  freshCheck(changed)
  fireEvent.click(screen.getByRole('checkbox', { name: 'I reviewed this reply, account and recipient.' }))
  fill('Reply draft', 'I will check the revised guide on Friday.')
  expect(screen.queryByRole('button', { name: 'Draft send approval request' })).toBeNull()
  freshCheck(changed)
  expect(screen.getByRole('button', { name: 'Draft send approval request' })).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'I reviewed this reply, account and recipient.' }))
  click('Draft send approval request')
  expect(app.onDraft).toHaveBeenCalledTimes(6)
  expect(app.onDraft.mock.lastCall![0]).toContain('separate, explicit approval')
  expect(app.onDraft.mock.lastCall![0]).toContain('I will check the revised guide on Friday.')
  expect(app.onDraft.mock.lastCall![1]).toBe(session)
  expect(screen.getByText(/already prepared/)).toBeVisible()
  expect(screen.getByRole('button', { name: 'Change session' })).toBeDisabled()
  app.unmount()
  render(app.view())
  click('Review saved replies')
  disclosure('Review send')
  expect(screen.getByText(/already prepared/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Draft original check' })).toBeNull()
})

it('declines new check and revision requests without recording an await or replacing accepted requests', () => {
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  choose()
  disclosure('Request a revision')
  fill('Revision instructions', 'Ask when the final version is due.')
  disclosure('Review send')

  app.onDraft.mockReturnValueOnce(false)
  click('Draft revision request')
  expect(screen.queryByText('Waiting for a revision result.')).toBeNull()
  const revisionResult = (draft: string) => {
    const shape = JSON.parse(app.onDraft.mock.lastCall![0].split('\n\n').at(-2)!)
    return envelope({ kind: 'revision', requestId: shape.requestId, draft })
  }
  app.rerender(app.view(revisionResult('This request was declined.')))
  click('Import selected result')
  expect(screen.getByRole('alert')).toHaveTextContent('no longer matches a pending request')
  expect(screen.getByLabelText('Reply draft')).toHaveValue(inbox[0]!.draft)

  app.onDraft.mockReturnValueOnce(true)
  click('Draft revision request')
  const acceptedRevision = revisionResult('When is the final version due?')
  app.onDraft.mockReturnValueOnce(false)
  click('Draft revision request')
  app.rerender(app.view(acceptedRevision))
  click('Import selected result')
  expect(screen.getByLabelText('Reply draft')).toHaveValue('When is the final version due?')

  app.onDraft.mockReturnValueOnce(false)
  click('Draft original check')
  expect(screen.queryByText('Import the check result to continue.')).toBeNull()
  app.rerender(app.view(mockOriginalCheck(app.onDraft.mock.lastCall![0], inbox[0]!)))
  click('Import selected result')
  expect(screen.getByRole('alert')).toHaveTextContent('no longer matches a pending request')

  app.onDraft.mockReturnValueOnce(true)
  click('Draft original check')
  const acceptedCheck = mockOriginalCheck(app.onDraft.mock.lastCall![0], inbox[0]!)
  app.onDraft.mockReturnValueOnce(false)
  click('Draft another original check')
  app.rerender(app.view(acceptedCheck))
  click('Import selected result')
  expect(screen.getByText('Review the exact reply')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Draft send approval request' })).toBeDisabled()
})

it('releases only a declined send reservation and lets the same confirmed review retry', () => {
  const app = setup()
  const other = inbox[1]!
  expect(reserveReviewedReply(other)).toBeTruthy()
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  choose()
  disclosure('Review send')
  click('Draft original check')
  app.rerender(app.view(mockOriginalCheck(app.onDraft.mock.lastCall![0], inbox[0]!)))
  click('Import selected result')
  const confirmed = screen.getByRole('checkbox', { name: 'I reviewed this reply, account and recipient.' })
  fireEvent.click(confirmed)

  app.onDraft.mockReturnValueOnce(false)
  click('Draft send approval request')
  const declined = JSON.parse(app.onDraft.mock.lastCall![0].split('\n\n').at(-1)!)
  expect(reviewedReplyLocked(inbox[0]!)).toBe(false)
  expect(reviewedReplyLocked(other)).toBe(true)
  expect(confirmed).toBeChecked()

  app.onDraft.mockReturnValueOnce(true)
  click('Draft send approval request')
  const accepted = JSON.parse(app.onDraft.mock.lastCall![0].split('\n\n').at(-1)!)
  expect(accepted.attemptId).not.toBe(declined.attemptId)
  expect(accepted.draft).toBe(declined.draft)
  expect(screen.getByText(/already prepared/)).toBeVisible()
  app.unmount()
  render(app.view())
  click('Review saved replies')
  disclosure('Review send')
  expect(screen.getByText(/already prepared/)).toBeVisible()
  expect(reviewedReplyLocked(other)).toBe(true)
})

it('releases a discarded composer attempt and preserves a newer reservation from a stale callback', () => {
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  choose()
  disclosure('Review send')

  function stageReviewedReply() {
    click('Draft original check')
    app.rerender(app.view(mockOriginalCheck(app.onDraft.mock.lastCall![0], inbox[0]!)))
    click('Import selected result')
    fireEvent.click(screen.getByRole('checkbox', { name: 'I reviewed this reply, account and recipient.' }))
    click('Draft send approval request')
    const [, destinationSession, destination, discard] = app.onDraft.mock.lastCall!
    expect(destinationSession).toBe(session)
    expect(destination).toBeUndefined()
    expect(reviewedReplyLocked(inbox[0]!)).toBe(true)
    if (!discard) throw new Error('Missing discard callback')
    return discard
  }

  const discard = stageReviewedReply()
  act(discard)
  expect(reviewedReplyLocked(inbox[0]!)).toBe(false)
  expect(screen.queryByText(/already prepared/)).toBeNull()
  expect(screen.getByRole('button', { name: 'Draft original check' })).toBeEnabled()

  const discardRetry = stageReviewedReply()
  act(discard)
  expect(reviewedReplyLocked(inbox[0]!)).toBe(true)
  act(discardRetry)
  expect(reviewedReplyLocked(inbox[0]!)).toBe(false)
})

it('defers a selected result under Settings and closes an empty review without a saved draft prompt', () => {
  const app = setup()
  const view = (covered: boolean, result?: string) => <Covered.Provider value={covered}>{app.view(result)}</Covered.Provider>
  app.rerender(view(true, inboxResult()))
  const read = vi.spyOn(localStorage, 'getItem')
  try {
    expect(screen.queryByText('Import selected result')).toBeNull()
    app.rerender(view(false, inboxResult()))
    expect(read).toHaveBeenCalledWith('orbit.plan.workflows.v1.reply-index')
    click('Close replies')
    app.rerender(view(false))
    expect(screen.queryByRole('button')).toBeNull()
  } finally { read.mockRestore() }
})

it('can reach later matches, suspends linked title reads under Settings and can unlink a missing session', () => {
  const many = Array.from({ length: 9 }, (_, i) => outsideRow({ id: String(i), title: 'Review', provider: 'codex' }))
  const source = { rows: many, sessionName: vi.fn((): string | null => 'Review') }
  const view = (covered: boolean) => <Covered.Provider value={covered}>
    <Workflows sessions={source} onDraft={vi.fn()} meeting={null} meetings={[]}
      sourceText={inboxResult()} onSourceConsumed={vi.fn()} />
  </Covered.Provider>
  const app = render(view(false))
  click('Import selected result')
  fill('Find a session', 'Review')
  expect(screen.getAllByRole('button', { name: /^Review ·/ })).toHaveLength(8)
  click('Show more sessions')
  source.sessionName.mockReturnValueOnce(null)
  fireEvent.click(screen.getAllByRole('button', { name: /^Review ·/ })[8])
  expect(screen.getByRole('alert')).toHaveTextContent('no longer available')
  fireEvent.click(screen.getAllByRole('button', { name: /^Review ·/ })[8])
  expect(source.sessionName).toHaveBeenCalledWith(expect.objectContaining({ ref: '8' }))
  source.sessionName.mockClear().mockReturnValue(null)
  app.rerender(view(true))
  expect(source.sessionName).not.toHaveBeenCalled()
  app.rerender(view(false))
  expect(source.sessionName).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: 'Open session' })).toBeVisible()
  click('Change session')
  click('Unlink session')
  expect(screen.getByText('Draft a new session')).toBeVisible()
})

it('searches only on input and requires an explicit choice, even for a single match', () => {
  const read = vi.fn(() => rows)
  const source = { ...sessions, get rows() { return read() } }
  const view = () => <Workflows sessions={source} onDraft={vi.fn()} meeting={null} meetings={[]}
    sourceText={inboxResult()} onSourceConsumed={vi.fn()} />
  const app = render(view())
  click('Import selected result')
  expect(read).not.toHaveBeenCalled()
  fill('Find a session', 'reply test')
  expect(read).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('Change session')).toBeNull()
  app.rerender(view())
  expect(read).toHaveBeenCalledTimes(1)
  click(/^Reply test ·/)
  expect(screen.getByText('Change session')).toBeVisible()
  expect(read).toHaveBeenCalledTimes(1)
})

it('resolves stored meeting IDs through current access for saved drafts and inbox labels', () => {
  const focusKey = 'orbit.plan.workflows.v1.focus'
  localStorage.setItem(focusKey, JSON.stringify({
    mode: 'focus', drafts: { focus: { scope: 'Review the delivery checklist.', session, meetingId: meeting.id } },
  }))
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  click('Link to Guide review')
  expect(screen.getByRole('option', { name: /Field guide.*Guide review/ })).toBeVisible()

  const replyKey = 'orbit.plan.workflows.v1.reply.' + choice(inbox[0]!)
  expect(JSON.parse(localStorage.getItem(focusKey)!).drafts.focus).toHaveProperty('meetingId', meeting.id)
  expect(JSON.parse(localStorage.getItem(replyKey)!)).toHaveProperty('meetingId', meeting.id)
  expect(localStorage.getItem(focusKey)).not.toContain(meeting.title)
  expect(localStorage.getItem(replyKey)).not.toContain(meeting.title)

  const other = { id: 'later', title: 'Sketch review' }
  const renamed = { ...meeting, title: 'Updated agenda' }
  app.rerender(app.view(undefined, other, session, [other, renamed]))
  click('Open saved follow-up')
  expect(app.onDraft.mock.lastCall![0]).toContain('Updated agenda')
  expect(app.onDraft.mock.lastCall![0]).not.toContain(other.title)
  expect(screen.getByText('Linked in Plan to Updated agenda')).toBeVisible()
  expect(screen.getByRole('option', { name: /Field guide.*Updated agenda/ })).toBeVisible()

  app.rerender(app.view(undefined, renamed, session, [other]))
  expect(screen.getByText('Linked meeting unavailable')).toBeVisible()
  expect(screen.getByRole('option', { name: 'Field guide · guide@example.test' })).toBeVisible()
  expect(screen.queryByText(/Updated agenda/)).toBeNull()
  click('Open saved follow-up')
  const [prompt, target] = app.onDraft.mock.lastCall!
  expect(target).toBe(session)
  expect(prompt).toContain('Review the delivery checklist.')
  expect(prompt).not.toContain('Meeting title')
  expect(prompt).not.toContain(renamed.title)
  expect(prompt).not.toContain(meeting.title)
  click('Open in Plan composer')
  expect(app.onDraft.mock.lastCall).toEqual([prompt])
})

it('a fresh renderer recovers only reservations that never reached submission', async () => {
  const first = await import('../../src/renderer/plan/WorkflowState')
  const unsent = first.reserveReviewedReply(inbox[0]!)
  const submitted = first.reserveReviewedReply(inbox[1]!)
  expect(unsent).toBeTruthy()
  first.submitReviewedReply(inbox[1]!, submitted!)
  expect(first.reviewedReplyLocked(inbox[0]!)).toBe(true)
  vi.resetModules()
  const reopened = await import('../../src/renderer/plan/WorkflowState')
  expect(reopened.reviewedReplyLocked(inbox[0]!)).toBe(false)
  expect(reopened.reviewedReplyLocked(inbox[1]!)).toBe(true)
  expect(reopened.reserveReviewedReply(inbox[0]!)).toBeTruthy()
  expect(reopened.reserveReviewedReply(inbox[1]!)).toBeNull()
})

it('preserves an unsaved Inbox edit when a late session ID arrives', () => {
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  click('Draft a new session')
  const target = app.onDraft.mock.lastCall![2]!
  const save = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('Full') })
  try {
    fill('Reply draft', 'My newer draft')
    expect(screen.getByRole('alert')).toHaveTextContent('Local storage')
  } finally { save.mockRestore() }
  act(() => { expect(bindReplySession(target, session)).toBe(true) })
  expect(screen.getByRole('button', { name: 'Reply test' })).toBeVisible()
  expect(screen.getByLabelText('Reply draft')).toHaveValue('My newer draft')
})

it('shares only the chosen reply session and its linked meeting after explicit confirmation', async () => {
  const links = createFixtureBridge({}).links!
  const meetingUrl = await links.address('meeting', meeting.id)
  const other = { id: 'later', title: 'Sketch review' }
  const otherUrl = await links.address('meeting', other.id)
  const change = vi.spyOn(links, 'change')
  const list = vi.spyOn(links, 'list')
  const changed = vi.fn()
  window.addEventListener(LINKS_CHANGED, changed, { once: true })
  const app = setup(links)
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  click('Link to Guide review')
  choose()
  app.rerender(app.view(undefined, other))
  expect(change).not.toHaveBeenCalled()
  expect(list).not.toHaveBeenCalled()

  click('Link reply session to Guide review')
  expect(await screen.findByText('Reply session linked.')).toBeVisible()
  expect(change).toHaveBeenCalledExactlyOnceWith(meetingUrl, session, 'link')
  expect(changed.mock.calls[0][0].detail).toEqual([meetingUrl, session])
  expect(await links.list(meetingUrl)).toEqual([{ url: session, source: 'manual' }])
  expect(await links.list(session)).toEqual([{ url: meetingUrl, source: 'manual' }])
  expect(await links.list(otherUrl)).toEqual([])
  expect(app.onDraft).not.toHaveBeenCalled()
})

it('drops an unresolved reply link when the chosen session changes', async () => {
  const links = createFixtureBridge({}).links!
  const address = deferred<string>()
  vi.spyOn(links, 'address').mockReturnValue(address.promise)
  const change = vi.spyOn(links, 'change')
  const app = setup(links)
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  click('Link to Guide review')
  choose()
  click('Link reply session to Guide review')
  choose('Manual choice')
  await act(async () => { address.resolve('orbit://meeting/morning') })
  expect(change).not.toHaveBeenCalled()
  expect(screen.queryByText('Reply session linked.')).toBeNull()
})

it('keeps a follow-up on its originating meeting through an edit, navigation and late native ID', async () => {
  const api = createFixtureBridge({}).links!
  const change = vi.spyOn(api, 'change')
  const draft = newDraft()
  const other = { id: 'later', title: 'Sketch review' }
  const meetings = [meeting, other]
  const read = vi.fn((_id: string) => undefined as ReturnType<typeof outsideRow> | undefined)
  const hook = renderHook(revision => usePlanLinks(api, read, revision, { draft, meetings }), { initialProps: 0 })
  act(() => {
    hook.result.current.onMeeting(other)
    updateDraft(draft, { text: 'Original follow-up' })
    hook.result.current.stageFollowUp(meeting)
  })
  act(() => {
    updateDraft(draft, { text: 'Edited follow-up' })
    hook.result.current.onMeeting(null)
  })
  expect(hook.result.current.followUp).toEqual(meeting)
  expect(hook.result.current.attach).toBe(true)
  const acknowledge = hook.result.current.started
  act(() => hook.result.current.setAttach(false))
  act(() => hook.result.current.setAttach(true))
  act(() => acknowledge('new-run'))
  expect(hook.result.current.followUp).toBeUndefined()
  expect(read).toHaveBeenCalledExactlyOnceWith('new-run')
  read.mockReturnValue(outsideRow({ provider: 'codex', id: 'reply-test' }))
  hook.rerender(1)
  await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith('orbit://meeting/morning', session, 'link'))
  hook.rerender(2)
  expect(read.mock.calls).toEqual([['new-run'], ['new-run']])
})

it.each(['remove', 'clear', 'revoke'] as const)('does not carry a follow-up association after %s', (action) => {
  const api = createFixtureBridge({}).links!
  const change = vi.spyOn(api, 'change')
  const draft = newDraft()
  const other = { id: 'later', title: 'Sketch review' }
  const read = vi.fn(() => outsideRow({ provider: 'codex', id: 'reply-test' }))
  const hook = renderHook(meetings => usePlanLinks(api, read, 0, { draft, meetings }), { initialProps: [meeting, other] })
  act(() => hook.result.current.onMeeting(other))
  act(() => hook.result.current.setAttach(true))
  act(() => {
    updateDraft(draft, { text: 'Follow-up' })
    hook.result.current.stageFollowUp(meeting)
  })
  const acknowledge = hook.result.current.started
  if (action === 'remove') act(() => hook.result.current.setAttach(false))
  if (action === 'clear') act(() => {
    updateDraft(draft, { text: '' })
    updateDraft(draft, { text: 'Unrelated draft' })
  })
  if (action === 'revoke') {
    hook.rerender([other])
    hook.rerender([meeting, other])
  }
  expect(hook.result.current.attach).toBe(false)
  act(() => acknowledge('new-run'))
  expect(read).not.toHaveBeenCalled()
  expect(change).not.toHaveBeenCalled()
})

it('skips automatic links on continuations but honors explicit follow-up links', async () => {
  const api = createFixtureBridge({}).links!
  const change = vi.spyOn(api, 'change')
  const read = vi.fn(() => outsideRow({ provider: 'codex', id: 'reply-test' }))
  const draft = newDraft()
  const hook = renderHook(() => usePlanLinks(api, read, 0, { draft, meetings: [meeting] }))
  act(() => hook.result.current.onMeeting({ id: 'later', title: 'Sketch review' }))
  act(() => hook.result.current.started('existing', undefined, true))
  expect(read).not.toHaveBeenCalled()
  act(() => hook.result.current.stageFollowUp(meeting))
  act(() => hook.result.current.started('existing', undefined, true))
  await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith('orbit://meeting/morning', session, 'link'))
})

it('keeps existing drafts editable without offering steps that require a reply import', () => {
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  fill('Reply draft', 'My saved edit')
  app.unmount()
  render(<Workflows sessions={sessions} meetings={[]} meeting={null} onDraft={vi.fn()} />)
  click('Review saved replies')
  expect(screen.getByLabelText('Reply draft')).toHaveValue('My saved edit')
  expect(screen.queryByText('Request a revision')).toBeNull()
  expect(screen.queryByText('Review send')).toBeNull()
  expect(screen.queryByText('Import selected result')).toBeNull()
})
