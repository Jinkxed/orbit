/** A string with something besides whitespace in it, as given; null for anything else. */
export const nonEmpty = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null)
