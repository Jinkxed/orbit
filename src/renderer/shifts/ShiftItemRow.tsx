import { Button, HoverTooltip, Input, Text } from '@orbit/design-system'
import { ListChecks } from 'lucide-react'
import { useRef, useState } from 'react'
import type { HTMLAttributes } from 'react'
import { agentLabel, modelKey, modelLabel } from '../../shared/models'
import { PHASE_WORDS, SHIFT_CHECK_CHARS, SHIFT_TASK_CHARS, type ShiftItem, type ShiftItemPatch, type ShiftRunItem, type ShiftSettings } from '../../shared/shifts'
import type { AgentChoice } from '../../shared/types'
import { folderName } from '../board/folders'
import boardStyles from '../board/Board.module.css'
import { FolderPicker } from '../composer/FolderPicker'
import { useRecentFolders } from '../composer/FolderSet'
import { ModelPicker } from '../composer/ModelPicker'
import { EffortPicker } from '../composer/RunSettings'
import taskStyles from '../foryou/ForYou.module.css'
import { useAction } from '../state/useAction'
import type { DropSpot } from '../state/useDragDrop'
import { PhaseMark } from './marks'
import styles from './Shifts.module.css'
import { storedOf, useShiftChoice } from './useShifts'

/** Where an item's folder can be picked from: the recent working folders, and the native folder dialog. */
export interface FolderSource {
  recent(): Promise<string[]>
  choose(): Promise<string | null>
}

/**
 * A waiting item on one line, as a task row reads: what to do (click to open it in place), then its folder's name and
 * small marks for a model of its own and a check. Open, it edits there: what to do (Enter saves), its folder, its model
 * and effort (the shift model until one is picked), its check (one command line, saved on Enter or leaving the field),
 * and Remove. It drags into a group, or out to Queued, while it is closed (useShiftDrag).
 */
export function ShiftItemRow({
  item,
  shiftModel,
  folders,
  drag,
  drop,
  onUpdate,
  onRemove,
}: {
  item: ShiftItem
  /** Settings > Shifts' model: what an item with no model of its own runs on (none: the default model). */
  shiftModel: Pick<ShiftSettings, 'model' | 'effort'>
  folders: FolderSource
  drag?: HTMLAttributes<HTMLElement>
  drop?: DropSpot
  onUpdate(id: string, patch: ShiftItemPatch): Promise<unknown>
  onRemove(id: string): Promise<unknown>
}) {
  const [open, setOpen] = useState(false)
  const action = useAction()
  return (
    <li
      {...drop?.props}
      {...(open ? undefined : drag)}
      draggable={drag !== undefined && !open}
      className={drop?.active ? `${taskStyles.row} ${boardStyles.dropSpace}` : taskStyles.row}
      aria-label={item.task}
      data-open={open || undefined}
    >
      {open ? (
        <ItemEditor item={item} shiftModel={shiftModel} folders={folders} action={action} onUpdate={onUpdate} onRemove={onRemove} onClose={() => setOpen(false)} />
      ) : (
        <div className={taskStyles.line}>
          <button type="button" className={taskStyles.text} aria-label={`Edit ${item.task}`} title={item.task} onClick={() => setOpen(true)}>
            <Text variant="body-md" as="span" className={taskStyles.textLine}>
              {item.task}
            </Text>
          </button>
          <ItemMarks item={item} />
        </div>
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
 * An item's facts at its line's right: a model of its own (one no longer offered says so, since the item would fail
 * to start on it), its check (the command on hover), and its folder's name.
 */
function ItemMarks({ item }: { item: Pick<ShiftItem, 'folder' | 'check' | 'model' | 'effort'> }) {
  const own = storedOf(item)
  return (
    <span className={taskStyles.meta}>
      {own ? (
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.fact}>
          {agentLabel(own.model, false, null, own.provider)}
        </Text>
      ) : (
        item.model !== null && (
          <Text variant="body-sm" tone="system-destructive" as="span" className={styles.fact}>
            {modelLabel(item.model)} is no longer offered
          </Text>
        )
      )}
      {item.check && (
        <HoverTooltip content={item.check} focusable={false}>
          <span className={styles.checkMark} aria-label={`Check: ${item.check}`} role="img">
            <ListChecks size={14} aria-hidden />
          </span>
        </HoverTooltip>
      )}
      <Text variant="body-sm" tone="tertiary" as="span" className={styles.fact} title={item.folder}>
        {folderName(item.folder)}
      </Text>
    </span>
  )
}

/**
 * An item open for editing, in its row: what to do on the first line (Enter saves and closes, Escape closes), then its
 * folder, model and effort, its check, Remove and Done. Each control saves on its own as it changes.
 */
function ItemEditor({
  item,
  shiftModel,
  folders,
  action,
  onUpdate,
  onRemove,
  onClose,
}: {
  item: ShiftItem
  shiftModel: Pick<ShiftSettings, 'model' | 'effort'>
  folders: FolderSource
  action: ReturnType<typeof useAction>
  onUpdate(id: string, patch: ShiftItemPatch): Promise<unknown>
  onRemove(id: string): Promise<unknown>
  onClose(): void
}) {
  const [task, setTask] = useState(item.task)
  const [check, setCheck] = useState(item.check)
  // What each field last saved, so Enter then the blur that follows it (or a blur repeated) saves once.
  const savedTask = useRef(item.task)
  const savedCheck = useRef(item.check)
  const recent = useRecentFolders(folders.recent)
  const choice = useShiftChoice(item, shiftModel)
  const save = (patch: ShiftItemPatch) => action.run(() => onUpdate(item.id, patch))
  const saveTask = async (close: boolean) => {
    const text = task.trim()
    if (text && text !== savedTask.current) {
      const before = savedTask.current
      savedTask.current = text
      if (!(await save({ task: text }))) {
        savedTask.current = before
        return
      }
    }
    if (close) onClose()
  }
  const saveCheck = () => {
    const command = check.trim()
    if (command === savedCheck.current) return
    const before = savedCheck.current
    savedCheck.current = command
    void save({ check: command }).then((ok) => {
      if (!ok) savedCheck.current = before
    })
  }
  const pickModel = (next: AgentChoice) => void save({ model: modelKey(next.model, next.provider), effort: next.effort })
  return (
    <div className={styles.editor}>
      <Input
        size="sm"
        aria-label="What to do"
        value={task}
        maxLength={SHIFT_TASK_CHARS}
        autoFocus
        onChange={(e) => setTask(e.target.value)}
        onBlur={() => void saveTask(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void saveTask(true)
          if (e.key === 'Escape') {
            e.stopPropagation()
            onClose()
          }
        }}
      />
      <div className={styles.editRow}>
        <FolderPicker
          value={item.folder}
          recent={recent.list ?? []}
          scratch={false}
          disabled={action.busy}
          onChange={(folder) => folder !== item.folder && void save({ folder })}
          onChoose={() =>
            void action.run(async () => {
              const picked = await folders.choose()
              if (picked && picked !== item.folder) await onUpdate(item.id, { folder: picked })
            })
          }
        />
        <ModelPicker choice={choice} onChange={pickModel} disabled={action.busy} offerFast={false} />
        <EffortPicker model={choice.model} provider={choice.provider} effort={choice.effort} disabled={action.busy} onPick={(effort) => pickModel({ ...choice, effort })} />
        {/* Also for a model of its own no longer offered, which shows as no pick: the way back to the shift model. */}
        {item.model !== null && (
          <Button hierarchy="ghost" size="xs" disabled={action.busy} onClick={() => void save({ model: null, effort: null })}>
            Use the shift model
          </Button>
        )}
        <Input
          size="sm"
          aria-label="Check"
          placeholder="Check, such as pnpm test"
          className={styles.checkField}
          value={check}
          maxLength={SHIFT_CHECK_CHARS}
          onChange={(e) => setCheck(e.target.value)}
          onBlur={saveCheck}
          onKeyDown={(e) => {
            if (e.key === 'Enter') saveCheck()
            if (e.key === 'Escape') {
              e.stopPropagation()
              onClose()
            }
          }}
        />
        <span className={styles.editEnd}>
          <Button hierarchy="ghost" size="xs" disabled={action.busy} onClick={() => void action.run(() => onRemove(item.id))}>
            Remove
          </Button>
          <Button hierarchy="secondary" size="xs" onClick={onClose}>
            Done
          </Button>
        </span>
      </div>
    </div>
  )
}

/**
 * An item of a running run on one line: its state's mark, what it was asked, its state in words and its folder's name,
 * and Open session once its session has started. A waiting item that says why it waits (macOS has not let Orbit into
 * its folder) shows that instead of its state, since it can wait there all run long. It does not drag: a run's items
 * stay in it.
 */
export function RunItemRow({ item, onOpenSession }: { item: ShiftRunItem; onOpenSession?(item: ShiftRunItem): void }) {
  const why = item.phase === 'waiting' ? item.phaseDetail : null
  return (
    <li className={taskStyles.row} aria-label={`${PHASE_WORDS[item.phase]}: ${item.task}`}>
      <div className={taskStyles.line}>
        <PhaseMark phase={item.phase} />
        <Text variant="body-md" as="span" className={`${taskStyles.textLine} ${styles.runTask}`} title={item.task}>
          {item.task}
        </Text>
        <span className={taskStyles.meta}>
          <Text variant="body-sm" tone="secondary" as="span" className={styles.fact} title={why ?? undefined}>
            {why ?? PHASE_WORDS[item.phase]}
          </Text>
          <Text variant="body-sm" tone="tertiary" as="span" className={styles.fact} title={item.folder}>
            {folderName(item.folder)}
          </Text>
          {item.runId !== null && onOpenSession && (
            <Button hierarchy="ghost" size="xs" onClick={() => onOpenSession(item)}>
              Open session
            </Button>
          )}
        </span>
      </div>
    </li>
  )
}
