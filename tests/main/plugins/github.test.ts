// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { GitHubPlugins, MAX_ARCHIVE_BYTES } from '../../../src/main/plugins/github'
import { API_URL, releaseFixture, TAG_URL } from './releaseFixture'

const signal = () => new AbortController().signal

describe('GitHub plugin releases', () => {
  it('reads only the exact tag, checks stable identity, and verifies the streamed asset', async () => {
    const fixture = releaseFixture()
    const asset = fixture.put('1.0.0')
    const github = new GitHubPlugins(fixture.request)
    const release = await github.inspect(TAG_URL + 'v1.0.0', signal())
    expect(release).toMatchObject({ repositoryId: '31', ownerId: '73', tag: 'v1.0.0', digest: asset.digest })
    expect(await github.download(release, signal())).toEqual(asset.bytes)
    expect(fixture.calls).toEqual([API_URL, `${API_URL}/releases/tags/v1.0.0`, API_URL, `${API_URL}/releases/assets/100`])
  })

  it('fetches the exact plugin-specific tag for a shared repository', async () => {
    const fixture = releaseFixture()
    const tag = 'session-shortcut-v1.0.0'
    fixture.put('1.0.0', undefined, tag)
    const release = await new GitHubPlugins(fixture.request).inspect(TAG_URL + tag, signal())
    expect(release.tag).toBe(tag)
    expect(fixture.calls).toContain(API_URL + '/releases/tags/' + tag)
  })

  it.each([
    TAG_URL + 'plugin--v1.0.0',
    TAG_URL + 'Plugin-v1.0.0',
    TAG_URL + 'plugin-1.0.0',
    TAG_URL + 'plugin-v01.0.0',
    TAG_URL + 'plugin-v1.0.0-beta',
    TAG_URL + 'plugin-v1.0.0?x=y',
    TAG_URL + 'a'.repeat(65) + '-v1.0.0',
    'https://github.com/fixture-owner/session-shortcut',
    'https://github.com/fixture-owner/session-shortcut/releases/latest',
    TAG_URL + 'v1.0.0-beta',
    TAG_URL + 'v1.0.0?x=y',
    'https://example.test/fixture-owner/session-shortcut/releases/tag/v1.0.0',
  ])('rejects %s without a request', async (url) => {
    const fixture = releaseFixture()
    await expect(new GitHubPlugins(fixture.request).inspect(url, signal())).rejects.toThrow('exact GitHub release tag URL')
    expect(fixture.calls).toEqual([])
  })

  it('rejects unpublished releases, missing digests, oversized assets and rate limits', async () => {
    const fixture = releaseFixture()
    const asset = fixture.put('1.0.0')
    const github = new GitHubPlugins(fixture.request)
    const inspect = () => github.inspect(TAG_URL + 'v1.0.0', signal())
    fixture.state.draft = true
    await expect(inspect()).rejects.toThrow('published stable release')
    fixture.state.draft = false
    fixture.state.prerelease = true
    await expect(inspect()).rejects.toThrow('published stable release')
    fixture.state.prerelease = false
    const digest = asset.digest
    asset.digest = ''
    await expect(inspect()).rejects.toThrow('SHA-256 digest')
    asset.digest = digest
    fixture.state.reportedSize = MAX_ARCHIVE_BYTES + 1
    await expect(inspect()).rejects.toThrow('archive size')
    fixture.state.failure = 429
    await expect(inspect()).rejects.toThrow('rate limit')
  })

  it('checks redirect hosts before any follow-up request and accepts the release asset CDN', async () => {
    const fixture = releaseFixture()
    const asset = fixture.put('1.0.0')
    const github = new GitHubPlugins(fixture.request)
    const release = await github.inspect(TAG_URL + 'v1.0.0', signal())
    fixture.state.redirect = 'https://example.test/100'
    await expect(github.download(release, signal())).rejects.toThrow('unexpected plugin download redirect')
    expect(fixture.calls).not.toContain(fixture.state.redirect)
    fixture.state.redirect = 'https://release-assets.githubusercontent.com/assets/100'
    expect(await github.download(release, signal())).toEqual(asset.bytes)
  })

  it('rejects tampered bytes and streams exceeding the declared size', async () => {
    const fixture = releaseFixture()
    const asset = fixture.put('1.0.0')
    const github = new GitHubPlugins(fixture.request)
    const release = await github.inspect(TAG_URL + 'v1.0.0', signal())
    asset.bytes[0] ^= 1
    await expect(github.download(release, signal())).rejects.toThrow('SHA-256 verification')
    asset.bytes = Buffer.concat([asset.bytes, Buffer.of(0)])
    await expect(github.download(release, signal())).rejects.toThrow('size limit')
  })
})
