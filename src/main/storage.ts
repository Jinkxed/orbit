import { homedir } from 'node:os'
import { homeRelative } from '../shared/outside'
import { STORAGE_KINDS, type StorageKind, type StorageLocation } from '../shared/storage'
import { dataRootIn } from './paths'
import { claudeProjectsDir } from './providers/claude/history'
import { codexSessionsDir } from './outside/sources/codex'
import { geminiBrainDir } from './providers/gemini/transcript'

/**
 * The folder each kind of record lives in: Claude Code's transcripts, Codex's rollouts, the Antigravity CLI's session
 * folders, Orbit's own data root.
 */
export function storageDir(kind: StorageKind, env: NodeJS.ProcessEnv = process.env): string {
  if (kind === 'claude') return claudeProjectsDir(env)
  if (kind === 'codex') return codexSessionsDir(env)
  if (kind === 'gemini') return geminiBrainDir()
  return dataRootIn(env)
}

/** Every location, its path shown from ~ when it is under the home folder. */
export function storageLocations(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): StorageLocation[] {
  return STORAGE_KINDS.map((kind) => ({ kind, path: homeRelative(storageDir(kind, env), home) }))
}
