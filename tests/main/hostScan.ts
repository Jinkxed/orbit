import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

/**
 * Finds the network hosts source code names, for the pinned list of every host Orbit can contact (contactedHosts.ts).
 *
 * Only string contents count, never comments: in TypeScript each string literal and each fixed piece of a template
 * literal (read with the compiler's own parser); in Go and Swift each quoted string, Go's imports left out (they are
 * module paths). A piece names a host when it holds a URL (`https://host`, `http://`, `wss://`, `ws://`) or is a host
 * alone (`ws.chatgpt.com`), the way a host is kept in a constant and built into a URL. A URL whose host is filled in at
 * run time (`https://${address}`) names none here.
 */

/** A top-level domain a bare host literal can end in: enough to tell `claude.ai` from `models.json`. */
const TLDS = ['com', 'ai', 'app', 'dev', 'google', 'io', 'net', 'org', 'site', 'co', 'so']
const URL_HOST = /\b(?:https?|wss?):\/\/([A-Za-z0-9.-]+)/g
const BARE_HOST = new RegExp(`^(?:[a-z0-9-]+\\.)+(?:${TLDS.join('|')})$`)

/** The hosts one string's contents name. A host alone is written in lower case, as code writes hosts (not `ChatGPT.app`). */
function hostsInText(text: string): string[] {
  const hosts = [...text.matchAll(URL_HOST)].map((m) => m[1]!.toLowerCase()).filter((h) => h.length > 0 && !h.endsWith('.'))
  const bare = text.trim()
  if (BARE_HOST.test(bare)) hosts.push(bare)
  return hosts
}

/** Every string piece of TypeScript source, comments left out. */
function tsStrings(source: string, file = 'source.ts'): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

/** Every quoted string of Go or Swift source, comments and (in Go) imports left out. */
function cStrings(source: string, go: boolean): string[] {
  const text = go ? source.replace(/^import\s*\([\s\S]*?^\)/m, '').replace(/^import\s+"[^"]*"/gm, '') : source
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    const c = text[i]!
    if (c === '/' && text[i + 1] === '/') i = text.indexOf('\n', i) === -1 ? text.length : text.indexOf('\n', i)
    else if (c === '/' && text[i + 1] === '*') i = text.indexOf('*/', i + 2) === -1 ? text.length : text.indexOf('*/', i + 2) + 2
    else if (c === '"' || (go && c === '`')) {
      let j = i + 1
      let s = ''
      while (j < text.length && text[j] !== c) {
        if (c === '"' && text[j] === '\\') {
          s += text[j + 1] ?? ''
          j += 2
        } else s += text[j++]
      }
      out.push(s)
      i = j + 1
    } else i++
  }
  return out
}

/** The hosts `source` names, read as the language its file name says (.ts/.tsx, .go, .swift). */
export function hostsInSource(source: string, file: string): string[] {
  const strings = /\.tsx?$/.test(file) ? tsStrings(source, file) : file.endsWith('.go') ? cStrings(source, true) : file.endsWith('.swift') ? cStrings(source, false) : []
  return [...new Set(strings.flatMap(hostsInText))]
}

/** The update feed's host, from electron-builder.yml's `publish` block: GitHub's, for the github provider. */
export function feedHosts(builderYml: string): string[] {
  const block = /^publish:\n((?:[ \t]+.*\n?)*)/m.exec(builderYml)?.[1] ?? ''
  const provider = /^\s+provider:\s*(\S+)/m.exec(block)?.[1]
  const url = /^\s+url:\s*(\S+)/m.exec(block)?.[1]
  return [...(provider === 'github' ? ['github.com'] : []), ...(url ? hostsInText(url) : [])]
}

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))

/** Each host the code under `roots` names, with the files (relative to `repo`) that name it. */
export function scanHosts(repo: string, roots: string[]): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const file of roots.flatMap((r) => walk(join(repo, r)))) {
    for (const host of hostsInSource(readFileSync(file, 'utf8'), file)) found.set(host, [...(found.get(host) ?? []), relative(repo, file)])
  }
  return found
}
