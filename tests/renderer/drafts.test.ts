import { describe, expect, it } from 'vitest'
import { draftFor, moveDraft, newDraft, updateDraft, type Drafts } from '../../src/renderer/composer/drafts'

describe('per-session drafts', () => {
  it('gives each key one draft, made on first use', () => {
    const drafts: Drafts = new Map()
    const a = draftFor(drafts, 'run:a')
    expect(draftFor(drafts, 'run:a')).toBe(a)
    expect(draftFor(drafts, 'run:b')).not.toBe(a)
  })

  it('drops only drafts that hold nothing and no box shows, when another is asked for', () => {
    const drafts: Drafts = new Map()
    updateDraft(draftFor(drafts, 'typed'), { text: 'half a reply' })
    updateDraft(draftFor(drafts, 'attached'), { files: [{ id: 1, name: 'report.pdf', mediaType: 'application/pdf', data: '' }] })
    updateDraft(draftFor(drafts, 'note'), { problem: 'report.pdf is over the size limit, so it was left out' })
    updateDraft(draftFor(drafts, 'reading'), { reading: { count: 1, bytes: 10 } })
    updateDraft(draftFor(drafts, 'sending'), { sending: true })
    // Every extra folder taken out of a child's box is a pick of none, kept so the box does not show its session's again.
    updateDraft(draftFor(drafts, 'no folders'), { extraFolders: [] })
    draftFor(drafts, 'shown').listeners.add(() => {})
    draftFor(drafts, 'emptied')
    draftFor(drafts, 'next')
    expect([...drafts.keys()].sort()).toEqual(['attached', 'next', 'no folders', 'note', 'reading', 'sending', 'shown', 'typed'])
  })

  it('moves a draft to its session’s new key, but never over a draft that key already holds', () => {
    const drafts: Drafts = new Map()
    const moving = draftFor(drafts, 'outside:o1')
    updateDraft(moving, { text: 'a follow-up' })
    moveDraft(drafts, 'outside:o1', 'run:r1')
    expect(drafts.get('run:r1')).toBe(moving)
    expect(drafts.has('outside:o1')).toBe(false)

    const kept = newDraft()
    updateDraft(kept, { text: 'already typed for r2' })
    drafts.set('run:r2', kept)
    const other = draftFor(drafts, 'outside:o2')
    updateDraft(other, { text: 'typed for o2' })
    moveDraft(drafts, 'outside:o2', 'run:r2')
    expect(drafts.get('run:r2')).toBe(kept)
    expect(drafts.get('outside:o2')).toBe(other)
  })
})
