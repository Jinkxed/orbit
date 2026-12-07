import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { removeScratchProject } from '../../src/main/housekeeping/claude'
import { scratchFolder } from '../../src/main/housekeeping/types'
import { claudeChildEnv, resolveClaudeBin } from '../../src/main/providers/claude/binary'
import { isExecutable } from '../../src/main/providers/common'
import { codexBinPath } from '../../src/main/providers/codex/binary'
import { ClaudeMcp, claudeSession } from '../../src/main/sites/mcp/claude'
import { codexSession } from '../../src/main/sites/mcp/codex'
import { collectionsOf, listAllSites, updateName, updateTitle } from '../../src/main/sites/mcp/contract'
import { siteCollectionsReader } from '../../src/main/sites/mcp/reader'
import type { CallTool } from '../../src/main/sites/mcp/types'

const SERVER = join(__dirname, '../fixtures/siteMcp/server.mjs')
const STORE = { prefix: 'staff', pageSize: 2, breaks: true }

/** A ClaudeMcp on the real CLI, in a scratch folder; `extra` args appended (a stand-in server's --mcp-config). */
async function withClaude(extra: string[], env: NodeJS.ProcessEnv, fn: (c: ClaudeMcp) => Promise<void>): Promise<void> {
  const folder = scratchFolder()
  const claude = await ClaudeMcp.open(await resolveClaudeBin(), folder.path, (bin, args, cwd) =>
    spawn(bin, [...args, ...extra], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...claudeChildEnv(), ...env } }),
  )
  try {
    await fn(claude)
  } finally {
    await claude.close()
    folder.remove()
    await removeScratchProject(folder.path)
  }
}

/** The stand-in collection's whole round: listing over pages, both changes, the link-break guard, refusals in its words. */
async function exercise(call: CallTool, tools: Parameters<typeof collectionsOf>[0]): Promise<void> {
  const [c] = collectionsOf(tools)
  expect(c).toMatchObject({ prefix: 'staff', list: 'staff_list_sites', updateTitle: 'staff_update_site_title', updateName: 'staff_update_site_name', nameBreaksLinks: true })
  expect((await listAllSites(call, c!.list)).map((s) => s.id)).toEqual(['s2', 's3', 's1'])
  expect(await updateTitle(call, c!.updateTitle!, 's1', 'Q3 plan, final')).toMatchObject({ id: 's1', title: 'Q3 plan, final' })
  await expect(updateTitle(call, c!.updateTitle!, 's1', 'taken')).rejects.toThrow('That title is not allowed here.')
  await expect(updateName(call, c!, 's1', 'q3-final', false)).rejects.toThrow('confirm it first')
  expect(await updateName(call, c!, 's1', 'q3-final', true)).toMatchObject({ name: 'q3-final', url: 'https://q3-final.example.test/' })
  await expect(updateName(call, c!, 's2', 'q3-final', true)).rejects.toThrow('The address q3-final is taken.')
}

// Runs against the real `claude` and `codex` CLIs on the user's own logins, in scratch folders. Read-only on the user's
// servers: it reads their status and calls only list tools. Changes go only to the stand-in server it loads itself.
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('site MCPs through the real CLIs (live)', () => {
  it("reads the user's real site collections through both CLIs, as the app does (read-only: refresh only)", async () => {
    const codexBin = codexBinPath()
    const reader = siteCollectionsReader({
      open: async (cli, signal) => (cli === 'claude' ? claudeSession(await resolveClaudeBin(), signal) : isExecutable(codexBin) ? codexSession(codexBin, signal) : null),
    })
    try {
      const t0 = Date.now()
      const result = await reader.refresh()
      console.log(`read in ${Date.now() - t0}ms`, result)
      for (const c of reader.read()) console.log(`${c.label} via ${c.via}: ${c.sites.length} sites${c.error ? `; ${c.error}` : ''}`, c.sites.map((s) => s.title))
      // Diagnostic: what this reads depends on the user's own accounts and connectors (a server may refuse, a connector
      // may be late), so it prints them. The stand-in tests below assert the behavior.
      console.log('problems', reader.problems())
    } finally {
      await reader.dispose()
    }
  })

  it("lists every site collection among the user's Claude servers through mcp_call (read-only)", async () => {
    await withClaude([], {}, async (claude) => {
      expect(claude.canCall).toBe(true)
      const { list, partial } = await claude.settledStatus()
      console.log('partial', partial, 'servers', list.length, 'connectors', list.filter((s) => s.connector).length)
      for (const s of list.filter((s) => /sites?|staff/i.test(s.name))) console.log('server', s.name, s.status, s.tools.length)
      for (const server of list) {
        for (const c of collectionsOf(server.tools)) {
          const sites = await listAllSites((tool, args) => claude.call(server.name, tool, args), c.list)
          console.log(`${server.name} [${c.prefix}]: ${sites.length} sites`, sites.map((s) => s.title))
        }
      }
    })
  })

  it('lists, pages and changes a stand-in collection through claude mcp_call, refusals in its words, results wrapped as { data }', async () => {
    const config = JSON.stringify({ mcpServers: { 'stand-in sites': { type: 'stdio', command: process.execPath, args: [SERVER] } } })
    const options = JSON.stringify({ ...STORE, envelope: true })
    await withClaude(['--mcp-config', config], { SITE_MCP_OPTIONS: options, ELECTRON_RUN_AS_NODE: '1' }, async (claude) => {
      const server = (await claude.settledStatus()).list.find((s) => s.name === 'stand-in sites')
      expect(server).toMatchObject({ status: 'connected', serverName: 'stand-in-sites' })
      await exercise((tool, args) => claude.call(server!.name, tool, args), server!.tools)
    })
  })

  it('lists, pages and changes a stand-in collection through codex app-server mcpServer/tool/call', async () => {
    const bin = codexBinPath()
    expect(isExecutable(bin)).toBe(true)
    // A Codex home of its own, never the user's: its config.toml holds the stand-in and a second server, which a change
    // never starts: listed alone, and off on the call's thread. Were it started, it would leave its marker file.
    const home = mkdtempSync(join(tmpdir(), 'orbit-live-codex-home-'))
    const marker = join(home, 'other-started')
    writeFileSync(
      join(home, 'config.toml'),
      [
        '[mcp_servers.standin]',
        `command = ${JSON.stringify(process.execPath)}`,
        `args = [${JSON.stringify(SERVER)}]`,
        `env = { ELECTRON_RUN_AS_NODE = "1", SITE_MCP_OPTIONS = '${JSON.stringify(STORE)}' }`,
        '',
        '[mcp_servers.other]',
        `command = ${JSON.stringify(process.execPath)}`,
        `args = ["-e", ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(marker)}, '')`)}]`,
        'env = { ELECTRON_RUN_AS_NODE = "1" }',
        '',
      ].join('\n'),
    )
    const session = await codexSession(bin, new AbortController().signal, (b, cwd) =>
      spawn(b, ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CODEX_HOME: home } }),
    )
    try {
      // Listed alone, as a change lists it: the other server is not started.
      const { list } = await session.servers('standin')
      expect(list.map((s) => [s.name, s.status, s.serverName])).toEqual([['standin', 'connected', 'stand-in-sites']])
      await exercise((tool, args) => session.call('standin', tool, args), list[0]!.tools)
      expect(existsSync(marker)).toBe(false)
    } finally {
      await session.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
