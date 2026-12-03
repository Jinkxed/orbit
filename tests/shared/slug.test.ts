import { describe, expect, it } from 'vitest'
import { slugify, uniqueSlug } from '../../src/shared/slug'

describe('slug', () => {
  it('slugifies titles with path characters', () => {
    expect(slugify('RFP / Q4')).toBe('rfp-q4')
  })
  it('suffixes collisions', () => {
    expect(uniqueSlug('rfp-q4', new Set(['rfp-q4']))).toBe('rfp-q4-2')
    expect(uniqueSlug('rfp-q4', new Set(['rfp-q4', 'rfp-q4-2']))).toBe('rfp-q4-3')
    expect(uniqueSlug('x', new Set())).toBe('x')
  })
  it('falls back to a safe non-empty slug', () => {
    expect(slugify('..')).toBe('goal')
    expect(slugify('')).toBe('goal')
    expect(slugify('../../etc/passwd')).toBe('etc-passwd')
    expect(slugify('Café Ünï')).toBe('cafe-uni')
  })
})

describe('slug length cap', () => {
  it('caps a 300-character title at 60 characters on a hyphen boundary', () => {
    const title = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ').slice(0, 300)
    expect(title.length).toBe(300)
    const slug = slugify(title)
    expect(slug.length).toBeLessThanOrEqual(60)
    expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    // Cut between words, never inside one.
    expect(slugify(title).startsWith('word0-word1-word2')).toBe(true)
    expect(title.replace(/ /g, '-').startsWith(`${slug}-`)).toBe(true)
  })

  it('hard cuts a single 300-character word at 60', () => {
    const slug = slugify('a'.repeat(300))
    expect(slug).toBe('a'.repeat(60))
  })

  it('leaves a short slug alone', () => {
    expect(slugify('RFP / Q4')).toBe('rfp-q4')
  })
})
