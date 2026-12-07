/** A folder's files for the composer's `@` menu: paths relative to the folder, and whether the list stopped at FILE_LIST_MAX. */
export interface FileListing {
  files: string[]
  truncated: boolean
}

/** The most files a folder's `@` list holds; a folder with more says so (truncated) rather than going quiet. */
export const FILE_LIST_MAX = 20_000
