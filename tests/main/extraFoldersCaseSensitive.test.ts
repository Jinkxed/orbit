// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * A case-sensitive volume at /cs, which this Mac's own volumes are not: its folders read back exactly as named, and
 * `Repo` and `repo` are two folders. Everything else reads from disk as usual.
 */
const CS_FOLDERS = new Set(['/cs', '/cs/home', '/cs/home/App', '/cs/home/app', '/cs/home/Repo', '/cs/home/repo'])
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  const missing = (path: string) => Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: 'ENOENT' })
  const onCs = (path: unknown): path is string => typeof path === 'string' && (path === '/cs' || path.startsWith('/cs/'))
  return {
    ...real,
    realpath: async (path: string) => {
      if (!onCs(path)) return real.realpath(path)
      if (!CS_FOLDERS.has(path)) throw missing(path)
      return path
    },
    stat: async (path: string) => {
      if (!onCs(path)) return real.stat(path)
      if (!CS_FOLDERS.has(path)) throw missing(path)
      return { isDirectory: () => true }
    },
  }
})

const { validateExtraFolders } = await import('../../src/main/extraFolders')

describe('validateExtraFolders on a case-sensitive volume', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('keeps two folders whose names differ only in case, and never reads one as the main folder', async () => {
    const opts = { home: '/cs/home' }
    vi.stubEnv('ORBIT_HOME', '/cs/home/orbit-data')
    expect(await validateExtraFolders('/cs/home/App', ['/cs/home/Repo', '/cs/home/repo'], opts)).toEqual(['/cs/home/Repo', '/cs/home/repo'])
    expect(await validateExtraFolders('/cs/home/App', ['/cs/home/app'], opts)).toEqual(['/cs/home/app'])
    expect(await validateExtraFolders('/cs/home/App', ['/cs/home/app'], { ...opts, dropMain: true })).toEqual(['/cs/home/app'])
  })
})
