// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { isStorageKind } from '../../src/shared/storage'
import { storageDir, storageLocations } from '../../src/main/storage'

afterEach(() => {
  delete process.env['ORBIT_HOME']
})

describe('storage locations', () => {
  it('are the CLIs’ own folders and Orbit’s data root, with the home folder shown as ~', () => {
    expect(storageLocations({}, '/Users/chad')).toEqual([
      { kind: 'claude', path: expect.stringMatching(/\/\.claude\/projects$/) },
      { kind: 'codex', path: expect.stringMatching(/\/\.codex\/sessions$/) },
      { kind: 'gemini', path: expect.stringMatching(/\/\.gemini\/antigravity-cli\/brain$/) },
      { kind: 'orbit', path: expect.stringMatching(/\/Library\/Application Support\/Orbit\/Data$/) },
    ])
  })

  it('follow the same overrides the providers and Orbit read', () => {
    process.env['ORBIT_HOME'] = '/Users/chad/orbit-dev'
    const env = { CLAUDE_PROJECTS_DIR: '/Users/chad/alt/claude', CODEX_HOME: '/Volumes/work/codex' }
    expect(storageDir('claude', env)).toBe('/Users/chad/alt/claude')
    expect(storageDir('codex', env)).toBe('/Volumes/work/codex/sessions')
    expect(storageLocations(env, '/Users/chad')).toEqual([
      { kind: 'claude', path: '~/alt/claude' },
      // Outside the home folder: shown in full.
      { kind: 'codex', path: '/Volumes/work/codex/sessions' },
      { kind: 'gemini', path: expect.stringMatching(/\/\.gemini\/antigravity-cli\/brain$/) },
      { kind: 'orbit', path: '~/orbit-dev' },
    ])
  })

  it('a folder whose name only starts like the home folder keeps its full path', () => {
    expect(storageLocations({ CLAUDE_PROJECTS_DIR: '/Users/chadwick/projects' }, '/Users/chad')[0]).toEqual({ kind: 'claude', path: '/Users/chadwick/projects' })
  })

  it('only the four kinds are accepted from the renderer', () => {
    expect(['claude', 'codex', 'gemini', 'orbit'].every(isStorageKind)).toBe(true)
    expect([undefined, null, '/etc', '../..', 'Claude', {}].some(isStorageKind)).toBe(false)
  })
})
