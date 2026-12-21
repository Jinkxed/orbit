// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { APP_PAGE_URL, appFile, requestedAppPath, serveAppScheme } from '../../src/main/appScheme'

// A built renderer folder beside a secret it must never serve: root/{index.html, assets/...}, base/secret.txt.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-app-scheme-')))
const root = join(base, 'renderer')
mkdirSync(join(root, 'assets', 'fonts'), { recursive: true })
writeFileSync(join(root, 'index.html'), '<!doctype html><title>Orbit</title>')
writeFileSync(join(root, 'assets', 'index-abc.js'), 'export const a = 1')
writeFileSync(join(root, 'assets', 'index-abc.css'), 'body{}')
writeFileSync(join(root, 'assets', 'fonts', 'Inter.woff2'), 'woff2')
writeFileSync(join(root, 'assets', 'notes.txt'), 'not a type the page ships')
writeFileSync(join(base, 'secret.txt'), 'secret')
writeFileSync(join(base, 'secret.js'), 'secret')
symlinkSync(join(base, 'secret.js'), join(root, 'assets', 'out.js'))
symlinkSync(base, join(root, 'up'))
symlinkSync(join(root, 'assets', 'index-abc.js'), join(root, 'assets', 'alias.js'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const at = (path: string) => `orbit-app://orbit${path}`
const serve = serveAppScheme(root)
const get = (url: string, method = 'GET') => serve(new Request(url, { method }))

describe("Orbit's scheme", () => {
  it('serves the page, at its URL and at the root', async () => {
    expect(await appFile(root, APP_PAGE_URL)).toEqual({ path: join(root, 'index.html'), type: 'text/html; charset=utf-8' })
    expect(await appFile(root, at('/'))).toEqual({ path: join(root, 'index.html'), type: 'text/html; charset=utf-8' })
    const res = await get(`${APP_PAGE_URL}?tab=board#x`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await res.text()).toBe('<!doctype html><title>Orbit</title>')
  })

  it('serves nested files with their types', async () => {
    const js = await get(at('/assets/index-abc.js'))
    expect([js.status, js.headers.get('content-type'), await js.text()]).toEqual([200, 'text/javascript; charset=utf-8', 'export const a = 1'])
    const css = await get(at('/assets/index-abc.css'))
    expect([css.status, css.headers.get('content-type')]).toEqual([200, 'text/css; charset=utf-8'])
    const font = await get(at('/assets/fonts/Inter.woff2'))
    expect([font.status, font.headers.get('content-type'), await font.text()]).toEqual([200, 'font/woff2', 'woff2'])
    // An escaped name that is no separator is a name.
    expect(await appFile(root, at('/assets/index%2Dabc.js'))).toEqual({ path: join(root, 'assets', 'index-abc.js'), type: 'text/javascript; charset=utf-8' })
  })

  it('answers HEAD without a body and refuses other methods', async () => {
    const head = await get(at('/assets/index-abc.js'), 'HEAD')
    expect([head.status, head.headers.get('content-type'), await head.text()]).toEqual([200, 'text/javascript; charset=utf-8', ''])
    expect((await get(at('/assets/index-abc.js'), 'POST')).status).toBe(405)
  })

  it.each([
    ['a parent dot segment', '/../secret.txt'],
    ['parent segments past the root', '/assets/../../secret.js'],
    ['escaped dot segments', '/%2e%2e/secret.js'],
    ['escaped dot segments, upper case', '/assets/%2E%2E/%2E%2E/secret.js'],
    ['an escaped slash', '/assets%2f..%2f..%2fsecret.js'],
    ['an escaped slash, upper case', '/..%2F..%2Fsecret.js'],
    ['an escaped backslash', '/..%5c..%5csecret.js'],
    ['an absolute path after an empty segment', '//etc/passwd'],
    ['an escaped absolute path', '/%2Fetc%2Fpasswd'],
    ['an escaped NUL', '/index.html%00.js'],
    ['a malformed escape', '/assets/%E0%A4%A.js'],
    ['a symlink to a file outside', '/assets/out.js'],
    ['a symlink to a folder outside', '/up/secret.js'],
    ['a folder', '/assets'],
    ['a folder with a trailing slash', '/assets/'],
    ['a missing file', '/assets/missing.js'],
    ['a type the page never ships', '/assets/notes.txt'],
  ])('serves nothing for %s', async (_what, path) => {
    expect(await appFile(root, at(path))).toBeNull()
    expect((await get(at(path))).status).toBe(404)
  })

  it('names a path inside the folder, or nothing', () => {
    expect(requestedAppPath(at('/assets/index-abc.js'))).toEqual(['assets', 'index-abc.js'])
    // The URL parser folds dot segments (escaped ones too) before any file is named, so they never climb out.
    expect(requestedAppPath(at('/assets/../../secret.js'))).toEqual(['secret.js'])
    expect(requestedAppPath(at('/%2e%2e/assets/%2E/x.js'))).toEqual(['assets', 'x.js'])
    for (const path of ['//etc/passwd', '/a//b.js', '/a%2fb.js', '/a%5Cb.js', '/a\\b.js', '/a%00.js', '/a%0a.js', '/%zz.js', '/assets/']) {
      expect(requestedAppPath(at(path)), path).toBeNull()
    }
  })

  it('serves a symlink that stays inside the folder', async () => {
    expect(await appFile(root, at('/assets/alias.js'))).toEqual({ path: join(root, 'assets', 'index-abc.js'), type: 'text/javascript; charset=utf-8' })
  })

  it('serves nothing for another origin or scheme', async () => {
    for (const url of [
      'orbit-app://other/index.html',
      'orbit-app://orbit:8080/index.html',
      'orbit-app://user@orbit/index.html',
      'orbit://orbit/index.html',
      'orbit-file:///index.html',
      `file://${join(root, 'index.html')}`,
      'not a url',
    ]) {
      expect(await appFile(root, url), url).toBeNull()
    }
  })
})
