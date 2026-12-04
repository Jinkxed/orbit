import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { chromeFor, chromeInstalled } from '../../src/main/chrome'
import { chromeOffServers } from '../../src/main/providers/codex/chrome'

describe('chromeFor', () => {
  it('on (stored on or unset) with Chrome installed starts runs with Chrome', () => {
    expect(chromeFor(null, true)).toBe(true)
    expect(chromeFor('on', true)).toBe(true)
  })

  it('off starts runs without Chrome, installed or not', () => {
    expect(chromeFor('off', true)).toBe(false)
    expect(chromeFor('off', false)).toBe(false)
  })

  it('on without Chrome installed leaves it to the provider', () => {
    expect(chromeFor(null, false)).toBeUndefined()
    expect(chromeFor('on', false)).toBeUndefined()
  })
})

describe('chromeInstalled', () => {
  let dir: string | undefined
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }))

  it('is true only for an executable program at one of the paths', () => {
    dir = mkdtempSync(join(tmpdir(), 'orbit-chrome-'))
    const program = join(dir, 'Google Chrome')
    const folder = join(dir, 'Google Chrome.app')
    expect(chromeInstalled([program])).toBe(false)
    writeFileSync(program, '')
    chmodSync(program, 0o644)
    expect(chromeInstalled([program])).toBe(false)
    mkdirSync(folder)
    chmodSync(folder, 0o755)
    expect(chromeInstalled([folder])).toBe(false)
    chmodSync(program, 0o755)
    expect(chromeInstalled([join(dir, 'missing'), program])).toBe(true)
  })
})

describe('chromeOffServers', () => {
  const effective = (backends: unknown) => ({ mcp_servers: { node_repl: { command: 'x', env: { BROWSER_USE_AVAILABLE_BACKENDS: backends, KEEP: '1' } } } })

  it('drops chrome from the browser runtime, keeping the other backends in order', () => {
    expect(chromeOffServers(effective('chrome,iab,mcpapps'))).toEqual({ node_repl: { env: { BROWSER_USE_AVAILABLE_BACKENDS: 'iab,mcpapps' } } })
    expect(chromeOffServers(effective('iab, chrome ,mcpapps'))).toEqual({ node_repl: { env: { BROWSER_USE_AVAILABLE_BACKENDS: 'iab,mcpapps' } } })
    expect(chromeOffServers(effective('chrome'))).toEqual({ node_repl: { env: { BROWSER_USE_AVAILABLE_BACKENDS: '' } } })
  })

  it('finds the runtime by its backends variable, whatever the server is named, and leaves other servers alone', () => {
    const config = {
      mcp_servers: {
        browser_runtime: { env: { BROWSER_USE_AVAILABLE_BACKENDS: 'chrome,iab' } },
        other: { env: { BROWSER_USE_AVAILABLE_BACKENDS: 'iab' } },
        plain: { command: 'x' },
      },
    }
    expect(chromeOffServers(config)).toEqual({ browser_runtime: { env: { BROWSER_USE_AVAILABLE_BACKENDS: 'iab' } } })
  })

  it('is empty when nothing gives a thread Chrome', () => {
    expect(chromeOffServers(effective('iab,mcpapps'))).toEqual({})
    expect(chromeOffServers(effective('chromium'))).toEqual({})
    expect(chromeOffServers(effective(7))).toEqual({})
    expect(chromeOffServers({ mcp_servers: { node_repl: { command: 'x' } } })).toEqual({})
    expect(chromeOffServers({ mcp_servers: {} })).toEqual({})
    expect(chromeOffServers({})).toEqual({})
    expect(chromeOffServers(null)).toEqual({})
  })
})
