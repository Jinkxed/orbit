import { Text } from '@orbit/design-system'
import { useState } from 'react'
import type { Attachment } from '../../shared/attachments'
import { useAction } from '../state/useAction'
import { ComposerShell, type ShellProps, type ShellShift } from './ComposerShell'
import { NO_FOLDERS, useExtraFolders } from './FolderSet'
import { TASKS_STORE } from './promptHistory'
import type { ComposerMode } from './SessionComposer'
import styles from './SessionComposer.module.css'

type TellComposerMode = Extract<ComposerMode, { kind: 'tell' }>

/** No `/` or `@` menu: the Tasks session opens no files and runs no commands, so neither would mean anything to it. */
const NO_COMMANDS = { target: null, orbit: [] }

/** Why Add to a shift is refused when no folder has been worked in yet: the Shifts page's box can choose one. */
export const NO_TELL_FOLDER = 'No folder to run it in yet: add it on the Shifts page, where you can choose one'

/**
 * Tasks' composer, which talks to the Tasks session. That session has no tools, so the box offers only what it can use:
 * text, voice dictation and attached files, as every box takes them (a file its agent does not read inline reaches it
 * as its saved path); no model or permission picker, and no `/`, `!` or `@` (a `!` message goes as typed). No week's ratio either (the dock beside it shows one), and Up recalls only what was told to Tasks. The
 * session's one-line reply (or "Sent." when it has none) shows above the box until the next message, which clears it
 * at once; while a message is out the line says Tasks is reading it. A failed message stays in the box with its error.
 * Its folder chips are the Tasks default extra folders, saved as they change: the sessions a Tasks send starts get
 * them, never the Tasks session. Add folder is off while the saved ones are being read.
 */
export function TellComposer({ mode, ...shell }: ShellProps & { mode: TellComposerMode }) {
  const action = useAction()
  const [reply, setReply] = useState<string | null>(null)
  // A message out, apart from the action's busy, which a folder save shares.
  const [reading, setReading] = useState(false)
  const folders = useExtraFolders(action, {
    extras: mode.extraFolders ?? NO_FOLDERS,
    main: null,
    recent: mode.folders,
    save: mode.onSetExtraFolders,
    chooseFolder: mode.chooseFolder,
    disabled: mode.extraFolders === null,
  })
  const tell = async (text: string, images: Attachment[]) => {
    setReply(null)
    setReading(true)
    try {
      const answer = await mode.onTell(text, images)
      setReply(answer.reply ?? 'Sent.')
    } finally {
      setReading(false)
    }
  }
  // Add to a shift: the words to Night shift on the shift model, in the folder the Shifts page's box starts in, read
  // when pressed (this box has no folder of its own; the item's editor on Shifts can change it).
  const shift = mode.shift
  const shellShift: ShellShift | undefined = shift && {
    ...shift,
    item: async (text) => {
      const folder = await shift.folder()
      if (!folder) throw new Error(NO_TELL_FOLDER)
      return { task: text, folder, model: null, effort: null, sourceRunId: null }
    },
  }
  return (
    <ComposerShell
      {...shell}
      action={action}
      commands={NO_COMMANDS}
      sentStore={TASKS_STORE}
      ratio={false}
      onSend={tell}
      lead={
        reading ? (
          <Text variant="body-sm" tone="tertiary" className={styles.line}>
            Tasks is reading it
          </Text>
        ) : (
          reply && (
            <Text variant="body-sm" tone="secondary" role="status" className={styles.line}>
              {reply}
            </Text>
          )
        )
      }
      label="Tell Tasks"
      folders={folders.menu}
      shift={shellShift}
      pickers={folders.chips}
    />
  )
}
