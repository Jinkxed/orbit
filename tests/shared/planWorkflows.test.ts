import { expect, it } from 'vitest'
import {
  buildInboxPrompt, buildOriginalCheckPrompt, buildReviewedSendPrompt, parseWorkflowResult, replyKey, sameOriginal, workflowSession,
} from '../../src/shared/planWorkflows'

const original = {
  source: 'fixture-mail', account: 'mira@example.test', conversationId: 'thread-17',
  recipient: 'rowan@example.test', originalVersion: 'history-7',
}
const conversation = { ...original, subject: 'Field guide', excerpt: 'Can you check the guide?', draft: 'I can check it Thursday.' }
const result = (fields: object) => JSON.stringify({ protocol: 'orbit-plan/v1', ...fields })

it('imports a bounded standalone envelope and distinguishes the same conversation ID across accounts', () => {
  const otherAccount = { ...conversation, account: 'other@example.test' }
  const rows = [conversation, otherAccount]
  expect(parseWorkflowResult('```json\n' + result({ kind: 'inbox', conversations: rows, note: '' }) + '\n```'))
    .toEqual({ kind: 'inbox', conversations: rows, note: '' })
  expect(replyKey(original)).not.toBe(replyKey(otherAccount))
  expect(parseWorkflowResult(result({ kind: 'inbox', conversations: [conversation, conversation], note: '' }))).toBeNull()
  expect(parseWorkflowResult('Here is your result\n' + result({ kind: 'inbox', conversations: rows, note: '' }))).toBeNull()
  expect(parseWorkflowResult(result({ kind: 'inbox', conversations: [{ ...conversation, originalVersion: '' }], note: '' }))).toBeNull()
  expect(parseWorkflowResult(result({ kind: 'inbox', conversations: [{ ...conversation, recipient: 'name\nCc: other' }], note: '' }))).toBeNull()
  expect(parseWorkflowResult(result({ kind: 'inbox', conversations: [], note: 'No authorized fixture account.' })))
    .toEqual({ kind: 'inbox', conversations: [], note: 'No authorized fixture account.' })
})

it('fails closed for missing check evidence and changed version, account, source, conversation or recipient', () => {
  expect(parseWorkflowResult(result({ kind: 'original-check', requestId: 'r', current: null })))
    .toEqual({ kind: 'original-check', requestId: 'r', current: null })
  expect(parseWorkflowResult(result({ kind: 'original-check', requestId: 'r', current: {} }))).toBeNull()
  expect(parseWorkflowResult(result({ kind: 'revision', requestId: 'r', draft: ' ' }))).toBeNull()
  expect(sameOriginal(original, { ...original })).toBe(true)
  for (const key of Object.keys(original)) expect(sameOriginal(original, { ...original, [key]: 'other' })).toBe(false)
  expect(workflowSession('Orbit://session/codex/fixture-9')).toBe('orbit://session/codex/fixture-9')
  expect(workflowSession('orbit://task/fixture-9')).toBeNull()
  expect(workflowSession('orbit://session/codex/fixture-9?account=other')).toBeNull()
})

it('stages an exact approval request requiring live provider safeguards', () => {
  const session = 'orbit://session/codex/fixture-9'
  const body = 'Use the guide.\n"Thursday works."'
  const prompt = buildReviewedSendPrompt(session, conversation, body, 'attempt-5')
  const parts = prompt.split('\n\n')
  expect(JSON.parse(parts.at(-1)!)).toEqual({ session, expected: original, draft: body, attemptId: 'attempt-5' })
  expect(prompt).toContain('separate, explicit approval')
  expect(prompt).toContain('atomic condition on the conversation version')
  expect(prompt).toContain('Never retry an uncertain outcome')
  expect(buildOriginalCheckPrompt(session, 'check-1', original)).toContain('Never echo the expected values as evidence.')
  expect(buildInboxPrompt('Only fixture-mail this morning')).toContain('Perform read-only work.')
})
