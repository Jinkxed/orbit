import { Button, HStack, Text } from '@orbit/design-system'
import { ArrowLeft } from 'lucide-react'
import { briefOrder, changesWords, CHECK_WORDS, PHASE_WORDS, type ShiftRun, type ShiftRunItem } from '../../shared/shifts'
import { LinkActions } from '../links/LinkActions'
import { folderName } from '../board/folders'
import { CheckMark, PhaseMark } from './marks'
import styles from './Shifts.module.css'
import { briefTitle } from './words'

/**
 * A run's morning brief: "Night shift · Dec 10 · 4 of 5 done · 1 needs you", then its items, what needs the user first
 * (briefOrder). Each says what it was asked, its state, what the check found, what changed in its worktree, the first
 * lines of its session's last message (main keeps only those), and Open session once it has one.
 */
export function ShiftBrief({ run, onBack, onOpenSession }: { run: ShiftRun; onBack(): void; onOpenSession(item: ShiftRunItem): void }) {
  return (
    <article className={styles.brief} aria-label={briefTitle(run)}>
      <Button hierarchy="ghost" size="xs" startIcon={<ArrowLeft />} className={styles.back} onClick={onBack}>
        Shifts
      </Button>
      <HStack align="center" gap="gap-sm">
        <Text variant="heading-h3" as="h1">
          {briefTitle(run)}
        </Text>
        <LinkActions kind="shift" objectKey={run.id} />
      </HStack>
      <ol className={styles.briefItems} aria-label="Items">
        {briefOrder(run.items).map((item) => (
          <BriefItem key={item.id} item={item} onOpenSession={onOpenSession} />
        ))}
      </ol>
    </article>
  )
}

/** One item of the brief, its state's mark and words over what it was asked, then the facts it ended with. */
function BriefItem({ item, onOpenSession }: { item: ShiftRunItem; onOpenSession(item: ShiftRunItem): void }) {
  const facts = [folderName(item.folder), item.changes && changesWords(item.changes)].filter(Boolean).join(' · ')
  // A failed check already says so in the item's own words: the check line then says only what ran.
  const checkWords = item.check && CHECK_WORDS[item.check.result] !== PHASE_WORDS[item.phase] ? CHECK_WORDS[item.check.result] : null
  return (
    <li className={styles.briefItem} aria-label={`${PHASE_WORDS[item.phase]}: ${item.task}`}>
      <span className={styles.state}>
        <PhaseMark phase={item.phase} />
        <Text variant="body-emphasis-sm" as="span">
          {PHASE_WORDS[item.phase]}
        </Text>
        <Text variant="body-sm" tone="tertiary" as="span">
          {facts}
        </Text>
      </span>
      <Text variant="body-md" as="h2" className={styles.prose}>
        {item.task}
      </Text>
      {item.phaseDetail && (
        <Text variant="body-sm" tone="secondary" className={styles.prose}>
          {item.phaseDetail}
        </Text>
      )}
      {item.check && (
        <span className={styles.checkLine}>
          {checkWords && (
            <>
              <CheckMark result={item.check.result} />
              <Text variant="body-sm" tone="primary" as="span">
                {checkWords}
              </Text>
            </>
          )}
          <code className={styles.code}>{item.check.command}</code>
          {item.check.detail && (
            <Text variant="body-sm" tone="tertiary" as="span" className={styles.prose}>
              {item.check.detail}
            </Text>
          )}
        </span>
      )}
      {item.summary && (
        <Text variant="body-sm" tone="secondary" className={styles.prose}>
          {item.summary}
        </Text>
      )}
      {item.runId !== null && (
        <span>
          <Button hierarchy="ghost" size="xs" className={styles.openSession} onClick={() => onOpenSession(item)}>
            Open session
          </Button>
        </span>
      )}
    </li>
  )
}
