import { createHash } from 'node:crypto'
import { oneRowPerCard, sessionCardKey } from '../../shared/board'
import { addCosts, costLines } from '../../shared/cost'
import { gitStateLabel, gitStateSentence, type GitProgress } from '../../shared/git'
import { jobNames } from '../../shared/jobs'
import { activityAt, familyMembers, familyOpens, isLive, PREVIOUS_MS, rowTitle, sessionFamilies, type Placement } from '../../shared/outside'
import { liveBackgroundJobs, NEEDS_YOU_LABEL } from '../../shared/status'
import type { OutsideRow } from '../../shared/types'
import type { SessionRef } from '../../shared/thread'
import type { Scope } from '../../shared/plugins/projects'
import { folderSummary } from '../../shared/folders'
import { stepLine } from '../../shared/toolViews'

export type Identity = Scope & { workspaceSlug: string | null }

export function publicRef(source: string, key: string) {
  return createHash('sha256').update(source).update('\0').update(key).digest('hex')
}

function activity(p: Placement, retained: boolean) {
  return p.column === 'needs_you' ? 'waiting' : p.column === 'working' ? 'working'
    : p.done || p.column === 'previous' || retained ? 'earlier' : 'idle'
}

function displayGit(git?: GitProgress) {
  if (!git) return
  const { branch, head, state, changed, ahead, base, gone } = git
  return { branch, head, state, changed, ahead, base, gone, label: gitStateLabel(git), tooltip: gitStateSentence(git) }
}

// Project a positive list. Never spread a native row, even when its provider is trusted.
export function projectCards(source: string, identity: Identity, rows: OutsideRow[], revision: number,
  originRuns: Map<string, { primary: string | null; directProjectId: string | null; order: number }>, now = Date.now()) {
  const ref = (row: OutsideRow) => publicRef(source, row.cardKey)
  const targets = new Map<string, { session: SessionRef; root: string; cardKey: string; ref: string }>()
  const visible = rows.filter(row => !row.dotTask)
  // A run starts with a provisional key. Rebuild the alias from retained rows on each read,
  // including after a merge while disabled, before oneRowPerCard drops duplicate runs.
  const aliases = new Map<string, string[]>()
  for (const row of visible) {
    if (row.kind !== 'run') continue
    const provisional = sessionCardKey(row.provider, null, row.id)
    if (provisional === row.cardKey) continue
    const keys = aliases.get(row.cardKey) ?? []
    keys.push(publicRef(source, provisional))
    aliases.set(row.cardKey, keys)
  }

  // Keep the ancestry of old rows without promoting all of Home's previous work to Recent.
  const retained = (row: OutsideRow) => now - Date.parse(activityAt(row)) >= PREVIOUS_MS
  const families = sessionFamilies(oneRowPerCard(visible), now, retained).map(family => {
    const root = ref(family.row)
    const members = familyMembers(family).map(({ row, placement }) => {
      const key = ref(row)
      const target = { root, ref: key, session: { type: row.kind, id: row.id }, cardKey: row.cardKey }
      const prior = aliases.get(row.cardKey) ?? []
      targets.set(key, target)
      for (const alias of prior) targets.set(alias, target)
      const { step, git, worktree, checks = [], tickets = [], cost } = row
      const title = rowTitle(row) || 'Untitled session'
      const live = isLive(placement)
      const jobs = placement.background ? liveBackgroundJobs(row.jobs, row.recordActivityAt, now) : []
      return {
        ref: key, aliases: prior, title, titleFromInstruction: !!row.instructionTitle || row.title === null,
        activity: activity(placement, retained(row)), provider: row.provider, host: row.route ?? row.provider,
        startedAt: Date.parse(row.lastActivityAt),
        summary: step?.tool ? step.tool.summary || step.tool.name : live ? step?.text?.trim() ?? '' : '',
        stepLine: live ? stepLine(row.provider, step, true)?.line : undefined,
        command: step?.tool?.name, turnStartedAt: live ? step?.startedAt : undefined, lastActivityAt: activityAt(row),
        waiting: placement.reason, unread: placement.unseen, done: placement.done, opensIn: row.opensIn,
        jobs: jobs.map(({ name, kind, startedAt }) => ({ name, kind, startedAt })),
        folder: row.folder, extraFolders: row.extraFolders, folders: row.folder ? folderSummary(row.folder, row.extraFolders) : undefined,
        worktree: worktree && { name: worktree.name, path: worktree.path },
        branch: git?.branch ?? undefined, git: displayGit(git),
        cost: cost && { usd: cost.usd, partial: cost.partial, unpriced: cost.unpriced, billedBy: cost.billedBy },
        shift: row.shift?.label, shiftRole: row.shift?.role,
        // Native checks are open follow-ups. The guest also accepts a count of passed checks.
        checks: { passed: 0, total: checks.length, pending: checks.map(check => check.text) },
        created: tickets.map(({ id, title, status, statusType, url, description }) => ({
          relation: 'created', id, key: id, title, projectId: null, status: status ?? undefined, statusType, url: url ?? undefined, description,
        })),
      }
    })
    const first = members[0]!
    const { reason, background, jobs, unseen, done } = family.placement
    const live = isLive(family.placement) ? members.find(member => member.turnStartedAt || member.stepLine) : undefined
    const opens = familyOpens(family)
    const receipt = family.row.kind === 'run' && originRuns.get(family.row.id)
    const origin = receipt ? { identity, ...receipt } : undefined
    return {
      root, members, activity: activity(family.placement, now - family.at >= PREVIOUS_MS), openTarget: ref(opens), origin,
      openLabel: 'Open ' + (rowTitle(opens) || 'Untitled session'),
      activeAt: family.at, unread: unseen, done, waiting: reason, waitingLabel: reason && NEEDS_YOU_LABEL[reason],
      background, jobNames: jobNames(background, jobs), turnStartedAt: live?.turnStartedAt, stepLine: live?.stepLine,
      cost: addCosts(members.map(member => member.cost)), costLines: costLines(first.cost, members.slice(1).map(member => member.cost)),
      evidence: { titleFromInstruction: first.titleFromInstruction,
        checkout: { path: first.folder ?? undefined, branch: first.branch, worktree: first.worktree } },
    }
  })
  return { targets, snapshot: { families, identity, revision } }
}
