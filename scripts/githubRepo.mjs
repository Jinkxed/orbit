// The GitHub repo (`owner/name`) a git remote URL points at, so release.mjs and release-secrets.mjs act on this
// checkout's origin (Jinkxed/orbit here, a fork's own repo in a fork) instead of a hard-coded name; and how both
// report a failed command.
import { execFileSync } from 'node:child_process'

/**
 * `owner/name` from a GitHub remote URL (https://github.com/o/n(.git), git@github.com:o/n(.git), ssh://git@github.com/o/n),
 * or null when the URL is not a GitHub one.
 */
export function githubRepo(url) {
  const match = /^(?:(?:https?|ssh|git\+ssh):\/\/(?:[^@/]+@)?github\.com\/|(?:[^@/]+@)?github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim())
  return match ? `${match[1]}/${match[2]}` : null
}

/** origin's GitHub repo for the checkout at `cwd`; throws, saying why, when origin is missing or not on GitHub. */
export function originRepo(cwd) {
  const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' }).trim()
  const repo = githubRepo(url)
  if (!repo) throw new Error(`origin (${url}) is not a GitHub repository`)
  return repo
}

/** What a failed command said: its stderr, else the error's message. */
export const reason = (err) => String(err?.stderr ?? '').trim() || (err instanceof Error ? err.message : String(err))
