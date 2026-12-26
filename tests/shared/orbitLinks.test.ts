// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { orbitUrl, parseOrbitTarget, parseOrbitUrl, runLink, sessionLink, sessionLinksIn, type OrbitTarget } from '../../src/shared/orbitLinks'
import { PROVIDERS } from '../../src/shared/types'
import { linkKind } from '../../src/shared/urls'

describe('Orbit addresses', () => {
  it('round-trips opaque IDs without treating object addresses as sessions', () => {
    for (const kind of ['task', 'site', 'agent', 'group', 'meeting', 'project', 'shift', 'reminder'] as const) {
      const target = { kind, id: 'Work_1-a' }
      const url = `orbit://${kind}/Work_1-a`
      expect(orbitUrl(target)).toBe(url)
      expect(parseOrbitTarget(url)).toEqual(target)
      expect(parseOrbitUrl(url)).toBeNull()
      expect(sessionLinksIn(url)).toEqual([])
      expect(linkKind(url)).toBe(kind === 'project' ? null : 'orbit-object')
    }
  })

  it('preserves existing session links and the untagged session-only API', () => {
    for (const provider of PROVIDERS) {
      const ref = 'a'.repeat(128)
      const url = `orbit://session/${provider}/${ref}`
      const target = { kind: 'session', provider, ref } as const
      expect(orbitUrl(target)).toBe(url)
      expect(sessionLink(provider, ref)).toBe(url)
      expect(runLink({ provider, nativeRef: ref })).toBe(url)
      expect(runLink({ provider, nativeRef: null })).toBeNull()
      expect(parseOrbitTarget(` ORBIT://session/${provider}/${ref} `)).toEqual(target)
      expect(parseOrbitUrl(url)).toEqual({ provider, ref })
      expect(linkKind(url)).toBe('session')
    }
  })

  it('rejects ambiguous paths, malformed addresses and unsafe IDs in either direction', () => {
    for (const id of ['', 'x'.repeat(129), 'a/../b', 'a%2Fb', 'a\\b', 'a\tb', 'a b', 'a?', 'a#', 'a/', 'host:https://example.test/path']) {
      expect(orbitUrl({ kind: 'site', id }), id).toBeNull()
      expect(parseOrbitTarget(`orbit://site/${id}`), id).toBeNull()
      expect(orbitUrl({ kind: 'session', provider: 'codex', ref: id }), id).toBeNull()
      expect(parseOrbitUrl(`orbit://session/codex/${id}`), id).toBeNull()
    }
    for (const url of ['task/1', 'https://task/1', 'orbit://Task/1', 'orbit://unknown/1', 'orbit://task', 'orbit://user@task/1',
      'orbit://task:80/1', 'orbit://task/1/2', 'orbit://session/other/1', 'orbit://session/codex']) {
      expect(parseOrbitTarget(url), url).toBeNull()
    }
    expect(orbitUrl({ kind: 'unknown', id: '1' } as unknown as OrbitTarget)).toBeNull()
  })

  it('extracts complete session links from prose and Markdown without authorizing a partial ref', () => {
    const session = 'orbit://session/codex/ok'
    expect(sessionLinksIn(`[read](${session}) orbit://task/ok and ${session}.`)).toEqual([
      { provider: 'codex', ref: 'ok' }, { provider: 'codex', ref: 'ok' }
    ])
    for (const text of [`<pasted_content>${session}</pasted_content>`, `Read **${session}**`, `Read “${session}”`, `Read ${session}?`]) {
      expect(sessionLinksIn(text), text).toEqual([{ provider: 'codex', ref: 'ok' }])
    }
    for (const suffix of ['/extra', '?x=1', '#fragment', '.part', '%20text']) {
      expect(sessionLinksIn(session + suffix), suffix).toEqual([])
    }
    expect(sessionLinksIn(`orbit://task/${session}`)).toEqual([])
  })
})
