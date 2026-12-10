// What the release scripts share: the GitHub repo (`owner/name`) a git remote URL points at, so they act on this
// checkout's origin (Jinkxed/orbit here, a fork's own repo in a fork) instead of a hard-coded name; and how they run a
// command and report one that failed.
import { execFileSync } from 'node:child_process'

/**
 * `owner/name` from a GitHub remote URL (https://github.com/o/n(.git), git@github.com:o/n(.git), ssh://git@github.com/o/n),
 * or null when the URL is not a GitHub one.
 */
export function githubRepo(url) {
  const match = /^(?:(?:https?|ssh|git\+ssh):\/\/(?:[^@/]+@)?github\.com\/|(?:[^@/]+@)?github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim())
  return match ? `${match[1]}/${match[2]}` : null
}

/** What `cmd` printed, trimmed. Its stderr is kept for `reason`, not passed through: a failure is reported once. */
export const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** The lines of a command's output that are not empty. */
export const lines = (text) => text.split('\n').filter(Boolean)

/**
 * The published releases on `repo`, every page of them, as a Map of tag name to the UTC day it was published
 * (YYYY-MM-DD): the release history needs all of them, and `gh release list` stops at its limit. gh prints each release
 * as `<tag>\t<draft>\t<published_at>`, not the releases with their bodies and assets, and drafts are dropped here: a
 * draft is not a release yet. Throws when gh cannot list them.
 */
export const publishedReleases = (repo) =>
  new Map(
    lines(run('gh', ['api', '--paginate', `repos/${repo}/releases?per_page=100`, '--jq', '.[] | [.tag_name, (.draft | tostring), (.published_at // "")] | @tsv']))
      .map((line) => line.split('\t'))
      .filter(([, draft]) => draft !== 'true')
      .map(([tag, , publishedAt]) => [tag, publishedAt.slice(0, 10)]),
  )

/** The tags with a published release on `repo` (publishedReleases). */
export const publishedTags = (repo) => [...publishedReleases(repo).keys()]

/** origin's GitHub repo for the checkout at `cwd`; throws, saying why, when origin is missing or not on GitHub. */
export function originRepo(cwd) {
  const url = run('git', ['remote', 'get-url', 'origin'], cwd)
  const repo = githubRepo(url)
  if (!repo) throw new Error(`origin (${url}) is not a GitHub repository`)
  return repo
}

/** What a failed command said: its stderr, else the error's message. */
export const reason = (err) => String(err?.stderr ?? '').trim() || (err instanceof Error ? err.message : String(err))
