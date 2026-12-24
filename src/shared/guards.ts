/** A plain JSON object: not null, not an array. */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** `value` as JSON with every object's keys sorted (undefined values left out), so the same content always reads the same. */
export const canonicalJson = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonicalJson).join(',')}]`
    : isRecord(value)
      ? `{${Object.keys(value)
          .filter((k) => value[k] !== undefined)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
          .join(',')}}`
      : (JSON.stringify(value) ?? 'null')

/** A string with something besides whitespace in it, trimmed; null for anything else. */
export const trimmedText = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const SERVICE_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._&()+-]{0,79}$/u

/** A UUID string, in any case. */
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)

/** An array of strings (an empty one included). */
export const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')
