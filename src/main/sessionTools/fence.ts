/**
 * Which providers' `auto` sessions write only in their own folder, the fact the side-session tool (tools.ts) and its
 * description (mcp.ts) both read; apart from both so neither imports the other's module for it.
 */
import { SOURCE_LABEL } from '../../shared/commands'
import type { Provider } from '../../shared/types'

/**
 * Why a side session on, or started by, each provider whose `auto` is fenced to its folder (Codex's workspace-write
 * sandbox, Antigravity's in-folder edits) stays in its parent's folder; Claude's `auto` is a per-action check, so it is
 * not here.
 */
export const FOLDER_FENCE: Partial<Record<Provider, string>> = {
  codex: `${SOURCE_LABEL.codex}'s sandbox writes anywhere in its folder unchecked, so it never reaches past its parent's`,
  gemini: `${SOURCE_LABEL.gemini} edits anywhere in its folder unchecked, so it never reaches past its parent's`,
}

/** The providers whose `auto` sessions are fenced to their folder, by name ("Codex or Antigravity"). */
export const FENCED_PROVIDERS = (Object.keys(FOLDER_FENCE) as Provider[]).map((p) => SOURCE_LABEL[p]).join(' or ')
