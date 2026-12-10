// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { codexContained, fenceConfig, runContained, SHIFT_PROFILE, shiftProfile, shiftProfileFlags } from '../../../src/main/providers/codex/contained'
import { codexLockdown, DISABLED_FEATURES } from '../../../src/main/providers/codex/lockdown'
import { type ContainedExecution, skillsFolder } from '../../../src/main/providers/types'
import { FakeAppServer, HOLD } from '../providers/fakeAppServer'

// The fence a shift worker runs under, as Codex is told it: the thread settings for the worker, and the same profile as
// `-c` flags for the check runner's own app-server. Paths carry a space, a quote and a backslash, which TOML must escape.

const FOLDER = '/Users/me/Orbit Data/shifts/work/item-1/My "app"'
const SCRATCH = '/private/var/folders/zz/T/orbit-shift-0123456789ab'
const TEMP = '/private/var/folders/zz/T'
const DENIED = ['/Users/me/Library/Application Support/Orbit/Data', '/Users/me/.ssh', 'C:\\odd\\path']
const CAP = 'abcDEF0123456789_-abcDEF0123456789_-abcDEF0'
const contained: ContainedExecution = {
  scratch: SCRATCH,
  denied: DENIED,
  report: { command: '/usr/bin/perl', args: ['/relay.pl', '/sock', 'run-1', '30'], env: { ORBIT_SHIFT_CAP: CAP } },
}

/** Every feature a worker must not have, written out so dropping one from the source fails here. */
const FEATURES_OFF = {
  apps: false,
  plugins: false,
  browser_use: false,
  browser_use_external: false,
  in_app_browser: false,
  computer_use: false,
  image_generation: false,
  multi_agent: false,
  multi_agent_v2: false,
  code_mode_host: false,
  memories: false,
  tool_suggest: false,
  skill_search: false,
  goals: false,
  hooks: false,
}

const PROFILE = {
  extends: ':workspace',
  filesystem: {
    '/Users/me/Library/Application Support/Orbit/Data': 'deny',
    '/Users/me/.ssh': 'deny',
    'C:\\odd\\path': 'deny',
    [FOLDER]: 'write',
    [TEMP]: 'read',
    [SCRATCH]: 'write',
    ':tmpdir': 'read',
    ':slash_tmp': 'write',
  },
  network: { enabled: false },
}

describe('codexContained', () => {
  const settings = codexContained(FOLDER, contained, ['github', 'linear'])

  it('never asks for approval and runs under the orbit-shift profile, named as the default', () => {
    expect(settings.approvalPolicy).toBe('never')
    expect(settings.permissions).toBe('orbit-shift')
    expect(SHIFT_PROFILE).toBe('orbit-shift')
    expect(settings.config!['default_permissions']).toBe('orbit-shift')
  })

  it('denies the denied paths, writes the folder and scratch, reads the user temp folder, writes /tmp, with no network', () => {
    const profile = (settings.config!['permissions'] as Record<string, unknown>)['orbit-shift']
    expect(profile).toEqual(PROFILE)
    // The workspace and scratch come after the denials (the source says the more specific path wins, probed).
    expect(Object.keys((profile as typeof PROFILE).filesystem)).toEqual([...DENIED, FOLDER, TEMP, SCRATCH, ':tmpdir', ':slash_tmp'])
    expect(Object.keys(settings.config!['permissions'] as object)).toEqual(['orbit-shift'])
  })

  it('gives commands core variables with TMPDIR at the scratch folder, turns every listed feature, web search and notify off', () => {
    expect(settings.config!['shell_environment_policy']).toEqual({ inherit: 'core', set: { TMPDIR: SCRATCH } })
    expect(settings.config!['features']).toEqual(FEATURES_OFF)
    expect(settings.config!['web_search']).toBe('disabled')
    expect(settings.config!['notify']).toEqual([])
  })

  it('turns each user MCP server off by name and adds only the reporting server, carrying the attempt capability', () => {
    expect(settings.config!['mcp_servers']).toEqual({
      github: { enabled: false },
      linear: { enabled: false },
      orbit_shift: { command: '/usr/bin/perl', args: ['/relay.pl', '/sock', 'run-1', '30'], env: { ORBIT_SHIFT_CAP: CAP }, tool_timeout_sec: 30 },
    })
  })

  it('a user server named orbit_shift is replaced by the reporting server, never kept or merely disabled', () => {
    const servers = codexContained(FOLDER, contained, ['orbit_shift', 'github']).config!['mcp_servers'] as Record<string, unknown>
    expect(Object.keys(servers).sort()).toEqual(['github', 'orbit_shift'])
    expect(servers['orbit_shift']).toEqual({ command: '/usr/bin/perl', args: ['/relay.pl', '/sock', 'run-1', '30'], env: { ORBIT_SHIFT_CAP: CAP }, tool_timeout_sec: 30 })
  })

  it('with no user servers, the reporting server is the only one', () => {
    expect(Object.keys(codexContained(FOLDER, contained, []).config!['mcp_servers'] as object)).toEqual(['orbit_shift'])
  })
})

/**
 * A strict reader of the TOML values the flags use: basic strings (TOML's escapes only, no raw control characters),
 * booleans, integers, arrays and inline tables with bare or quoted keys. It throws on anything else or on input left
 * over, so a flag Codex would read as a plain string (it falls back to that when TOML fails to parse) fails here.
 */
function parseToml(src: string): unknown {
  let i = 0
  const fail = (what: string): never => {
    throw new Error(`${what} at ${i} in ${src}`)
  }
  const space = () => {
    while (src[i] === ' ' || src[i] === '\t') i++
  }
  const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
  const string = (): string => {
    let out = ''
    i++
    for (;;) {
      const c = src[i++]
      if (c === undefined) return fail('unterminated string')
      if (c === '"') return out
      if (c === '\\') {
        const e = src[i++]!
        if (ESCAPES[e] !== undefined) out += ESCAPES[e]
        else if (e === 'u' && /^[0-9A-Fa-f]{4}$/.test(src.slice(i, i + 4))) {
          out += String.fromCharCode(parseInt(src.slice(i, i + 4), 16))
          i += 4
        } else fail(`bad escape \\${e}`)
      } else if (c < ' ' || c === '\x7f') fail('raw control character')
      else out += c
    }
  }
  const key = (): string => {
    if (src[i] === '"') return string()
    const bare = /^[A-Za-z0-9_-]+/.exec(src.slice(i))?.[0] ?? fail('no key')
    i += bare.length
    return bare
  }
  const value = (): unknown => {
    space()
    const c = src[i]
    if (c === '"') return string()
    if (c === '{') {
      i++
      const table: Record<string, unknown> = {}
      space()
      if (src[i] === '}') return i++, table
      for (;;) {
        space()
        const k = key()
        if (Object.hasOwn(table, k)) fail(`duplicate key ${k}`)
        space()
        if (src[i++] !== '=') fail('no =')
        table[k] = value()
        space()
        const next = src[i++]
        if (next === '}') return table
        if (next !== ',') fail('no , or }')
      }
    }
    if (c === '[') {
      i++
      const array: unknown[] = []
      space()
      if (src[i] === ']') return i++, array
      for (;;) {
        array.push(value())
        space()
        const next = src[i++]
        if (next === ']') return array
        if (next !== ',') fail('no , or ]')
      }
    }
    for (const [word, v] of [['true', true], ['false', false]] as const) {
      if (src.startsWith(word, i)) return (i += word.length), v
    }
    const int = /^[+-]?(0|[1-9][0-9]*)/.exec(src.slice(i))?.[0] ?? fail('no value')
    i += int.length
    return Number(int)
  }
  const v = value()
  space()
  if (i !== src.length) fail('input left over')
  return v
}

describe('the TOML reader the flag test relies on', () => {
  it('reads what it should and refuses what Codex would take as a plain string', () => {
    expect(parseToml('{"a b"={x=[1,-2,true]},c="q\\"\\\\\\u00e9"}')).toEqual({ 'a b': { x: [1, -2, true] }, c: 'q"\\\u00e9' })
    for (const bad of ['{a=1', '{a=1,}', 'orbit-shift', '"unterminated', '{a=1,a=2}', '"bad \\x"', '[1 2]', '{a=1} x']) expect(() => parseToml(bad), bad).toThrow()
  })
})

describe('shiftProfileFlags', () => {
  const fence = { scratch: SCRATCH, denied: DENIED }
  const flags = shiftProfileFlags(FOLDER, fence)
  /** The flags as key and parsed value, in order. */
  const settingsOf = (list: string[]): [string, unknown][] => {
    const out: [string, unknown][] = []
    for (let i = 0; i < list.length; i += 2) {
      expect(list[i]).toBe('-c')
      const pair = list[i + 1]!
      const eq = pair.indexOf('=')
      out.push([pair.slice(0, eq), parseToml(pair.slice(eq + 1))])
    }
    return out
  }

  it('is -c key=value pairs whose TOML reads back as the same profile, environment, features and notify', () => {
    expect(flags).toHaveLength(12)
    expect(settingsOf(flags)).toEqual([
      ['default_permissions', 'orbit-shift'],
      ['permissions.orbit-shift', PROFILE],
      ['shell_environment_policy', { inherit: 'core', set: { TMPDIR: SCRATCH } }],
      ['features', FEATURES_OFF],
      ['notify', []],
      // A folder that does not exist (this test's) is its own only project path.
      ['projects', { [FOLDER]: { trust_level: 'untrusted' } }],
    ])
    expect(flags[1]).toBe('default_permissions="orbit-shift"')
    expect(flags[9]).toBe('notify=[]')
  })

  it('defines the same fence the worker gets, so the check runs under what the worker ran under', () => {
    const config = codexContained(FOLDER, contained, []).config!
    const read = Object.fromEntries(settingsOf(flags))
    expect(read['permissions.orbit-shift']).toEqual((config['permissions'] as Record<string, unknown>)['orbit-shift'])
    expect(read['permissions.orbit-shift']).toEqual(shiftProfile(FOLDER, fence))
    expect(read['default_permissions']).toBe(config['default_permissions'])
    expect(read['shell_environment_policy']).toEqual(config['shell_environment_policy'])
    expect(read['features']).toEqual(config['features'])
    expect(read['notify']).toEqual(config['notify'])
    expect(read['projects']).toEqual(config['projects'])
  })

  it('carries every setting of the fence, as the worker\'s thread does, so none is in one and not the other', () => {
    const config = codexContained(FOLDER, contained, ['github']).config!
    const read = Object.fromEntries(settingsOf(flags))
    const settings = Object.entries(fenceConfig(FOLDER, fence))
    expect(settings.map(([key]) => key)).toEqual(['default_permissions', 'permissions', 'shell_environment_policy', 'features', 'notify', 'projects'])
    for (const [key, value] of settings) {
      expect(config[key], key).toEqual(value)
      if (key === 'permissions') expect({ 'orbit-shift': read['permissions.orbit-shift'] }).toEqual(value)
      else expect(read[key], key).toEqual(value)
    }
  })
})

describe('the fence and the housekeeping lockdown', () => {
  it('turns off every feature the lockdown does but the four a worker works with', () => {
    const kept = DISABLED_FEATURES.filter((f) => !(f in FEATURES_OFF))
    expect(kept).toEqual(['shell_tool', 'unified_exec', 'view_image', 'sleep_tool'])
    expect(Object.keys(FEATURES_OFF).every((f) => (DISABLED_FEATURES as readonly string[]).includes(f))).toBe(true)
  })

  it('keeps every other lockdown setting under the fence: web search, notify and the user servers off', () => {
    const locked = codexLockdown(['github']).config!
    const config = codexContained(FOLDER, contained, ['github']).config!
    for (const key of Object.keys(locked).filter((k) => k !== 'features' && k !== 'mcp_servers')) expect(config[key], key).toEqual(locked[key])
    expect(config['mcp_servers']).toMatchObject(locked['mcp_servers'] as object)
  })
})

describe('skillsFolder', () => {
  it("is the run's folder, or none for a tool-less or a contained run (its injection folder is under the denied data root)", () => {
    expect(skillsFolder({ folder: FOLDER })).toBe(FOLDER)
    expect(skillsFolder({ folder: FOLDER, tools: 'none' })).toBeNull()
    expect(skillsFolder({ folder: FOLDER, contained })).toBeNull()
  })
})

describe('runContained', () => {
  const STOP = new Error('stopped by the test')
  const command = (server: FakeAppServer, signal: AbortSignal) =>
    runContained({ bin: '/fake/codex', folder: FOLDER, fence: contained, argv: ['make', 'test'], outputBytes: 1024, signal, spawn: () => server })
  /** A handler that never answers, resolving `seen` when its request arrives. */
  const held = () => {
    let arrived!: () => void
    const seen = new Promise<void>((resolve) => (arrived = resolve))
    return { seen, handler: () => (arrived(), HOLD) }
  }

  it('runs the command under the orbit-shift profile in the folder, with TMPDIR at the scratch folder, then ends its server', async () => {
    const server = new FakeAppServer([])
    server.handlers.set('initialize', () => ({}))
    server.handlers.set('command/exec', () => ({ exitCode: 3, stdout: 'out', stderr: 'err' }))

    await expect(command(server, new AbortController().signal)).resolves.toEqual({ exitCode: 3, stdout: 'out', stderr: 'err' })

    expect(server.sent('command/exec')[0]!['params']).toMatchObject({
      command: ['make', 'test'],
      cwd: FOLDER,
      env: { TMPDIR: SCRATCH },
      outputBytesCap: 1024,
      disableTimeout: true,
      permissionProfile: SHIFT_PROFILE,
    })
    expect(server.killed).toBe(true)
  })

  it('a Stop while its server starts ends that server and rejects with the reason, running nothing', async () => {
    const server = new FakeAppServer([])
    const init = held()
    server.handlers.set('initialize', init.handler)
    const stop = new AbortController()

    const run = command(server, stop.signal)
    await init.seen
    stop.abort(STOP)

    await expect(run).rejects.toBe(STOP)
    expect(server.killed).toBe(true)
    expect(server.sent('command/exec')).toEqual([])
  })

  it('a Stop while the command runs terminates that command, then ends its server and rejects with the reason', async () => {
    const server = new FakeAppServer([])
    const exec = held()
    server.handlers.set('initialize', () => ({}))
    server.handlers.set('command/exec', exec.handler)
    server.handlers.set('command/exec/terminate', () => ({}))
    const stop = new AbortController()

    const run = command(server, stop.signal)
    await exec.seen
    stop.abort(STOP)
    server.emitLine({ id: server.sent('command/exec')[0]!['id'], result: { exitCode: 143, stdout: '', stderr: '' } })

    await expect(run).rejects.toBe(STOP)
    const { processId } = server.sent('command/exec')[0]!['params'] as { processId: string }
    expect(server.sent('command/exec/terminate').map((m) => m['params'])).toEqual([{ processId }])
    expect(server.killed).toBe(true)
  })
})
