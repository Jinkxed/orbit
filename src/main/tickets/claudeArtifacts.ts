/**
 * Claude artifacts a session published, as its own tool calls' results showed them (no API lists a user's
 * artifacts). Read from Claude Code's `Artifact` tool and the claude-artifacts MCP server's tools, paired with their
 * results like the Linear calls (./parse). Only what a row shows is kept: the address, a title, and when; never a
 * page's files, its data or a result's other text.
 *
 * Shapes, from Chad's records (2026-12-07):
 * - `Artifact` publish (`action: 'publish'`, or no action) answers `Created a new Artifact at <url> ...`, `Updated the
 *   Artifact at <url> ...` or `Published <file> at <url> ...` on its first line. With an `asset` it only uploads a file
 *   into an artifact (`Asset uploaded: ...`): no page is published.
 * - `Artifact` delete with a `path` deletes one asset (`Asset deleted: ...`). One without a path, naming only the
 *   artifact's `url`, deletes the artifact; Chad's records hold none, so its answer counts only when its first line
 *   opens by saying it deleted or removed it.
 * - `mcp__claude-artifacts__publish_files` answers JSON naming the artifact's `url`; `get_artifact` answers JSON with its
 *   `url` and `title`, which only names an artifact already known (it reads any artifact, including others').
 */
import { isRecord } from '../../shared/guards'
import { oneLine } from '../../shared/text'
import { httpUrl } from '../../shared/urls'
import { parseJsonObject } from '../jsonl'

/** Text every line calling one of these tools contains: its name as Claude Code writes the call (compact JSON). */
const ARTIFACT_TOOL_MARKS = ['"name":"Artifact"', '"name":"mcp__claude-artifacts__'] as const

/** How much of a title is kept. */
const ARTIFACT_TITLE_MAX = 200

/** What a pending artifact call is waiting to read. */
export type ArtifactCall =
  /** A page publish: its title, or its description's first clause, when the call gave one (a create does). */
  | { kind: 'publish'; title: string | null }
  /** publish_files: the artifact is named in its JSON answer. */
  | { kind: 'publish-files' }
  /** get_artifact: a title for an artifact already known. */
  | { kind: 'read' }
  | { kind: 'delete'; url: string }

/** What one record's artifact results showed, each at its result line's time (epoch ms), by the session `by`. */
export interface ArtifactFinds {
  published: { url: string; title: string | null; at: number; by: string | null }[]
  titles: { url: string; title: string; at: number }[]
  deleted: { url: string; at: number }[]
}

export const noArtifactFinds = (): ArtifactFinds => ({ published: [], titles: [], deleted: [] })

const ARTIFACT_PATH = /^\/(?:code\/)?artifact\/[A-Za-z0-9_-]+$/

/** `raw` when it is an artifact's page, `https://claude.ai/artifact/<id>` or `.../code/artifact/<id>`; null otherwise. */
export function artifactUrl(raw: unknown): string | null {
  const url = httpUrl(raw)
  return url?.protocol === 'https:' && url.hostname === 'claude.ai' && ARTIFACT_PATH.test(url.pathname) && !url.search && !url.hash ? url.href : null
}

const title = (v: unknown): string | null => (typeof v === 'string' && oneLine(v, ARTIFACT_TITLE_MAX)) || null

/** How much of a description a title keeps: a headline, not the description. */
const HEADLINE_MAX = 80

/** Abbreviations whose period ends no sentence ("Acme Inc. board deck", "Dr. Smith's review", "U.S. revenue"). */
const ABBREVIATION = /\b(?:Inc|Ltd|Co|Corp|LLC|Dr|Mr|Mrs|Ms|St|Jr|Sr|vs|etc|No|Vol|approx|(?:[A-Za-z]\.)+[A-Za-z])$/i

/** A description as a title: its first clause, before a colon or a sentence's end ("December board brief: give..."), at most HEADLINE_MAX. */
function headline(v: unknown): string | null {
  const line = title(v)
  if (!line) return null
  let clause = line
  for (const m of line.matchAll(/:(?:\s|$)|\.(?:\s|$)/g)) {
    const before = line.slice(0, m.index)
    if (m[0].startsWith('.') && ABBREVIATION.test(before)) continue
    clause = before.trim() || line
    break
  }
  return oneLine(clause, HEADLINE_MAX)
}

/** The call's base tool name on the claude-artifacts server (`publish_files`), or null for another tool. */
function serverTool(name: string): string | null {
  const m = /^mcp__claude-artifacts__([a-z_]+)$/.exec(name)
  return m ? m[1]! : null
}

export function artifactCall(name: unknown, input: unknown): ArtifactCall | null {
  if (typeof name !== 'string' || !isRecord(input)) return null
  if (name === 'Artifact') {
    const action = input.action ?? 'publish'
    if (action === 'publish' && input.asset === undefined) return { kind: 'publish', title: title(input.title) ?? headline(input.description) }
    const url = artifactUrl(input.url)
    if (action === 'delete' && url && input.path === undefined && input.asset === undefined) return { kind: 'delete', url }
    return null
  }
  const tool = serverTool(name)
  if (tool === 'publish_files') return { kind: 'publish-files' }
  if (tool === 'get_artifact') return { kind: 'read' }
  return null
}

const PUBLISHED = /^(?:Created a new Artifact at|Updated the Artifact at|Published .+? at) (https:\/\/claude\.ai\/\S+)/
/** A delete that worked opens by saying so ("Deleted the Artifact at ..."); a failure ("Error: could not be deleted") does not. */
const DELETED = /^(?:Deleted|Removed)\b/

/** The `url` (and `title`) a JSON answer names; the whole answer is JSON, or JSON with text around its object. */
function jsonAnswer(text: string): { url: string | null; title: string | null } {
  const body = parseJsonObject<unknown>(text) ?? parseJsonObject<unknown>(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
  if (isRecord(body)) return { url: artifactUrl(body.url), title: title(body.title) }
  return { url: artifactUrl(/"url"\s*:\s*"([^"]+)"/.exec(text)?.[1]), title: null }
}

/** Adds what one artifact call's result (its text pieces) showed at its line's time `at`, by the session `by`, to `finds`. */
export function addArtifactResult(call: ArtifactCall, texts: string[], at: number, by: string | null, finds: ArtifactFinds): void {
  const text = texts.join('')
  const first = text.split('\n', 1)[0]!.trim()
  switch (call.kind) {
    case 'publish': {
      const url = artifactUrl(PUBLISHED.exec(first)?.[1]?.replace(/[).,]+$/, ''))
      if (url) finds.published.push({ url, title: call.title, at, by })
      return
    }
    case 'publish-files': {
      const { url, title } = jsonAnswer(text)
      if (url) finds.published.push({ url, title, at, by })
      return
    }
    case 'read': {
      const { url, title } = jsonAnswer(text)
      if (url && title) finds.titles.push({ url, title, at })
      return
    }
    case 'delete':
      if (DELETED.test(first)) finds.deleted.push({ url: call.url, at })
      return
  }
}

/** Whether a line can name an artifact call (ARTIFACT_TOOL_MARKS). */
export const namesArtifactTool = (line: string): boolean => ARTIFACT_TOOL_MARKS.some((m) => line.includes(m))
