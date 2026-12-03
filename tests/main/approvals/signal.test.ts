// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeApprovalSignal } from '../../../src/main/approvals/signal'

let root: string
beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'orbit-signal-'))))
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('writeApprovalSignal', () => {
  it('writes the marker the Claude source reads, in the forwarder\'s shape, replacing an earlier one', async () => {
    const dir = join(root, 'signals', 'claude')
    await writeApprovalSignal(dir, { sessionId: 'abc-1', transcriptPath: '/t/abc-1.jsonl' }, 1_000)
    await writeApprovalSignal(dir, { sessionId: 'abc-1', transcriptPath: '/t/abc-1.jsonl' }, 2_000)
    expect(JSON.parse(readFileSync(join(dir, 'abc-1.json'), 'utf8'))).toEqual({ session_id: 'abc-1', transcript_path: '/t/abc-1.jsonl', at: 2_000 })
  })
})
