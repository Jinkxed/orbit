import { readFileSync } from 'node:fs'
import { isMissing } from './fsErrors'

/** JSON text parsed as an object, or null when it is not JSON (a line torn by a crash or a concurrent write) or not an object. */
export function parseJsonObject<T>(text: unknown): T | null {
  if (typeof text !== 'string') return null
  try {
    const value = JSON.parse(text) as unknown
    return value && typeof value === 'object' ? (value as T) : null
  } catch {
    return null
  }
}

/** A file's text, or null when it is not there. Any other failure to read it throws. */
export function readTextSync(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

/** A JSON object file, as parseJsonObject reads it; null when it is not there. Any other failure to read it throws. */
export const readJsonObjectSync = <T>(path: string): T | null => parseJsonObject<T>(readTextSync(path))
