import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CONTACTED_HOSTS } from './contactedHosts'
import { feedHosts, hostsInSource, scanHosts } from './hostScan'

const REPO = join(__dirname, '..', '..')
const read = (path: string) => readFileSync(join(REPO, path), 'utf8')

/** Every host the main process, the code it shares and the native helpers name, and the update feed's. */
function namedHosts(): Map<string, string[]> {
  const found = scanHosts(REPO, ['src/main', 'src/shared', 'native'])
  for (const host of feedHosts(read('electron-builder.yml'))) found.set(host, [...(found.get(host) ?? []), 'electron-builder.yml'])
  return found
}

describe('every host Orbit can contact is pinned', () => {
  const found = namedHosts()
  const listed = new Map(CONTACTED_HOSTS.map((h) => [h.host, h]))

  it('names no host the list does not have', () => {
    const missing = [...found].filter(([host]) => !listed.has(host)).map(([host, files]) => `${host} (${files.join(', ')})`)
    expect(missing, 'add each to tests/main/contactedHosts.ts, saying what it is for').toEqual([])
  })

  it('lists no host the code no longer names, each once, each saying what it is for', () => {
    expect(CONTACTED_HOSTS.map((h) => h.host).filter((host) => !found.has(host))).toEqual([])
    expect(listed.size).toBe(CONTACTED_HOSTS.length)
    for (const h of CONTACTED_HOSTS) expect(h.for.trim(), h.host).not.toBe('')
  })

  it("names each host that carries the person's content on the site's list of what leaves the Mac", () => {
    const site = read('docs/site/index.html')
    const privacy = site.slice(site.indexOf('<section id="privacy">'), site.indexOf('</section>', site.indexOf('<section id="privacy">')))
    expect(privacy.length).toBeGreaterThan(0)
    const unnamed = CONTACTED_HOSTS.filter((h) => h.content && !(h.site && privacy.includes(h.site))).map((h) => h.host)
    expect(unnamed).toEqual([])
    // A host the site names by text that is no longer there has its `site` corrected, content or not.
    expect(CONTACTED_HOSTS.filter((h) => h.site && !privacy.includes(h.site)).map((h) => h.host)).toEqual([])
  })
})

describe('the host scanner', () => {
  it('finds a URL literal and a host kept in a constant, and fails the pin on a new one', () => {
    const fixture = [
      "const BASE = 'https://api.example.com/v1/'",
      "const SOCKET_HOST = 'live.example.net'",
      'const url = `wss://${SOCKET_HOST}/socket`',
      "const preview = (address: string) => 'http://' + address",
    ].join('\n')
    const hosts = hostsInSource(fixture, 'fixture.ts')
    expect(hosts.sort()).toEqual(['api.example.com', 'live.example.net'])
    const listed = new Set(CONTACTED_HOSTS.map((h) => h.host))
    expect(hosts.filter((h) => !listed.has(h))).toEqual(['api.example.com', 'live.example.net'])
  })

  it('reads no host from comments, file names, app names or Go imports', () => {
    const ts = [
      '// https://docs.example.com/pricing',
      '/** See https://blog.example.org/post. */',
      "const SCRIPT = 'approval-signal.sh'",
      "const APP = '/Applications/Example.app'",
      "const NAME = 'Example.app'",
      "const FILE = 'models.json'",
    ].join('\n')
    expect(hostsInSource(ts, 'fixture.ts')).toEqual([])
    const go = ['import (', '\t"github.com/example/relay"', ')', '// http://comment.example.com', 'const x = "https://relay.example.com/derp"'].join('\n')
    expect(hostsInSource(go, 'fixture.go')).toEqual(['relay.example.com'])
    const swift = ['// https://comment.example.com', 'let u = URL(string: "https://pair.example.io/x")'].join('\n')
    expect(hostsInSource(swift, 'fixture.swift')).toEqual(['pair.example.io'])
  })

  it("reads the update feed's host from the build config", () => {
    expect(feedHosts('appId: x\npublish:\n  provider: github\n  owner: someone\n  repo: thing\n')).toEqual(['github.com'])
    expect(feedHosts('publish:\n  provider: generic\n  url: https://updates.example.com/feed\n')).toEqual(['updates.example.com'])
    expect(feedHosts('appId: x\n')).toEqual([])
  })
})
