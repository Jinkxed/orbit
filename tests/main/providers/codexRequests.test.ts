// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { APPROVAL_METHODS, ASK_METHODS, QUESTION_METHOD, requestKey } from '../../../src/main/providers/codex/requests'

describe('codex request identity', () => {
  it('keys a request by thread and item, and by approval when it has one', () => {
    expect(requestKey({ threadId: 't', itemId: 'i', turnId: 'x' })).toBe('t:i')
    expect(requestKey({ threadId: 't', itemId: 'i', approvalId: 'a' })).toBe('t:i:a')
  })

  it('asks are the approvals plus the question', () => {
    expect([...ASK_METHODS].sort()).toEqual([...APPROVAL_METHODS, QUESTION_METHOD].sort())
    expect(ASK_METHODS.size).toBe(4)
  })
})
