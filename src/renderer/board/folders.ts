import { isScratchName, SCRATCH } from '../../shared/thread'

/** How Scratch reads: the folder menu's item, and a scratch folder's name. */
export const SCRATCH_LABEL = 'Scratch'

/**
 * A folder's last name ("~" for home), wherever a folder is named in short (a session card, the folder picker, a new
 * group's name); Scratch for SCRATCH and a scratch folder (isScratchName).
 */
export function folderName(folder: string): string {
  const parts = folder.split('/').filter(Boolean)
  const name = parts[parts.length - 1] ?? folder
  return folder === SCRATCH || isScratchName(name) ? SCRATCH_LABEL : name
}
