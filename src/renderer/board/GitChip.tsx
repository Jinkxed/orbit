import { HoverTooltip, Text, VisuallyHidden } from '@orbit/design-system'
import { GitBranch } from 'lucide-react'
import type { CSSProperties } from 'react'
import { gitStateLabel, gitStateSentence } from '../../shared/git'
import type { GitProgress, GitState } from '../../shared/git'
import styles from './GitChip.module.css'

/**
 * Each state's word color, from the board's palette: uncommitted work is in progress (the Working color), committed
 * work waits quietly, merged work landed (success green: the board's quiet Done slate would not set it apart from
 * committed). Clean shows no word, so it has no color of its own.
 */
const GIT_COLOR: Record<Exclude<GitState, 'clean'>, string> = {
  uncommitted: 'var(--status-working)',
  committed: 'var(--fg-secondary)',
  merged: 'var(--fg-system-success)',
}

/** Where the chip sits: a card's foot line, or the thread header's roomier status line. */
type Density = 'card' | 'header'

/** Each place's icon size and type step, matching its line, and how much of a branch shows before its ellipsis. */
const DENSITY = {
  card: { icon: 12, text: 'body-xs', className: styles.card },
  header: { icon: 14, text: 'body-sm', className: styles.header },
} as const

/** The branch, or where a detached HEAD sits: the tooltip's first line, and the screen reader's first words. */
const whereText = (git: GitProgress): string => (git.branch ? `Branch ${git.branch}` : `Detached at ${git.head}`)

/** What a screen reader hears: where HEAD is and the state's words. */
const chipName = (git: GitProgress): string =>
  [whereText(git), gitStateLabel(git), git.gone ? 'worktree removed' : null].filter(Boolean).join(', ')

/**
 * Where a session's code stands in git, inline on the line after the folder: a branch mark, the branch (or a detached
 * HEAD's short sha, cut with an ellipsis so the line keeps its room) and, unless clean, the state's words in its color
 * (`feature · 2 uncommitted`). Hover adds the state as a sentence, and whether the worktree was removed. A removed
 * worktree's chip dims.
 */
export function GitChip({ git, density }: { git: GitProgress; density: Density }) {
  const label = gitStateLabel(git)
  const look = DENSITY[density]
  const style = git.state === 'clean' ? undefined : ({ '--git-color': GIT_COLOR[git.state] } as CSSProperties)
  return (
    <HoverTooltip
      inline
      focusable={false}
      className={[styles.chip, look.className, git.gone ? styles.gone : ''].filter(Boolean).join(' ')}
      style={style}
      data-git={git.state}
      content={
        <>
          <div>{whereText(git)}</div>
          <div>{gitStateSentence(git)}</div>
          {git.gone && <div>Worktree removed</div>}
        </>
      }
    >
      <span className={styles.face} aria-hidden data-git-face="">
        <GitBranch size={look.icon} />
        <Text variant={look.text} as="span" tone="inherit" className={styles.words}>
          <span className={styles.branch}>{git.branch ?? git.head}</span>
          {label && (
            <>
              <span className={styles.sep}>{' · '}</span>
              <span className={styles.state}>{label}</span>
            </>
          )}
        </Text>
      </span>
      <VisuallyHidden>{chipName(git)}</VisuallyHidden>
    </HoverTooltip>
  )
}
