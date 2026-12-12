import { errorMessage } from '../../shared/errors'
import type { GitState } from '../../shared/git'
import { ceilingAbove, changeText, configEnv, filterDrivers, filtersOff, git, type GitOptions, landedExactly, mergeBase, PATCH, squashMerged, WHOLE_OUTPUT } from './cli'

/** What one read of a folder's repository found, as the git_progress table keeps it. */
export interface GitReading {
  /** The checked-out branch; null on a detached HEAD. */
  branch: string | null
  /** HEAD's full sha; null in a repository with no commit yet. */
  headSha: string | null
  state: GitState
  /** Files the working tree changed (staged, unstaged or untracked). */
  changed: number
  /** Commits on HEAD that neither the local base nor origin's copy of it holds. */
  ahead: number
  /** The base branch's name; null when the repository has none Orbit could tell. */
  base: string | null
  /** The repository's common git dir (absolute): where a removed worktree's last commit can still be checked. */
  commonDir: string
  /**
   * The root of the worktree the folder reads in (absolute). A worktree being removed can lose its .git file before
   * its folder, and is then read in the repository around it: another root.
   */
  toplevel: string
}

/** A base branch's ref (local, or origin's copy) and the commit it names. */
interface BaseRef {
  ref: string
  sha: string
}

/** A base ref that shares history with the commit checked against it, and their merge base. */
interface RelatedRef extends BaseRef {
  mergeBase: string
}

const ORIGIN = 'refs/remotes/origin/'
const ORIGIN_HEAD = `${ORIGIN}HEAD`
/** One line per ref: its name, the commit it names, and the ref it points at when symbolic. */
const REF_FORMAT = '--format=%(refname)%00%(objectname)%00%(symref)'
/** The refs a base is told from when it is main or master (another default branch's local ref is read after). */
const BASE_PATTERNS = [ORIGIN_HEAD, `${ORIGIN}main`, `${ORIGIN}master`, 'refs/heads/main', 'refs/heads/master']

/** for-each-ref's REF_FORMAT lines, by ref name. */
function refsOf(out: string): Map<string, { sha: string; symref: string }> {
  const refs = new Map<string, { sha: string; symref: string }>()
  for (const line of out.split('\n')) {
    const [ref, sha, symref = ''] = line.split('\0')
    if (ref && sha) refs.set(ref, { sha, symref })
  }
  return refs
}

/**
 * The base branch from local refs only (BASE_PATTERNS' listing): origin/HEAD's target name, else a local main, else
 * master; null when none. Its refs are the local branch and origin's copy, those that exist, one per commit. A default
 * branch other than main or master has its local ref read here, the one case BASE_PATTERNS cannot name up front.
 */
async function baseOf(cwd: string, out: string, options: GitOptions = {}): Promise<{ name: string; refs: BaseRef[] } | null> {
  const refs = refsOf(out)
  const head = refs.get(ORIGIN_HEAD)
  const target = head?.symref
  // origin/HEAD names its target's commit, so a default branch other than main or master needs no listing of its own.
  if (head && target && !refs.has(target)) refs.set(target, head)
  const name = target?.startsWith(ORIGIN)
    ? target.slice(ORIGIN.length)
    : refs.has('refs/heads/main')
      ? 'main'
      : refs.has('refs/heads/master')
        ? 'master'
        : null
  if (!name) return null
  if (name !== 'main' && name !== 'master') {
    for (const [ref, at] of refsOf(await git(cwd, ['for-each-ref', REF_FORMAT, `refs/heads/${name}`], options))) refs.set(ref, at)
  }
  return { name, refs: baseRefs(refs, name) }
}

/** The local base and origin's copy that exist, one per commit (two refs on the same commit answer alike). */
function baseRefs(refs: Map<string, { sha: string }>, name: string): BaseRef[] {
  const out: BaseRef[] = []
  for (const ref of [`refs/heads/${name}`, `${ORIGIN}${name}`]) {
    const sha = refs.get(ref)?.sha
    if (sha && !out.some((r) => r.sha === sha)) out.push({ ref, sha })
  }
  return out
}

/** HEAD's commit, branch and changed-file count from `status --porcelain=v2 --branch`. */
function statusOf(out: string): { headSha: string | null; branch: string | null; changed: number } {
  let headSha: string | null = null
  let branch: string | null = null
  let changed = 0
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length)
      headSha = oid === '(initial)' ? null : oid
    } else if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length)
      branch = head === '(detached)' ? null : head
    } else if (line && !line.startsWith('#')) changed++
  }
  return { headSha, branch, changed }
}

/**
 * Whether `commit`, held by `ref`, reached it through a merge rather than lying on the ref's first-parent line (a
 * branch cut from it with nothing of its own lies there). Walking the ref's first parents down to the commit's history,
 * the commit is on the line exactly when one of them has it as first parent.
 */
async function mergedThrough(cwd: string, commit: string, ref: BaseRef, options: GitOptions): Promise<boolean> {
  if (ref.sha === commit) return false
  const walk = await git(cwd, ['rev-list', '--first-parent', '--parents', ref.sha, `^${commit}`], options)
  return !walk.split('\n').some((line) => line.split(' ')[1] === commit)
}

/** The refs whose history holds `commit`: with one ref and nothing ahead, that one without asking git. */
async function holding(cwd: string, commit: string, refs: BaseRef[], options: GitOptions): Promise<BaseRef[]> {
  if (refs.length === 1) return refs
  const names = new Set((await git(cwd, ['for-each-ref', '--contains', commit, '--format=%(refname)', ...refs.map((r) => r.ref)], options)).split('\n'))
  return refs.filter((r) => names.has(r.ref))
}

/**
 * Whether every commit `commit` has beyond `ref` has a patch-equivalent commit there: the branch landed one commit at
 * a time with new shas (a rebase and merge, or cherry-picks). cherry passes over merge commits, so a range holding one
 * (a merge whose own edits, an integration fix, may be on no ref) is never read as landed this way.
 */
async function rebaseMerged(cwd: string, refSha: string, commit: string, options: GitOptions): Promise<boolean> {
  if (Number(await git(cwd, ['rev-list', '--count', '--merges', commit, `^${refSha}`], options)) > 0) return false
  const lines = (await git(cwd, ['cherry', refSha, commit], options)).split('\n').filter(Boolean)
  if (lines.length === 0 || !lines.every((line) => line.startsWith('-'))) return false
  // Confirmed byte for byte (landedExactly). A commit changing nothing has nothing to land.
  const [changes, names] = await Promise.all([
    git(cwd, ['log', ...PATCH, '--no-merges', '--no-show-signature', '--format=%x00', `${refSha}..${commit}`], { ...options, ...WHOLE_OUTPUT }),
    git(cwd, ['log', '--format=', '--name-only', '-z', '--no-renames', '--no-merges', `${refSha}..${commit}`], { ...options, ...WHOLE_OUTPUT }),
  ])
  const each = changes.split('\0').slice(1).map(changeText).filter(Boolean)
  return landedExactly(cwd, refSha, commit, each, [...new Set(names.split('\0').filter(Boolean))], options)
}

/**
 * Whether `commit`'s work is on the base's related refs, given its commits `ahead` of them. With nothing ahead, every
 * ref holding it reached it through a merge (one with it on its own line, a branch cut from it, says it was never
 * merged); with commits ahead, its commits are on a ref one by one (a rebase) or its whole change is there as a squash.
 * The rebase check runs first: it needs no commit object made.
 */
async function mergedOn(cwd: string, commonDir: string, commit: string, refs: RelatedRef[], ahead: number, options: GitOptions = {}): Promise<boolean> {
  if (ahead === 0) {
    const held = await holding(cwd, commit, refs, options)
    for (const ref of held) if (!(await mergedThrough(cwd, commit, ref, options))) return false
    return held.length > 0
  }
  for (const ref of refs) {
    if ((await rebaseMerged(cwd, ref.sha, commit, options)) || (await squashMerged(cwd, commonDir, ref.sha, { ...options, commit, base: ref.mergeBase }))) return true
  }
  return false
}

/**
 * Where a commit stands against the base's refs: the refs sharing its history, and its commits none of them holds.
 * merged is unset until a reading with a clean tree asks for it.
 */
interface Standing {
  refs: RelatedRef[]
  ahead: number
  merged?: boolean
}

/** How many standings are kept: far more than the folders read at once, so a pass finds its last answers. */
const STANDINGS_KEPT = 256
/**
 * Standings by repository, commit and base ref commits. The answers follow from those alone (a sha names its whole
 * history, within one repository: a shallow clone or a graft sees another), so a hit is never stale; it spares the
 * rev-list walks and the squash check on every pass that finds nothing moved. Oldest use is dropped first.
 */
const standings = new Map<string, Standing>()

/** `commit`'s standing against `refs` (at least one) in the repository at `commonDir`, counted once per key. */
async function standingOf(cwd: string, commonDir: string, commit: string, refs: BaseRef[], options: GitOptions = {}): Promise<Standing> {
  const key = [commonDir, commit, ...refs.map((r) => r.sha)].join(' ')
  let standing = standings.get(key)
  if (standing) standings.delete(key)
  else {
    // A ref sharing no history with the commit (a squashed public mirror of the repository) holds none of its work:
    // it is left out of every walk, which would otherwise cover both histories whole.
    const bases = await Promise.all(refs.map((r) => mergeBase(cwd, r.sha, commit, options)))
    const related = refs.flatMap((r, i) => {
      const base = bases[i]
      return base ? [{ ...r, mergeBase: base }] : []
    })
    standing = { refs: related, ahead: Number(await git(cwd, ['rev-list', '--count', commit, '--not', ...related.map((r) => r.sha)], options)) }
  }
  standings.set(key, standing)
  if (standings.size > STANDINGS_KEPT) standings.delete(standings.keys().next().value!)
  return standing
}

/**
 * Reads where an existing folder's code stands in git, from its local repository only: never a fetch, never a ref or
 * object written (status takes no optional lock; a squash check writes its commit to Orbit's own object dir), and no
 * command the repository's config names. Null when the folder is in no worktree (no repository, or inside a git dir). First
 * match wins: uncommitted (the working tree has changes), merged (not the base branch, and its work is on the base,
 * local or origin's copy, through a merge or as a squash), committed (not the base branch, with commits the base
 * lacks), clean. Each git command is capped at 10 s; a failure rejects, as does any failure to find the repository
 * other than git saying there is none (a repository git distrusts, or one with broken config, is still there).
 */
export async function probeGit(folder: string): Promise<GitReading | null> {
  let where: string
  try {
    where = await git(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'])
  } catch (err) {
    if (/not a git repository|must be run in a work tree/i.test(errorMessage(err))) return null
    throw err
  }
  const [commonDir = '', toplevel = ''] = where.split('\n')
  return probeGitAt(folder, commonDir, toplevel)
}

/**
 * probeGit's reads once the repository is found: its common dir and the worktree root. Every read in the folder finds
 * the repository with discovery stopped above that root (GIT_CEILING_DIRECTORIES), so a worktree whose .git file went
 * meanwhile (removal mid-way) fails rather than reading the repository around it; later reads, all by sha or shared
 * ref, run in the common dir and find nothing.
 */
export async function probeGitAt(folder: string, commonDir: string, toplevel: string): Promise<GitReading> {
  const ceiling = ceilingAbove(toplevel)
  const [status, refs] = await Promise.all([
    // No command the repository's config names runs: no fsmonitor (status would run it on every read, and it starts a
    // monitor daemon), and no clean or process filter (status runs one on a file it cannot tell is unchanged by its
    // stat; git-lfs's among them). With no filter a stat-dirty filtered file can read changed; it never runs code.
    // Submodules are not looked into for changes of their own: status reads each in a child git that takes none of
    // these overrides, so a filter in a submodule's own config would run (a submodule moved to another commit still
    // shows). Untracked files count as git lists them by default, a new folder once: listing every file of a large
    // untracked tree could pass the buffer or the time limit on every read.
    filterDrivers(folder, { env: ceiling }).then((drivers) =>
      git(
        folder,
        ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v2', '--branch', '--ignore-submodules=dirty'],
        { env: { ...ceiling, ...configEnv(filtersOff(drivers)) } },
      ),
    ),
    git(folder, ['for-each-ref', REF_FORMAT, ...BASE_PATTERNS], { env: ceiling }),
  ])
  const { headSha, branch, changed } = statusOf(status)
  const base = await baseOf(commonDir, refs)
  let ahead = 0
  let merged = false
  if (headSha && base && base.refs.length > 0 && branch !== base.name) {
    const standing = await standingOf(commonDir, commonDir, headSha, base.refs)
    ahead = standing.ahead
    // Uncommitted comes first whatever else holds, so a changed tree is never checked for merged.
    if (changed === 0) merged = standing.merged ??= await mergedOn(commonDir, commonDir, headSha, standing.refs, standing.ahead)
  }
  const state: GitState = changed > 0 ? 'uncommitted' : merged ? 'merged' : ahead > 0 ? 'committed' : 'clean'
  return { branch, headSha, state, changed, ahead, base: base?.name ?? null, commonDir, toplevel }
}

/**
 * Whether `commit`'s work is on the repository's base branch (the local branch or origin's copy) through a merge, a
 * rebase or a squash, as a folder's reading calls it merged: for a branch kept after its worktree was removed. False
 * when Orbit can tell no base. Its standing is kept as any reading's, so a commit nothing moved is checked again with
 * one git start. `options` apply to every git start it makes.
 */
export async function commitLanded(commonDir: string, commit: string, options: GitOptions = {}): Promise<boolean> {
  const base = await baseOf(commonDir, await git(commonDir, ['for-each-ref', REF_FORMAT, ...BASE_PATTERNS], options), options)
  return base !== null && landedOn(commonDir, commit, base.refs, options)
}

/** Whether `commit` landed on any of `refs`, read in the common dir, its standing kept (standingOf). */
async function landedOn(commonDir: string, commit: string, refs: BaseRef[], options: GitOptions = {}): Promise<boolean> {
  if (refs.length === 0) return false
  const standing = await standingOf(commonDir, commonDir, commit, refs, options)
  return (standing.merged ??= await mergedOn(commonDir, commonDir, commit, standing.refs, standing.ahead, options))
}

/**
 * Whether a removed worktree's last commit landed on `base` (the local branch or origin's copy) through a merge or as
 * a squash, checked once in the repository's common git dir, which still holds the commit's objects.
 */
export async function landedAfterRemoval(commonDir: string, headSha: string, base: string): Promise<boolean> {
  return landedOn(commonDir, headSha, baseRefs(refsOf(await git(commonDir, ['for-each-ref', REF_FORMAT, `refs/heads/${base}`, `${ORIGIN}${base}`])), base))
}
