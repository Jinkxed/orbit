import { HoverTooltip, VisuallyHidden } from '@orbit/design-system'
import { GitBranch } from 'lucide-react'
import orbitIcon from '../../../build/AppIcon.icon/Assets/Vortex.svg'
import { COMPANY_OF } from '../../shared/agents'
import { OPENROUTER_NAME } from '../../shared/openrouter'
import type { Worktree } from '../../shared/types'
import { type HostKey, PATHS } from './hostPaths'

export { type HostKey, PATHS }

/** Who hosts each provider's model, or bills a route's, as the mark's tooltip says it. */
export const HOST: Record<HostKey, string> = { ...COMPANY_OF, dot: COMPANY_OF.codex, openrouter: OPENROUTER_NAME }

/** Each host's hue, from the color theme's --host-* tokens (theme.css). */
export const HOST_COLOR: Record<HostKey, string> = {
  claude: 'var(--host-claude)',
  codex: 'var(--host-codex)',
  gemini: 'var(--host-gemini)',
  copilot: 'var(--host-copilot)',
  dot: 'var(--host-dot)',
  openrouter: 'var(--host-openrouter)',
}

/** The host's mark, in the current text colour. Decorative: the card names the provider in text too. */
export function HostMark({ provider, size = 13 }: { provider: HostKey; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden focusable={false}>
      <path d={PATHS[provider]} />
    </svg>
  )
}

export function OrbitManagedMark({ size = 13, alt = '' }: { size?: number; alt?: string }) {
  return <img src={orbitIcon} alt={alt} width={size} height={size} />
}

/** The host's mark with its name for screen readers, where the mark stands alone for the host (a run's route, else its provider). */
export function HostBadge({ provider, size }: { provider: HostKey; size?: number }) {
  return (
    <>
      <HostMark provider={provider} size={size} />
      <VisuallyHidden>{HOST[provider]}</VisuallyHidden>
    </>
  )
}

/** A branch mark for a session working in a git worktree (started there or moved in); its tooltip names the worktree and its folder. */
export function WorktreeBadge({ worktree, size = 13 }: { worktree: Worktree; size?: number }) {
  return (
    <HoverTooltip
      focusable={false}
      data-worktree={worktree.name}
      content={
        <>
          <div>{`Worktree ${worktree.name}`}</div>
          <div>{worktree.path}</div>
        </>
      }
    >
      <GitBranch size={size} aria-hidden />
      <VisuallyHidden>{`In worktree ${worktree.name}`}</VisuallyHidden>
    </HoverTooltip>
  )
}
