import { describe, expect, it } from 'vitest'
import { toolsSummary, toolView } from '../../src/renderer/thread/toolViews'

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
