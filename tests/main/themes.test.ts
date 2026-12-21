// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchFixture } from '../watchFixture'
import type { SettingKey } from '../../src/shared/settingKeys'

const windows: { setBackgroundColor: (c: string) => void }[] = []
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => windows }, nativeTheme: { themeSource: 'system', shouldUseDarkColors: true } }))

const { readThemeFiles, watchThemes, savedGround, setGround, startThemes } = await import('../../src/main/themes')
const { getSetting, setSetting } = await import('../../src/main/store/settings')
const { themesDir, dbPath } = await import('../../src/main/paths')
const { openDb } = await import('../../src/main/store/db')
const { nativeTheme } = await import('electron')

let root: string
const write = (file: string, value: unknown) => writeFileSync(join(themesDir(), file), typeof value === 'string' ? value : JSON.stringify(value))
const ink = { id: 'ink', label: 'Ink', level: 'text', data: { '--text-heading': '#fff' } }
const seti = { id: 'seti', label: 'Seti', level: 'icon', data: { '.ts': 'typescript' } }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-themes-'))
  process.env['ORBIT_HOME'] = root
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

describe('readThemeFiles', () => {
  it('reads nothing from a folder that does not exist yet', () => {
    expect(readThemeFiles(themesDir())).toEqual({ themes: [], errors: [] })
  })

  it('reads a pack covering two levels, and lists every bad file by name with why, logged', () => {
    mkdirSync(themesDir())
    write('pack.json', [ink, seti])
    write('broken.json', '{ "id": ')
    write('odd.json', { ...ink, id: 'odd', level: 'sound' })
    write('notes.txt', 'not a theme')
    const read = readThemeFiles(themesDir())
    expect(read.themes).toEqual([
      { file: 'pack.json', def: ink },
      { file: 'pack.json', def: seti },
    ])
    expect(read.errors.map((e) => e.file)).toEqual(['broken.json', 'odd.json'])
    expect(read.errors[0].message).toMatch(/^not valid JSON/)
    expect(read.errors[1].message).toContain('unknown level "sound"')
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('broken.json rejected'))
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('odd.json rejected'))
  })

  it('a rejected file names the levels its themes declare, past the defect; none when it is not JSON', () => {
    mkdirSync(themesDir())
    write('broken.json', '{ "id": ')
    write('bad-text.json', { ...ink, data: { color: 'red' } })
    // One bad theme rejects the whole pack, its good color theme with it: the file still names both levels.
    write('pack.json', [{ id: 'dusk', label: 'Dusk', level: 'color', kind: 'dark', data: {} }, { ...seti, data: { '.ts': 1 } }])
    write('odd.json', { ...ink, id: 'odd', level: 'sound' })
    const levels = Object.fromEntries(readThemeFiles(themesDir()).errors.map((e) => [e.file, e.levels]))
    expect(levels).toEqual({ 'bad-text.json': ['text'], 'broken.json': [], 'odd.json': [], 'pack.json': ['color', 'icon'] })
  })
})

describe('watchThemes', () => {
  it('creates the folder and reports an added, edited and removed file live', async () => {
    const onChange = vi.fn()
    const watcher = watchThemes(themesDir(), onChange, 20, watchFixture('ink.json'))
    try {
      const step = async (change: () => void) => {
        onChange.mockClear()
        change()
        await vi.waitFor(() => expect(onChange).toHaveBeenCalled(), { timeout: 8000 })
      }
      await step(() => write('ink.json', ink))
      expect(readThemeFiles(themesDir()).themes[0].def.label).toBe('Ink')
      await step(() => write('ink.json', { ...ink, label: 'Ink, edited' }))
      expect(readThemeFiles(themesDir()).themes[0].def.label).toBe('Ink, edited')
      await step(() => unlinkSync(join(themesDir(), 'ink.json')))
      expect(readThemeFiles(themesDir()).themes).toEqual([])
    } finally {
      watcher.close()
    }
  }, 30_000)
})

describe('startThemes', () => {
  const theme = nativeTheme as { themeSource: string; shouldUseDarkColors: boolean }
  /** A launch on a Mac in `kind` over a store holding `settings`: what it leaves stored, and the native theme it pins. */
  function launch(kind: 'light' | 'dark', settings: Partial<Record<SettingKey, string>> = {}) {
    const db = openDb(dbPath())
    try {
      for (const [key, value] of Object.entries(settings) as [SettingKey, string][]) setSetting(db, key, value)
      theme.themeSource = 'system'
      theme.shouldUseDarkColors = kind === 'dark'
      startThemes(db)
      return { appearance: getSetting(db, 'appearance'), ground: savedGround(db), themeSource: theme.themeSource }
    } finally {
      theme.shouldUseDarkColors = true
      db.close()
    }
  }

  it("a first run starts on Orbit's own theme of the Mac's light or dark, the window opening on its ground", () => {
    expect(launch('light')).toEqual({ appearance: '{"color":"light"}', ground: { kind: 'light', background: '#ffffff' }, themeSource: 'light' })
  })

  it('a first run on a dark Mac starts on Default dark', () => {
    expect(launch('dark')).toEqual({ appearance: '{"color":"default"}', ground: { kind: 'dark', background: '#181818' }, themeSource: 'dark' })
  })

  it("quitting a first run's setup keeps the theme it picked: a stored Appearance is never replaced", () => {
    const picked = '{"color":"slate"}'
    const ground = '{"kind":"dark","background":"#1e222a"}'
    expect(launch('light', { appearance: picked, 'window.ground': ground })).toEqual({
      appearance: picked,
      ground: { kind: 'dark', background: '#1e222a' },
      themeSource: 'dark',
    })
  })

  it('a finished setup that never chose a color theme keeps the one it draws, whatever the Mac', () => {
    const ground = '{"kind":"dark","background":"#181818"}'
    expect(launch('light', { 'onboarding.done': '1', 'window.ground': ground })).toEqual({ appearance: null, ground: { kind: 'dark', background: '#181818' }, themeSource: 'dark' })
  })

  it('an Orbit from before setup was stored (a preferred agent, no setup pending) is a finished setup too', () => {
    expect(launch('light', { 'agent.preferred': 'claude' }).appearance).toBeNull()
  })

  it('a seed that cannot be stored is logged, and the launch goes on, on the default dark', () => {
    const db = openDb(dbPath())
    try {
      theme.shouldUseDarkColors = false
      const set = db.prepare.bind(db)
      // Every write fails, as on a read-only data root; reads still answer.
      vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
        if (/^\s*(INSERT|UPDATE|REPLACE)/i.test(sql)) throw new Error('attempt to write a readonly database')
        return set(sql)
      })
      expect(() => startThemes(db)).not.toThrow()
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('not stored, starting on the default: attempt to write a readonly database'))
      expect(theme.themeSource).toBe('dark')
    } finally {
      theme.shouldUseDarkColors = true
      vi.mocked(db.prepare).mockRestore()
      db.close()
    }
  })

  it("a first run whose auto-pick stored an agent (setup still pending) is still a first run", () => {
    expect(launch('light', { 'agent.preferred': 'claude', 'onboarding.pending': '1' }).appearance).toBe('{"color":"light"}')
  })
})

describe('window ground', () => {
  it('opens on the default dark until the renderer reports one, then paints and keeps it', () => {
    const db = openDb(dbPath())
    try {
      const painted: string[] = []
      windows.push({ setBackgroundColor: (c) => painted.push(c) })
      expect(savedGround(db)).toEqual({ kind: 'dark', background: '#181818' })
      setGround(db, { kind: 'light', background: 'rgb(255, 255, 255)' })
      expect(nativeTheme.themeSource).toBe('light')
      expect(painted).toEqual(['rgb(255, 255, 255)'])
      expect(savedGround(db)).toEqual({ kind: 'light', background: 'rgb(255, 255, 255)' })
      expect(() => setGround(db, { kind: 'light', background: 'javascript:1' })).toThrow('Invalid window ground')
      expect(savedGround(db).background).toBe('rgb(255, 255, 255)')
    } finally {
      windows.length = 0
      db.close()
    }
  })
})
