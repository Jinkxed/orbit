import { useState } from 'react'
import { NIGHT_GROUP_ID, type ShiftSettings, type ShiftsState } from '../../shared/shifts'
import type { AgentChoice, OrbitBridge } from '../../shared/types'
import { ComposerShell } from '../composer/ComposerShell'
import { FolderPicker } from '../composer/FolderPicker'
import { NO_FOLDERS, useRecentFolders } from '../composer/FolderSet'
import { ModelPicker } from '../composer/ModelPicker'
import { EffortPicker, RunMenu } from '../composer/RunSettings'
import { readHomeFolder } from '../composer/StartComposer'
import { useAction } from '../state/useAction'
import { useSettingsChoice } from '../state/useSettingsChoice'
import { NO_SHIFT_FOLDER, shiftable, shiftModelOf } from './ShiftLinks'
import { NO_MODEL, shiftFolderOf, useShiftChoice } from './useShifts'

/** Where the add box's work goes when it is Queued (in no group); every other value is a group's id. */
const QUEUED = ''

/**
 * The Shifts page's add box: the prompt box's own shell, which takes words only (no files, `/` commands or extra
 * folders), with the item editor's pickers. Its model is the shift model until one is picked here (work added on it
 * keeps no model of its own, so it follows Settings > Shifts), its folder Home's remembered one while it is a recent
 * folder, else the newest recent one, until another is picked here (held here: Home's stays as it was), and beside them
 * where the work goes: Night shift, a group of the user's, or Queued. Enter adds the item, and the words leave the box.
 */
export function AddBox({ bridge, groups, settings }: { bridge: Pick<OrbitBridge, 'shifts' | 'sessions' | 'settings'>; groups: ShiftsState['groups']; settings: ShiftSettings }) {
  const action = useAction()
  const shiftChoice = useShiftChoice(NO_MODEL, settings)
  const [picked, setPicked] = useState<AgentChoice | null>(null)
  const choice = picked ?? shiftChoice
  const recent = useRecentFolders(bridge.sessions.folders)
  const list = recent.list ?? NO_FOLDERS
  const home = useSettingsChoice(bridge.settings, null, readHomeFolder).value
  const [pickedFolder, setPickedFolder] = useState<string | null>(null)
  const folder = pickedFolder ?? shiftFolderOf(home, list)
  const pickFolder = (next: string) => {
    setPickedFolder(next)
    recent.set((known) => (known?.includes(next) ? known : [next, ...(known ?? [])]))
  }
  const [destination, setDestination] = useState(NIGHT_GROUP_ID)
  // A group that went (started, dissolved) is no longer offered: work goes to Night shift again.
  const gone = destination !== QUEUED && !groups.some((g) => g.id === destination)
  const value = gone ? NIGHT_GROUP_ID : destination
  const destinations = [...groups.map((g) => ({ value: g.id, label: g.name })), { value: QUEUED, label: 'Queued' }]
  const add = (task: string) =>
    bridge.shifts.add({
      task,
      folder: folder!,
      ...shiftModelOf(picked),
      check: '',
      sourceRunId: null,
      groupId: value === QUEUED ? null : value,
    })
  const busy = action.busy
  return (
    <div role="group" aria-label="Add work">
      <ComposerShell
        action={action}
        placeholder="Describe something to have done"
        attach={false}
        canSend={folder !== null}
        blocked={!shiftable(choice.provider) ? 'Choose Claude, Codex or Gemini for shift work.' : recent.list !== null && folder === null ? NO_SHIFT_FOLDER : null}
        // No `/` commands (the words are a task, not a message), but `@` still names a file in the folder.
        commands={{ target: null, files: folder ? { provider: choice.provider, folder } : null, orbit: [] }}
        onSend={add}
        pickers={
          <>
            <ModelPicker choice={choice} onChange={setPicked} disabled={busy} offerFast={false} offerCopilot={false} />
            <EffortPicker compact model={choice.model} provider={choice.provider} effort={choice.effort} disabled={busy} onPick={(effort) => setPicked({ ...choice, effort })} />
            <FolderPicker
              value={folder}
              recent={list}
              scratch={false}
              disabled={busy}
              onChange={pickFolder}
              onChoose={() =>
                void action.run(async () => {
                  const chosen = await bridge.sessions.chooseFolder()
                  if (chosen) pickFolder(chosen)
                })
              }
            />
            <RunMenu
              name="Add to"
              shown={destinations.find((d) => d.value === value)?.label ?? ''}
              items={destinations.map((d) => ({ label: d.label, selected: d.value === value, onSelect: () => setDestination(d.value) }))}
              disabled={busy}
            />
          </>
        }
      />
    </div>
  )
}
