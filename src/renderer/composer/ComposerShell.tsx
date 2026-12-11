import { Button, HStack, HoverTooltip, Text } from '@orbit/design-system'
import { ArrowUp, Mic, MicOff, MoonStar, PhoneOff, Square, VolumeX } from 'lucide-react'
import { useContext, useEffect, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { STOPPING } from '../../shared/runs'
import type { CommandTarget } from '../../shared/commands'
import type { Attachment } from '../../shared/attachments'
import { EMPTY_COMMAND, shellCommand } from '../../shared/shell'
import type { SessionRef } from '../../shared/thread'
import type { useAction } from '../state/useAction'
import { SettingsError } from '../HousekeepingPicker'
import { ShiftAdded, useAddToShift, type ShiftAdd } from '../shifts/ShiftLinks'
import { RatioChip } from '../usage/RatioChip'
import type { VoiceAnswer } from '../voice/useTurnVoice'
import type { ComposerVoice } from '../voice/useComposerVoice'
import { useVoiceFor } from '../voice/VoiceProvider'
import { AttachmentProblem, AttachmentStrip } from './Attachments'
import { labelled } from './labelled'
import type { FolderMenu } from './FolderSet'
import { PlusMenu } from './PlusMenu'
import { updateDraft, useDraft, useDraftHolder, useDraftValue } from './drafts'
import { composing } from './keys'
import { recordSent, sentPrompts, usePromptHistory } from './promptHistory'
import type { SessionComposerProps, ShiftTarget } from './SessionComposer'
import styles from './SessionComposer.module.css'
import { SlashMenu } from './SlashMenu'
import { useAttachments } from './useAttachments'
import { CommandList, FileList, useSlashMenu, type OrbitCommand } from './useSlashMenu'

/** What a `!` message does, under the box while one is typed. */
const SHELL_NOTE = "Runs as a shell command in this session's folder; your next message carries its output"

/** What a send resolves to when it was held back without going (the folder check): the box keeps the message. */
export const HELD = Symbol('held')
/** How a composer's send went: it went, a start was held back (HELD), or it failed and its error shows. */
type Submitted = 'sent' | 'held' | 'failed'

/** What every mode's composer passes through to the shared box: the composer's props but its mode. */
export type ShellProps = Omit<SessionComposerProps, 'mode'>

/** A box's Add to a shift: where it adds, and the item it makes of the box's text (a throw is the refusal, shown). */
export type ShellShift = Pick<ShiftTarget, 'shifts' | 'onOpenShifts'> & { item(text: string): ShiftAdd | Promise<ShiftAdd> }

/** Spoken words after what is already there: one space between, nothing before them when it is empty. */
const joinWords = (before: string, words: string): string => (before.trim() ? `${before.trimEnd()} ${words}` : words)

export interface ComposerShellProps extends ShellProps {
  action: ReturnType<typeof useAction>
  pickers: ReactNode
  /**
   * The `/` menu's: whose commands it lists (null: no menu), and Orbit's own this composer runs; the `@` menu's file
   * target where it is not that one, what its listing depends on beyond it, and a new session's extra folders
   * (useSlashMenu's `filesVersion` and `fileExtras`).
   */
  commands: { target: CommandTarget | null; files?: CommandTarget | null; filesVersion?: string; fileExtras?: readonly string[]; orbit: OrbitCommand[] }
  /** A line above the box, such as what a child session starts under. */
  lead?: ReactNode
  /** A reply's session cost, kept with the week's ratio at the row's right end. */
  cost?: ReactNode
  /**
   * Sends the trimmed text and the attached files (empty when none); a rejection keeps both, and so does resolving
   * HELD (it did not go, with nothing wrong to show). `command` names the command a `/` menu row completed, when the
   * text still calls it.
   */
  onSend(text: string, images: Attachment[], command?: string): Promise<unknown>
  /** Runs a `!` message's command instead of sending it (replying); the attached files stay for the next send. */
  onShell?: ((command: string) => Promise<unknown>) | undefined
  warmShell?: (() => void) | undefined
  /** False while the mode is not ready to send, without a reason to show. */
  canSend?: boolean
  /** The line from `useSettingsChoice` when a remembered pick could not be read or saved. */
  settingsError?: string | null
  /** The session voice talks to (replying); null with no `onVoiceStart` dictates into the box. */
  session?: SessionRef | null
  answer?: VoiceAnswer | null
  /** A new-session box: what is said (after anything typed) starts the session, as Send would, and voice carries on there. */
  onVoiceStart?(text: string, images: Attachment[]): Promise<unknown>
  /** What Up and Down step through, oldest first; absent: the prompts kept in `sentStore`. */
  prompts?: (() => readonly string[]) | undefined
  /** The promptHistory store this box's sent prompts are kept in; absent: the one every composer but Tasks' shares. */
  sentStore?: string
  /** The week's ratio at the row's right end; false where it says nothing (Tasks, whose session costs no one's hours). */
  ratio?: boolean
  /** Bumped to send what the box holds now, as Send would. */
  resend?: number
  /** Where the session can take extra folders: the `+` menu's Add folder (PlusMenu, useExtraFolders). None without it. */
  folders?: FolderMenu | undefined
  /** False leaves the `+` menu out: a box that takes words only (the Shifts page's add box). */
  attach?: boolean
  /**
   * Add to a shift, beside voice and Send (or Stop): the item made of the box's text goes to Night shift, and "Added to
   * Night shift" with Open Shifts (or why it was refused) shows under the box. Once added, the words leave the box,
   * unless more was typed meanwhile; its files stay. None without it.
   */
  shift?: ShellShift | undefined
  /**
   * The box's accessible name where another composer shares the screen (Tell Tasks); its Add, Send, Stop and voice
   * buttons name it too (labelled). Absent: "Message", with the plain button names.
   */
  label?: string
}

/**
 * The message box pinned at the bottom of the board and of a thread view, after the Codex app's: a rounded raised
 * surface that grows with the text (one to ten lines), a row of pickers under it, and a round send button that turns
 * into Stop while the session works. Enter sends, Shift+Enter breaks the line, and Enter while an input method is
 * composing never sends. Files of any type attach by paste, drop or the `+` button, and a message may be files
 * alone. One send at a time; a rejection keeps the text and the files and shows why. Each mode lays out its own
 * controls in it (StartComposer, ReplyComposer, TellComposer).
 */
export function ComposerShell({
  action,
  pickers,
  commands,
  lead = null,
  cost = null,
  onSend,
  onShell,
  warmShell,
  canSend: modeReady = true,
  settingsError = null,
  placeholder = 'Reply',
  working = false,
  onStop,
  stopping = false,
  blocked = null,
  note = null,
  voice: voiceBridge,
  session = null,
  answer = null,
  onVoiceStart,
  sentStore,
  prompts = () => sentPrompts(sentStore),
  ratio = true,
  resend = 0,
  draft,
  folders,
  attach = true,
  shift,
  label,
}: ComposerShellProps) {
  const kept = useDraftHolder(draft)
  const [text, setText] = useDraft(kept)
  const attachments = useAttachments(kept)
  const { run, busy, error } = action
  const shiftAdd = useAddToShift()
  // A send from this box's draft is going out, perhaps from an earlier mount (Home left and come back while it went):
  // this box waits on it too, so the same message cannot go twice.
  const draftSending = useDraftValue(kept, 'sending')
  const sending = busy || draftSending
  const empty = text.trim().length === 0 && attachments.files.length === 0
  // One way out at a time: a send and an Add to a shift never take the same words together.
  const canSend = attachments.canSend(text) && !sending && !shiftAdd.busy && !blocked && modeReady
  const showStop = (stopping || working) && !!onStop && empty
  // A spoken start is going out: the box's mic is closed, and the new thread's voice picks up once it opens.
  const [voiceStarting, setVoiceStarting] = useState(false)
  const addToBox = (words: string) => setText((t) => joinWords(t, words))
  const addToShift = async (to: ShellShift) => {
    const typed = kept.text
    if (await shiftAdd.add(to.shifts, () => to.item(text))) setText((t) => (t === typed ? '' : t))
  }
  // `!cmd` while replying: Claude Code's shell mode, which runs the command rather than sending it. Its words are the
  // shell's (git's `@`, a path's `/`), so no menu opens in it.
  const command = onShell ? shellCommand(text) : null
  const slash = useSlashMenu({
    text,
    setText,
    target: command === null ? commands.target : null,
    fileTarget: command === null ? (commands.files === undefined ? commands.target : commands.files) : null,
    filesVersion: commands.filesVersion,
    fileExtras: commands.fileExtras,
    orbit: commands.orbit,
    canSend,
    list: useContext(CommandList),
    files: useContext(FileList),
  })
  const history = usePromptHistory(prompts, text, setText)

  /**
   * Sends `message` (with the attached files unless `withFiles` is false) through `go`: the box clears, the files go,
   * and voice awaits the answer (a no-op in a new-session box, whose start hands the words to its thread instead).
   * Resolves how it went: 'sent', or 'held' (`go` held it back) or 'failed', both keeping the text and the files.
   * Text typed while it went (in this box, or one mounted again meanwhile) stays, as files attached meanwhile do.
   */
  const submit = async (message: string, go: (text: string, images: Attachment[]) => Promise<unknown>, withFiles = true): Promise<Submitted> => {
    if (kept.sending) return 'failed'
    const showing = voice.showing()
    const { images, done } = withFiles ? attachments.take() : { images: [], done: () => {} }
    const typed = kept.text
    let held = false
    updateDraft(kept, { sending: true })
    try {
      const ok = await run(async () => {
        if ((await go(message, images)) === HELD) {
          held = true
          return
        }
        if (withFiles) setText((t) => (t === typed ? '' : t))
        voice.expectAnswer(message, showing)
        done()
      })
      return !ok ? 'failed' : held ? 'held' : 'sent'
    } finally {
      updateDraft(kept, { sending: false })
    }
  }

  // Spoken words: replying sends them as typed text would go (files stay attached for a typed send); a new-session box
  // starts the session with them, after anything typed and with the attached files once they are read, its mic closing
  // as the start goes out (the new thread's voice takes over) and listening again if it fails; with neither they are
  // dictated into the box. When they cannot go now (blocked, not ready, another send out) or the send fails, they wait
  // in the box instead of being lost.
  const onSpoken = async (words: string) => {
    const ready = !sending && !blocked && modeReady
    if (ready && session) {
      if ((await submit(words, onSend, false)) !== 'sent') addToBox(words)
      return
    }
    const message = joinWords(text, words).trim()
    if (!ready || !onVoiceStart || !attachments.canSend(message)) return addToBox(words)
    voice.end()
    setVoiceStarting(true)
    let outcome: Submitted = 'failed'
    try {
      outcome = await submit(message, onVoiceStart)
    } finally {
      setVoiceStarting(false)
    }
    if (outcome === 'sent') return
    addToBox(words)
    // A held start waits on Chad's pick of a folder, which starts it with its voice; listening again would race it.
    if (outcome === 'failed') void voice.start()
  }
  const voice = useVoiceFor({ bridge: voiceBridge ?? null, session, answer, onFinal: onSpoken })

  // The line under the box after an add stays until new words are typed.
  useEffect(() => {
    if (text) shiftAdd.clear()
  }, [text]) // eslint-disable-line react-hooks/exhaustive-deps

  const typingShell = command !== null
  useEffect(() => {
    if (typingShell) warmShell?.()
  }, [typingShell]) // eslint-disable-line react-hooks/exhaustive-deps

  const send = () => {
    if (!canSend) return
    slash.sendOrRun(text, () => {
      const message = text.trim()
      if (command !== null) {
        void run(async () => {
          if (!command) throw new Error(EMPTY_COMMAND)
          await onShell!(command)
          setText('')
        })
        return
      }
      const picked = slash.pickedFor(text)
      // Typed prompts only: Up recalls what was typed, never dictation.
      void submit(message, async (m, images) => {
        const result = await (picked === undefined ? onSend(m, images) : onSend(m, images, picked))
        if (result !== HELD) recordSent(m, sentStore)
        return result
      })
    })
  }

  // A send asked for from outside the box (a held start let go), on the render that carries the new picks.
  useEffect(() => {
    if (resend) send()
  }, [resend]) // eslint-disable-line react-hooks/exhaustive-deps

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // While the `/` menu is open, its keys are its own (Enter and Tab complete, not send), but for the arrows while a
    // recalled prompt shows.
    if (history(e, slash.open) || slash.onKeyDown(e)) return
    if (e.key !== 'Enter' || e.shiftKey) return
    // An input method (pinyin, kana) confirms its candidate with Enter; that Enter is not a send.
    if (composing(e)) return
    e.preventDefault()
    send()
  }

  return (
    <div className={styles.wrap}>
      {lead}
      {/* A box that takes words only takes no pasted or dropped files either. */}
      <div {...(attach ? attachments.surfaceProps(styles.surface) : { className: styles.surface })}>
        <AttachmentStrip attachments={attachments} disabled={sending} />
        <SlashMenu menu={slash} />
        <textarea
          {...slash.boxProps}
          aria-label={label ?? 'Message'}
          rows={1}
          className={styles.input}
          placeholder={placeholder}
          onKeyDown={onKeyDown}
        />
        <div className={styles.row}>
          <HStack gap="gap-xs" align="center" className={styles.pickers}>
            {attach && <PlusMenu attachments={attachments} folders={folders} disabled={sending} label={label} />}
            {pickers}
          </HStack>
          {/* The row's right end: the session's cost and the week's ratio, then voice and Send. It never wraps, and stays
              on the row's first line however the controls before it wrap (extra-folder chips), so it never moves. */}
          <HStack gap="gap-xs" align="center" className={styles.actions}>
            <span className={styles.end}>
              {cost}
              {ratio && <RatioChip className={styles.ratio} />}
            </span>
            {shift && (
              <HoverTooltip inline focusable={false} content="Add to a shift">
                <Button
                  hierarchy="ghost"
                  size="sm"
                  iconOnly
                  startIcon={<MoonStar />}
                  aria-label={labelled('Add to a shift', label)}
                  disabled={sending || shiftAdd.busy}
                  onClick={() => void addToShift(shift)}
                />
              </HoverTooltip>
            )}
            {voice.available && <VoiceControls voice={voice} label={label} />}
            {showStop ? (
              <HoverTooltip inline focusable={false} content={stopping ? STOPPING : "Stop the session's turn"}>
                <Button
                  hierarchy="primary"
                  size="sm"
                  iconOnly
                  startIcon={<Square />}
                  aria-label={labelled(stopping ? STOPPING : 'Stop', label)}
                  className={styles.round}
                  disabled={stopping}
                  onClick={onStop}
                />
              </HoverTooltip>
            ) : (
              <Button
                hierarchy="primary"
                size="sm"
                iconOnly
                startIcon={<ArrowUp />}
                aria-label={labelled('Send', label)}
                className={styles.round}
                disabled={!canSend}
                onClick={send}
              />
            )}
          </HStack>
        </div>
      </div>
      {voiceStarting && (
        <Text variant="body-xs" tone="tertiary" role="status" className={styles.line}>
          Starting the session with what you said. Voice picks up there.
        </Text>
      )}
      {voice.line && (
        <Text variant="body-xs" tone={voice.line.tone} role="status" className={styles.line}>
          {voice.line.text}
        </Text>
      )}
      {voice.problem && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.line}>
          {voice.problem}
        </Text>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.line}>
          {error}
        </Text>
      )}
      {shift && <ShiftAdded line={shiftAdd.line} onOpenShifts={shift.onOpenShifts} />}
      <AttachmentProblem attachments={attachments} className={styles.line} />
      {settingsError && <SettingsError error={settingsError} className={styles.line} />}
      {blocked ? (
        <Text variant="body-sm" tone="secondary" className={styles.line}>
          {blocked}
        </Text>
      ) : (
        (command !== null || note) && (
          <Text variant="body-xs" tone="tertiary" className={styles.line}>
            {command !== null ? SHELL_NOTE : note}
          </Text>
        )
      )}
    </div>
  )
}

/**
 * The mic beside Send. Off: one mic button that starts voice. On: Mute (the mic stops listening, voice stays on) and a
 * labeled End voice, so neither reads as Stop, which ends the session's turn; while a reply is spoken, Stop speaking
 * comes first. Muting or ending voice never stops the session.
 */
function VoiceControls({ voice, label }: { voice: Pick<ComposerVoice, 'on' | 'muted' | 'speaking' | 'start' | 'end' | 'silence' | 'toggleMute'>; label?: string | undefined }) {
  if (!voice.on) {
    return (
      <HoverTooltip inline focusable={false} content="Talk instead of typing">
        <Button hierarchy="ghost" size="sm" iconOnly startIcon={<Mic />} aria-label={labelled('Start voice', label)} className={styles.round} onClick={() => void voice.start()} />
      </HoverTooltip>
    )
  }
  return (
    <>
      {voice.speaking && (
        <HoverTooltip inline focusable={false} content="Stop the spoken answer. Voice stays on">
          <Button hierarchy="ghost" size="sm" iconOnly startIcon={<VolumeX />} aria-label={labelled('Stop speaking', label)} className={styles.round} onClick={voice.silence} />
        </HoverTooltip>
      )}
      <HoverTooltip inline focusable={false} content={voice.muted ? 'Unmute: the session hears you again' : 'Mute: stop listening while the session works'}>
        <Button
          hierarchy="ghost"
          size="sm"
          iconOnly
          startIcon={voice.muted ? <MicOff /> : <Mic />}
          aria-label={labelled('Mute', label)}
          aria-pressed={voice.muted}
          className={styles.round}
          onClick={voice.toggleMute}
        />
      </HoverTooltip>
      <HoverTooltip inline focusable={false} content="End voice. The session keeps working">
        <Button hierarchy="secondary" size="sm" startIcon={<PhoneOff />} aria-label={label ? labelled('End voice', label) : undefined} className={styles.round} onClick={voice.end}>
          End voice
        </Button>
      </HoverTooltip>
    </>
  )
}
