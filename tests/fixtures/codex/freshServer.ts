import type { ChildProcess } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { expect, vi } from 'vitest'
import * as detached from '../../../src/main/detached'
import { ensureCodexServer } from '../../../src/main/providers/codex/server'

/** A new temporary home has no server to adopt. Scanning would wait on unrelated processes mid-exec. */
export async function startFreshServer(bin: string, args: string[]) {
  const children: ChildProcess[] = []
  const launches = channel('child_process')
  const record = (event: unknown) => children.push((event as { process: ChildProcess }).process)
  const scan = vi.spyOn(detached, 'processesMatching').mockResolvedValue([])
  launches.subscribe(record)
  try {
    const result = await ensureCodexServer({ bin, args, env: { FAKE_CODEX_VERSION: '1.0.0' } })
    // Exactly one server, plus the shell version check if this worker has not cached it yet.
    const starts = children.map(child => child.spawnargs[1])
    expect([['--version', 'app-server'], ['app-server']]).toContainEqual(starts)
    return result
  } finally {
    launches.unsubscribe(record)
    scan.mockRestore()
  }
}
