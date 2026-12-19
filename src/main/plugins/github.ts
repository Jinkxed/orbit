import { createHash } from 'node:crypto'
import { isRecord } from '../../shared/guards'
import { githubCli } from './githubCli'

export const MAX_ARCHIVE_BYTES = 4 * 1024 * 1024
const MAX_METADATA_BYTES = 1024 * 1024
const SEGMENT = /^[a-zA-Z0-9_.-]{1,100}$/
const TAG = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const ASSET_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com'])

export type GitHubTransport = typeof fetch
export type GitHubRelease = {
  account?: { id: string; login: string }
  releaseId: string
  repositoryId: string
  ownerId: string
  repository: string
  publisher: string
  url: string
  tag: string
  assetId: string
  digest: string
  size: number
}

function locator(value: unknown) {
  if (typeof value !== 'string' || value.length > 300) throw new Error('Enter an exact GitHub release tag URL')
  const parts = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/tag\/([^/]+)\/?$/i.exec(value.trim())
  const [, owner, repo, tag] = parts ?? []
  if (!owner || !repo || !tag || ![owner, repo].every((part) => SEGMENT.test(part) && part !== '.' && part !== '..') ||
      tag.length > 80 || !TAG.test(tag)) throw new Error('Enter an exact GitHub release tag URL with a stable version')
  const url = `https://github.com/${owner}/${repo}/releases/tag/${tag}`
  const api = `/repos/${owner}/${repo}`
  return { url, api, owner, repo, tag }
}

function githubId(value: unknown): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('Invalid GitHub identity')
  return String(value)
}

async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('GitHub returned an empty response')
  try {
    const header = response.headers.get('content-length')
    if (header !== null && (!/^\d+$/.test(header) || Number(header) > limit)) throw new Error('GitHub response exceeds its size limit')
    const chunks: Uint8Array[] = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, total)
      total += value.byteLength
      if (total > limit) throw new Error('GitHub response exceeds its size limit')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function digestOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function githubError(status: number): Error {
  return new Error(status === 403 || status === 429 ? 'GitHub access or rate limit prevented the release check' : `GitHub release request failed (HTTP ${status})`)
}

export class GitHubPlugins {
  constructor(private readonly request: GitHubTransport = fetch, private readonly cli = githubCli) {}

  private async json(path: string, signal: AbortSignal, useCli: boolean): Promise<Record<string, unknown>> {
    const bytes = useCli ? await this.cli(path, signal, MAX_METADATA_BYTES) : await this.publicMetadata(path, signal)
    let data: unknown
    try {
      data = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new Error('Invalid GitHub release metadata')
    }
    if (!isRecord(data)) throw new Error('Invalid GitHub release metadata')
    return data
  }

  private async account(signal: AbortSignal, expected?: GitHubRelease['account']) {
    const { id, login } = await this.json('/user', signal, true)
    if (typeof login !== 'string' || !SEGMENT.test(login)) throw new Error('Invalid GitHub CLI account')
    const current = { id: githubId(id), login }
    if (expected && (current.id !== expected.id || current.login !== expected.login)) {
      throw new Error('The GitHub CLI account changed. Review the release again')
    }
    return current
  }

  private async publicMetadata(path: string, signal: AbortSignal) {
    const response = await this.request('https://api.github.com' + path, {
      signal, redirect: 'manual', credentials: 'omit',
      headers: { Accept: 'application/vnd.github+json' },
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw githubError(response.status)
    }
    return readBounded(response, MAX_METADATA_BYTES)
  }

  async inspect(input: unknown, signal: AbortSignal, access: 'public' | 'private' | NonNullable<GitHubRelease['account']> = 'public'): Promise<GitHubRelease> {
    const link = locator(input)
    const useCli = access !== 'public'
    const account = useCli ? await this.account(signal, typeof access === 'object' ? access : undefined) : undefined
    const repository = await this.json(link.api, signal, useCli)
    const owner = repository.owner
    if (repository.private !== useCli || !isRecord(owner) || typeof owner.login !== 'string' ||
        owner.login.toLowerCase() !== link.owner.toLowerCase() || typeof repository.full_name !== 'string' ||
        repository.full_name.toLowerCase() !== `${link.owner}/${link.repo}`.toLowerCase()) {
      throw new Error(useCli ? 'Choose a matching private repository or review the release anonymously' : 'Choose a matching public repository or review with GitHub CLI')
    }
    const release = await this.json(`${link.api}/releases/tags/${link.tag}`, signal, useCli)
    if (release.tag_name !== link.tag || release.draft !== false || release.prerelease !== false || !release.published_at ||
        typeof release.html_url !== 'string' || locator(release.html_url).url.toLowerCase() !== link.url.toLowerCase() ||
        !Array.isArray(release.assets)) throw new Error('The selected tag must be a published stable release')
    const matching = release.assets.filter((asset: unknown) => isRecord(asset) && asset.name === 'orbit-plugin.zip')
    if (matching.length !== 1) throw new Error('The release must contain one orbit-plugin.zip asset')
    const current = await this.json(link.api, signal, useCli)
    if (current.id !== repository.id || current.full_name !== repository.full_name || current.private !== useCli ||
        !isRecord(current.owner) || current.owner.id !== owner.id || current.owner.login !== owner.login) {
      throw new Error('The GitHub repository changed while checking the release')
    }
    const asset = matching[0] as Record<string, unknown>
    if (asset.state !== 'uploaded' || typeof asset.size !== 'number' || !Number.isSafeInteger(asset.size) ||
        asset.size < 1 || asset.size > MAX_ARCHIVE_BYTES) throw new Error('Invalid plugin archive size or upload state')
    if (typeof asset.digest !== 'string' || asset.digest.length !== 71 || !/^sha256:[a-fA-F0-9]{64}$/.test(asset.digest)) {
      throw new Error('GitHub must publish a SHA-256 digest for orbit-plugin.zip')
    }
    if (account) await this.account(signal, account)
    return {
      account, releaseId: githubId(release.id),
      repositoryId: githubId(repository.id), ownerId: githubId(owner.id), repository: repository.full_name,
      publisher: owner.login, url: link.url, tag: link.tag, assetId: githubId(asset.id),
      digest: asset.digest.slice(7).toLowerCase(), size: asset.size,
    }
  }

  async download(release: GitHubRelease, signal: AbortSignal): Promise<Buffer> {
    const link = locator(release.url)
    const path = `${link.api}/releases/assets/${release.assetId}`
    const limit = Math.min(release.size, MAX_ARCHIVE_BYTES)
    const bytes = release.account
      ? await this.cli(path, signal, limit, true)
      : await this.publicAsset(path, signal, limit)
    if (bytes.length !== release.size || digestOf(bytes) !== release.digest) throw new Error('Plugin archive failed SHA-256 verification')
    if (release.account) await this.account(signal, release.account)
    return bytes
  }

  private async publicAsset(path: string, signal: AbortSignal, limit: number) {
    let url = 'https://api.github.com' + path
    for (let hop = 0; hop <= 2; hop++) {
      const response = await this.request(url, {
        signal, redirect: 'manual', credentials: 'omit', headers: { Accept: 'application/octet-stream' },
      })
      if (response.status === 200) return readBounded(response, limit)
      await response.body?.cancel()
      if (![301, 302, 303, 307, 308].includes(response.status)) throw githubError(response.status)
      const location = response.headers.get('location')
      const redirect = location && URL.canParse(location, url) ? new URL(location, url) : null
      if (!redirect || redirect.protocol !== 'https:' || !ASSET_HOSTS.has(redirect.hostname) ||
          redirect.port || redirect.username || redirect.password || redirect.hash) {
        throw new Error('GitHub sent an unexpected plugin download redirect')
      }
      url = redirect.href
    }
    throw new Error('Too many GitHub asset redirects')
  }
}
