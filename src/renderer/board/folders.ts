import { isScratchName, SCRATCH } from '../../shared/thread'

/** How Scratch reads: the folder menu's item, and a scratch folder's name. */
export const SCRATCH_LABEL = 'Scratch'

/**
 * A folder's last name ("~" for home), for a session card and a new goal's starting title; Scratch for SCRATCH and a
 * scratch folder (isScratchName).
 */
export function folderName(folder: string): string {
  const parts = folder.split('/').filter(Boolean)
  const name = parts[parts.length - 1] ?? folder
  return folder === SCRATCH || isScratchName(name) ? SCRATCH_LABEL : name
}
