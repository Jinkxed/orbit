import { Button, HStack, Text, Textarea } from '@orbit/design-system'
import { ArrowLeft, ArrowUpRight } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useContext, useState } from 'react'
import type { ReactNode } from 'react'
import {
  ACTIVE_PHASES,
  answerProblem,
  briefOrder,
  canReview,
  canTakeOver,
  CHECK_WORDS,
  HANDED_BACK_PHASES,
  itemLabel,
  openDecisions,
  SHIFT_NOTE_CHARS,
  shiftOpen,
  waitingDecisions,
  type ShiftCheckResult,
  type ShiftDecision,
  type ShiftItemPhase,
  type ShiftItemView,
  type ShiftView,
} from '../../shared/shifts'
import type { OrbitBridge } from '../../shared/types'
import { RESULT_LOOK } from '../agents/AgentRow'
import { folderName } from '../board/folders'
import { STATUS_LOOK } from '../board/look'
import { FoldToggle } from '../board/SessionCard'
import boardStyles from '../board/Board.module.css'
import { OpenLink } from '../openExternal'
import shared from '../shared.module.css'
import { useAction } from '../state/useAction'
import styles from './Shifts.module.css'
import { countsLine, shiftTime, shiftTimeLine } from './words'

type Look = { Icon: LucideIcon; color: string }

/**
 * An item's mark, always beside its words (itemLabel), in the board's language: a decision or work to look at in Needs
 * you's amber, a worker busy in Working's blue, a passed check's result in Ready to review's dot, a failed check in the
 * system's red (as a failed agent run's), an accepted one in Done's green, and anything ended without a result in slate
 * (as a skipped run's).
 */
function itemLook(item: ShiftItemView): Look {
  if (waitingDecisions(item) > 0) return STATUS_LOOK.needs_you
  if (item.review === 'accepted') return STATUS_LOOK.done
  if (item.review === 'rework') return STATUS_LOOK.ready
  if (ACTIVE_PHASES.has(item.phase)) return STATUS_LOOK.working
  switch (item.phase) {
    case 'ready':
      return STATUS_LOOK.ready_to_review
    case 'check_failed':
      return RESULT_LOOK.failed
    case 'needs_decision':
    case 'partial':
    case 'interrupted':
      return STATUS_LOOK.needs_you
    case 'queued':
      return STATUS_LOOK.ready
    default:
      return RESULT_LOOK.skipped
  }
}

/**
 * A check result's mark: passed as Done's check in Ready to review's green (a passed result waits on review), failed in
 * the system's red, anything unverified in amber.
 */
const CHECK_LOOK: Record<ShiftCheckResult, Look> = {
  passed: { ...STATUS_LOOK.done, color: STATUS_LOOK.ready_to_review.color },
  failed: RESULT_LOOK.failed,
  unavailable: STATUS_LOOK.needs_you,
  modified: STATUS_LOOK.needs_you,
  pinned_changed: STATUS_LOOK.needs_you,
}

/** A mark beside its words, decorative: Working's arc turns, as an agent run's does (ResultMark); the rest hold still. */
function Mark({ look }: { look: Look }) {
  return <look.Icon size={14} color={look.color} aria-hidden className={look.Icon === STATUS_LOOK.working.Icon ? boardStyles.spin : boardStyles.statusIcon} />
}

/** A git object's short name, as git prints it. */
const short = (sha: string) => sha.slice(0, 8)

export interface ShiftDetailProps {
  bridge: Pick<OrbitBridge, 'shifts'>
  shift: ShiftView
  now: number
  /** Back to the list (shown at narrow widths only). */
  onBack(): void
  onOpenSession(item: ShiftItemView): void
  onOpenSource(shift: ShiftView): void
}

/**
 * One shift's return brief: its title, when it runs, where (this Mac, its folder), the thread it came from and Stop
 * shift while it can still start work; then its items, decisions first (briefOrder), each with its one next action, what
 * changed, the evidence Orbit recorded and its session; and the brief the worker received, folded.
 */
export function ShiftDetail({ bridge, shift, now, onBack, onOpenSession, onOpenSource }: ShiftDetailProps) {
  const stop = useAction()
  const [briefOpen, setBriefOpen] = useState(false)
  const folder = shift.items[0]?.sourceFolder
  const hasSource = shift.sourceKey !== null || shift.sourceRunId !== null
  const open = shiftOpen(shift, now)
  return (
    <article className={styles.shift} aria-label={shift.title}>
      <Button hierarchy="ghost" size="xs" startIcon={<ArrowLeft />} className={styles.back} onClick={onBack}>
        Shifts
      </Button>
      <header className={styles.header}>
        <div className={styles.titleRow}>
          <Text variant="heading-h3" as="h2" className={styles.title}>
            {shift.title}
          </Text>
          {hasSource && (
            <Button hierarchy="ghost" size="xs" endIcon={<ArrowUpRight />} onClick={() => onOpenSource(shift)}>
              Open source thread
            </Button>
          )}
          {shift.state !== 'past' && (
            <Button hierarchy="secondary" size="xs" disabled={stop.busy} onClick={() => void stop.run(() => bridge.shifts.stop(shift.id))}>
              Stop shift
            </Button>
          )}
        </div>
        <Text variant="body-sm" tone="secondary">
          {shiftTimeLine(shift, now)}
        </Text>
        <Text variant="body-sm" tone="tertiary">
          {['This Mac', folder && folderName(folder), countsLine(shift)].filter(Boolean).join(' · ')}
        </Text>
        {stop.error && (
          <Text variant="body-sm" tone="system-destructive" role="alert">
            {stop.error}
          </Text>
        )}
      </header>
      <ol className={styles.items} aria-label="Items">
        {briefOrder(shift.items).map((item) => (
          <ItemRow key={item.id} bridge={bridge} item={item} open={open} now={now} onOpenSession={onOpenSession} />
        ))}
      </ol>
      <div className={styles.brief}>
        <FoldToggle open={briefOpen} onToggle={() => setBriefOpen(!briefOpen)} text="The brief" />
        {briefOpen && <BriefFields shift={shift} />}
      </div>
    </article>
  )
}

/** The brief the worker received: what done looks like, the context, the decisions held, the check and the pinned paths. */
function BriefFields({ shift }: { shift: ShiftView }) {
  const { outcome, context, reserved, check, pinned } = shift.brief
  const rows: [string, ReactNode][] = [
    ['Outcome', outcome],
    ['Context', context || 'None'],
    ['Decisions held for you', reserved.length > 0 ? <Lines lines={reserved} /> : 'None'],
    ['Check', check ? <code className={styles.code}>{check}</code> : 'None: the result is partial, not verified'],
    ['Pinned paths', pinned.length > 0 ? <Lines lines={pinned} code /> : 'None'],
  ]
  return (
    <dl className={styles.briefFields}>
      {rows.map(([label, value]) => (
        <div key={label} className={styles.briefRow}>
          <Text variant="body-xs" tone="tertiary" as="dt">
            {label}
          </Text>
          <Text variant="body-sm" tone="secondary" as="dd" className={styles.briefValue}>
            {value}
          </Text>
        </div>
      ))}
    </dl>
  )
}

function Lines({ lines, code = false }: { lines: string[]; code?: boolean }) {
  return (
    <ul className={styles.lines}>
      {lines.map((line) => (
        <li key={line}>{code ? <code className={styles.code}>{line}</code> : line}</li>
      ))}
    </ul>
  )
}

type Act = 'accept' | 'rework' | 'takeOver' | 'open'

/**
 * An item's actions, its one next step first: Answer (in the decision's own form) while a decision is open, Accept for
 * a verified result, Take over for work handed back that failed or stopped short or was sent back for rework (taking
 * it over is how the rework is done), and the session for work still going. The rest follow quietly; anything else
 * keeps Take over while its worker can still be taken (canTakeOver), and its session.
 */
function actionsFor(item: ShiftItemView): { primary: Act | null; rest: Act[] } {
  const session = item.runId !== null || item.sessionKey !== null
  const take: Act[] = canTakeOver(item) ? ['takeOver'] : []
  const open: Act[] = session ? ['open'] : []
  if (waitingDecisions(item) > 0) return { primary: null, rest: [...take, ...open] }
  if (canReview(item)) {
    if (item.phase === 'ready') return { primary: 'accept', rest: ['rework', ...take, ...open] }
    return { primary: take.length > 0 ? 'takeOver' : null, rest: ['rework', 'accept', ...open] }
  }
  if (item.review === 'rework' && take.length > 0) return { primary: 'takeOver', rest: open }
  if (item.phase === 'queued' || ACTIVE_PHASES.has(item.phase)) return { primary: session ? 'open' : null, rest: take }
  return { primary: null, rest: [...take, ...open] }
}

const ACT_LABEL: Record<Act, string> = { accept: 'Accept', rework: 'Request rework', takeOver: 'Take over', open: 'Open session' }

/**
 * One item of the brief: its mark and words, what it was to do, what changed (the worker's summary), why it stopped
 * where it did, the evidence, its checkpoints, any open decision with its answer field, and its actions.
 */
function ItemRow({
  bridge,
  item,
  open,
  now,
  onOpenSession,
}: {
  bridge: Pick<OrbitBridge, 'shifts'>
  item: ShiftItemView
  open: boolean
  now: number
  onOpenSession(item: ShiftItemView): void
}) {
  const action = useAction()
  const { primary, rest } = actionsFor(item)
  const decisions = openDecisions(item)
  const label = itemLabel(item)
  const act = (which: Act) => {
    if (which === 'open') return onOpenSession(item)
    void action.run(async () => {
      if (which === 'takeOver') {
        // The engineer drives its session now: it opens once Orbit has stopped dispatching it.
        if (await bridge.shifts.takeOver(item.id)) onOpenSession(item)
        return
      }
      await bridge.shifts.review(item.id, which === 'accept' ? 'accepted' : 'rework')
    })
  }
  const button = (which: Act, hierarchy: 'primary' | 'secondary' | 'ghost') => (
    <Button key={which} hierarchy={hierarchy} size="xs" disabled={action.busy} onClick={() => act(which)}>
      {ACT_LABEL[which]}
    </Button>
  )
  return (
    <li className={styles.item} aria-label={`${label}: ${item.outcome}`}>
      <span className={styles.state}>
        <Mark look={itemLook(item)} />
        <Text variant="body-emphasis-sm" as="span">
          {label}
        </Text>
      </span>
      <Text variant="body-md" as="h3" className={styles.outcome}>
        {item.outcome}
      </Text>
      {item.summary && (
        <Text variant="body-sm" tone="secondary" className={styles.prose}>
          {item.summary}
        </Text>
      )}
      {/* An item settled from its check keeps the why on the check (Evidence): said once, there. */}
      {item.phaseDetail && item.phaseDetail !== item.verification?.detail && (
        <Text variant="body-sm" tone="tertiary" className={styles.prose}>
          {item.phaseDetail}
        </Text>
      )}
      <Evidence item={item} label={label} />
      {item.checkpoints.length > 0 && (
        <ol className={styles.checkpoints} aria-label="Checkpoints">
          {item.checkpoints.slice(-3).map((c) => (
            <li key={`${c.at}:${c.note}`}>
              <Text variant="body-xs" tone="tertiary" as="span">
                {`${shiftTime(c.at, now)} · ${c.note}`}
              </Text>
            </li>
          ))}
        </ol>
      )}
      {decisions.map((d) => (
        <DecisionForm key={d.id} decision={d} phase={item.phase} open={open} onAnswer={(answer) => bridge.shifts.answer(d.id, answer)} />
      ))}
      {(primary || rest.length > 0) && (
        <HStack gap="gap-md" align="center" className={styles.actions}>
          {primary && button(primary, 'primary')}
          {rest.map((which) => button(which, primary || decisions.length > 0 ? 'ghost' : 'secondary'))}
        </HStack>
      )}
      {action.error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {action.error}
        </Text>
      )}
    </li>
  )
}

/**
 * What Orbit recorded of the check: its result in words (never success unless it passed; left out where the item's own
 * words, `label`, already say it), the command and its exit code, the tree it ran on and the commit Orbit made of it,
 * its detail, and its log (a file link, opened by main's validated opener). An item handed back with no check run says
 * the check did not run.
 */
function Evidence({ item, label }: { item: ShiftItemView; label: string }) {
  const openLink = useContext(OpenLink)
  const v = item.verification
  if (!v) {
    return HANDED_BACK_PHASES.has(item.phase) ? (
      <span className={styles.checkLine}>
        <Mark look={CHECK_LOOK.unavailable} />
        <Text variant="body-sm" tone="primary" as="span">
          {CHECK_WORDS.unavailable}
        </Text>
      </span>
    ) : null
  }
  const words = CHECK_WORDS[v.result] === label ? null : CHECK_WORDS[v.result]
  const facts = [
    v.exitCode !== null && `Exit code ${v.exitCode}`,
    v.inputTree && `Tree ${short(v.inputTree)}`,
    v.snapshotCommit && `Snapshot ${short(v.snapshotCommit)}${item.branch ? ` on ${item.branch}` : ''}`,
  ].filter(Boolean)
  return (
    <div className={styles.evidence} aria-label="Evidence">
      {(words || v.command) && (
        <span className={styles.checkLine}>
          {words && (
            <>
              <Mark look={CHECK_LOOK[v.result]} />
              <Text variant="body-sm" tone="primary" as="span">
                {words}
              </Text>
            </>
          )}
          {v.command && <code className={styles.code}>{v.command}</code>}
        </span>
      )}
      {facts.length > 0 && (
        <Text variant="body-xs" tone="tertiary">
          {facts.join(' · ')}
        </Text>
      )}
      {v.detail && (
        <Text variant="body-sm" tone="secondary" className={styles.prose}>
          {v.detail}
        </Text>
      )}
      {v.logPath && (
        <Text variant="body-xs" tone="secondary">
          <a
            href={v.logPath}
            className={shared.link}
            title={v.logPath}
            onClick={(e) => {
              e.preventDefault()
              openLink(v.logPath!, null)
            }}
          >
            Check log
          </a>
        </Text>
      )}
    </div>
  )
}

/**
 * An open decision: the worker's question, its recommendation and what hangs on it, and the answer field, which takes an
 * answer once its item waits on it (answerProblem). While the shift's window is open the answer resumes the worker;
 * after it, the answer hands the item back and the worker does not resume. A worker still finishing the turn it asked
 * in keeps the field, and what was written in it, with why it waits in place of the button; one Orbit no longer resumes
 * says why, with no field.
 */
function DecisionForm({ decision, phase, open, onAnswer }: { decision: ShiftDecision; phase: ShiftItemPhase; open: boolean; onAnswer(answer: string): Promise<void> }) {
  const action = useAction()
  const [answer, setAnswer] = useState('')
  const problem = answerProblem(phase)
  const writable = problem === null || ACTIVE_PHASES.has(phase)
  const submit = () => void action.run(() => onAnswer(answer.trim()))
  return (
    <div className={styles.decision}>
      <Text variant="body-sm" tone="primary" as="p" className={styles.prose}>
        {decision.question}
      </Text>
      {decision.recommended && (
        <Text variant="body-sm" tone="secondary" as="p" className={styles.prose}>
          {`Recommended: ${decision.recommended}`}
        </Text>
      )}
      {decision.consequence && (
        <Text variant="body-sm" tone="tertiary" as="p" className={styles.prose}>
          {decision.consequence}
        </Text>
      )}
      {writable && (
        <Textarea
          aria-label={`Answer: ${decision.question}`}
          rows={2}
          maxLength={SHIFT_NOTE_CHARS}
          className={styles.answer}
          value={answer}
          disabled={action.busy}
          onChange={(e) => setAnswer(e.target.value)}
        />
      )}
      {problem ? (
        <Text variant="body-xs" tone="tertiary" as="p">
          {problem}
        </Text>
      ) : (
        <HStack gap="gap-lg" align="center">
          <Button hierarchy="primary" size="xs" disabled={!answer.trim() || action.busy} onClick={submit}>
            {open ? 'Answer and resume' : 'Answer'}
          </Button>
          {!open && (
            <Text variant="body-xs" tone="tertiary" as="span">
              The shift has stopped starting work, so the worker will not resume
            </Text>
          )}
        </HStack>
      )}
      {action.error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {action.error}
        </Text>
      )}
    </div>
  )
}
