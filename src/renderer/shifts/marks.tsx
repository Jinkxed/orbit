import type { LucideIcon } from 'lucide-react'
import type { ShiftCheckResult, ShiftItemPhase } from '../../shared/shifts'
import { RESULT_LOOK } from '../agents/AgentRow'
import boardStyles from '../board/Board.module.css'
import { STATUS_LOOK } from '../board/look'

type Look = { Icon: LucideIcon; color: string }

/**
 * Each state's mark, in the board's language: working or checking in Working's turning blue, needs you in Needs you's
 * amber, done in Done's green, a failed check or start in the system's red (as a failed agent run's), and waiting,
 * stopped or not started in slate (as a skipped run's). Always beside its words, never the meaning alone.
 */
const PHASE_LOOK: Record<ShiftItemPhase, Look> = {
  waiting: STATUS_LOOK.ready,
  working: STATUS_LOOK.working,
  checking: STATUS_LOOK.working,
  needs_you: STATUS_LOOK.needs_you,
  done: STATUS_LOOK.done,
  check_failed: RESULT_LOOK.failed,
  failed: RESULT_LOOK.failed,
  stopped: RESULT_LOOK.skipped,
  not_started: RESULT_LOOK.skipped,
}

/** A check result's mark: passed in Done's green, failed in the system's red, one that did not run in amber. */
const CHECK_LOOK: Record<ShiftCheckResult, Look> = {
  passed: STATUS_LOOK.done,
  failed: RESULT_LOOK.failed,
  unavailable: STATUS_LOOK.needs_you,
}

function Mark({ look }: { look: Look }) {
  return <look.Icon size={14} color={look.color} aria-hidden className={look.Icon === STATUS_LOOK.working.Icon ? boardStyles.spin : boardStyles.statusIcon} />
}

/** An item's state mark, decorative: its words say the state. */
export const PhaseMark = ({ phase }: { phase: ShiftItemPhase }) => <Mark look={PHASE_LOOK[phase]} />

/** A check result's mark, decorative: its words say the result. */
export const CheckMark = ({ result }: { result: ShiftCheckResult }) => <Mark look={CHECK_LOOK[result]} />
