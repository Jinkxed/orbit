import { expect } from 'vitest'
import { THOUGHT_MAX } from '../../src/shared/text'

/** A live run said at least one thought, and each is a headline: one line, at most THOUGHT_MAX long, never the thinking. */
export function expectHeadlines(thoughts: string[]): void {
  expect(thoughts.length).toBeGreaterThan(0)
  for (const t of thoughts) {
    expect(t).toMatch(/^\S[^\n]*$/)
    expect(Array.from(t).length).toBeLessThanOrEqual(THOUGHT_MAX)
  }
}
