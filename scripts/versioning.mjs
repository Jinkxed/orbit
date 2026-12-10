// The arithmetic behind release-version.mjs, apart from it so tests can call it without starting a process.
// .github/workflows/release.yml says why releases are versioned this way.

export const BUMPS = ['patch', 'minor', 'major']

/** Whether `tag` names a release (vX.Y.Z). */
export const isVersionTag = (tag) => /^v\d+\.\d+\.\d+$/.test(tag)

const parts = (tag) => tag.slice(1).split('.').map(Number)

/** Orders version tags `a` and `b` by version (negative when `a` is lower), not by name: v0.1.9 before v0.1.10. */
export function byVersion(a, b) {
  const [x, y] = [parts(a), parts(b)]
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/**
 * The highest version tag among `tags`, or null when none is one (before the first release). Every version tag
 * counts, released or not: a tag that never became a release is skipped, never reused.
 */
export function highestVersion(tags) {
  const [highest] = tags.filter(isVersionTag).sort((a, b) => byVersion(b, a))
  return highest ?? null
}

/** The version (without the v) that raising version tag `tag` by `bump` gives. */
export function raise(tag, bump) {
  const [major, minor, patch] = parts(tag)
  return bump === 'major' ? `${major + 1}.0.0` : bump === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`
}

/**
 * The version tag `head` (a commit) is already released as, or null: the highest of origin's `tags` ({ name, sha })
 * on that commit that is also among the `released` tag names. A tag alone is not a release: one can be pushed by
 * hand, or outlive a deleted release.
 */
export const releasedAt = (head, tags, released) => highestVersion(tags.filter((tag) => tag.sha === head && released.includes(tag.name)).map((tag) => tag.name))

/** Whether a change touches only documentation (Markdown anywhere, or anything under docs/): such a change is not released. */
export const docsOnly = (paths) => paths.every((p) => p.endsWith('.md') || p.startsWith('docs/'))

/** Dry runs (titled "Dry run") queue apart from releases (release.yml `concurrency`) and publish nothing. */
const isRelease = (run) => !run.display_title.startsWith('Dry run')

/**
 * The status of a release run that is not finished among the Release workflow's `runs` ({ status, display_title },
 * newest first), or null.
 */
export const activeRelease = (runs) => runs.find((r) => r.status !== 'completed' && isRelease(r))?.status ?? null

/** The ids of the release runs among `runs` ({ id, conclusion, head_sha, display_title }) that failed building `head`. */
export const failedReleases = (runs, head) => runs.filter((r) => r.head_sha === head && r.conclusion === 'failure' && isRelease(r)).map((r) => r.id)

/**
 * Whether a release run's `jobs` ({ name, conclusion, steps }) failed in a step of the release itself. A job that never
 * got a runner has no steps (GitHub marks it cancelled, and the run failed), and release.yml's last job, `tick`, only
 * starts the release tick: neither is a build that failed.
 */
export const failedInAStep = (jobs) => jobs.some((job) => job.conclusion === 'failure' && job.steps > 0 && job.name !== 'tick')
