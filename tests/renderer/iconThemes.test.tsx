import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Row } from '../../src/renderer/composer/HandoffPreview'
import { Files } from '../../src/renderer/goal/Files'
import { applyAppearance, registerLevel, registerThemes, themesFor, unregisterLevel } from '../../src/renderer/theme/core'
import { FileIcon, ICON_THEMES, register, type IconThemeData } from '../../src/renderer/theme/icons'
import { iconFor, parseIcon } from '../../src/renderer/theme/icons/fileKind'
import { ICONS } from '../../src/renderer/theme/icons/glyphs'
import { ToolIcon } from '../../src/renderer/thread/ToolIcon'
import { toolView } from '../../src/renderer/thread/toolViews'
import { checkThemeDef } from '../../src/shared/themes'
import { run } from './helpers'

const minimal = ICON_THEMES.find((t) => t.id === 'default')!.data
const colored = ICON_THEMES.find((t) => t.id === 'colored')!.data

afterEach(() => void act(() => applyAppearance({})))

describe('iconFor', () => {
  it.each([
    ['src/renderer/theme/icons/FileIcon.tsx', 'file-code', 'sky'],
    ['src/main/context/compare.ts', 'file-code', 'blue'],
    ['scripts/ts-resolve.mjs', 'file-code', 'amber'],
    ['tool.py', 'file-code', 'emerald'],
    ['run.sh', 'terminal', 'emerald'],
    ['data.json', 'brackets', 'amber'],
    ['docs/brief.md', 'file-text', 'sky'],
    ['src/renderer/app.css', 'palette', 'lilac'],
    ['src/renderer/index.html', 'browser', 'orange'],
    ['.github/workflows/ci.yml', 'settings', undefined],
    ['assets/icon.PNG', 'image', 'pink'],
    ['schema.sql', 'database', 'lilac'],
    ['C:\\repo\\src\\a.ts', 'file-code', 'blue'],
  ])('%s gets %s (%s) by its extension', (path, icon, hue) => {
    expect(iconFor(path, colored)).toEqual(hue ? { icon, hue } : { icon })
  })

  it.each([
    ['package.json', 'package'],
    ['/Users/me/orbit/package.json', 'package'],
    ['pnpm-lock.yaml', 'lock'],
    ['.gitignore', 'git'],
    ['.env', 'lock'],
    ['.env.local', 'lock'],
    ['tsconfig.json', 'settings'],
    ['tsconfig.web.json', 'settings'],
    ['electron.vite.config.ts', 'settings'],
    ['vitest.config.ts', 'settings'],
    ['Dockerfile', 'settings'],
    ['LICENSE', 'file-text'],
    ['Makefile', 'terminal'],
    ['go.mod', 'package'],
    ['Cargo.toml', 'package'],
    ['.github', 'git'],
  ])('%s gets %s by its name, ahead of its extension', (path, icon) => {
    expect(iconFor(path, colored).icon).toBe(icon)
  })

  it('a trailing slash is a folder: a known name gets its own icon, any other the generic folder', () => {
    expect(iconFor('src/', colored)).toEqual({ icon: 'folder-code', hue: 'emerald' })
    expect(iconFor('src//', colored)).toEqual({ icon: 'folder-code', hue: 'emerald' })
    expect(iconFor('/repo/tests/', colored)).toEqual({ icon: 'folder-code', hue: 'sky' })
    expect(iconFor('C:\\repo\\docs\\', colored)).toEqual({ icon: 'folder', hue: 'blue' })
    expect(iconFor('node_modules/', colored)).toEqual({ icon: 'folder', hue: 'sand' })
    expect(iconFor('/', colored)).toEqual({ icon: 'folder', hue: 'sand' })
    for (const known of ['.claude/', '.github/', 'lib/', 'app/']) expect(iconFor(known, colored)).not.toEqual(iconFor('x/', colored))
  })

  it.each([
    ['README', 'no extension'],
    ['notes.xyz', 'an unknown extension'],
    ['.hidden', 'only a leading dot'],
    ['.ts', 'an extension with no name before it'],
    ['', 'an empty path'],
    ['   ', 'only spaces'],
    ['package.json.bak', 'a known name with another extension'],
    ['styles.css/readme', 'a folder named like a file type'],
    ['constructor', 'an object method name'],
    ['tool:read', 'a tool key'],
  ])('%s (%s) gets the generic file icon', (path) => {
    expect(iconFor(path, colored)).toEqual({ icon: 'file' })
  })

  it('matches a whole name, then the longest prefix, then the longest suffix', () => {
    const data: IconThemeData = {
      'a.config.ts': 'package',
      'a*': 'lock',
      'ab*': 'git',
      '*.ts': 'image',
      '*.config.ts': 'settings',
      '*': 'tool',
    }
    expect(iconFor('a.config.ts', data).icon).toBe('package')
    expect(iconFor('ab.config.ts', data).icon).toBe('git')
    expect(iconFor('ax.ts', data).icon).toBe('lock')
    expect(iconFor('b.config.ts', data).icon).toBe('settings')
    expect(iconFor('b.ts', data).icon).toBe('image')
    expect(iconFor('b.md', data).icon).toBe('tool')
    expect(iconFor('b.md', {}).icon).toBe('file')
    expect(iconFor('b/', {}).icon).toBe('file')
  })

  it('keys and names match in any case', () => {
    expect(iconFor('Notes.MD', { '*.Md': 'image' }).icon).toBe('image')
  })

  it('the minimal theme has the same glyphs and no hues', () => {
    for (const path of ['a.ts', 'package.json', 'src/', 'x.png', 'notes.xyz']) {
      expect(iconFor(path, minimal)).toEqual({ icon: iconFor(path, colored).icon })
    }
  })

  it('reads a value as an icon and an optional hue', () => {
    expect(parseIcon('file-code blue')).toEqual({ icon: 'file-code', hue: 'blue' })
    expect(parseIcon('  folder  ')).toEqual({ icon: 'folder' })
    expect(parseIcon('')).toEqual({ icon: 'file' })
  })
})

describe('the icon level', () => {
  it('registers with the theme core, default first, each theme a valid theme file', () => {
    // Built-ins first; a later test registers one more, so only the first two are the shipped ones.
    expect(themesFor('icon').slice(0, 2).map((t) => t.id)).toEqual(['default', 'colored'])
    for (const t of ICON_THEMES) expect(checkThemeDef(JSON.parse(JSON.stringify(t)))).toEqual(t)
  })

  it('every icon a built-in theme names is a known glyph', () => {
    for (const t of ICON_THEMES) for (const v of Object.values(t.data)) expect(ICONS).toHaveProperty(parseIcon(v).icon)
  })

  const iconOf = (el: HTMLElement) => el.querySelector('[data-icon]') as HTMLElement

  it('switches live: an icon already on screen takes the chosen theme', () => {
    const { container } = render(<FileIcon path="src/a.ts" />)
    expect(iconOf(container).style.color).toBe('var(--fg-tertiary)')
    act(() => applyAppearance({ icon: 'colored' }))
    expect(iconOf(container).style.color).toBe('var(--icon-hue-blue)')
    act(() => applyAppearance({}))
    expect(iconOf(container).style.color).toBe('var(--fg-tertiary)')
  })

  it('on a light color theme a hue takes its deeper step', () => {
    registerThemes([{ id: 'paper-test', label: 'Paper', level: 'color', kind: 'light', data: {} }])
    registerLevel({ level: 'color', label: 'Color', defaultId: 'paper-test', apply: () => {} })
    try {
      const { container } = render(<FileIcon path="src/a.ts" />)
      act(() => applyAppearance({ icon: 'colored' }))
      expect(iconOf(container).style.color).toBe('var(--icon-hue-blue-on-light)')
    } finally {
      unregisterLevel('color')
    }
  })

  it('an unknown icon id draws the generic file glyph and an unknown hue the monochrome color, each warned once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    registerThemes([{ id: 'broken', label: 'Broken', level: 'icon', data: { '*.ts': 'no-such-icon blue', '*.md': 'file-text chartreuse', '*.py': 'file-code light blue' } }])
    try {
      act(() => applyAppearance({ icon: 'broken' }))
      const { container } = render(
        <>
          <FileIcon path="a.ts" />
          <FileIcon path="b.ts" />
          <FileIcon path="c.md" />
        </>,
      )
      const icons = container.querySelectorAll<HTMLElement>('[data-icon]')
      expect([...icons].map((i) => i.dataset.icon)).toEqual(['file', 'file', 'file-text'])
      expect(icons[0]!.style.color).toBe('var(--icon-hue-blue)')
      expect(icons[2]!.style.color).toBe('var(--fg-tertiary)')
      expect(warn).toHaveBeenCalledTimes(4)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('more than an icon and a hue'))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"no-such-icon"'))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"chartreuse"'))
    } finally {
      warn.mockRestore()
    }
  })
})

it('an icon still draws, from the built-in default, with no icon level registered', () => {
  unregisterLevel('icon')
  try {
    const { container } = render(<FileIcon path="a.ts" />)
    expect(container.querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('file-code')
  } finally {
    register()
  }
})

describe('ToolIcon', () => {
  const iconOf = (provider: 'claude' | 'codex', name: string, summary: string) => {
    const { container } = render(<ToolIcon view={toolView(provider, { name, summary })} />)
    return container.querySelector('[data-icon]')?.getAttribute('data-icon')
  }

  it('a call on one file shows that file’s icon', () => {
    expect(iconOf('claude', 'Read', '/repo/package.json')).toBe('package')
    expect(iconOf('claude', 'Edit', 'src/App.tsx')).toBe('file-code')
    expect(iconOf('codex', 'apply_patch', 'run.sh')).toBe('terminal')
  })

  it.each([
    ['claude', 'Read'],
    ['claude', 'NotebookRead'],
    ['claude', 'Write'],
    ['claude', 'Edit'],
    ['claude', 'MultiEdit'],
    ['claude', 'NotebookEdit'],
    ['codex', 'apply_patch'],
    ['codex', 'view_image'],
  ] as const)('%s %s acts on one file', (provider, name) => {
    expect(iconOf(provider, name, 'shot.png')).toBe('image')
  })

  it('any other call shows what it did, even when its target looks like a path', () => {
    expect(iconOf('claude', 'Bash', 'cat src/a.ts')).toBe('terminal')
    expect(iconOf('claude', 'Grep', 'TODO')).toBe('search')
    expect(iconOf('codex', 'shell', 'cat package.json')).toBe('file-text')
    expect(iconOf('claude', 'mcp__linear__save_issue', 'INT-1')).toBe('tool')
  })

  it('a file call with no target falls back to its tool kind', () => {
    expect(iconOf('claude', 'Read', '')).toBe('file-text')
  })
})

describe('where file icons show', () => {
  it('a handoff row draws its file icon for a file, never for a decision', () => {
    const { container } = render(
      <ul>
        <Row removed={false} kind="file" name="src/a.ts">
          <span>src/a.ts</span>
        </Row>
        <Row removed={false} kind="decision" name="Keep the 60 day notice">
          <span>Keep the 60 day notice</span>
        </Row>
      </ul>,
    )
    const [file, decision] = container.querySelectorAll('li')
    expect(file!.querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('file-code')
    expect(decision!.querySelector('[data-icon]')).toBeNull()
  })

  it('the goal files list shows each file with its type icon', () => {
    const version = (id: string, path: string) => ({ id, artifactId: `a-${id}`, goalId: 'g1', path, sha256: id, size: 1, runId: 'r1', recordedAt: '2026-11-25T10:00:00.000Z', changedSince: false })
    const { container } = render(<Files runs={[run({ id: 'r1', goalId: 'g1', provider: 'claude', folder: '/p' })]} files={[version('v1', '/p/package.json'), version('v2', '/p/logo.svg')]} />)
    expect([...container.querySelectorAll('[data-icon]')].map((i) => i.getAttribute('data-icon'))).toEqual(['package', 'image'])
  })
})
