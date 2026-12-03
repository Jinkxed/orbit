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
