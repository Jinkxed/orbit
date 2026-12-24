import { realpathSync } from 'node:fs'
import { normalize } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { ROUTINE_ACTIONS, TRACKER_ACTIONS, trackerActions } from '../../shared/trackerPermissions'
import { isCliProvider } from '../../shared/types'
import { getRun, parentOf } from '../store/runs'
import { effectiveTrackerPolicy, launchDirectory, projectIdentity, parseTrackerPolicy, parseTrackerScope, REFUSAL, runTrackerGuidance, saveTrackerPolicy, trackerGuidance, trackerPolicy } from './policy'

const SETTINGS = 'Use Settings → Tracker permissions to change the existing destination or restrictions.'
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

/** Only a live top-level session can propose a destination for its own folder. The dialog is the grant. */
export function projectApproval(db: DatabaseSync, live: (id: string) => boolean, confirm: (detail: string, signal?: AbortSignal) => Promise<boolean>, changed?: (folder: string) => void) {
  const pending = new Set<string>()
  return async (runId: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
    signal?.throwIfAborted()
    const run = getRun(db, runId)
    if (!run?.nativeRef || !isCliProvider(run.provider) || !run.folder || !live(runId)) {
      throw new Error('A live project session is required.')
    }
    const session = { provider: run.provider, nativeRef: run.nativeRef }
    parseTrackerScope({ folder: run.folder })
    const scope = { folder: normalize(run.folder).replace(/\/$/, '') }
    const initial = effectiveTrackerPolicy(db, run.folder, session, runId)
    if (initial.refused) throw new Error(REFUSAL)
    if (parentOf(db, sessionRefKey(session.provider, session.nativeRef))) throw new Error('Only the parent may request project permissions.')

    const { folder } = scope
    if (unsafe.test(folder)) throw new Error(SETTINGS)
    const { kind, destination: name, actions } = args
    if (Object.keys(args).some((k) => !['kind', 'destination', 'actions'].includes(k)) ||
        typeof name !== 'string' || unsafe.test(name) || !Array.isArray(actions) || !actions.length ||
        actions.length > ROUTINE_ACTIONS.length || actions.some((action) => !ROUTINE_ACTIONS.includes(action))) {
      throw new Error('Choose a tracker destination and routine ticket actions only.')
    }
    const requested = ROUTINE_ACTIONS.filter((action) => actions.includes(action))
    const destination = parseTrackerPolicy(scope, { rules: {}, destination: { kind, name } }).destination!
    const prior = initial.destination
    if (prior && (prior.kind !== destination.kind || prior.name !== destination.name)) throw new Error(SETTINGS)
    // A running CLI may still hold the previous target of a redirected link or a renamed directory.
    if (realpathSync.native(folder) !== folder) throw new Error('Use the real project folder to approve tracker permissions.')
    const identity = projectIdentity(folder)
    if (!identity || launchDirectory(db, runId) !== identity.directory) throw new Error('The project folder changed or could not be verified. Start a new session.')
    if (requested.some(action => initial.rules[action] === 'deny')) throw new Error(SETTINGS)
    if (requested.some(action => initial.perWriteApproval.includes(action))) {
      throw new Error('Ticket preferences require per-write approval for one or more requested actions. Confirm the specific ticket action and destination with the user before writing.')
    }
    const needsApproval = prior ? requested.filter((action) => initial.rules[action] !== 'allow') : requested
    if (!needsApproval.length) return trackerGuidance(initial)
    if (requested.some(action => initial.inheritedAsks.has(action))) {
      throw new Error('Session restrictions require one-time approval. A standing grant in Settings cannot override them.')
    }
    const { rules } = trackerPolicy(db, scope)
    if (!prior) {
      // Saving a first destination can activate inherited grants when current preferences change.
      const global = trackerPolicy(db, null)
      if (trackerActions.some(action => (rules[action] ?? global.rules[action]) === 'allow' && !actions.includes(action))) {
        throw new Error(SETTINGS)
      }
    }
    for (const action of needsApproval) rules[action] = 'allow'
    const detail = [
      'Project folder', folder, '', 'Tracker', destination.kind + ' · ' + JSON.stringify(destination.name), '',
      'Allow in this folder across sessions', ...needsApproval.map((action) => '• ' + TRACKER_ACTIONS[action]), '',
      'Change this later in Settings → Tracker permissions. Provider restrictions still apply.',
    ].join('\n')
    if (pending.has(folder)) throw new Error('A tracker permission request is already open for this folder.')
    pending.add(folder)
    try {
      const accepted = await confirm(detail, signal)
      signal?.throwIfAborted()
      if (!accepted) throw new Error('Project approval declined. Stop the tracker operation.')
      const current = getRun(db, runId)
      const policy = effectiveTrackerPolicy(db, run.folder, session, runId)
      if (policy.refused) throw new Error(REFUSAL)
      if (projectIdentity(folder)?.directory !== identity.directory ||
          !live(runId) || current?.folder !== run.folder || current.provider !== run.provider ||
          current.nativeRef !== run.nativeRef || policy.revision !== initial.revision) {
        throw new Error('The session or tracker settings changed. Nothing was saved.')
      }
      saveTrackerPolicy(db, scope, { destination: prior ?? destination, rules }, identity)
      changed?.(folder)
      return runTrackerGuidance(db, runId)
    } finally {
      pending.delete(folder)
    }
  }
}
