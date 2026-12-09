/** A folder's files for the composer's `@` menu: paths relative to the folder, and whether the list stopped at FILE_LIST_MAX. */
export interface FileListing {
  files: string[]
  truncated: boolean
  /** The extra folders the list also holds, absolute, in listing order; their files are absolute paths. Omitted when none. */
  roots?: string[]
  /** The extra folders that are gone (missing, or not a folder), absolute: they list nothing. Omitted when none. */
  gone?: string[]
  /** The extra folders that cannot be read (macOS refused access), absolute: they list nothing. Omitted when none. */
  unreadable?: string[]
}

/** The most files a folder's `@` list holds; a folder with more says so (truncated) rather than going quiet. */
export const FILE_LIST_MAX = 20_000
