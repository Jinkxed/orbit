import { vi } from 'vitest'
import type { Goal, OutsideRow, Run, Todo } from '../../src/shared/types'

export function goal(partial: Partial<Goal> & Pick<Goal, 'id' | 'title'>): Goal {
  return {
    slug: partial.id,
    icon: 'target',
    color: 'fg-data-blue',
    tabPosition: 0,
    tabOpen: true,
    homeFolder: `/orbit/projects/${partial.id}`,
    doneAt: null,
    status: 'ready',
    summary: '',
    updateLine: null,
    lastActivityAt: new Date().toISOString(),
    providers: [],
    background: 0,
    ...partial,
  }
}

export function run(partial: Partial<Run> & Pick<Run, 'id' | 'goalId' | 'provider'>): Run {
  return {
    stepId: `step-${partial.id}`,
    model: partial.provider === 'codex' ? 'gpt-6.2-sol' : 'claude-opus-5-5',
    effort: partial.provider === 'codex' ? null : 'high',
    fast: false,
    permissionProfile: 'auto',
    folder: `/orbit/projects/${partial.goalId}`,
    nativeRef: 'native-1',
    origin: 'orbit',
    status: 'idle',
    error: null,
    startedAt: '2026-11-25T10:00:00.000Z',
    lastEventAt: '2026-11-25T10:05:00.000Z',
    endedAt: null,
    hasOutput: false,
    outputSeenAt: null,
    title: 'Draft the summary',
    generatedTitle: null,
    sessionTitle: null,
    sessionSync: null,
    updateLine: null,
    filesTruncated: false,
    waitsOnYou: false,
    handedOffFrom: null,
    stepAction: null,
    outside: null,
    ...partial,
  }
}

/**
 * A board row for a session with no goal: an outside Claude session, untitled, its last turn completed and never seen,
 * active now. Its card key follows its provider and id.
 */
export function outsideRow(partial: Partial<OutsideRow> & Pick<OutsideRow, 'id'>): OutsideRow {
  const active = partial.lastActivityAt ?? new Date().toISOString()
  return {
    kind: 'outside',
    provider: 'claude',
    title: null,
    sync: null,
    firstMessage: 'Placeholder ask',
    folder: null,
    lastActivityAt: active,
    suggestion: null,
    lastTurn: 'completed',
    recordActivityAt: active,
    opensIn: 'claude',
    resumeCommand: null,
    needsYou: false,
    seenAt: null,
    markedDoneAt: null,
    parentId: null,
    cardKey: `${partial.provider ?? 'claude'}:${partial.id}`,
    ...partial,
  }
}

export function todo(partial: Partial<Todo> & Pick<Todo, 'id' | 'text'>): Todo {
  return {
    dueOn: null,
    goalId: null,
    origin: 'manual',
    source: null,
    state: 'open',
    createdBy: 'chad',
    createdAt: '2026-11-28T10:00:00.000Z',
    closedAt: null,
    closedBy: null,
    lastEvent: null,
    ...partial,
  }
}

/** In-memory settings shaped like the bridge's, with spies so a test can hold or fail a call. */
export function memorySettings(seed: Record<string, string> = {}) {
  const store = new Map(Object.entries(seed))
  return {
    get: vi.fn(async (key: string): Promise<string | null> => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string): Promise<void> => {
      store.set(key, value)
    }),
  }
}

/** A stand-in for the bridge's `attachments.url`: the URL a saved attached image loads from. */
export const imageUrl = (path: string): string => `orbit-attachment:${path}`
