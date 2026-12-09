// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { latestHeadline, newestHeadline, sectionHeadlines, THOUGHT_MAX, thoughtHeadline } from '../../src/shared/text'

describe('thoughtHeadline', () => {
  it('takes the bold heading a reasoning summary opens with', () => {
    expect(thoughtHeadline('**Inspecting the proposal layout**\n\nI need to check how the sections stack.')).toBe('Inspecting the proposal layout')
  })

  it('takes a Markdown heading line', () => {
    expect(thoughtHeadline('## Planning the migration\nFirst the schema.')).toBe('Planning the migration')
  })

  it('takes the first sentence of plain thinking, without its closing stop', () => {
    expect(thoughtHeadline('The user wants a live status line. I should look at ThreadView first.')).toBe('The user wants a live status line')
  })

  it('drops emphasis and code marks inside the line', () => {
    expect(thoughtHeadline('Reading `ThreadView.tsx` for the *working* state.')).toBe('Reading ThreadView.tsx for the working state')
  })

  it('drops only paired marks, keeping underscores and stars that are part of a name or pattern', () => {
    expect(thoughtHeadline('Inspecting `user_id` and __init__.py handling')).toBe('Inspecting user_id and __init__.py handling')
    expect(thoughtHeadline('Setting NODE_ENV for every *.tsx file')).toBe('Setting NODE_ENV for every *.tsx file')
    expect(thoughtHeadline('Checking __the cache__ and _its key_ again')).toBe('Checking the cache and its key again')
  })

  it('reads a huge line full of lone marks, cut to a headline (unbounded, the lazy mark regex would never finish it)', () => {
    const line = thoughtHeadline(' _a'.repeat(200_000))!
    expect(Array.from(line)).toHaveLength(THOUGHT_MAX)
  })

  it('reads a bold label opening a longer line as part of that line, not as its heading', () => {
    expect(thoughtHeadline('**Note:** the build cache is stale, so rebuild')).toBe('Note: the build cache is stale, so rebuild')
    expect(thoughtHeadline('**Read** and **verify**')).toBe('Read and verify')
  })

  it('skips blank leading lines', () => {
    expect(thoughtHeadline('\n\n  **Running the suite**  \n')).toBe('Running the suite')
  })

  it('cuts a long line to THOUGHT_MAX characters with an ellipsis', () => {
    const line = thoughtHeadline('word '.repeat(60))!
    expect(Array.from(line)).toHaveLength(THOUGHT_MAX)
    expect(line.endsWith('…')).toBe(true)
  })

  it('keeps an abbreviation inside the sentence, ending it only before a capital', () => {
    expect(thoughtHeadline('Use e.g. the cached build to compare timings. Then report.')).toBe('Use e.g. the cached build to compare timings')
    expect(thoughtHeadline('The new flow vs. the old one is slower. Checking why.')).toBe('The new flow vs. the old one is slower')
  })

  it('passes over a code fence line to the first line that says something', () => {
    expect(thoughtHeadline('```ts\nconst a = 1\n```')).toBe('const a = 1')
    expect(thoughtHeadline('```')).toBeNull()
  })

  it('is null for empty thinking (a redacted block) and for anything not text', () => {
    expect(thoughtHeadline('')).toBeNull()
    expect(thoughtHeadline('   \n  ')).toBeNull()
    expect(thoughtHeadline('**  **')).toBeNull()
    expect(thoughtHeadline(undefined)).toBeNull()
    expect(thoughtHeadline(42)).toBeNull()
  })
})

describe('newestHeadline', () => {
  it('takes the headline of the newest text that has one, passing over empty or non-text ones after it', () => {
    expect(newestHeadline(['**Reading the store**', '**Planning the query**\nThen the index.', '', 42, '  '])).toBe('Planning the query')
  })

  it('is null when no text has a headline', () => {
    expect(newestHeadline([])).toBeNull()
    expect(newestHeadline(['', undefined, '**  **'])).toBeNull()
  })
})

describe('sectionHeadlines and latestHeadline', () => {
  const thinking = '**Reading the store**\nIt keeps runs.\n\n**Planning the query**\nAn index seek. Not a **bold** heading.\n  **Checking the index**'

  it('lists the bold heading opening each section, in order, never a bold run inside a line', () => {
    expect(sectionHeadlines(thinking)).toEqual(['Reading the store', 'Planning the query', 'Checking the index'])
    expect(sectionHeadlines('Plain thinking with **bold** inside.')).toEqual([])
    expect(sectionHeadlines('**Planning the query**\nThen:\n**Note:** the index is cold.')).toEqual(['Planning the query'])
    expect(latestHeadline('**Note:** the build cache is stale')).toBe('Note: the build cache is stale')
    expect(sectionHeadlines('**Reading the store**\r\nIt keeps runs.\r\n**Planning the query**\r\n')).toEqual(['Reading the store', 'Planning the query'])
  })

  it('takes the newest section heading, else the headline of thinking with no sections, else null', () => {
    expect(latestHeadline(thinking)).toBe('Checking the index')
    expect(latestHeadline('The user wants a live line. Then tests.')).toBe('The user wants a live line')
    expect(latestHeadline('')).toBeNull()
    expect(latestHeadline(undefined)).toBeNull()
  })
})
