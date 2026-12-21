// @vitest-environment node
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { dataRootIn, defaultOrbitHome, orbitHome } from '../../src/main/paths'

const saved = { ORBIT_HOME: process.env['ORBIT_HOME'], HOME: process.env['HOME'] }
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('the data root in a test run', () => {
  it("refuses the account's real data root when ORBIT_HOME is unset, rather than read and write the user's data", () => {
    delete process.env['ORBIT_HOME']
    // Exercise the account-home comparison even under an isolated HOME. This only resolves a path.
    process.env['HOME'] = userInfo().homedir
    expect(() => orbitHome()).toThrow(/ORBIT_HOME is unset in a test run/)
  })

  it('takes ORBIT_HOME when it is set', () => {
    process.env['ORBIT_HOME'] = join(tmpdir(), 'orbit-test-root')
    expect(orbitHome()).toBe(join(tmpdir(), 'orbit-test-root'))
  })

  it("takes the default under a HOME of the test's own, as a script run with a sandboxed HOME does", () => {
    delete process.env['ORBIT_HOME']
    process.env['HOME'] = join(tmpdir(), 'orbit-test-home')
    expect(orbitHome()).toBe(defaultOrbitHome(join(tmpdir(), 'orbit-test-home')))
  })

  it('dataRootIn is a path only: it reads the env it is given and never refuses', () => {
    expect(dataRootIn({ ORBIT_HOME: '/tmp/x' })).toBe('/tmp/x')
    expect(dataRootIn({})).toBe(defaultOrbitHome())
  })
})
