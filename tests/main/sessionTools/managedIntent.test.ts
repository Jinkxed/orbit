import { describe, expect, it } from 'vitest'
import { userAskedFor } from '../../../src/main/sessionTools/managedIntent'
import type { ManagedRequest } from '../../../src/shared/managedRuns'

const ask = (action: ManagedRequest['action'], over: Partial<ManagedRequest> = {}) => ({ action, ...over }) as ManagedRequest

describe('userAskedFor', () => {
  it('takes the user’s words for the action they ask for', () => {
    const cases: [string, ManagedRequest['action']][] = [
      ['Pause the old check.', 'pause'],
      ['turn it off for now', 'pause'],
      ['Turn it on.', 'enable'],
      ['Archive it.', 'archive'],
      ['Set it up for weekdays at 6:30.', 'configure'],
      ['Change its instructions to summarize only failing builds.', 'revise'],
      ['Rename it to Nightly build report.', 'rename'],
      ['Run it now.', 'run_now'],
      ['Start a fresh session for it.', 'detach'],
      ['Looks good, approve it.', 'approve'],
    ]
    for (const [text, action] of cases) expect(userAskedFor([text], ask(action)), text).toBe(true)
  })

  it('never takes words that ask for something else', () => {
    expect(userAskedFor(['Summarize the release notes.'], ask('archive'))).toBe(false)
    expect(userAskedFor(['Rename it to Nightly.'], ask('pause'))).toBe(false)
    expect(userAskedFor(['Turn it on.'], ask('archive'))).toBe(false)
    expect(userAskedFor([], ask('pause'))).toBe(false)
  })

  it('applies an action that deletes, resets or starts runs only when the words point it at an agent', () => {
    const named = { draft: { definition: { name: 'Nightly build report' } } } as Partial<ManagedRequest>
    // The verb appears, but about something else: these stay for the user's review.
    expect(userAskedFor(['Remove the debug lines from the report agent’s instructions.'], ask('archive'))).toBe(false)
    expect(userAskedFor(['Delete that line from the readme.'], ask('archive'))).toBe(false)
    expect(userAskedFor(['Set it up to run once a day.'], ask('run_now'))).toBe(false)
    expect(userAskedFor(['Restart the dev server.'], ask('enable'))).toBe(false)
    expect(userAskedFor(['Open a new session in the docs repo.'], ask('detach'))).toBe(false)
    // Pointed at the agent, by a pronoun, what people call one, or its name.
    expect(userAskedFor(['Delete the old check.'], ask('archive'))).toBe(true)
    expect(userAskedFor(['Get rid of this one.'], ask('archive'))).toBe(true)
    expect(userAskedFor(['Archive the nightly build report.'], ask('archive', named))).toBe(true)
    expect(userAskedFor(['Kick off the nightly check now.'], ask('run_now'))).toBe(true)
    expect(userAskedFor(['Turn on the new schedule.'], ask('enable'))).toBe(true)
  })

  it('needs words asking for runs before a configure that enables the schedule, and for the pause a replacement makes', () => {
    expect(userAskedFor(['Move it to the docs project.'], ask('configure', { enable: true }))).toBe(false)
    expect(userAskedFor(['Move it to the docs project.'], ask('configure', { enable: false }))).toBe(true)
    expect(userAskedFor(['Set it up for weekdays at 6:30.'], ask('configure', { enable: true }))).toBe(true)
    const replace = { replace: {} as ManagedRequest['replace'] }
    expect(userAskedFor(['Turn on the new check.'], ask('enable', replace))).toBe(false)
    expect(userAskedFor(['Turn on the new check instead of the old one.'], ask('enable', replace))).toBe(true)
  })

  it('needs words asking for a move before a configure that moves the agent to another project', () => {
    const move = { moveFrom: '/Users/example/projects/old' }
    expect(userAskedFor(['Set it up for weekdays at 6:30.'], ask('configure', move))).toBe(false)
    expect(userAskedFor(['Move it to the docs project.'], ask('configure', move))).toBe(true)
  })

  it('reads a reaffirmation with the message it points back to', () => {
    // UserWords.asking: newest first, "yes, do it" then the message it reaffirms.
    expect(userAskedFor(['yes, do it', 'Pause the old check.'], ask('pause'))).toBe(true)
    expect(userAskedFor(['yes, do it'], ask('pause'))).toBe(false)
  })
})
