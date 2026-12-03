// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { parseHandoffRequest } from '../../src/main/handoffRequest'

const valid = {
  fromRunId: 'r1',
  removed: { decisionIds: ['d2'], versionIds: [] },
  decisions: [{ id: 'd1', text: 'Three tiers', madeBy: 'chad' }],
  questionIds: ['p1:0'],
  files: [{ versionId: 'v1', sha256: 'abc', changedSince: false }],
  extra: 'dropped',
}

describe('parseHandoffRequest', () => {
  it('keeps exactly the known fields', () => {
    const { extra: _extra, ...expected } = valid
    expect(parseHandoffRequest(valid)).toEqual(expected)
  })

  it.each([
    ['no decisions list', { ...valid, decisions: undefined }],
    ['a decision without text', { ...valid, decisions: [{ id: 'd1', madeBy: 'chad' }] }],
    ['an unknown author', { ...valid, decisions: [{ id: 'd1', text: 't', madeBy: 'someone' }] }],
    ['no question ids', { ...valid, questionIds: undefined }],
    ['a non-string question id', { ...valid, questionIds: [1] }],
    ['a file without changedSince', { ...valid, files: [{ versionId: 'v1', sha256: 'abc' }] }],
    ['removed ids that are not strings', { ...valid, removed: { decisionIds: [1], versionIds: [] } }],
    ['nothing at all', null],
  ])('rejects %s', (_name, input) => {
    expect(() => parseHandoffRequest(input)).toThrow('Invalid handoff')
  })
})
