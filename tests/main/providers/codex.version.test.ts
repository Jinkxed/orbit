// @vitest-environment node
import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { codexVersion } from '../../../src/main/providers/codex/server'
import { deferred } from '../../deferred'

vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>(), realpath: vi.fn() }))
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), execFile: vi.fn() }))

it('stops waiting for executable identity without launching a version process', async () => {
  const release = deferred<string>()
  vi.mocked(realpath).mockImplementationOnce(() => release.promise)
  const stop = new AbortController()
  const waiting = codexVersion('fixture', {}, undefined, stop.signal)
  expect(realpath).toHaveBeenCalledWith('fixture')
  stop.abort(new Error('stopped'))
  await expect(waiting).rejects.toThrow('stopped')
  release.reject(new Error('unavailable binary'))
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(execFile).not.toHaveBeenCalled()
})
