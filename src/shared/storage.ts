/** Where session history lives on this Mac, for Settings > Export: each CLI's own folder, and Orbit's data root. */
export const STORAGE_KINDS = ['claude', 'codex', 'gemini', 'orbit'] as const
export type StorageKind = (typeof STORAGE_KINDS)[number]

export const isStorageKind = (v: unknown): v is StorageKind => (STORAGE_KINDS as readonly unknown[]).includes(v)

export interface StorageLocation {
  kind: StorageKind
  /** The folder, the home folder shown as ~. */
  path: string
}
