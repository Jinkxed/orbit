// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { convertCoworkSession, findCoworkRecord } from '../../../src/main/cowork/convert'

// A transcript runs to hundreds of megabytes: conversion streams it, line by line, and never reads it whole.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: (async (path: unknown, ...rest: unknown[]) => {
      if (String(path).endsWith('.jsonl')) throw new Error(`read whole: ${String(path)}`)
      return (actual.readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest)
    }) as typeof actual.readFile,
  }
})

const ID = 'local_0a1b2c'
const CLI = '11111111-2222-4333-8444-555555555555'
const VM = '/sessions/brave-owl'

let root: string
let env: NodeJS.ProcessEnv
let orgDir: string
let sessionDir: string
let picked: string
let transcript: string

/** Writes the Cowork record for ID, with `over` in place of its fields. */
const writeRecord = (over: Record<string, unknown> = {}): void =>
  writeFileSync(
    join(orgDir, `${ID}.json`),
    JSON.stringify({ sessionId: ID, cliSessionId: CLI, vmProcessName: 'brave-owl', cwd: VM, userSelectedFolders: [picked], ...over }),
  )

const LINES = [
  {
    type: 'user',
    sessionId: CLI,
    entrypoint: 'local-agent',
    cwd: VM,
    message: { content: `Read ${VM}/mnt/My Project/notes.md and write ${VM}/mnt/outputs/report.md` },
  },
  {
    type: 'assistant',
    sessionId: CLI,
    entrypoint: 'local-agent',
    cwd: VM,
    message: {
      content: [
        {
          type: 'tool_use',
          input: {
            upload: `${VM}/mnt/uploads/brief.pdf`,
            otherVm: `${VM}x/file`,
            sibling: `${VM}/mnt/outputs2/q.txt`,
            unknownMount: `${VM}/mnt/elsewhere/q.txt`,
            command: `cd ${VM} && ls ${VM}/mnt/My Project`,
          },
        },
      ],
    },
  },
]
const BROKEN = '{"type": "user", "cwd": "/sessions/brave-owl"'
const SNAPSHOT = { type: 'file-history-snapshot', snapshot: { trackedFileBackups: { [`${VM}/mnt/My Project/notes.md`]: { version: 1 } } } }

beforeEach(() => {
  // Resolved, as the CLI's cwd is: macOS's temp folder is under /var, a link to /private/var.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-cowork-convert-')))
  const cowork = join(root, 'cowork')
  env = { CLAUDE_COWORK_SESSIONS_DIR: cowork, CLAUDE_CONFIG_DIR: join(root, 'claude') }
  orgDir = join(cowork, 'acct-1', 'org-1')
  sessionDir = join(orgDir, ID)
  picked = join(root, 'My Project')
  mkdirSync(picked)
  for (const sub of ['outputs', 'uploads', join('.claude', 'projects', '-sessions-brave-owl')]) mkdirSync(join(sessionDir, sub), { recursive: true })
  transcript = join(sessionDir, '.claude', 'projects', '-sessions-brave-owl', `${CLI}.jsonl`)
  writeFileSync(transcript, [...LINES.map((l) => JSON.stringify(l)), BROKEN, JSON.stringify(SNAPSHOT)].join('\n') + '\n')
  writeRecord()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const encoded = (folder: string): string => folder.replace(/[^A-Za-z0-9]/g, '-')
const readLines = (path: string): string[] => readFileSync(path, 'utf8').split('\n')

describe('findCoworkRecord', () => {
  it('finds the record under any account and org, and its transcript', async () => {
    expect(await findCoworkRecord(ID, env)).toMatchObject({ desktopSessionId: ID, cliSessionId: CLI, sessionDir, vmRoot: VM, folders: [picked], transcript: { path: transcript } })
  })

  it('throws when the record, its transcript, where it ran or a usable id is missing', async () => {
    await expect(findCoworkRecord('local_nothere', env)).rejects.toThrow('Orbit cannot find Cowork session local_nothere')
    await expect(findCoworkRecord('local_../x', env)).rejects.toThrow('Not a Cowork session id')
    writeRecord({ vmProcessName: null, cwd: null })
    await expect(findCoworkRecord(ID, env)).rejects.toThrow(`Cowork session ${ID} does not say where it ran`)
    writeRecord()
    rmSync(transcript)
    await expect(findCoworkRecord(ID, env)).rejects.toThrow(`Orbit cannot find the transcript of Cowork session ${ID}`)
    writeRecord({ cliSessionId: 'not an id' })
    await expect(findCoworkRecord(ID, env)).rejects.toThrow('has no transcript to continue')
    writeFileSync(join(orgDir, `${ID}.json`), 'not json')
    await expect(findCoworkRecord(ID, env)).rejects.toThrow(`Orbit cannot find Cowork session ${ID}: its record is gone or unreadable`)
  })
})

describe('convertCoworkSession', () => {
  it('copies the transcript into the picked folder’s project with a new id, the cli entrypoint and host paths', async () => {
    const original = readFileSync(transcript, 'utf8')
    const newScratchFolder = vi.fn(() => join(root, 'scratch'))
    const converted = await convertCoworkSession(ID, { env, newScratchFolder })
    expect(newScratchFolder).not.toHaveBeenCalled()
    expect(converted.folder).toBe(picked)
    expect(converted.madeFolder).toBe(false)
    expect(converted.nativeRef).toMatch(/^[0-9a-f-]{36}$/)
    expect(converted.nativeRef).not.toBe(CLI)
    expect(converted.path).toBe(join(root, 'claude', 'projects', encoded(picked), `${converted.nativeRef}.jsonl`))
    expect(readdirSync(join(root, 'claude', 'projects'))).toEqual([encoded(picked)])

    const [user, assistant, broken, snapshot, last] = readLines(converted.path)
    const u = JSON.parse(user!)
    expect(u).toMatchObject({ sessionId: converted.nativeRef, entrypoint: 'cli', cwd: picked })
    // A picked folder by its name, and the session's own outputs folder on the host.
    expect(u.message.content).toBe(`Read ${picked}/notes.md and write ${sessionDir}/outputs/report.md`)
    const a = JSON.parse(assistant!)
    expect(a).toMatchObject({ sessionId: converted.nativeRef, entrypoint: 'cli', cwd: picked })
    expect(a.message.content[0].input).toEqual({
      upload: `${sessionDir}/uploads/brief.pdf`,
      // Another VM's root is not this one's, however it starts.
      otherVm: `${VM}x/file`,
      // Not the outputs mount, nor any mount the host has: what is left of the VM root is the target.
      sibling: `${picked}/mnt/outputs2/q.txt`,
      unknownMount: `${picked}/mnt/elsewhere/q.txt`,
      command: `cd ${picked} && ls ${picked}`,
    })
    // A line that is not JSON is copied as it is; one without a session id gets none.
    expect(broken).toBe(BROKEN)
    const s = JSON.parse(snapshot!)
    expect(s).not.toHaveProperty('sessionId')
    expect(Object.keys(s.snapshot.trackedFileBackups)).toEqual([`${picked}/notes.md`])
    expect(last).toBe('')
    // The Cowork original is only read.
    expect(readFileSync(transcript, 'utf8')).toBe(original)
  })

  it('every converted line that names a session names the new one', async () => {
    const { path, nativeRef } = await convertCoworkSession(ID, { env, newScratchFolder: () => join(root, 'scratch') })
    const ids = readLines(path)
      .filter((l) => l.startsWith('{') && l !== BROKEN)
      .map((l) => JSON.parse(l) as { sessionId?: string })
      .filter((l) => 'sessionId' in l)
      .map((l) => l.sessionId)
    expect(ids).toEqual([nativeRef, nativeRef])
    // Two conversions are two sessions.
    expect((await convertCoworkSession(ID, { env, newScratchFolder: () => join(root, 'scratch') })).nativeRef).not.toBe(nativeRef)
  })

  it('continues in a new Scratch folder when Chad picked none', async () => {
    writeRecord({ userSelectedFolders: [] })
    const scratch = join(root, 'scratch-2026-12-08-abcdef')
    const newScratchFolder = vi.fn(() => {
      mkdirSync(scratch)
      return scratch
    })
    const converted = await convertCoworkSession(ID, { env, newScratchFolder })
    expect(newScratchFolder).toHaveBeenCalledOnce()
    expect(converted.folder).toBe(scratch)
    expect(converted.madeFolder).toBe(true)
    expect(converted.path).toBe(join(root, 'claude', 'projects', encoded(scratch), `${converted.nativeRef}.jsonl`))
    const u = JSON.parse(readLines(converted.path)[0]!)
    expect(u.cwd).toBe(scratch)
    // The picked folder's mount is unknown now: it lands under the target like any other VM path.
    expect(u.message.content).toBe(`Read ${scratch}/mnt/My Project/notes.md and write ${sessionDir}/outputs/report.md`)
  })

  it('names the project by the folder resolved, as the CLI resolves its cwd: a picked folder reached by a link', async () => {
    const link = join(root, 'Linked')
    symlinkSync(picked, link)
    writeRecord({ userSelectedFolders: [link] })
    const converted = await convertCoworkSession(ID, { env, newScratchFolder: () => join(root, 'scratch') })
    expect(converted.folder).toBe(link)
    expect(converted.path).toBe(join(root, 'claude', 'projects', encoded(picked), `${converted.nativeRef}.jsonl`))
    expect(JSON.parse(readLines(converted.path)[0]!).cwd).toBe(picked)
  })

  it('writes the copy 0600 and whole, through a temp file beside it that it leaves nowhere', async () => {
    const converted = await convertCoworkSession(ID, { env, newScratchFolder: () => join(root, 'scratch') })
    expect(statSync(converted.path).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(root, 'claude', 'projects', encoded(picked)))).toEqual([`${converted.nativeRef}.jsonl`])
    expect(readLines(converted.path)).toHaveLength(LINES.length + 3)
  })

  it('removes the Scratch folder it made when the copy cannot be written, and leaves no temp file', async () => {
    writeRecord({ userSelectedFolders: [] })
    const scratch = join(root, 'scratch-2026-12-08-fedcba')
    const projects = join(root, 'claude', 'projects')
    mkdirSync(projects, { recursive: true })
    chmodSync(projects, 0o500)
    try {
      const newScratchFolder = () => (mkdirSync(scratch), scratch)
      await expect(convertCoworkSession(ID, { env, newScratchFolder })).rejects.toThrow(/EACCES/)
      expect(existsSync(scratch)).toBe(false)
      expect(readdirSync(projects)).toEqual([])
    } finally {
      chmodSync(projects, 0o700)
    }
  })

  it('keeps a Scratch folder that holds something by then, and the folder Chad picked, when the copy cannot be written', async () => {
    const projects = join(root, 'claude', 'projects')
    mkdirSync(projects, { recursive: true })
    chmodSync(projects, 0o500)
    try {
      await expect(convertCoworkSession(ID, { env, newScratchFolder: () => join(root, 'scratch') })).rejects.toThrow(/EACCES/)
      expect(existsSync(picked)).toBe(true)
      writeRecord({ userSelectedFolders: [] })
      const scratch = join(root, 'scratch-used')
      const newScratchFolder = () => (mkdirSync(scratch), writeFileSync(join(scratch, 'note.md'), 'kept'), scratch)
      await expect(convertCoworkSession(ID, { env, newScratchFolder })).rejects.toThrow(/EACCES/)
      expect(readdirSync(scratch)).toEqual(['note.md'])
    } finally {
      chmodSync(projects, 0o700)
    }
  })

  it('refuses, writing nothing, when the transcript or the picked folder is gone', async () => {
    const newScratchFolder = vi.fn(() => join(root, 'scratch'))
    rmSync(picked, { recursive: true })
    await expect(convertCoworkSession(ID, { env, newScratchFolder })).rejects.toThrow(`The folder Cowork session ${ID} worked in is gone: ${picked}`)
    rmSync(transcript)
    writeRecord({ userSelectedFolders: [] })
    await expect(convertCoworkSession(ID, { env, newScratchFolder })).rejects.toThrow(`Orbit cannot find the transcript of Cowork session ${ID}`)
    expect(newScratchFolder).not.toHaveBeenCalled()
    expect(readdirSync(root)).not.toContain('claude')
  })
})
