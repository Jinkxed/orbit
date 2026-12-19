import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { digestOf, type GitHubTransport } from '../../../src/main/plugins/github'
import sample from '../../../examples/session-shortcut/manifest.json'

export const REPOSITORY = 'fixture-owner/session-shortcut'
export const TAG_URL = `https://github.com/${REPOSITORY}/releases/tag/`
export const API_URL = `https://api.github.com/repos/${REPOSITORY}`

export function zipFiles(files: Record<string, string | Buffer>, compress = false, links: Record<string, string> = {}): Buffer {
  const root = mkdtempSync(join(tmpdir(), 'orbit-plugin-zip-'))
  try {
    for (const [name, contents] of Object.entries(files)) {
      const path = join(root, name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, contents)
    }
    for (const [name, target] of Object.entries(links)) symlinkSync(target, join(root, name))
    execFileSync('zip', ['-q', '-X', '-y', compress ? '-9' : '-0', 'bundle.zip', ...Object.keys(files), ...Object.keys(links)], { cwd: root })
    return readFileSync(join(root, 'bundle.zip'))
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}

export function sampleFiles(version = '1.0.0', overrides: Record<string, unknown> = {}) {
  return {
    'manifest.json': JSON.stringify({ ...sample, version, ...overrides }),
    'view.js': `/* Session shortcut ${version} */`,
  }
}

export function releaseFixture() {
  const releases = new Map<string, { id: number; bytes: Buffer; digest: string }>()
  const calls: string[] = []
  const state = {
    private: false, releaseId: 99, repositoryId: 31, ownerId: 73, redirect: '',
    draft: false, prerelease: false, failure: 0, reportedSize: null as number | null,
  }
  function put(version: string, bytes = zipFiles(sampleFiles(version))) {
    const tag = `v${version}`
    const asset = { id: releases.get(tag)?.id ?? (100 + releases.size), bytes, digest: digestOf(bytes) }
    releases.set(tag, asset)
    return asset
  }
  const request: GitHubTransport = async (input, options) => {
    const url = String(input)
    calls.push(url)
    options?.signal?.throwIfAborted()
    if (state.failure) return new Response(null, { status: state.failure })
    if (url === API_URL) return Response.json({
      id: state.repositoryId, full_name: REPOSITORY, private: state.private,
      owner: { id: state.ownerId, login: REPOSITORY.split('/')[0] },
    })
    if (url.startsWith(`${API_URL}/releases/tags/`)) {
      const tag = url.slice(`${API_URL}/releases/tags/`.length)
      const asset = releases.get(tag)
      if (!asset) return new Response(null, { status: 404 })
      return Response.json({
        id: state.releaseId, tag_name: tag, html_url: TAG_URL + tag, published_at: '2026-12-16T00:00:00Z',
        draft: state.draft, prerelease: state.prerelease,
        assets: [{
          id: asset.id, name: 'orbit-plugin.zip', digest: asset.digest ? `sha256:${asset.digest}` : null,
          size: state.reportedSize ?? asset.bytes.length, state: 'uploaded',
        }],
      })
    }
    if (url.startsWith(`${API_URL}/releases/assets/`) && state.redirect) {
      return new Response(null, { status: 302, headers: { Location: state.redirect } })
    }
    const id = Number(url.split('/').pop())
    const asset = Array.from(releases.values()).find((item) => item.id === id)
    return asset ? new Response(new Uint8Array(asset.bytes)) : new Response(null, { status: 404 })
  }
  return { calls, request, put, state }
}
