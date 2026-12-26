import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { timedStep } from '../../shared/thread'
import { isActive } from '../../shared/status'
import type { BackgroundJob, Provider, Run, SessionStep } from '../../shared/types'
import { historyThrough, queueTurnEndings, runTarget, sessionTarget, type QueueTarget } from '../foryou/queue'
import { unwrapDelegation } from '../providers/codex/delegation'
import { withoutMemoryCitation } from '../providers/codex/memoryCitation'
import { SUBAGENT_QUIET_MS } from '../providers/codex/subagents'
import type { ProviderHistory, ProviderHistoryTurn } from '../providers/types'
import { stmt, transaction } from '../store/sqlite'
import {
  jobsSessions,
  jobsText,
  listedSignature,
  markContinuedElsewhere,
  observedRecord,
  observedRunIds,
  ownRecord,
  ownRunIds,
  readJobs,
  recordSignature,
  setJobs,
  setObservedRecord,
  setOwnRecord,
  setRecordSignature,
  setSessionStarted,
  setTrackedRecord,
  setTrackedSignature,
  stepText,
  trackedSessions,
} from '../store/external'
import { appendEvent, expirePending, getRun, listEventsForRun, setRunModel, setRunStatus, setWaitsOnYou } from '../store/runs'
import type { AppState } from './sources/types'

/** At most this many observed outside runs have their record read per watcher scan, most recently active first. */
export const OBSERVE_PER_SCAN = 50

/** The record's last turn as watching sees it: one still open in another process is in progress. */
export const watchedLastTurn = (history: Pick<ProviderHistory, 'turns' | 'openElsewhere'> | null): ProviderHistoryTurn['status'] | null =>
  history?.openElsewhere ? 'in_progress' : (history?.turns.at(-1)?.status ?? null)

/** Codex's app-server rounds activity down to whole seconds. Its turn id survives later unrelated record writes. */
const waitingTurnId = (provider: Provider, history: ProviderHistory | null): string | undefined =>
  provider === 'codex' && watchedLastTurn(history) !== 'in_progress' ? history?.turns.at(-1)?.turnId ?? undefined : undefined

/**
 * The step a record's read stores: while its last turn runs (watchedLastTurn), that turn's latest step with when the
 * turn began, so a card can time it even before it shows a step; the record's step as read otherwise.
 */
export const runningStep = (history: Pick<ProviderHistory, 'turns' | 'openElsewhere' | 'step'> | null): SessionStep | undefined =>
  timedStep(history?.step, watchedLastTurn(history) === 'in_progress' ? history?.turns.at(-1)?.startedAt : null)

/** Records read at once during a scan. */
const OBSERVE_CONCURRENCY = 4


const answered = (t: ProviderHistoryTurn): boolean => t.status === 'completed' && t.assistantFinal !== null

/** A turn's text pair, as imported: the user's message (null when the record lost it) and the final answer. */
const pairKey = (user: string | null, answer: string): string => JSON.stringify([user, answer])

/** Compare older stored replies in the same form as the provider history now supplies. */
const historyAnswer = (provider: Provider, text: string): string => provider === 'codex' ? withoutMemoryCitation(text) : text

/**
 * Each turn's time: its recorded end, else (no end recorded) the record's last activity when nothing after it ended,
 * or just before the next turn that did end. Fallback for a record with no activity either: now.
 */
function turnTimes(turns: ProviderHistoryTurn[], activity: number | null): number[] {
  const times: number[] = new Array(turns.length)
  let upper = activity ?? Date.now()
  let endedAfter = false
  for (let i = turns.length - 1; i >= 0; i--) {
    const ended = turns[i]!.endedAt === null ? null : Date.parse(turns[i]!.endedAt!)
    times[i] = ended ?? (endedAfter ? upper - 1 : upper)
    if (ended !== null) endedAfter = true
    upper = Math.min(upper, times[i]!)
  }
  return times
}

/**
 * The text pairs imported into the run, in import order. A user message is compared as records now read it: a Codex
 * live voice delegation imported before records unwrapped it was stored with its wrapper.
 */
function importedPairs(db: DatabaseSync, run: Run): string[][] {
  const pairs: string[][] = []
  let user: string | null = null
  for (const e of listEventsForRun(db, run.id, { type: 'message' })) {
    if (e.type !== 'message') continue
    if (e.role === 'user') user = unwrapDelegation(e.text)
    else {
      // The stored text may already be clean and end with a literal example. Keep the exact match too.
      const answer = historyAnswer(run.provider, e.text)
      const keys = [pairKey(user, e.text)]
      if (answer !== e.text) keys.push(pairKey(user, answer))
      pairs.push(keys)
      user = null
    }
  }
  return pairs
}

/**
 * How many leading candidates were imported already: the longest run of candidates, from the first, that matches the
 * last pairs imported. The record only grows, so turns read again at or after the mark (the mark's own second, or a
 * turn with no recorded end whose time moved) come first and were the last ones imported; a turn matching an older
 * import, like the same question asked hours later, is new.
 */
function alreadyImported(candidates: string[], imported: string[][]): number {
  for (let k = Math.min(candidates.length, imported.length); k > 0; k--) {
    const tail = imported.length - k
    if (candidates.slice(0, k).every((c, i) => imported[tail + i]!.includes(c))) return k
  }
  return 0
}

/** A job whose own last sign of life (its activity, else its start) is older than SUBAGENT_QUIET_MS. */
const agedOut = (job: BackgroundJob, now: number): boolean => now - Date.parse(job.activity?.at ?? job.startedAt ?? '') > SUBAGENT_QUIET_MS

/**
 * The jobs to store from a record read: those it shows, or, when it could not read them (jobsUnread), the stored ones
 * less those quiet past SUBAGENT_QUIET_MS by their own last sign of life: a child that had aged out is not revived by
 * its parent's newer write.
 */
function recordJobs(history: ProviderHistory | null, stored: string | null): string | null {
  if (!history?.jobsUnread) return jobsText(history?.jobs)
  const now = Date.now()
  return jobsText(readJobs(stored).filter((job) => !agedOut(job, now)))
}

/**
 * Brings an observed outside run (filed, not continued in Orbit) up to date with its provider's record, read only.
 * Completed turns at or after the last import's time are appended as the user's message and the final answer, less
 * those leading ones that match the last pairs imported (a Codex record keeps whole seconds, so a turn can end in the
 * mark's own second); a completed turn with no recorded end takes the record's last activity as its time. A record
 * older than the one last applied (a slow read landing late) changes nothing. With none imported yet, only the last
 * completed turn is (as filing does). The run is running while the record's last turn is in progress and idle
 * otherwise (a failed continue stays failed until the record moves on), with output to see when a turn was imported; its last activity is the record's newest write, and its running turn's latest step is stored beside its jobs. A run
 * Orbit drives, or that is no filed session, is left alone. True when it changed.
 */
export function applyRecord(db: DatabaseSync, runId: string, history: ProviderHistory | null): boolean {
  return transaction(db, () => {
    const prev = observedRecord(db, runId)
    const run = getRun(db, runId)
    if (!prev || !run) return false
    const activity = history?.lastActivityAt ? Date.parse(history.lastActivityAt) : null
    // A slow read landing after a newer one shows an older record: nothing in it is news.
    if (activity !== null && prev.recordActivityAt !== null && activity < prev.recordActivityAt) return false
    const turns = history?.turns ?? []
    const times = turnTimes(turns, activity)
    const since = prev.importedThrough
    let fresh: { turn: ProviderHistoryTurn; at: number }[]
    if (since === null) {
      const last = turns.findLastIndex(answered)
      fresh = last < 0 ? [] : [{ turn: turns[last]!, at: times[last]! }]
    } else {
      const candidates = turns.flatMap((t, i) => (answered(t) && times[i]! >= since ? [{ turn: t, at: times[i]! }] : []))
      const keys = candidates.map(({ turn }) => pairKey(turn.userText, turn.assistantFinal!))
      fresh = candidates.length > 0 ? candidates.slice(alreadyImported(keys, importedPairs(db, run))) : []
    }
    // Imported from the record, not seen live: replayed, so the week's agent hours never end a turn at their time.
    for (const { turn: t } of fresh) {
      if (t.userText !== null) appendEvent(db, runId, { type: 'message', role: 'user', text: t.userText, final: true, replayed: true })
      appendEvent(db, runId, { type: 'message', role: 'assistant', text: t.assistantFinal!, final: true, replayed: true })
    }
    const importedThrough = fresh.reduce<number | null>((mark, { at }) => Math.max(mark ?? 0, at), since)
    const lastTurn = watchedLastTurn(history)
    const turnId = waitingTurnId(run.provider, history)
    const jobs = recordJobs(history, prev.jobsText)
    const step = stepText(runningStep(history))
    // A continue Orbit could not deliver left the run failed; that stays in view until the record moves on.
    const keepFailure = run.status === 'failed' && fresh.length === 0 && lastTurn !== 'in_progress'
    const status = lastTurn === 'in_progress' ? 'running' : keepFailure ? 'failed' : 'idle'
    let changed =
      fresh.length > 0 || prev.lastTurn !== lastTurn || prev.recordActivityAt !== activity || prev.jobsText !== jobs || prev.stepText !== step
    if (turnId && prev.waitingTurnId && turnId !== prev.waitingTurnId) changed = true
    if (fresh.length > 0 || run.status !== status) {
      setRunStatus(db, runId, status, { allowTerminal: true, ...(fresh.length > 0 ? { hasOutput: true } : {}) })
      changed = true
    }
    // The session's own model, when its record shows it: the picker shows it and a continue runs on it.
    if (history?.model && history.model !== run.model) {
      setRunModel(db, runId, history.model)
      changed = true
    }
    // The session's own start, as its record shows it; the run's start stays its filing time.
    if (history?.startedAt) setSessionStarted(db, runId, Date.parse(history.startedAt))
    // The run was last heard from when the record was last written, not when Orbit read it.
    if (activity !== null) stmt(db, 'UPDATE runs SET last_event_at = ? WHERE id = ?').run(activity, runId)
    setObservedRecord(db, runId, { lastTurn, recordActivityAt: activity, importedThrough, jobsText: jobs, stepText: step, waitingTurnId: turnId })
    return changed
  })
}

/** The read raced an append or a provider home change. Keep it due even if the listing cursor advances. */
export class RecordChangedError extends Error {}
const RETRY_CHANGED_RECORD = 'changed-during-read'

export interface ObserveDeps {
  changes?: ScanChanges
  readHistory(provider: Provider, nativeRef: string, through?: string | number): Promise<ProviderHistory | null>
  /**
   * Providers listed this scan: their filed rows carry the activity the listing just gave (a Claude transcript's
   * mtime, a Codex thread's updatedAt), so a record whose listed activity has not moved since it was last read is
   * not read again. Any other provider's records are always read. Default: none.
   */
  listed?: ReadonlySet<Provider>
  /** A relisted Codex rollout changed without its whole-second listing time moving. */
  recordMoved?(provider: Provider, nativeRef: string): Promise<boolean>
  /** Only these providers' records are read (a scan of one provider's changes). Default: every provider. */
  providers?: ReadonlySet<Provider>
  /**
   * A session's background jobs read again from their own records (Claude: a running agent's latest step), without
   * its record; a provider whose jobs are only what its record shows gives them back as they were. Absent: not read.
   */
  refreshJobs?(provider: Provider, nativeRef: string, jobs: readonly BackgroundJob[]): Promise<BackgroundJob[]>
  /**
   * The sessions whose record this scan read (a tracked session's id, an observed run's id): their jobs were described
   * with that read, so refreshJobs does not describe them again. Filled by the observe passes when given.
   */
  read?: Set<string>
  /** Each provider's app state from this scan, by native ref: its latest turn's summary rides on a queued turn ending. */
  appStates?: ReadonlyMap<Provider, ReadonlyMap<string, AppState>>
  /** Orbit's own hold on a run's session (the supervisor's orbitHold). Absent: UNKNOWN_HOLD for every session. */
  orbitHold?(runId: string): OrbitHold
  /** Another process holds a session Orbit's process still holds: Orbit's is stopped once its own jobs end. */
  releaseWhenIdle?(runId: string): void
  /** A session Orbit drove was continued in another process: observed from now (the supervisor's continuedElsewhere). */
  continuedElsewhere?(runId: string): void
  /**
   * Runs whose record is read even when its listed activity has not moved (a launch's first read of a session Orbit
   * drives, so what was written while Orbit was closed is seen); each is taken out of the set once read.
   */
  readOnce?: Set<string>
  log(runId: string, message: string): void
}

/** Orbit's own hold on a run's session (RunSupervisor.orbitHold). */
export interface OrbitHold {
  /** A process of Orbit's holds it now. */
  held: boolean
  /**
   * When not held: epoch ms since which no process of Orbit's has written it (its last one ending this launch, else
   * Orbit's last quit, else 0 when none was recorded). Meaningless while held.
   */
  releasedAt: number
}

/** A hold Orbit cannot tell: read as held, so nothing reads as continued elsewhere and nothing writes beside it. */
export const UNKNOWN_HOLD: OrbitHold = { held: true, releasedAt: Number.MAX_SAFE_INTEGER }

/**
 * The shared skip rule of the record passes: a record whose listed activity (its provider listed this scan) still
 * matches the signature it was last read at is not read again. The signature to store after a read: null when its
 * provider was not listed.
 */
function listedSkip(deps: ObserveDeps, provider: Provider, listedActivity: number | null, sig: string | null): { skip: boolean; sig: string | null } {
  const next = listedActivity !== null && deps.listed?.has(provider) ? listedSignature(listedActivity) : null
  return { skip: next !== null && next === sig, sig: next }
}

/** Runs `fn` over `items`, OBSERVE_CONCURRENCY at a time, until `stopped`: the record passes' bounded loop. */
export async function inBatches<T>(items: readonly T[], stopped: () => boolean, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length && !stopped(); i += OBSERVE_CONCURRENCY) await Promise.all(items.slice(i, i + OBSERVE_CONCURRENCY).map(fn))
}

/** A record write this soon after Orbit's process let go of the session may still be that process's last lines. */
export const RELEASE_SLACK_MS = 5_000

/**
 * Queues a fresh history's turn endings for Tasks with the scan's app state for it. A failure is logged and never
 * stops the board's observation pass.
 */
function queueFor(db: DatabaseSync, deps: ObserveDeps, id: string, target: QueueTarget, history: ProviderHistory): void {
  try {
    queueTurnEndings(db, target, history, deps.appStates?.get(target.provider)?.get(target.nativeRef))
  } catch (err) {
    deps.log(id, `[orbit] queuing turn endings of ${target.kind} ${id} for Tasks failed: ${errorMessage(err)}`)
  }
}

/**
 * The read-and-apply loop the run passes share: each run's record is read (a few at a time) and applied, unless its
 * fingerprint (its listed activity) has not changed since the last observation. A run that is Orbit's to observe after
 * the apply has its completed turns queued for Tasks. Never starts or drives a CLI. Resolves to whether any run
 * changed.
 */
async function observeRuns(
  db: DatabaseSync,
  deps: ObserveDeps,
  ids: string[],
  what: string,
  apply: (run: Run, history: ProviderHistory | null) => boolean | { changed: boolean; reread: true },
  stopped: () => boolean,
  readAnyway: (id: string) => boolean = () => false,
): Promise<boolean> {
  let changed = false
  await inBatches(ids, stopped, async (id) => {
    const run = getRun(db, id)
    if (!run?.nativeRef || (deps.providers && !deps.providers.has(run.provider))) return
    const known = recordSignature(db, id)
    const { skip, sig } = listedSkip(deps, run.provider, known?.listedActivity ?? null, known?.sig ?? null)
    if (skip && !deps.readOnce?.has(id) && !readAnyway(id) && !(await deps.recordMoved?.(run.provider, run.nativeRef))) return
    const target = runTarget(run)!
    let history: ProviderHistory | null
    try {
      const observed = run.provider === 'codex' ? observedRecord(db, id) : null
      const boundary = observed ? observed.importedThrough : run.lastEventAt ? Date.parse(run.lastEventAt) : 0
      history = await deps.readHistory(run.provider, run.nativeRef, historyThrough(db, target, boundary))
    } catch (err) {
      if (stopped()) return
      if (err instanceof RecordChangedError) setRecordSignature(db, id, null)
      deps.log(id, `[orbit] reading the record of ${what} ${id} failed: ${errorMessage(err)}`)
      return
    }
    if (stopped()) return
    deps.read?.add(id)
    deps.readOnce?.delete(id)
    const applied = apply(run, history)
    if (applied === true || (typeof applied === 'object' && applied.changed)) {
      changed = true
      deps.changes?.runs.add(id)
    }
    // A fresh history of a run Orbit observes: its completed turns since Tasks' mark are queued for the Tasks
    // session (a session Orbit drives queues its own turns as they end).
    if (history && observedRecord(db, id)) queueFor(db, deps, id, target, history)
    setRecordSignature(db, id, typeof applied === 'object' ? null : sig)
  })
  return changed
}

/**
 * Reads the record of each observed outside run (at most OBSERVE_PER_SCAN, most recently active first, a few at a
 * time) and applies it (applyRecord). Resolves to whether any run changed. observeTrackedSessions mirrors this loop for
 * sessions not filed; observeOwnRuns runs it over sessions Orbit drives.
 */
export function observeFiledRuns(db: DatabaseSync, deps: ObserveDeps, stopped: () => boolean = () => false): Promise<boolean> {
  return observeRuns(db, deps, observedRunIds(db, OBSERVE_PER_SCAN), 'outside run', (run, history) => applyRecord(db, run.id, history), stopped)
}

/**
 * Reads the record of each Claude session Orbit drives while it runs no turn on it (at most OBSERVE_PER_SCAN, a few at
 * a time, by the same loop as observeFiledRuns) and applies it (applyOwnRecord): its background jobs, and a session
 * continued in another process, which Orbit observes from then. Resolves to whether any run changed.
 */
export function observeOwnRuns(db: DatabaseSync, deps: ObserveDeps, stopped: () => boolean = () => false): Promise<boolean> {
  const hold = deps.orbitHold ?? (() => UNKNOWN_HOLD)
  return observeRuns(
    db,
    deps,
    ownRunIds(db, OBSERVE_PER_SCAN),
    'Orbit run',
    (run, history) => {
      const h = hold(run.id)
      const outcome = applyOwnRecord(db, run.id, history, h)
      if (outcome === 'elsewhere') {
        deps.continuedElsewhere?.(run.id)
        // Another process holds it while Orbit's does too: Orbit's stops once its own jobs end, and writes nothing more.
        if (h.held) deps.releaseWhenIdle?.(run.id)
        return true
      }
      if (outcome === 'same') return false
      // A turn that cannot be told yet: its signature is not stored, so the next scan reads it again.
      return outcome.pending ? { changed: outcome.changed, reread: true } : outcome.changed
    },
    stopped,
    // A session another process holds is read each scan, its listing aside: what it does may not move the listing.
    (id) => ownRecord(db, id)?.otherHolder === true,
  )
}

/**
 * Whether its session was continued by another process; nothing written after Orbit's last word on the run never is.
 * Another live process holds it (the registry, which never counts Orbit's own children): yes. A completed turn ended
 * after Orbit's last word whose answer Orbit never stored (Orbit stores its own as they arrive): yes, once
 * RELEASE_SLACK_MS has passed while Orbit's own process holds it ('pending' until then). A turn in progress whose prompt
 * Orbit did not send: yes, when written after Orbit's processes let go of it too (OrbitHold.releasedAt, the last quit
 * across a relaunch, plus RELEASE_SLACK_MS). Exit lines, or a turn Orbit's process left open when it was stopped, are not.
 */
function continuedElsewhere(db: DatabaseSync, run: Run, history: ProviderHistory, hold: OrbitHold, otherHolder: boolean, now: number): boolean | 'pending' {
  const lastEvent = run.lastEventAt ? Date.parse(run.lastEventAt) : 0
  const activity = history.lastActivityAt ? Date.parse(history.lastActivityAt) : null
  // Nothing written since Orbit's last word: nothing happened elsewhere, whoever the registry says holds it.
  if (activity === null || activity <= lastEvent) return false
  if (otherHolder) return true
  const ours = { user: new Set<string>(), answers: new Set<string>() }
  for (const e of listEventsForRun(db, run.id, { type: 'message' })) {
    if (e.type !== 'message') continue
    if (e.role === 'user') ours.user.add(e.text)
    else {
      ours.answers.add(e.text)
      ours.answers.add(historyAnswer(run.provider, e.text))
    }
  }
  // Completed turns after `after` whose answer Orbit never stored, by when they ended.
  const foreign = history.turns.flatMap((t) =>
    answered(t) && t.endedAt !== null && Date.parse(t.endedAt) > lastEvent && !ours.answers.has(t.assistantFinal!) ? [Date.parse(t.endedAt)] : [],
  )
  // Orbit's own process holds it: a completed turn whose answer Orbit has still not stored RELEASE_SLACK_MS after it
  // ended (its own turns' answers reach Orbit as they are written) was another process's. One that ended within the
  // slack cannot be told yet: 'pending', read again next scan.
  if (hold.held) {
    if (foreign.some((at) => at <= now - RELEASE_SLACK_MS)) return true
    return foreign.length ? 'pending' : false
  }
  // Orbit stores its own answers as they arrive, so one it never stored, ended after its last word, was another's.
  if (foreign.length) return true
  // Exit lines and an in-progress turn are bounded by when Orbit's processes let go of it too.
  const after = Math.max(lastEvent, hold.releasedAt + RELEASE_SLACK_MS)
  if (activity <= after) return false
  const last = history.turns.at(-1)
  return watchedLastTurn(history) === 'in_progress' && !(last?.userText != null && ours.user.has(last.userText))
}

/**
 * Brings a session Orbit drives up to date with its record while Orbit runs no turn on it, read only. A run with a
 * turn running in Orbit is left alone: the supervisor's own state wins. A record continued by another process
 * (continuedElsewhere) makes the run observed (markContinuedElsewhere, Orbit's own turns not imported again) and is
 * applied as an observed record (applyRecord): Working while its turn runs, new turns imported. Otherwise only what it
 * shows is stored: its last turn, newest write and the background jobs still running, which the board and thread view
 * read as In background. A record older than the one last read, or none, changes nothing. Says which it was.
 */
export function applyOwnRecord(db: DatabaseSync, runId: string, history: ProviderHistory | null, hold: OrbitHold): OwnOutcome {
  return transaction(db, () => {
    const prev = ownRecord(db, runId)
    const run = getRun(db, runId)
    // No record (missing, or not readable as one) says nothing new: what was read before stands.
    if (!prev || !run || !history || isActive(run.status)) return 'same'
    // Chad's Stop is under way: what its processes write (a child cancelling a loop, a tick firing there first) is
    // Orbit's, so nothing is judged until it ends; the record is read again then (the supervisor marks those writes
    // Orbit's when the Stop ends: markOrbitWrote).
    if (run.stopping) return { changed: false, pending: true }
    const activity = history.lastActivityAt ? Date.parse(history.lastActivityAt) : null
    if (activity !== null && prev.recordActivityAt !== null && activity < prev.recordActivityAt) return 'same'
    const elsewhere = continuedElsewhere(db, run, history, hold, prev.otherHolder, Date.now())
    if (elsewhere === true) {
      const since = run.lastEventAt ? Date.parse(run.lastEventAt) : null
      markContinuedElsewhere(db, runId, since, prev.desktopSessionId ? 'claude' : 'terminal')
      // Whatever Orbit's own last turn asked was answered or overtaken there: observed, only its record's judgment
      // counts (RUN_WAITS_ON_YOU_SQL), and Orbit's is dropped so taking the session back does not revive it.
      setWaitsOnYou(db, runId, false)
      // Requests Orbit's own process opened are answered there no more (it is declined and released): none waits on Chad.
      expirePending(db, runId)
      applyRecord(db, runId, history)
      return 'elsewhere'
    }
    const lastTurn = watchedLastTurn(history)
    // With no process of Orbit's holding it and none other, the jobs Orbit's process started died with it, except a loop
    // a Stop could not confirm cancelled (Run.stopUnfinished): a resumed session restores it, so it stays for Stop to retry.
    const jobs = hold.held || prev.otherHolder ? recordJobs(history, prev.jobsText) : run.stopUnfinished ? jobsText(history.jobs?.filter((j) => j.kind === 'loop')) : null
    setOwnRecord(db, runId, { lastTurn, recordActivityAt: activity, jobsText: jobs })
    const changed = prev.lastTurn !== lastTurn || prev.recordActivityAt !== activity || prev.jobsText !== jobs
    return { changed, pending: elsewhere === 'pending' }
  })
}

/** What applyOwnRecord did: continued elsewhere, or what it stored and whether the record must be read again soon. */
export type OwnOutcome = 'elsewhere' | 'same' | { changed: boolean; pending: boolean }

/**
 * Reads the record of each live tracked session (new, marked done included; at most OBSERVE_PER_SCAN, a few at a
 * time) and stores its last turn status and newest write, so the board can place it: working, ready to review or
 * ready; its new completed turns are queued for Tasks. A record whose listed activity has not moved since it was
 * last read is not read again; an unreadable one keeps what was known. The background jobs still running after its
 * turn ended are stored too, so the board can show it working in background, and while its turn runs, that turn's
 * latest step, so its card can show it. Read only. True when any session's state changed. Mirrors observeFiledRuns' bounded, signature-skipping loop.
 */
export async function observeTrackedSessions(db: DatabaseSync, deps: ObserveDeps, stopped: () => boolean = () => false): Promise<boolean> {
  const sessions = trackedSessions(db, OBSERVE_PER_SCAN)
  let changed = false
  // The same bounded, signature-skipping loop as observeRuns; a session is keyed by its own id, and an unreadable
  // record keeps its signature (it waits for new activity, not the next scan).
  await inBatches(sessions, stopped, async (s) => {
    if (deps.providers && !deps.providers.has(s.provider)) return
    const { skip, sig } = listedSkip(deps, s.provider, s.listedActivity, s.sig)
    if (skip && !(await deps.recordMoved?.(s.provider, s.nativeRef))) return
    const target = sessionTarget(s)
    let history: ProviderHistory | null
    try {
      history = await deps.readHistory(s.provider, s.nativeRef, historyThrough(db, target))
    } catch (err) {
      if (stopped()) return
      deps.log(s.id, `[orbit] reading the record of outside session ${s.id} failed: ${errorMessage(err)}`)
      // Ordinary unreadable records wait for new activity. A conflicting
      // observation stays due through a timeout, even across a restart.
      const retry = err instanceof RecordChangedError || s.sig === RETRY_CHANGED_RECORD
      setTrackedSignature(db, s.id, retry ? RETRY_CHANGED_RECORD : sig)
      return
    }
    if (stopped() || !history) return
    const activity = history.lastActivityAt ? Date.parse(history.lastActivityAt) : null
    // A slow read landing after a newer one shows an older record: nothing in it is news.
    if (activity !== null && s.recordActivityAt !== null && activity < s.recordActivityAt) return
    const lastTurn = watchedLastTurn(history)
    const turnId = waitingTurnId(s.provider, history)
    const awaitingUser = history.awaitingUser === true
    const jobs = recordJobs(history, s.jobsText)
    const step = stepText(runningStep(history))
    deps.read?.add(s.id)
    const moved = lastTurn !== s.lastTurn || activity !== s.recordActivityAt || awaitingUser !== s.awaitingUser || jobs !== s.jobsText || step !== s.stepText
    if (moved || (turnId && s.waitingTurnId && turnId !== s.waitingTurnId)) {
      changed = true
      deps.changes?.tracked.add(s.id)
    }
    setTrackedRecord(db, s.id, { lastTurn, recordActivityAt: activity, awaitingUser, jobsText: jobs, stepText: step, sig, waitingTurnId: turnId })
    // A fresh history: its completed turns since Tasks' mark are queued (sessions marked done included).
    queueFor(db, deps, s.id, target, history)
  })
  return changed
}

/** What a watcher scan's observe passes changed: any observed run, and any tracked session. */
export interface ScanChanges {
  runs: Set<string>
  tracked: Set<string>
}

/**
 * Keeps the background jobs of sessions still running them current between writes to their own records: each tracked
 * or observed session whose jobs still count (jobsSessions; at most OBSERVE_PER_SCAN) and whose record this scan did
 * not read (`deps.read`) has them read again from their own records (a subagent's transcript moving on), and stored
 * when they changed. Never reads a session's record, so a job's progress shows without the session writing anything.
 * Read only. What changed is added to `changes` (noteSessionChange).
 */
export async function refreshJobs(
  db: DatabaseSync,
  deps: Pick<ObserveDeps, 'refreshJobs' | 'providers' | 'read' | 'log'>,
  changes: ScanChanges,
  stopped: () => boolean = () => false,
  now = Date.now(),
): Promise<void> {
  const refresh = deps.refreshJobs
  if (!refresh) return
  const sessions = jobsSessions(db, OBSERVE_PER_SCAN, now).filter(
    (s) => (!deps.providers || deps.providers.has(s.provider)) && !deps.read?.has(s.runId ?? s.id),
  )
  await inBatches(sessions, stopped, async (s) => {
    let text: string | null
    try {
      text = jobsText(await refresh(s.provider, s.nativeRef, s.jobs))
    } catch (err) {
      deps.log(s.runId ?? s.id, `[orbit] reading the background jobs of session ${s.id} failed: ${errorMessage(err)}`)
      return
    }
    if (stopped() || text === s.jobsText) return
    const current = setJobs(db, s.id, s.jobsText, text)
    if (current) noteSessionChange(changes, s.id, current.runId)
  })
}

/** Adds a session that changed to `changes`: a tracked one (no run), or a run. */
export function noteSessionChange(changes: ScanChanges, id: string, runId: string | null): void {
  if (runId === null) changes.tracked.add(id)
  else changes.runs.add(runId)
}
