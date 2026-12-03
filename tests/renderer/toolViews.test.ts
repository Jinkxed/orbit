import { describe, expect, it } from 'vitest'
import { stepLine, toolsSummary, toolView } from '../../src/renderer/thread/toolViews'
import { claudeToolCall } from '../../src/shared/thread'

describe('toolView', () => {
  it("names Claude's tools as Claude Code shows them, and MCP tools by server and tool", () => {
    expect(toolView('claude', { name: 'Grep', summary: 'TODO' })).toEqual({ kind: 'search', label: 'Search', target: 'TODO' })
    expect(toolView('claude', { name: 'MultiEdit', summary: 'a.ts' })).toEqual({ kind: 'edit', label: 'Edit', target: 'a.ts', file: true })
    expect(toolView('claude', { name: 'mcp__linear__save_issue', summary: 'INT-1' })).toEqual({ kind: 'other', label: 'linear: save_issue', target: 'INT-1' })
    expect(toolView('claude', { name: 'Skill', summary: 'simplify' })).toEqual({ kind: 'other', label: 'Skill', target: 'simplify' })
  })

  it("reads Codex shell commands as the Codex app does: reading, searching and listing are exploring", () => {
    expect(toolView('codex', { name: 'shell', summary: 'cd /repo && cat package.json' }).kind).toBe('read')
    expect(toolView('codex', { name: 'exec_command', summary: 'sed -n 1,40p a.ts' }).kind).toBe('read')
    expect(toolView('codex', { name: 'shell', summary: "sed -i '' s/a/b/ a.ts" }).kind).toBe('command')
    expect(toolView('codex', { name: 'shell', summary: 'rg -n foo' }).kind).toBe('search')
    expect(toolView('codex', { name: 'local_shell', summary: 'ls -la' }).kind).toBe('list')
    expect(toolView('codex', { name: 'shell', summary: 'CI=1 pnpm test' })).toEqual({ kind: 'command', label: 'Ran', target: 'CI=1 pnpm test' })
    expect(toolView('codex', { name: 'apply_patch', summary: 'a.ts' })).toEqual({ kind: 'edit', label: 'Edited', target: 'a.ts', file: true })
    expect(toolView('codex', { name: 'shell_command', summary: 'git status' }).kind).toBe('command')
    // A run Orbit drives names them in its events as `command`, `file change` and `web search`.
    expect(toolView('codex', { name: 'command', summary: 'pnpm test' })).toEqual({ kind: 'command', label: 'Ran', target: 'pnpm test' })
    expect(toolView('codex', { name: 'command', summary: 'cat a.ts' }).kind).toBe('read')
    // A change lists every file it touched, so it is never cut to one file's name.
    expect(toolView('codex', { name: 'file change', summary: '/w/a.ts, /w/b.json' })).toEqual({ kind: 'edit', label: 'Edited', target: '/w/a.ts, /w/b.json' })
    expect(stepLine('codex', { tool: { name: 'file change', summary: '/w/a.ts, /w/b.json' }, text: null }, true)?.line).toBe('Edited /w/a.ts, /w/b.json')
    expect(toolView('codex', { name: 'web search', summary: 'vite 7' })).toEqual({ kind: 'web', label: 'Searched the web', target: 'vite 7' })
  })

  it("names the Antigravity CLI's ACP tools (the names its record and approvals use) by what they do", () => {
    expect(toolView('gemini', { name: 'read_file', summary: '/w/big.txt' })).toEqual({ kind: 'read', label: 'Read', target: '/w/big.txt', file: true })
    expect(toolView('gemini', { name: 'write_file', summary: '/w/a.txt' })).toEqual({ kind: 'edit', label: 'Write', target: '/w/a.txt', file: true })
    expect(toolView('gemini', { name: 'edit_file', summary: '/w/a.txt' })).toEqual({ kind: 'edit', label: 'Edit', target: '/w/a.txt', file: true })
    expect(toolView('gemini', { name: 'run_command', summary: 'cat hello.txt' })).toEqual({ kind: 'command', label: 'Run', target: 'cat hello.txt' })
    // Claude's names mean nothing on Gemini.
    expect(toolView('gemini', { name: 'Read', summary: 'a' })).toEqual({ kind: 'other', label: 'Read', target: 'a' })
  })
})

describe('toolsSummary', () => {
  const views = (provider: 'claude' | 'codex', names: [string, string][]) => names.map(([name, summary]) => toolView(provider, { name, summary }))

  it("words a Claude run of tools in Claude Code's order", () => {
    expect(toolsSummary('claude', views('claude', [['Read', 'a'], ['Grep', 'b'], ['Read', 'c'], ['Bash', 'd'], ['WebFetch', 'e']]))).toBe(
      'Searched for 1 pattern, read 2 files, ran 1 command, fetched 1 page',
    )
    expect(toolsSummary('claude', views('claude', [['Skill', 'x'], ['Skill', 'y']]))).toBe('Used 2 tools')
  })

  it("words a Codex run of tools in the Codex app's, with exploring first", () => {
    expect(toolsSummary('codex', views('codex', [['shell', 'cat a'], ['shell', 'rg b'], ['shell', 'rg c'], ['shell', 'pnpm test']]))).toBe(
      'Explored 1 file, 2 searches, ran 1 command',
    )
    expect(toolsSummary('codex', views('codex', [['apply_patch', 'a.ts']]))).toBe('Edited 1 file')
  })

  it('words a Gemini run of tools as the folded line does for Claude', () => {
    const gemini = [['write_file', 'a'], ['edit_file', 'a'], ['read_file', 'b'], ['run_command', 'ls missing-dir']].map(([name, summary]) =>
      toolView('gemini', { name: name!, summary: summary! }),
    )
    expect(toolsSummary('gemini', gemini)).toBe('Read 1 file, edited 2 files, ran 1 command')
  })
})

describe('stepLine', () => {
  it("says a step's tool call in its thread's words, or its line of text", () => {
    expect(stepLine('claude', { tool: { name: 'Edit', summary: '/w/src/a.ts' }, text: null })).toEqual({
      view: { kind: 'edit', label: 'Edit', target: '/w/src/a.ts', file: true },
      line: 'Edit /w/src/a.ts',
    })
    expect(stepLine('codex', { tool: { name: 'shell', summary: 'pnpm test' }, text: null })?.line).toBe('Ran pnpm test')
    expect(stepLine('claude', { tool: null, text: '  Checking the tests.  ' })).toEqual({ view: null, line: 'Checking the tests.' })
  })

  it('cut short for a card: a file by its name', () => {
    expect(stepLine('gemini', { tool: { name: 'read_file', summary: '/w/docs/big.txt' }, text: null }, true)?.line).toBe('Read big.txt')
    expect(stepLine('claude', { tool: { name: 'Bash', summary: 'pnpm build && pnpm test' }, text: null }, true)?.line).toBe('Bash pnpm build && pnpm test')
    // A target that is not a file stays whole: the card's line cuts it short to fit.
    expect(stepLine('claude', { tool: { name: 'Grep', summary: 'src/a/b' }, text: null }, true)?.line).toBe('Search src/a/b')
  })

  it('cut short for a card: a path its summary cut keeps its whole line, never a folder named as the file', () => {
    const deep = `/w/${'nested-folder/'.repeat(20)}dist/index.d.ts`
    const summary = claudeToolCall('Read', { file_path: deep }).summary
    expect(summary).toMatch(/…$/)
    const line = stepLine('claude', { tool: { name: 'Read', summary }, text: null }, true)!.line
    expect(line).toBe(`Read ${summary}`)
    // A whole path still reads as its file's name.
    expect(stepLine('claude', { tool: { name: 'Read', summary: claudeToolCall('Read', { file_path: '/w/dist/index.d.ts' }).summary }, text: null }, true)?.line).toBe('Read index.d.ts')
  })

  it('is null for a step that says nothing', () => {
    expect(stepLine('claude', null)).toBeNull()
    expect(stepLine('claude', undefined)).toBeNull()
    expect(stepLine('claude', { tool: null, text: '   ' })).toBeNull()
    expect(stepLine('claude', { tool: null, text: null })).toBeNull()
  })
})
