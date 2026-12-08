import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { standIns } from './standIns'

describe('standIns', () => {
  let cli: ReturnType<typeof standIns>
  beforeEach(() => {
    cli = standIns('orbit-standins-')
    cli.tool('gh', '[ "$1" = fail ] && { echo nope >&2; exit 3; }\necho "read $2"')
  })
  afterEach(() => cli.remove())

  it('gives a bash script its stand-ins as functions, so a call execs nothing, with a process\'s exit and output', async () => {
    const result = await cli.bash(['type gh | head -1', 'out=$(gh api runs/1)', 'echo "got $out"', 'gh fail || echo "failed $?"', 'echo still running'].join('\n'))

    expect(result.status).toBe(0)
    expect(result.stdout.split('\n').filter(Boolean)).toEqual(['gh is a function', 'got read runs/1', 'failed 3', 'still running'])
    expect(result.stderr).toContain('nope')
    expect(cli.calls()).toEqual(['gh api runs/1', 'gh fail'])
  })

  it('keeps the executable on the PATH for a program the script starts that is not bash', async () => {
    // env execs from the PATH (macOS's /bin/sh is bash, which would take the function).
    const result = await cli.bash('/usr/bin/env gh api runs/2')

    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('read runs/2')
    expect(cli.calls()).toEqual(['gh api runs/2'])
  })
})
