/** A folder's last name ("~" for home), for a session card and a new goal's starting title. */
export function folderName(folder: string): string {
  const parts = folder.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? folder
}
