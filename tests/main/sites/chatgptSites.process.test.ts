// @vitest-environment node
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { alive, killAll, waitUntil } from '../../processes'
import { fetchChatgptSites } from '../../../src/main/sites/chatgptSites'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-chatgpt-sites-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/**
 * A stand-in `codex app-server`: newline JSON-RPC on stdio, answering initialize, thread/start, the codex_apps status
 * (with the Sites tool) and one page of Sites. It notes the folder it ran in, its arguments and its pid. `mode`
 * 'stuck' never answers the tool call; 'crash' exits with a line on stderr instead. Real Codex is never run here.
 */
function standIn(mode: 'ok' | 'stuck' | 'crash' = 'ok'): string {
  const server = join(dir, 'server.cjs')
  writeFileSync(
    server,
    `const fs = require('fs')
fs.writeFileSync(${JSON.stringify(join(dir, 'cwd'))}, fs.realpathSync(process.cwd()))
fs.writeFileSync(${JSON.stringify(join(dir, 'args'))}, process.argv.slice(2).join(' '))
fs.writeFileSync(${JSON.stringify(join(dir, 'pid'))}, String(process.pid))
const answer = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + '\\n')
let buf = ''
process.stdin.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const m = JSON.parse(line)
    if (m.id === undefined) continue
    if (m.method === 'initialize') answer(m.id, { userAgent: 'stand-in' })
    else if (m.method === 'config/read') answer(m.id, { config: { mcp_servers: { demo: {} } }, origins: {}, layers: null })
    else if (m.method === 'thread/start') answer(m.id, { thread: { id: 'th-1' } })
    else if (m.method === 'mcpServerStatus/list') answer(m.id, { data: [{ name: 'codex_apps', authStatus: 'bearerToken', tools: { 'sites.list_sites': {} } }], nextCursor: null })
    else if (m.method === 'mcpServer/tool/call') {
      fs.writeFileSync(${JSON.stringify(join(dir, 'called'))}, 'yes')
      if (${JSON.stringify(mode)} === 'crash') { process.stderr.write('Error: token expired\\n'); process.exit(3) }
      if (${JSON.stringify(mode)} === 'stuck') continue
      answer(m.id, { content: [], structuredContent: { cursor: null, items: [{ id: 'appgprj_1', title: 'Stand-in site', current_live_url: 'https://stand-in.team.chatgpt.site', updated_at: '2026-12-01T00:00:00Z', latest_edit_context: null }] } })
    }
  }
})
`,
  )
  // Started as the tests' own Node (the Electron binary, run as Node), as the app starts the real codex.
  const bin = join(dir, 'codex')
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${server}" "$@"\n`)
  chmodSync(bin, 0o755)
  return bin
}

const pidOf = (): number => Number(readFileSync(join(dir, 'pid'), 'utf8'))

describe('fetchChatgptSites with a stand-in app-server', () => {
  it('runs `app-server` in a scratch folder it removes, and reads the Sites, ending the process', async () => {
    const bin = standIn()
    const sites = await fetchChatgptSites(bin, new AbortController().signal)
    expect(sites).toEqual([{ id: 'appgprj_1', title: 'Stand-in site', url: 'https://stand-in.team.chatgpt.site/', updatedAt: '2026-12-01T00:00:00.000Z', threadId: null }])
    expect(readFileSync(join(dir, 'args'), 'utf8')).toBe('app-server')
    const cwd = readFileSync(join(dir, 'cwd'), 'utf8')
    expect(cwd).toContain('orbit-housekeeping-')
    expect(existsSync(cwd)).toBe(false)
    expect(alive(pidOf())).toBe(false)
  })

  it('says why when the app-server exits, from its stderr', async () => {
    const bin = standIn('crash')
    await expect(fetchChatgptSites(bin, new AbortController().signal)).rejects.toThrow(/exited \(code 3\)[\s\S]*Error: token expired/)
  })

  it('stops a fetch that never answers when aborted, settling once the process is gone and its folder removed', async () => {
    const bin = standIn('stuck')
    const stop = new AbortController()
    const fetched = fetchChatgptSites(bin, stop.signal)
    fetched.catch(() => {})
    await waitUntil(() => expect(readFileSync(join(dir, 'pid'), 'utf8')).toMatch(/^\d+$/), fetched)
    const pid = pidOf()
    onTestFinished(() => killAll([pid]))
    // Stopped while the stand-in holds the tool call, not while it starts.
    await waitUntil(() => expect(existsSync(join(dir, 'called'))).toBe(true), fetched)
    stop.abort()
    await expect(fetched).rejects.toThrow('stopped')
    expect(alive(pid)).toBe(false)
    expect(existsSync(readFileSync(join(dir, 'cwd'), 'utf8'))).toBe(false)
  })
})
