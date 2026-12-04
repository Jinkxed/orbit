import { describe, expect, it } from 'vitest'
import { commandCall, filterCommands, type SlashCommand } from '../../src/shared/commands'

const cmd = (name: string): SlashCommand => ({ name, description: '', source: 'claude' })

describe('commandCall', () => {
  const commands = [cmd('review')]

  it('finds an exact name and its arguments', () => {
    expect(commandCall('/review  the auth flow ', commands)).toEqual({ name: 'review', args: 'the auth flow' })
    expect(commandCall('/review', commands)).toEqual({ name: 'review', args: '' })
  })

  it('leaves paths and unknown words as text', () => {
    for (const text of ['/Users/chad/a.png is broken', '/reviewer x', 'please /review', '']) {
      expect(commandCall(text, commands)).toBeNull()
    }
  })

  it('is case-sensitive and allows a leading newline only as whitespace', () => {
    expect(commandCall('/Review', commands)).toBeNull()
    expect(commandCall('\n/review', commands)).toEqual({ name: 'review', args: '' })
  })
})

describe('filterCommands', () => {
  const commands = ['compact', 'pr-code-review', 'review'].map(cmd)
  const names = (list: SlashCommand[]) => list.map((c) => c.name)

  it('ranks prefix matches before substring matches', () => {
    expect(names(filterCommands('rev', commands))).toEqual(['review', 'pr-code-review'])
    expect(names(filterCommands('', commands))).toEqual(['compact', 'pr-code-review', 'review'])
    expect(names(filterCommands('REV', commands))).toEqual(names(filterCommands('rev', commands)))
  })
})
