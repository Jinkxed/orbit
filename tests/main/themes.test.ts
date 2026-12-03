// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const windows: { setBackgroundColor: (c: string) => void }[] = []
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => windows }, nativeTheme: { themeSource: 'system' } }))

const { readThemeFiles, watchThemes, savedGround, setGround } = await import('../../src/main/themes')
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
})

describe('watchThemes', () => {
  it('creates the folder and reports an added, edited and removed file live', async () => {
    const onChange = vi.fn()
    watchThemes(themesDir(), onChange, 20)
    // Each step lets the last step's late events settle, clears the calls, then waits for one from its own change;
    // file events can arrive late on a loaded machine.
    const step = async (change: () => void) => {
      await new Promise((r) => setTimeout(r, 300))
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
  }, 30_000)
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
