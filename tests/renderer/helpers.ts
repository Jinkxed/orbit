import { fireEvent } from '@testing-library/react'
import { vi } from 'vitest'
import type { ChangeEvent, Goal, OrbitBridge, OutsideRow, Run, Todo } from '../../src/shared/types'
import { deferred } from '../deferred'
import { AT_READY } from '../launchEvents'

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
    processRunning: null,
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
    groupId: null,
    sent: null,
    screen: null,
    ...partial,
  }
}

type Held = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => (...args: A) => Promise<R>

/** A wrapper that keeps a call from starting until `gate` settles (and fails it when `gate` does). */
const heldBy =
  (gate: Promise<void>): Held =>
  (fn) =>
  (...args) =>
    gate.then(() => fn(...args))

/** Wraps each of the six reads that make up a goal's detail. */
function wrapDetail(bridge: OrbitBridge, held: Held): void {
  bridge.runs.listForGoal = held(bridge.runs.listForGoal)
  bridge.runs.events = held(bridge.runs.events)
  bridge.pending.list = held(bridge.pending.list)
  bridge.decisions.list = held(bridge.decisions.list)
  bridge.artifacts.current = held(bridge.artifacts.current)
  bridge.comparisons.list = held(bridge.comparisons.list)
}

/**
 * Holds a bridge the way main does while its launch is still going: `launched` and every call main keeps waiting that
 * these tests reach (a goal's detail reads, a session's thread, opening a tab, saving a setting) wait, and the rest
 * answer at once. `finish` ends the launch as main does: every page is told to read its early lists again (AT_READY),
 * then the held calls answer. `fail` fails it with a reason, telling the pages the same.
 */
export function launching(bridge: OrbitBridge): { finish(): void; fail(reason: string): void } {
  const ready = deferred()
  // A launch a test never ends or fails is not an unhandled rejection.
  ready.promise.catch(() => {})
  const held = heldBy(ready.promise)
  const pages = new Set<(event: ChangeEvent) => void>()
  const subscribe = bridge.onChange
  bridge.onChange = (cb) => {
    pages.add(cb)
    const off = subscribe(cb)
    return () => {
      pages.delete(cb)
      off()
    }
  }
  const tell = (): void => {
    for (const event of AT_READY) for (const page of [...pages]) page(event)
  }
  bridge.launched = held(async () => {})
  bridge.settings.set = held(bridge.settings.set)
  bridge.goals.setTabOpen = held(bridge.goals.setTabOpen)
  bridge.sessions.thread = held(bridge.sessions.thread)
  wrapDetail(bridge, held)
  return {
    finish: () => {
      tell()
      ready.resolve()
    },
    fail: (reason) => {
      tell()
      ready.reject(new Error(reason))
    },
  }
}

/** Keeps a goal's detail reads from answering until `arrive()`: replies that land after everything else has. */
export function slowDetail(bridge: OrbitBridge): { arrive(): void } {
  const gate = deferred()
  wrapDetail(bridge, heldBy(gate.promise))
  return { arrive: () => gate.resolve() }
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

/** A paste of these files onto `target`, with text alongside when given, as a browser fills clipboardData. */
export function pasteFiles(target: Element, files: File[], text?: string): boolean {
  return fireEvent.paste(target, {
    clipboardData: {
      files,
      items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
      types: [...(files.length ? ['Files'] : []), ...(text !== undefined ? ['text/plain'] : [])],
      getData: (t: string) => (t === 'text/plain' ? (text ?? '') : ''),
    },
  })
}
