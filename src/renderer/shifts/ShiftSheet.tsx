import { Button, Field, HStack, Input, InputControlItem, Text, Textarea, ToggleGroup, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { errorMessage } from '../../shared/errors'
import { choiceForModel, listedModels, modelLabel, startingChoice } from '../../shared/models'
import { nextWorkdayStart } from '../../shared/schedule'
import { fieldLines, shiftDraftProblem, SHIFT_NOTE_CHARS, BRIEF_TEXT_CHARS, type ShiftDraft, type ShiftPreset, type ShiftReadiness, type ShiftView } from '../../shared/shifts'
import { plural } from '../../shared/text'
import type { OrbitBridge } from '../../shared/types'
import boardStyles from '../board/Board.module.css'
import { STATUS_LOOK } from '../board/look'
import { FolderPicker } from '../composer/FolderPicker'
import { EffortPicker, RunMenu } from '../composer/RunSettings'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { readSchedule, SYSTEM_TZ } from '../ScheduleSettings'
import settingsStyles from '../Settings.module.css'
import { useAction } from '../state/useAction'
import { useAgents } from '../state/useAgents'
import { useModels } from '../state/useModels'
import { useNow } from '../state/useNow'
import styles from './ShiftSheet.module.css'
import shiftStyles from './Shifts.module.css'

/** The thread a shift is handed off from, as the sheet starts from it. */
export interface ShiftSource {
  /** Its run, when Orbit has one for it: the shift links to it. */
  runId: string | null
  /** Its folder, absolute; null when unknown. */
  folder: string | null
  title: string
  /** What to start the outcome from: the composer's unsent text, else the thread's latest message from Chad. */
  outcome: string
}

export interface ShiftSheetProps {
  bridge: Pick<OrbitBridge, 'shifts' | 'settings' | 'sessions'>
  /** The thread it is handed off from; null for a new shift with none behind it. */
  source: ShiftSource | null
  /** The shift was confirmed. */
  onConfirmed(shift: ShiftView): void
  /** Cancel, Escape or the overlay: nothing is changed, the thread's composer included. */
  onClose(): void
}

const pad = (n: number) => String(n).padStart(2, '0')
/** A time as a date and time field holds it, in local time ("2026-12-11T09:00"). */
const localDateTime = (ms: number): string => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
/** A date and time field's value as epoch ms (read as local time); NaN when empty. */
const fromLocalDateTime = (value: string): number => (value ? new Date(value).getTime() : Number.NaN)
/** A time field's value ("17:30") as today at that time; NaN when empty. */
const todayAt = (value: string, now: number): number => {
  if (!value) return Number.NaN
  const d = new Date(now)
  d.setHours(Number(value.slice(0, 2)), Number(value.slice(3, 5)), 0, 0)
  return d.getTime()
}
/** While I'm away's first finish time: two hours on, at the next half hour, while that is still today; else none. */
const awayDefault = (now: number): string => {
  const d = new Date(now + 2 * 3_600_000)
  d.setMinutes(d.getMinutes() <= 30 ? 30 : 60, 0, 0)
  return d.toDateString() === new Date(now).toDateString() ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : ''
}

const PRESETS = [
  { value: 'night', label: 'Night Shift' },
  { value: 'away', label: "While I'm away" },
]

/** How many uncommitted files the sheet names before it counts the rest. */
const SHOWN_FILES = 6

/**
 * The handoff sheet: what a shift is to do (title, outcome, context, the decisions held for Chad, the check, the pinned
 * paths), when it stops starting work (Night Shift: the next scheduled workday start, editable; While I'm away: a time
 * today), and where it runs (this Mac, a Codex model, the folder, which must be ready for an isolated workspace), with
 * what happens at the end and whether the Mac stays awake. Start shift stays off until the draft is valid and the folder
 * ready; a refused confirm says why and keeps everything typed. Opening it from a thread copies the composer's text and
 * changes nothing there; Cancel leaves it as it was.
 */
export function ShiftSheet({ bridge, source, onConfirmed, onClose }: ShiftSheetProps) {
  const action = useAction()
  const now = useNow(30_000)
  const { saved } = useAgents()
  const { shown } = useModels()
  const [title, setTitle] = useState(source?.title ?? '')
  const [outcome, setOutcome] = useState(source?.outcome ?? '')
  const [context, setContext] = useState('')
  const [reserved, setReserved] = useState('')
  const [check, setCheck] = useState('')
  const [pinned, setPinned] = useState('')
  const [preset, setPreset] = useState<ShiftPreset>('night')
  // Night Shift's cutoff waits on the schedule read below; Chad's own edit is never replaced by it.
  const [nightCutoff, setNightCutoff] = useState('')
  const [noWorkdays, setNoWorkdays] = useState(false)
  const nightEdited = useRef(false)
  const [awayCutoff, setAwayCutoff] = useState(() => awayDefault(Date.now()))
  const [keepAwake, setKeepAwake] = useState(true)
  const [choice, setChoice] = useState(() => {
    const start = startingChoice('codex', saved)
    return { model: start.model, effort: start.effort }
  })
  const [folder, setFolder] = useState<string | null>(source?.folder ?? null)
  const [recent, setRecent] = useState<string[]>([])
  // Null while the folder's readiness is being read.
  const [readiness, setReadiness] = useState<ShiftReadiness | null>(null)

  // Once on open: the schedule, for Night Shift's cutoff, and the recent folders.
  useEffect(() => {
    let live = true
    readSchedule(bridge.settings).then(
      (schedule) => {
        if (!live || nightEdited.current) return
        const next = nextWorkdayStart(schedule, Date.now())
        setNoWorkdays(next === null)
        setNightCutoff(next === null ? '' : localDateTime(next))
      },
      () => live && !nightEdited.current && setNoWorkdays(true),
    )
    bridge.sessions.folders().then(
      (folders) => live && setRecent(folders),
      () => {},
    )
    return () => {
      live = false
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // The folder's readiness, read again for each folder picked; only the latest read lands. A read that fails is the
  // folder's reason not to start.
  const readSeq = useRef(0)
  useEffect(() => {
    const seq = ++readSeq.current
    setReadiness(null)
    if (!folder) return
    bridge.shifts.readiness(folder).then(
      (r) => seq === readSeq.current && setReadiness(r),
      (err: unknown) => seq === readSeq.current && setReadiness({ reason: errorMessage(err), uncommitted: [] }),
    )
  }, [folder]) // eslint-disable-line react-hooks/exhaustive-deps

  const stopStartingAt = preset === 'night' ? fromLocalDateTime(nightCutoff) : todayAt(awayCutoff, now)
  const draft: ShiftDraft = {
    title: title.trim(),
    preset,
    timezone: SYSTEM_TZ,
    startsAt: now,
    stopStartingAt,
    keepAwake,
    sourceRunId: source?.runId ?? null,
    folder: folder ?? '',
    model: choice.model,
    effort: choice.effort,
    brief: { outcome: outcome.trim(), context: context.trim(), reserved: fieldLines(reserved), check: check.trim(), pinned: fieldLines(pinned) },
  }
  const problem = shiftDraftProblem(draft, now)
  const ready = readiness !== null && readiness.reason === null
  const start = () =>
    void action.run(async () => {
      // Starts now: the time is taken as Start shift is pressed.
      const shift = await bridge.shifts.confirm({ ...draft, startsAt: Date.now() })
      onConfirmed(shift)
    })

  const models = listedModels('codex', shown, choice.model)
  // As the composer picks one (choiceForModel): the effort carries over where the model takes it.
  const pickModel = (model: string) =>
    setChoice(({ effort }) => {
      const next = choiceForModel(model, false, { effort }, 'codex')
      return { model: next.model, effort: next.effort }
    })

  return (
    <Dialog.Root open onOpenChange={(open) => !open && !action.busy && onClose()}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${styles.content}`} aria-describedby={undefined}>
          <VStack gap="padding-2xl">
            <Dialog.Title asChild>
              <Text variant="heading-h3" as="h2" className={styles.title}>
                {source ? 'Run as a shift' : 'New shift'}
              </Text>
            </Dialog.Title>
            <VStack gap="padding-xl">
              <Field label="Title">
                <Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
              </Field>
              <Field label="Outcome">
                <Textarea rows={2} className={styles.rows} value={outcome} maxLength={BRIEF_TEXT_CHARS} placeholder="What done looks like" onChange={(e) => setOutcome(e.target.value)} />
              </Field>
              <Field label="Context">
                <Textarea
                  rows={2}
                  className={styles.rows}
                  value={context}
                  maxLength={BRIEF_TEXT_CHARS}
                  placeholder="Decisions already made, constraints, where to look"
                  onChange={(e) => setContext(e.target.value)}
                />
              </Field>
              <Field label="Decisions to hold">
                <Textarea rows={1} className={styles.rows} value={reserved} placeholder="One per line: the worker asks rather than choosing" onChange={(e) => setReserved(e.target.value)} />
              </Field>
              <Field label="Check command">
                <Input value={check} maxLength={SHIFT_NOTE_CHARS} className={styles.mono} placeholder="pnpm test" onChange={(e) => setCheck(e.target.value)} />
              </Field>
              <Field label="Pinned paths">
                <Textarea rows={1} value={pinned} className={`${styles.rows} ${styles.mono}`} placeholder="One per line, relative to the folder" onChange={(e) => setPinned(e.target.value)} />
              </Field>
            </VStack>
            <div className={styles.when}>
              <ToggleGroup aria-label="When" items={PRESETS} value={preset} onValueChange={(next) => setPreset(next as ShiftPreset)} />
              <div className={styles.cutoff}>
                <Text variant="body-sm" tone="secondary" as="span">
                  Stop starting work at
                </Text>
                {/* Either field is the same width, so switching presets never moves what follows. */}
                {preset === 'night' ? (
                  <Input
                    type="datetime-local"
                    aria-label="Stop starting work at"
                    className={styles.time}
                    value={nightCutoff}
                    onChange={(e) => {
                      nightEdited.current = true
                      setNightCutoff(e.target.value)
                    }}
                  />
                ) : (
                  <Input type="time" aria-label="Stop starting work at, today" className={styles.time} value={awayCutoff} onChange={(e) => setAwayCutoff(e.target.value)} />
                )}
              </div>
              {preset === 'night' && noWorkdays && !nightCutoff && (
                <Text variant="body-xs" tone="tertiary">
                  Your schedule has no workdays, so pick when it stops starting work
                </Text>
              )}
            </div>
            <div className={settingsStyles.group}>
              <Row label="Host">This Mac</Row>
              <Row label="Model">
                <HStack gap="gap-xs" align="center">
                  {models.length > 1 ? (
                    <RunMenu
                      name="Model"
                      shown={modelLabel(choice.model, 'codex')}
                      items={models.map((m) => ({ label: m.label, selected: m.id === choice.model, onSelect: () => pickModel(m.id) }))}
                    />
                  ) : (
                    <Text variant="body-sm" as="span">
                      {modelLabel(choice.model, 'codex')}
                    </Text>
                  )}
                  <EffortPicker model={choice.model} provider="codex" effort={choice.effort} onPick={(effort) => setChoice((c) => ({ ...c, effort }))} />
                </HStack>
              </Row>
              <Row label="Folder">
                <FolderPicker
                  value={folder}
                  recent={folder && !recent.includes(folder) ? [folder, ...recent] : recent}
                  scratch={false}
                  onChange={setFolder}
                  onChoose={() =>
                    void bridge.sessions.chooseFolder().then(
                      (picked) => picked && setFolder(picked),
                      () => {},
                    )
                  }
                />
              </Row>
              {folder && <Readiness readiness={readiness} />}
              <Row label="When it ends">Leave for review: committed locally after the check, never pushed</Row>
              <div className={settingsStyles.row}>
                <InputControlItem
                  variant="checkbox"
                  className={styles.check}
                  label={
                    <Text as="span" variant="body-sm" tone="inherit">
                      Keep this Mac awake
                    </Text>
                  }
                  state={keepAwake ? 'selected' : 'enabled'}
                  onToggle={() => setKeepAwake(!keepAwake)}
                />
              </div>
              <Text variant="body-xs" tone="tertiary">
                Orbit must be running and the Mac awake to start or advance work. Closing the lid can suspend it.
              </Text>
            </div>
            {action.error && (
              <Text variant="body-sm" tone="system-destructive" role="alert">
                {action.error}
              </Text>
            )}
            <HStack gap="gap-lg" align="center" justify="end">
              {problem && (
                <Text variant="body-sm" tone="tertiary" as="span" className={styles.problem}>
                  {problem}
                </Text>
              )}
              <Dialog.Close asChild>
                <Button hierarchy="secondary" size="sm" disabled={action.busy}>
                  Cancel
                </Button>
              </Dialog.Close>
              <Button hierarchy="primary" size="sm" disabled={problem !== null || !ready || action.busy} onClick={start}>
                Start shift
              </Button>
            </HStack>
          </VStack>
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}

/** A summary line, as a Settings row: its name at the left, its value or control at the right, a hairline between lines. */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={settingsStyles.row}>
      <Text variant="body-sm" tone="secondary" as="span" className={styles.label}>
        {label}
      </Text>
      <Text variant="body-sm" tone="primary" as="div" className={styles.value}>
        {children}
      </Text>
    </div>
  )
}

/**
 * Whether the folder can hold the shift's isolated workspace (Ready in Done's green), or Needs setup in Needs you's amber
 * with the step to take; and the uncommitted files, which stay out of it (the workspace starts from the last commit).
 */
function Readiness({ readiness }: { readiness: ShiftReadiness | null }) {
  if (readiness === null) {
    return (
      <Text variant="body-xs" tone="tertiary" className={styles.readiness}>
        Checking the folder
      </Text>
    )
  }
  const { reason, uncommitted: files } = readiness
  const look = reason === null ? STATUS_LOOK.done : STATUS_LOOK.needs_you
  return (
    <div className={styles.readiness}>
      <span className={styles.readyLine}>
        <look.Icon size={14} color={look.color} aria-hidden className={boardStyles.statusIcon} />
        <Text variant="body-sm" tone="primary" as="span">
          {reason === null ? 'Ready' : `Needs setup: ${reason}`}
        </Text>
      </span>
      {reason === null && files.length > 0 && (
        <>
          <Text variant="body-xs" tone="tertiary">
            {`${plural(files.length, 'uncommitted file stays', 'uncommitted files stay')} out of the workspace, which starts from the last commit`}
          </Text>
          <ul className={styles.files} aria-label="Uncommitted files">
            {files.slice(0, SHOWN_FILES).map((f) => (
              <li key={f}>
                <code className={shiftStyles.code}>{f}</code>
              </li>
            ))}
            {files.length > SHOWN_FILES && (
              <li>
                <Text variant="body-xs" tone="tertiary" as="span">
                  {`and ${files.length - SHOWN_FILES} more`}
                </Text>
              </li>
            )}
          </ul>
        </>
      )}
    </div>
  )
}
