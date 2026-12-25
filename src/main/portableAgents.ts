import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord, isUuid } from '../shared/guards'
import { MAX_DEFINITION_BYTES, parsePortableDefinition, type AgentDraft, type Revision } from '../shared/portableAgents'
import { privateDirRefusal, writePrivateJson } from './fsAtomic'
import { isMissing } from './fsErrors'

interface DisplayEntry {
  id: string
  stamp: string
  updatedAt: string
  draft?: AgentDraft
}

const ARCHIVED = 'archived-'

/** Files are private to the user. Never follow a link supplied in a draft or by a local replacement. */
function directory(path: string, create = false) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 })
  if (privateDirRefusal(path)) throw new Error('Expected a private agent folder owned by this user.')
  return path
}

export function readAgentJson(path: string): unknown {
  const st = lstatSync(path)
  if (!st.isFile() || st.size > MAX_DEFINITION_BYTES * 2) throw new Error('Choose a small, regular Orbit agent JSON file.')
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** The current record is the commit point. If an archive write alone succeeded, the next save replaces it. */
export class PortableAgents {
  constructor(private home: () => string) {}
  private get root() {
    return join(this.home(), 'agents')
  }

  private folder(id: string, create = false) {
    if (!isUuid(id)) throw new Error('Invalid agent ID.')
    return directory(join(directory(this.root, create), id), create)
  }

  private read(id: string, archive?: number): AgentDraft {
    const raw = readAgentJson(join(this.folder(id), archive ? archive + '.json' : 'definition.json'))
    if (
      !isRecord(raw) ||
      raw.id !== id ||
      !Number.isSafeInteger(raw.revision) ||
      raw.revision === Number.MAX_SAFE_INTEGER ||
      typeof raw.revision !== 'number' ||
      raw.revision < 1 ||
      (archive && raw.revision !== archive) ||
      typeof raw.updatedAt !== 'string'
    )
      throw new Error('Invalid local revision.')
    return {
      id, revision: raw.revision, updatedAt: raw.updatedAt, definition: parsePortableDefinition(raw.definition),
      ...(raw.imported === true && { imported: true }),
      ...(isUuid(raw.sourceRunId) && { sourceRunId: raw.sourceRunId }),
    }
  }

  private display?: { root: string; entries: Map<string, DisplayEntry>; order: DisplayEntry[] }

  /** Keep ordering metadata for the catalog and bodies only for the visible
   * page. A run, export or edit always reopens its own draft through current. */
  displayPage(limit: number) {
    const root = this.root
    let ids: string[]
    try {
      ids = readdirSync(directory(root)).filter(isUuid)
    } catch (err) {
      this.display = undefined
      if (isMissing(err)) return { drafts: [], more: false, incomplete: false }
      throw err
    }
    const previous = this.display?.root === root ? this.display : undefined
    const entries = new Map<string, DisplayEntry>()
    let changed = false
    for (const id of ids) {
      try {
        const file = join(directory(join(root, id)), 'definition.json')
        const st = lstatSync(file, { bigint: true })
        if (!st.isFile()) continue
        const stamp = [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join(':')
        const old = previous?.entries.get(id)
        if (old?.stamp === stamp) entries.set(id, old)
        else {
          changed = true
          const draft = this.get(id)
          entries.set(id, { id, stamp, updatedAt: draft.updatedAt, draft })
        }
      } catch { /* A damaged or replaced record stays recoverable on the next poll. */ }
    }
    const order = previous && !changed && previous.entries.size === entries.size ? previous.order
      : [...entries.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    this.display = { root, entries, order }
    const drafts: AgentDraft[] = []
    let incomplete = entries.size !== ids.length
    for (const entry of order) {
      if (drafts.length >= limit) {
        entry.draft = undefined
        continue
      }
      try {
        drafts.push(entry.draft ??= this.get(entry.id))
      } catch { incomplete = true }
    }
    return { drafts, more: order.length > limit, incomplete }
  }

  list() {
    const drafts: AgentDraft[] = [],
      problems: string[] = [],
      unreadableIds: string[] = []
    let ids: string[]
    try {
      ids = readdirSync(directory(this.root))
    } catch (e) {
      if (isMissing(e)) return { drafts, problems }
      throw e
    }
    for (const id of ids.filter(isUuid)) {
      try {
        drafts.push(this.read(id))
      } catch {
        unreadableIds.push(id)
        problems.push('Could not read local agent ' + id + '. Its files were left in place.')
      }
    }
    drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return { drafts, problems, ...(unreadableIds.length && { unreadableIds }) }
  }

  get(id: string): AgentDraft {
    return this.read(id)
  }

  current(previous: Revision) {
    const draft = this.get(previous.id)
    if (draft.revision !== previous.revision) throw new Error('This agent changed. Reopen it before continuing.')
    return draft
  }

  save(raw: unknown, previous?: Revision, imported = false, sourceRunId?: string): AgentDraft {
    const definition = parsePortableDefinition(raw)
    const prior = previous === undefined ? null : this.current(previous)
    const id = prior?.id ?? randomUUID()
    const dir = this.folder(id, !prior)
    if (prior) writePrivateJson(join(dir, prior.revision + '.json'), prior)
    const source = prior?.sourceRunId ?? sourceRunId
    const draft: AgentDraft = {
      id, definition, revision: (prior?.revision ?? 0) + 1, updatedAt: new Date().toISOString(),
      ...(source && { sourceRunId: source }),
      ...((prior?.imported || imported) && { imported: true }),
    }
    writePrivateJson(join(dir, 'definition.json'), draft)
    return draft
  }

  history(id: string) {
    const current = this.read(id)
    return [
      current,
      ...readdirSync(this.folder(id))
        .filter((n) => /^[1-9]\d*\.json$/.test(n))
        .map((n) => parseInt(n, 10))
        .filter((r) => r < current.revision)
        .sort((a, b) => b - a)
        .map((r) => this.read(id, r)),
    ]
  }

  archivedIds() {
    const entries = readdirSync(directory(this.root), { withFileTypes: true })
    const names = new Set(entries.map((entry) => entry.name))
    const ids = new Set<string>()
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(ARCHIVED)) continue
      const id = entry.name.slice(ARCHIVED.length)
      if (isUuid(id) && !names.has(id)) ids.add(id)
    }
    return ids
  }

  archive(previous: Revision) {
    this.current(previous)
    // Discovery only opens UUID directories. Keep all revisions together on the same volume.
    const folder = this.folder(previous.id)
    const archived = join(this.root, ARCHIVED + previous.id)
    renameSync(folder, archived)
    return () => renameSync(archived, folder)
  }
}
