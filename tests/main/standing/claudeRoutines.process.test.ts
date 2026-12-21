// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { fetchClaudeRoutines, routineList } from '../../../src/main/standing/claudeRoutines'

it('calls only the routine list through Claude Code MCP and cleans up its scratch folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-routines-'))
  onTestFinished(() => {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  })
  const bin = join(dir, 'claude')
  vi.stubEnv('ORBIT_CLAUDE_BIN', bin)
  const page = JSON.stringify({ data: [{ id: 'trig_test', name: 'Nightly' }], has_more: false })
  const result = { content: [{ type: 'text', text: JSON.stringify({ status: 200, json: page }) }] }
  writeFileSync(bin, `#!/bin/sh
pwd -P > "${dir}/cwd"
printf '%s\\n' "$@" > "${dir}/args"
read -r init
echo '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r ready
read -r call
printf '%s\\n' "$init" "$ready" "$call" > "${dir}/requests"
printf '%s\\n' '${JSON.stringify({ jsonrpc: '2.0', id: 2, result })}'
`, { mode: 0o700 })
  const response = await fetchClaudeRoutines(new AbortController().signal, () => 1)
  expect(routineList(response!.result, response!.at).lists).toEqual([{ ids: ['trig_test'], at: 1 }])
  const read = (file: string) => readFileSync(join(dir, file), 'utf8').trim()
  expect(read('args').split('\n')).toEqual(['--setting-sources', '', '--strict-mcp-config', 'mcp', 'serve'])
  const requests = read('requests').split('\n').map((line) => JSON.parse(line))
  expect(requests.map((r) => r.method)).toEqual(['initialize', 'notifications/initialized', 'tools/call'])
  expect(requests[2].params).toEqual({ name: 'RemoteTrigger', arguments: { action: 'list' } })
  expect(read('cwd')).toContain('orbit-housekeeping-')
  expect(existsSync(read('cwd'))).toBe(false)
})
