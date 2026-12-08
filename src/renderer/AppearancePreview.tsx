import { Button, HStack, Text } from '@orbit/design-system'
import { ArrowUp, Mic, Paperclip } from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import type { BoardColumn } from '../shared/outside'
import type { NeedsYouReason, OutsideRow, Provider } from '../shared/types'
import board from './board/Board.module.css'
import { SessionCard } from './board/SessionCard'
import { ColumnHead, ColumnIcon } from './board/status'
import { FolderPicker } from './composer/FolderPicker'
import { BOARD_COLUMNS } from './board/look'
import { ModelPicker } from './composer/ModelPicker'
import { PermissionPicker } from './composer/PermissionPicker'
import { EffortPicker } from './composer/RunSettings'
import { newSessionChoice } from './composer/send'
import composer from './composer/SessionComposer.module.css'
import { inertWhen } from './inert'
import { useAgents } from './state/useAgents'
import { Markdown } from './thread/Markdown'
import { FileChips } from './thread/SentAttachments'
import thread from './thread/ThreadView.module.css'
import { UserText } from './thread/ThreadView'
import styles from './AppearancePreview.module.css'

const SENT = 'Can you tighten the pricing summary before Thursday?'
/** Attached to the sent turn, so the icon theme shows too. */
const SENT_FILES = ['pricing.pdf', 'q4-plan.pdf']

const ANSWER = `### Pricing summary

The **tiered plan** keeps three levels, and *annual billing* now saves 15%. The numbers are in [the pricing doc](https://example.com) and \`pricing.ts\`.

- Starter keeps its seat limit
- Team adds SSO

\`\`\`ts
export const tiers = ['starter', 'team', 'enterprise'] as const
\`\`\`

> Ready to send once finance signs off.`

const TYPED = 'Draft the Thursday update from this thread'
const noop = () => {}
const ignore = async () => {}

/**
 * One session per board column, as the board would show it: active minutes ago, so a card that shows its title on a
 * band of its column's color does here. Previous work's is marked done, and a done card is never banded.
 */
const CARDS: Record<BoardColumn, { title: string; provider: Provider; minutesAgo: number; reason?: NeedsYouReason; step?: string }> = {
  previous: { title: 'Seat limit audit', provider: 'claude', minutesAgo: 50 },
  recent: { title: 'Finance review notes', provider: 'codex', minutesAgo: 12 },
  working: { title: 'Q4 plan numbers', provider: 'claude', minutesAgo: 0, step: 'Checking the tier totals' },
  needs_you: { title: 'Pricing page copy', provider: 'gemini', minutesAgo: 2, reason: 'approval' },
}

/** Each column's sample session as a board row; Previous work's is marked done, Working's turn still runs. */
const sampleRow = (column: BoardColumn, now: number): OutsideRow => {
  const { title, provider, minutesAgo, reason, step } = CARDS[column]
  const at = new Date(now - minutesAgo * 60_000).toISOString()
  return {
    id: `preview-${column}`,
    kind: 'outside',
    provider,
    title,
    sync: null,
    firstMessage: title,
    folder: '~/work/orbit',
    lastActivityAt: at,
    lastTurn: column === 'working' ? 'in_progress' : 'completed',
    recordActivityAt: at,
    processRunning: column === 'working' ? true : null,
    opensIn: provider,
    resumeCommand: null,
    needsYou: reason !== undefined,
    waitingReason: reason,
    seenAt: null,
    markedDoneAt: column === 'previous' ? at : null,
    parentId: null,
    cardKey: `preview:${column}`,
    // Its turn began a minute and change ago, so its card times it as the board does.
    step: step ? { tool: null, text: step, startedAt: new Date(now - 72_000).toISOString() } : undefined,
  }
}

/** A sample card under each board column's head, in the board's order, drawn with its own components, so its colors show. */
function BoardPreview() {
  const [now] = useState(Date.now)
  return (
    <div className={styles.columns} aria-hidden="true" {...inertWhen(true)}>
      {BOARD_COLUMNS.map(({ column, label }) => {
        const row = sampleRow(column, now)
        return (
          <div key={column} className={board.column}>
            <ColumnHead icon={<ColumnIcon column={column} spin={column === 'working'} />} label={label} count={1} />
            <ul className={board.cards}>
              <SessionCard
                row={row}
                column={column}
                reason={row.waitingReason}
                background={0}
                unseen={column === 'recent'}
                done={row.markedDoneAt !== null}
                now={now}
                onView={noop}
                onOpen={ignore}
                onSetDone={ignore}
              />
            </ul>
          </div>
        )
      })}
    </div>
  )
}

/**
 * A sample card from each board column, a thread slice and the prompt box, drawn with their own components and styles,
 * so a theme pick shows at once. A picture of the app: inert, and out of the accessibility tree, so its Send and
 * Message are never the composer's. It takes no props and restyles through the theme's CSS variables, so a pick does
 * not render it again.
 */
export const AppearancePreview = memo(function AppearancePreview() {
  return (
    <section aria-label="Preview" className={styles.preview}>
      <Text variant="body-emphasis-sm" tone="secondary" as="h3">
        Preview
      </Text>
      <BoardPreview />
      <ol className={thread.items} aria-hidden="true" {...inertWhen(true)}>
        <li className={thread.user}>
          <div className={thread.userMessage}>
            <FileChips names={SENT_FILES} className={thread.endImages} />
            <UserText text={SENT} />
          </div>
        </li>
        <li>
          <Markdown text={ANSWER} />
        </li>
        <li>
          <ComposerPreview />
        </li>
      </ol>
    </section>
  )
})

/** The prompt box as SessionComposer lays it out, its own pickers at rest on the preferred agent, text in the box. */
function ComposerPreview() {
  const { preferred } = useAgents()
  const choice = useMemo(() => newSessionChoice(preferred), [preferred])
  return (
    <div className={composer.surface}>
      <textarea aria-label="Message" rows={1} readOnly className={composer.input} value={TYPED} />
      <div className={composer.row}>
        <HStack gap="gap-xs" align="center" className={composer.pickers}>
          <Button hierarchy="ghost" size="sm" iconOnly startIcon={<Paperclip />} aria-label="Attach files" />
          <ModelPicker choice={choice} onChange={noop} />
          <EffortPicker model={choice.model} effort={choice.effort} onPick={noop} />
          <FolderPicker value="/Users/me/orbit" recent={[]} onChange={noop} onChoose={noop} />
          <PermissionPicker value="auto" onChange={noop} />
        </HStack>
        <HStack gap="gap-xs" align="center" className={composer.actions}>
          <Button hierarchy="ghost" size="sm" iconOnly startIcon={<Mic />} aria-label="Voice" className={composer.round} />
          <Button hierarchy="primary" size="sm" iconOnly startIcon={<ArrowUp />} aria-label="Send" className={composer.round} />
        </HStack>
      </div>
    </div>
  )
}
