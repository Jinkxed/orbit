import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { errorMessage } from '../../shared/errors'
import { housekeepingSetting } from '../../shared/housekeeping'
import { isObserved } from '../../shared/outside'
import type { ShellRun } from '../../shared/shell'
import { sessionKey, type SessionRef, type SessionThread, type ThreadItem } from '../../shared/thread'
import { applyThreadChanges, threadChanges } from '../../shared/threadChanges'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { sameData } from '../state/shareRows'
import { visibleReads } from '../state/visibleReads'
import { itemSize, type LeftOff } from './leftOff'

interface ThreadSnapshotOptions {
  bridge: OrbitBridge
  sessionRef: SessionRef
  opened: boolean
  covered: boolean
  onScreen: boolean
  seen: RefObject<LeftOff>
  setLeftOff(place: LeftOff | null): void
  onMove(next: SessionRef, sent?: string): void
  onSent(next: SessionRef, sent: string): void
}

/** Watch one session and publish its serialized records, with live shell changes applied in arrival order. */
export function useThreadSnapshot({ bridge, sessionRef, opened, covered, onScreen, seen, setLeftOff, onMove, onSent }: ThreadSnapshotOptions) {
  const key = sessionKey(sessionRef)
  const [snapshot, setSnapshot] = useState<{ data: SessionThread; revision: number } | null>(null)
  const data = snapshot?.data ?? null
  const coveredNow = useRef(covered)
  coveredNow.current = covered
  const refreshRevision = useRef(0)
  const readingThread = useRef(false)
  const waitingForSearch = useRef(false)
  const [searchRead, setSearchRead] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)

  // Wake a deferred search even when the final read has nothing new to render.
  const waitForRead = useCallback(() => {
    if (!readingThread.current) return
    waitingForSearch.current = true
    return () => { waitingForSearch.current = false }
  }, [])

  useEffect(() => {
    let active = true
    let pending = false
    const read = threadReader(bridge.sessions, sessionRef)
    let asOpened = opened
    let resumeAt: { revision: number; place: LeftOff | null } | undefined
    const reads = visibleReads(() => { resumeAt = { revision: refreshRevision.current + 1, place: seen.current } })
    let last: SessionThread | undefined
    let resolvedRun: string | null | undefined
    let quietTimer: ReturnType<typeof setTimeout> | undefined
    let driven = false
    let hintsInvalidatedAt = 0
    let reading: Map<string, ShellChange> | null = null
    const refresh = async () => {
      refreshRevision.current++
      pending = true
      if (reading) return
      const during = new Map<string, ShellChange>()
      reading = during
      readingThread.current = true
      // Combine broadcasts in the same turn and let a discarded effect clean up before starting its first read.
      await Promise.resolve()
      while (active && pending) {
        if (document.hidden) {
          reads.request(refresh)
          break
        }
        pending = false
        const revision = refreshRevision.current
        const options = asOpened ? { opened: true } : undefined
        asOpened = false
        try {
          const next = await read(options)
          if (!active) return
          resolvedRun = next.run?.id ?? null
          if (resumeAt && revision >= resumeAt.revision) {
            // The first new output can now arrive after focus returns. Preserve the pre-hide marker.
            const tail = next.thread?.items.at(-1)
            if (!tailSeen(resumeAt.place, tail)) setLeftOff(resumeAt.place)
            resumeAt = undefined
          }
          clearTimeout(quietTimer)
          if (next.quietAt && next.reply.mode === 'hold') {
            quietTimer = setTimeout(() => reads.request(refresh), Math.max(0, next.quietAt - Date.now()))
          }
          driven = !!next.run && !isObserved(next.run)
          // Show each completed snapshot while broadcasts keep arriving. Shell storage can belong to a filed run.
          const latest = during.get(next.shellsKey)
          // Full broadcasts can include an unchanged thread. The reader shares unchanged item arrays,
          // so comparing the rest never walks the transcript. Unseen output still needs its revision.
          const unchanged = last && last.thread?.items === next.thread?.items && sameData(last, next)
          last = latest || revision < hintsInvalidatedAt ? undefined : next
          if (!latest && unchanged && next.unseenOutside === undefined && !(next.run?.hasOutput && next.run.outputSeenAt === null) &&
              !next.run?.outside?.jobs.some((job) => job.kind === 'loop' && job.until)) {
            during.clear()
            continue
          }
          setSnapshot((prev) => {
            const shells = keepShells(prev?.data.shells ?? [], latest ? applyShells(next.shells, latest) : next.shells)
            return { data: { ...next, shells, ...(revision < hintsInvalidatedAt ? { contextualReply: undefined } : {}) }, revision }
          })
          setLoadError(null)
        } catch (err) {
          last = undefined
          if (active && !pending) setLoadError(errorMessage(err))
        }
        during.clear()
      }
      reading = null
      if (active) {
        readingThread.current = false
        if (waitingForSearch.current) setSearchRead(n => n + 1)
      }
    }

    setSnapshot(null)
    setLoadError(null)
    const off = bridge.onChange((e) => {
      if (!active) return
      // The ordinary trailing session batch will cover this read, including a late record write.
      if (e.kind === 'thread' && e.firstOutput && coveredNow.current) return
      // A reply held for this session went out: the view (and voice) follows it to the run now driving it, if it moved,
      // and voice awaits the answer to the text that went out (held replies go out joined as one message).
      if (e.kind === 'thread' && e.key === key && e.movedTo) {
        if (sessionKey(e.movedTo) !== key) {
          active = false
          refreshRevision.current++
          reading?.clear()
          return onMove(e.movedTo, e.sent)
        }
        if (e.sent !== undefined) onSent(e.movedTo, e.sent)
      }
      // Shell commands change only themselves: no re-read of the record while their output streams.
      if (e.kind === 'shells') {
        if (last?.shellsKey === e.key) last = undefined
        const buffered = reading?.get(e.key)
        reading?.set(e.key, buffered && !buffered.outputOnly && e.outputOnly
          ? { ...buffered, shells: applyShells(buffered.shells, e) } : e)
        return setSnapshot((s) => s && e.key === s.data.shellsKey
          ? { ...s, data: { ...s.data, shells: applyShells(s.data.shells, e) } } : s)
      }
      // Retire the hint immediately while a record or setting change is being read.
      if ((e.kind === 'settings' && housekeepingSetting(e.key)) || (e.kind === 'thread' && e.key === key) ||
        (e.kind === 'sessions' && sessionRef.type === 'run' && e.runIds?.includes(sessionRef.id))) {
        last = undefined
        hintsInvalidatedAt = refreshRevision.current + 1
        setSnapshot((s) => s?.data.contextualReply ? { ...s, data: { ...s.data, contextualReply: undefined } } : s)
        return reads.request(refresh)
      }
      if (e.kind === 'outside' && !e.pairedWithSessions && !e.listOnly && sessionRef.type === 'outside') {
        if (!e.outsideIds || e.outsideIds.includes(sessionRef.id)) reads.request(refresh)
      }
      if (e.kind !== 'sessions') return
      // A filed outside ref follows its resolved run. Observed runs also recheck their quiet period.
      if (sessionRef.type === 'outside' && e.runIds && resolvedRun !== undefined &&
          (resolvedRun === null || !e.runIds.includes(resolvedRun))) return
      if (e.runIds && driven && sessionRef.type === 'run' && !e.runIds.includes(sessionRef.id)) return
      reads.request(refresh)
    })
    void refresh()
    void bridge.sessions.watch(sessionRef).catch(() => {})
    return () => {
      active = false
      refreshRevision.current++
      reading?.clear()
      clearTimeout(quietTimer)
      reads.dispose()
      off()
      void bridge.sessions.unwatch(sessionRef).catch(() => {})
    }
    // Keep one subscription per visit. The ref, move handlers and opened flag belong to the visit that started it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, key])

  const run = data?.run
  const unseenRunId = run?.hasOutput && run.outputSeenAt === null ? run.id : null
  const outsideId = data?.ref.type === 'outside' ? data.ref.id : null
  const outsideAt = data?.unseenOutside?.at
  const turnId = data?.unseenOutside?.turnId
  // A list-only receipt leaves the displayed snapshot in place across hide/show.
  const acknowledged = useRef<{ id: string; at: number; turnId?: string }>()
  const snapshotRevision = snapshot?.revision
  useEffect(() => {
    // A broadcast may have invalidated this snapshot after rendering.
    if (!onScreen || snapshotRevision !== refreshRevision.current) return
    if (unseenRunId) void bridge.runs.markSeen(unseenRunId).catch(() => {})
    else if (outsideId && outsideAt !== undefined) {
      if (acknowledged.current?.id === outsideId && acknowledged.current.at === outsideAt && acknowledged.current.turnId === turnId) return
      const result = { id: outsideId, at: outsideAt, turnId }
      acknowledged.current = result
      void bridge.outside.markSeen(outsideId, outsideAt, turnId).catch(() => {
        if (acknowledged.current === result) acknowledged.current = undefined
      })
    }
  }, [bridge, unseenRunId, outsideId, outsideAt, turnId, onScreen, snapshotRevision])

  return { data, loadError, searchRead, waitForRead }
}

export const tailSeen = (place: LeftOff | null, tail: ThreadItem | null | undefined) =>
  !tail || (place?.item === tail.id && place.size === itemSize(tail))

/** The refresh loop serializes reads, but React may not have committed the previous one yet. Advance the
 * revision together with its rows here, independently of rendering and the separate live shell updates. */
function threadReader(sessions: OrbitBridge['sessions'], ref: SessionRef) {
  let base: number | null = null
  let previous: ThreadItem[] | undefined
  return async (options?: { opened?: boolean }): Promise<SessionThread> => {
    const update = await sessions.threadUpdate?.(ref, base, options)
    if (update && 'base' in update && update.base === base && previous) {
      previous = applyThreadChanges(previous, update.changes)
      base = update.revision
      return { ...update.data, thread: { ...update.thread, items: previous } }
    }
    // A reset or a full-only bridge still reuses unchanged objects. Never repeat a guarded folder check.
    const full = update && !('base' in update) ? update : null
    const data = full ? full.data : await sessions.thread(ref, update ? undefined : options)
    base = full?.revision ?? null
    if (!previous || !data.thread) {
      previous = data.thread?.items
      return data
    }
    previous = applyThreadChanges(previous, threadChanges(previous, data.thread.items))
    return { ...data, thread: { ...data.thread, items: previous } }
  }
}

type ShellChange = Extract<ChangeEvent, { kind: 'shells' }>

function applyShells(rows: ShellRun[], event: ShellChange) {
  if (!event.outputOnly) return keepShells(rows, event.shells)
  const updates = new Map(event.shells.map((r) => [r.id, r]))
  return rows.map((r) => updates.get(r.id) ?? r)
}

/** Commands as main sent them, each one that did not change kept as the object already shown, so its RunBlock skips. */
function keepShells(prev: ShellRun[], next: ShellRun[]): ShellRun[] {
  const shown = new Map(prev.map((r) => [r.id, r]))
  return next.map((r) => {
    const old = shown.get(r.id)
    return old && (Object.keys(r) as (keyof ShellRun)[]).every((k) => old[k] === r[k]) ? old : r
  })
}
