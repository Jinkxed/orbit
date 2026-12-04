import type { DatabaseSync } from 'node:sqlite'
import type { OutsideSession } from '../../../src/main/outside/sources/types'
import { createStepAndRun } from '../../../src/main/store/runs'
import type { Provider, Run } from '../../../src/shared/types'

/** The clock the builders date their sessions by. */
export const NOW = Date.parse('2026-11-26T12:00:00Z')
/** The home folder the builders' folders sit under. */
export const HOME = '/Users/placeholder'

let refs = 0

/** A session as a source lists it, a minute old, under a native ref of its own; `over` changes what a test is about. */
export const outsideSession = (over: Partial<OutsideSession> = {}): OutsideSession => ({
  provider: 'claude',
  nativeRef: `00000000-0000-4000-8000-${String(++refs).padStart(12, '0')}`,
  folder: `${HOME}/fixture/outside`,
  title: null,
  firstMessage: 'Placeholder outside ask',
  lastActivityAt: NOW - 60_000,
  ...over,
})

/** A goal-less run, as the board's composer starts one. */
export const looseRun = (db: DatabaseSync, over: { provider?: Provider; instruction?: string; folder?: string } = {}): Run =>
  createStepAndRun(db, {
    goalId: null,
    instruction: over.instruction ?? 'Placeholder loose ask',
    action: null,
    provider: over.provider ?? 'claude',
    model: 'placeholder-model',
    effort: null,
    permissionProfile: 'auto',
    folder: over.folder ?? `${HOME}/projects/app`,
  })
