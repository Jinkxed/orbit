import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Workflows } from '../../src/renderer/plan/Workflows'
import { outsideRow } from './helpers'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { usePlanLinks } from '../../src/renderer/plan/usePlanLinks'
import { reserveReviewedReply, reviewedReplyLocked, type WorkflowDraftHandler } from '../../src/renderer/plan/WorkflowState'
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

function setup() {
  const onDraft = vi.fn<WorkflowDraftHandler>()
  const onSourceConsumed = vi.fn()
  const view = (sourceText?: string, selected = meeting, sourceUrl = session, meetings = [meeting, selected]) => (
    <Workflows onDraft={onDraft} meeting={selected} meetings={meetings} sourceText={sourceText} sourceUrl={sourceUrl} onSourceConsumed={onSourceConsumed} />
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
  click('Inbox')
  app.rerender(app.view(inboxResult()))
  click('Import selected result')
  click('Draft a new session')
  const target = app.onDraft.mock.lastCall![2]
  if (typeof target !== 'object') throw new Error('Missing reply target')
  const api = createFixtureBridge({}).links!
  const resolve = vi.fn((_id: string) => undefined as ReturnType<typeof outsideRow> | undefined)
  const hook = renderHook(revision => usePlanLinks(api, resolve, revision), { initialProps: 0 })
  act(() => hook.result.current.started('first', target))
  expect(resolve).toHaveBeenCalledExactlyOnceWith('first')
  expect(screen.getByLabelText('Existing reply session')).toHaveValue('')
  resolve.mockReturnValue(outsideRow({ provider: 'codex', id: 'reply-test' }))
  hook.rerender(1)
  hook.rerender(2)
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(screen.getByLabelText('Existing reply session')).toHaveValue(session)
  fill('Existing reply session', 'orbit://session/codex/manual-choice')
  act(() => hook.result.current.started('second', target))
  expect(screen.getByLabelText('Existing reply session')).toHaveValue('orbit://session/codex/manual-choice')
  expect(hook.result.current.error).toMatch(/reply changed/)
})

it('imports three independent drafts explicitly, revises one, and preserves offline edits and the selected meeting link', () => {
  const app = setup()
  expect(screen.getByRole('button', { name: 'Inbox' })).toHaveAttribute('aria-expanded', 'false')
  click('Inbox')
  fill('Inbox scope', 'Fixture account, yesterday 5 PM through now.')
  click('Draft inbox review')
  expect(app.onDraft).toHaveBeenCalledWith(expect.stringContaining('Fixture account, yesterday 5 PM through now.'), undefined, 'workflows')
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
  fill('Existing reply session', session)
  disclosure('Request a revision')
  fill('Revision instructions', 'Ask when the final version is due.')
  click('Draft revision request')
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
  fill('Existing reply session', session)
  expect(screen.getByText(/This session belongs to another reply/)).toBeVisible()
  disclosure('Request a revision')
  fill('Revision instructions', 'Use a shorter reply.')
  expect(screen.getByRole('button', { name: 'Draft revision request' })).toBeDisabled()
  fill('Existing reply session', 'orbit://session/claude/other-reply')
  expect(screen.getByRole('button', { name: 'Draft revision request' })).toBeEnabled()
  fill('Conversation', choice(inbox[0]!))
  app.rerender(app.view(inboxResult([], 'Fixture email access is unavailable.')))
  click('Import selected result')
  expect(screen.getByRole('status')).toHaveTextContent('Fixture email access is unavailable.')
  app.unmount()
  render(app.view(inboxResult()))
  click(/Inbox/)
  click('Import selected result')
  expect(screen.getByLabelText('Reply draft')).toHaveValue('Thursday works. When is the final due?')
  disclosure('Request a revision')
  expect(screen.getByLabelText('Revision instructions')).toHaveValue('Ask when the final version is due.')
  expect(app.onDraft).toHaveBeenCalledTimes(2)
})

it('requires a new check after a change or cancellation, and stages one reviewed approval per original', () => {
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click(/Inbox/)
  click('Import selected result')
  fill('Existing reply session', session)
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
  app.unmount()
  render(app.view())
  click('Inbox')
  disclosure('Review send')
  expect(screen.getByText(/already prepared/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Draft original check' })).toBeNull()
})

it('declines new check and revision requests without recording an await or replacing accepted requests', () => {
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click(/Inbox/)
  click('Import selected result')
  fill('Existing reply session', session)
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
  click(/Inbox/)
  click('Import selected result')
  fill('Existing reply session', session)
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
  click('Inbox')
  disclosure('Review send')
  expect(screen.getByText(/already prepared/)).toBeVisible()
  expect(reviewedReplyLocked(other)).toBe(true)
})

it('releases a discarded composer attempt and preserves a newer reservation from a stale callback', () => {
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click(/Inbox/)
  click('Import selected result')
  fill('Existing reply session', session)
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

it('resolves stored meeting IDs through current access for Focus prompts and inbox labels', () => {
  const app = setup()
  app.rerender(app.view(inboxResult()))
  click(/Inbox/)
  click('Import selected result')
  click('Link to Guide review')
  expect(screen.getByRole('option', { name: /Field guide.*Guide review/ })).toBeVisible()

  click('Focus & wrap-up')
  fill('Intended existing session', session)
  fill('Next step and evidence', 'Review the delivery checklist.')
  fireEvent.click(screen.getByRole('checkbox', { name: 'Include meeting context for Guide review' }))
  const focusKey = 'orbit.plan.workflows.v1.focus'
  const replyKey = 'orbit.plan.workflows.v1.reply.' + choice(inbox[0]!)
  expect(JSON.parse(localStorage.getItem(focusKey)!).drafts.focus).toHaveProperty('meetingId', meeting.id)
  expect(JSON.parse(localStorage.getItem(replyKey)!)).toHaveProperty('meetingId', meeting.id)
  expect(localStorage.getItem(focusKey)).not.toContain(meeting.title)
  expect(localStorage.getItem(replyKey)).not.toContain(meeting.title)

  const other = { id: 'later', title: 'Sketch review' }
  const renamed = { ...meeting, title: 'Updated agenda' }
  app.rerender(app.view(undefined, other, session, [other, renamed]))
  expect(screen.getByRole('checkbox', { name: 'Include meeting context for Updated agenda' })).toBeChecked()
  click('Draft in composer')
  expect(app.onDraft.mock.lastCall![0]).toContain('Updated agenda')
  expect(app.onDraft.mock.lastCall![0]).not.toContain(other.title)
  click('Inbox')
  expect(screen.getByText('Linked in Plan to Updated agenda')).toBeVisible()
  expect(screen.getByRole('option', { name: /Field guide.*Updated agenda/ })).toBeVisible()

  app.rerender(app.view(undefined, renamed, session, [other]))
  expect(screen.getByText('Linked meeting unavailable')).toBeVisible()
  expect(screen.getByRole('option', { name: 'Field guide · guide@example.test' })).toBeVisible()
  expect(screen.queryByText(/Updated agenda/)).toBeNull()
  click('Focus & wrap-up')
  expect(screen.getByRole('checkbox', { name: 'Meeting context unavailable' })).toBeVisible()
  click('Draft in composer')
  const [prompt] = app.onDraft.mock.lastCall!
  expect(prompt).toContain('Review the delivery checklist.')
  expect(prompt).not.toContain('Meeting title')
  expect(prompt).not.toContain(renamed.title)
  expect(prompt).not.toContain(meeting.title)
})

it('keeps a Focus draft for its intended meeting and independent copies of library templates', () => {
  const app = setup()
  click('Focus & wrap-up')
  fill('Intended existing session', 'orbit://task/test')
  fill('Next step and evidence', 'Review the delivery checklist.')
  expect(screen.getByRole('button', { name: 'Draft in composer' })).toBeDisabled()
  fill('Intended existing session', session)
  fireEvent.click(screen.getByRole('checkbox', { name: 'Include meeting context for Guide review' }))
  fill('Action', 'wrap')
  expect(screen.getByLabelText('Day and approved sources')).toHaveValue('')
  fill('Action', 'focus')
  app.rerender(app.view(undefined, { id: 'later', title: 'Sketch review' }))
  click('Draft in composer')
  expect(app.onDraft.mock.lastCall![0]).toContain('Guide review')
  expect(app.onDraft.mock.lastCall![1]).toBe(session)
  expect(app.onDraft.mock.lastCall![0]).not.toContain('Sketch review')
  click('Templates')
  fill('Starting point', 'Calendar Agent')
  expect(screen.getByText(/Enable Calendar Agent in Plan/)).toBeVisible()
  fill('Starting point', 'Promise tracker')
  click('Save a copy')
  expect((screen.getByLabelText('Instructions') as HTMLTextAreaElement).value).toContain('Extract explicit promises')
  fill('Name', 'Friday promises')
  fill('Meeting types', 'Partner reviews')
  fill('Approved sources and scope', 'Fixture partner notes')
  fill('Exclusions', 'Personal mail')
  fill('Detail level', 'Short')
  fill('When to use', 'Friday afternoon')
  fill('Starting point', 'Overnight inbox')
  click('Save a copy')
  fill('Name', 'Morning inbox')
  fill('Approved sources and scope', 'Fixture inbox')
  expect(app.onDraft).toHaveBeenCalledTimes(1)
  app.unmount()
  render(app.view())
  click('Templates')
  const picker = screen.getByLabelText('My workflow drafts') as HTMLSelectElement
  const friday = Array.from(picker.options).find(option => option.label === 'Friday promises')
  expect(friday).toBeDefined()
  fill('My workflow drafts', friday!.value)
  expect(screen.getByLabelText('Meeting types')).toHaveValue('Partner reviews')
  expect(screen.getByLabelText('Approved sources and scope')).toHaveValue('Fixture partner notes')
  click('Draft in composer')
  expect(app.onDraft.mock.lastCall![0]).toContain('Friday afternoon')
  expect(app.onDraft.mock.lastCall![0]).not.toContain('Fixture inbox')
})

it('installs a separately owned, inactive agent draft through the local draft editor API', async () => {
  const save = vi.fn(async () => ({ id: 'fixture-agent' }))
  vi.stubGlobal('orbit', { portable: { save } })
  const app = setup()
  click('Templates')
  fill('Starting point', 'Overnight inbox')
  click('Save a copy')
  expect(screen.getByRole('button', { name: 'Install as agent draft' })).toBeDisabled()
  fill('Approved sources and scope', 'Fixture mailbox since yesterday at 5 PM')
  fill('When to use', 'Every weekday morning')
  expect(save).not.toHaveBeenCalled()
  click('Install as agent draft')
  expect(await screen.findByRole('status')).toHaveTextContent('Overnight inbox is available in Agents for review.')
  expect(app.onDraft).not.toHaveBeenCalled()
  expect(save).toHaveBeenCalledExactlyOnceWith({
    schemaVersion: 2, name: 'Overnight inbox', instructions: expect.stringContaining('Fixture mailbox since yesterday at 5 PM'),
  })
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
