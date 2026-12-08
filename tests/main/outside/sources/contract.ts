import { isAbsolute } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionSource } from '../../../../src/main/outside/sources/types'

/** What a source's fixture lets the shared suite do to the provider's records, without knowing their format. */
export interface FixtureControls {
  /** Writes a session the provider would list as started outside Orbit, last active at `activeAt` (epoch ms). */
  addSession(nativeRef: string, activeAt: number): void
  /** A native ref no record holds. */
  unknownRef: string
}

export const T0 = Date.parse('2026-11-25T12:00:00Z')

/** The behavior every SessionSource must have, run against a source and the fixture that feeds it. */
export function runSourceContract(name: string, make: () => { source: SessionSource; fixture: FixtureControls }): void {
  describe(`${name} satisfies the SessionSource contract`, () => {
    it('lists only sessions active at or after since', async () => {
      const { source, fixture } = make()
      fixture.addSession('11111111-1111-4111-8111-111111111111', T0 - 10 * 60_000)
      fixture.addSession('22222222-2222-4222-8222-222222222222', T0)
      const listed = await source.list(T0 - 60_000, {})
      expect(listed.map((s) => s.nativeRef)).toEqual(['22222222-2222-4222-8222-222222222222'])
      expect(listed.every((s) => s.provider === source.provider)).toBe(true)
    })

    it('cursorCap never exceeds the listing start', () => {
      const { source } = make()
      expect(source.cursorCap(T0)).toBeLessThanOrEqual(T0)
    })

    it('folders are absolute paths', () => {
      const { source } = make()
      const folders = source.folders()
      expect(folders.length).toBeGreaterThan(0)
      expect(folders.every((f) => isAbsolute(typeof f === 'string' ? f : f.path))).toBe(true)
    })

    it('readHistory of an unknown ref is null', async () => {
      const { source, fixture } = make()
      expect(await source.readHistory(fixture.unknownRef)).toBeNull()
    })

    it('recordPath of an unknown ref is null, and an empty record parses to no thread items', async () => {
      const { source, fixture } = make()
      expect(await source.recordPath(fixture.unknownRef)).toBeNull()
      expect(source.parseThread([])).toEqual({ items: [], taskCalls: [] })
    })

    it('open of a stored session gives a url or null, and a resume command or null', () => {
      const { source } = make()
      const { url, resume } = source.open({ nativeRef: 'abc123', desktopSessionId: null, startedIn: null })
      expect(url === null || typeof url === 'string').toBe(true)
      expect(resume === null || typeof resume === 'string').toBe(true)
    })
  })
}
