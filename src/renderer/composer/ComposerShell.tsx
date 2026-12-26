import { Button, HStack, HoverTooltip, Text, useHoverTooltip } from '@orbit/design-system'
import { ArrowUp, Mic, MicOff, MoonStar, PhoneOff, Square, VolumeX } from 'lucide-react'
import { useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode, RefObject } from 'react'
import { STOPPING } from '../../shared/runs'
import type { CommandTarget } from '../../shared/commands'
import type { Attachment } from '../../shared/attachments'
import { EMPTY_COMMAND, shellCommand } from '../../shared/shell'
import type { SessionRef } from '../../shared/thread'
import type { useAction } from '../state/useAction'
import { SettingsError } from '../settings/HousekeepingPicker'
import { ShiftAdded, useAddToShift, type ShiftAdd } from '../shifts/ShiftLinks'
import type { VoiceAnswer } from '../voice/useTurnVoice'
import type { ComposerVoice } from '../voice/useComposerVoice'
import { useVoiceFor } from '../voice/VoiceProvider'
import { AttachmentProblem, AttachmentStrip } from './Attachments'
import { ComposerDecorations, DraftPreviews } from './ComposerDecorations'
import { ComposerMarkdown, type DraftLink } from './composerMarkdown'
import { labelled } from './labelled'
import type { FolderMenu } from './FolderSet'
import { PlusMenu } from './PlusMenu'
import { beginDraftSubmission, updateDraft, useDraft, useDraftHolder, useDraftSnapshot, useDraftValue, type Draft } from './drafts'
import { composing, continueList, type TextareaGeometry } from './keys'
import { recordSent, sentPrompts, usePromptHistory } from './promptHistory'
import { StartedNavigation } from './send'
import type { SessionComposerProps, ShiftTarget } from './SessionComposer'
import styles from './SessionComposer.module.css'
import { SlashMenu } from './SlashMenu'
import { useAttachments } from './useAttachments'
import { CommandList, FileList, useSlashMenu, type OrbitCommand } from './useSlashMenu'

/** What a `!` message does, under the box while one is typed. */
const SHELL_NOTE = "Runs as a shell command in this session's folder; your next message carries its output"

/** What a send resolves to when it was held back without going (the folder check): the box keeps the message. */
export const HELD = Symbol('held')
/** Accepted locally without sending a prompt. Clear the input but keep it out of shared history. */
export const LOCAL = Symbol('local')
/** How a composer's send went: it went, a start was held back (HELD), or it failed and its error shows. */
type Submitted = 'sent' | 'held' | 'failed'
export type ConfirmSubmission = (message: string, go: () => Promise<unknown>, spoken: boolean) => void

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
  /** A line above the box, with a way to submit a captured start from its folder confirmation. */
  lead?: ReactNode | ((confirm: ConfirmSubmission) => ReactNode)
  /** When a send needs explicit confirmation, require the named button instead of Enter in the box. */
  confirmSend?: string
  /** A reply's session cost, at the row's right end. */
  cost?: ReactNode
  /**
   * Sends the trimmed text and the attached files (empty when none); a rejection keeps both, and so does resolving
   * HELD (it did not go, with nothing wrong to show). `command` names the command a `/` menu row completed, when the
   * text still calls it.
   */
  onSend(text: string, images: Attachment[], command?: string): Promise<unknown>
  /** Runs a `!` message's command instead of sending it (replying); the attached files stay for the next send. */
  onShell?: ((command: string, watched?: boolean) => Promise<unknown>) | undefined
  warmShell?: (() => void) | undefined
  /** False while the mode is not ready to send, without a reason to show. */
  canSend?: boolean
  /** The line from `useSettingsChoice` when a remembered pick could not be read or saved. */
  settingsError?: string | null
  /** The session voice talks to (replying); null with no `onVoiceStart` dictates into the box. */
  session?: SessionRef | null
  answer?: VoiceAnswer | null
  suggestion?: { id: string; text: string } | null
  /** A new-session box starts with the spoken words. A held start can retain the words before offering a confirmation. */
  onVoiceStart?(text: string, images: Attachment[], retainWords: () => void): Promise<unknown>
  /** What Up and Down step through, oldest first; absent: the prompts kept in `sentStore`. */
  prompts?: (() => readonly string[]) | undefined
  /** The promptHistory store this box's sent prompts are kept in; absent: the one every composer but Tasks' shares. */
  sentStore?: string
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
  confirmSend,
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
  suggestion = null,
  onVoiceStart,
  sentStore,
  prompts = () => sentPrompts(sentStore),
  draft,
  folders,
  attach = true,
  shift,
  label,
}: ComposerShellProps) {
  const kept = useDraftHolder(draft)
  const dismissed = useDraftValue(kept, 'dismissedSuggestion')
  const input = useRef<InputActions>(null)
  // Only the input and its completion menu need each character. Controls change when the
  // message becomes sendable, or when a reply enters or leaves shell mode.
  const kind = useDraftSnapshot(kept, () => {
    const command = onShell ? shellCommand(kept.text) : null
    if (command !== null) return command ? 'command' : 'empty-command'
    return kept.text.trim() ? 'message' : 'empty'
  })
  const typingShell = kind === 'command' || kind === 'empty-command'
  const clearIfUnchanged = (typed: string) => {
    if (kept.text === typed) updateDraft(kept, { text: '' })
  }
  const attachments = useAttachments(kept)
  const { run, busy, error } = action
  const shiftAdd = useAddToShift()
  // A send from this box's draft is going out, perhaps from an earlier mount (Home left and come back while it went):
  // this box waits on it too, so the same message cannot go twice.
  const draftSending = useDraftValue(kept, 'sending')
  const sending = busy || draftSending
  const empty = kind === 'empty' && attachments.files.length === 0
  // One way out at a time: a send and an Add to a shift never take the same words together.
  const readyToSend = attachments.canSend(true) && !sending && !shiftAdd.busy && !blocked && modeReady
  const canSend = readyToSend && !empty
  const showStop = (stopping || working) && !!onStop && empty
  // A spoken start is going out: the box's mic is closed, and the new thread's voice picks up once it opens.
  const [voiceStarting, setVoiceStarting] = useState(false)
  const addToBox = (words: string) => updateDraft(kept, { text: joinWords(kept.text, words) })
  const addToShift = async (to: ShellShift) => {
    const typed = kept.text
    if (!beginDraftSubmission(kept)) return
    if (await shiftAdd.add(to.shifts, () => to.item(typed))) clearIfUnchanged(typed)
  }

  /**
   * Sends `message` (with the attached files unless `withFiles` is false) through `go`: the box clears, the files go,
   * and voice awaits the answer (a no-op in a new-session box, whose start hands the words to its thread instead).
   * Resolves how it went: 'sent', or 'held' (`go` held it back) or 'failed', both keeping the text and the files.
   * Text typed while it went (in this box, or one mounted again meanwhile) stays, as files attached meanwhile do.
   */
  const submit = async (message: string, go: (text: string, images: Attachment[]) => Promise<unknown>, withFiles = true): Promise<Submitted> => {
    if (kept.sending) return 'failed'
    if (withFiles && !beginDraftSubmission(kept)) return 'failed'
    const showing = voice.showing()
    const { images, done } = withFiles ? attachments.take() : { images: [], done: () => {} }
    const typed = kept.textRevision
    let held = false
    updateDraft(kept, { sending: true })
    try {
      const ok = await run(async () => {
        const result = await go(message, images)
        if (result === HELD) {
          held = true
          return
        }
        // The send can finish before the thread refresh replaces the previous answer.
        if (answer) updateDraft(kept, { dismissedSuggestion: answer.id })
        if (withFiles && kept.textRevision === typed) updateDraft(kept, { text: '' })
        voice.expectAnswer(message, showing)
        done()
        if (result instanceof StartedNavigation) await result.settled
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
    const ready = !kept.sending && !sending && !blocked && modeReady && !confirmSend
    if (ready && session) {
      if ((await submit(words, onSend, false)) !== 'sent') addToBox(words)
      return
    }
    const message = joinWords(kept.text, words).trim()
    if (!ready || !onVoiceStart || !attachments.canSend(!!message)) return addToBox(words)
    let retained = false
    const retainWords = () => {
      if (retained) return
      retained = true
      addToBox(words)
    }
    voice.end()
    setVoiceStarting(true)
    let outcome: Submitted = 'failed'
    try {
      outcome = await submit(message, (text, files) => onVoiceStart(text, files, retainWords))
    } finally {
      setVoiceStarting(false)
    }
    if (outcome !== 'sent') retainWords()
    // A held start waits on Chad's pick of a folder, which starts it with its voice; listening again would race it.
    if (outcome === 'failed') void voice.start()
  }
  const voice = useVoiceFor({ bridge: voiceBridge ?? null, session, answer, onFinal: onSpoken })

  useEffect(() => {
    if (typingShell) warmShell?.()
  }, [typingShell]) // eslint-disable-line react-hooks/exhaustive-deps

  const deliver = (text: string, picked: string | undefined, watched: boolean) => {
    const command = onShell ? shellCommand(text) : null
    if (command !== null) {
      void run(async () => {
        if (!command) throw new Error(EMPTY_COMMAND)
        if (!beginDraftSubmission(kept)) return
        if (watched) await onShell!(command, true)
        else await onShell!(command)
        clearIfUnchanged(text)
      })
      return
    }
    void submit(text.trim(), (message, images) => remember(message, () =>
      picked === undefined ? onSend(message, images) : onSend(message, images, picked)))
  }
  // Up recalls typed prompts, never dictation.
  const remember = async (message: string, go: () => Promise<unknown>) => {
    const result = await go()
    if (result !== HELD && result !== LOCAL) recordSent(message, sentStore)
    return result
  }
  const confirm: ConfirmSubmission = (message, go, spoken) => {
    if (readyToSend) void submit(message, spoken ? go : () => remember(message, go))
  }

  return (
    <div className={styles.wrap}>
      {typeof lead === 'function' ? lead(confirm) : lead}
      {voiceStarting && (
        <Text variant="body-sm" tone="secondary" role="status" className={styles.line}>
          Starting the session with what you said. Voice picks up there.
        </Text>
      )}
      {voice.line && <VoiceStatus line={voice.line} />}
      {voice.problem && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.line}>
          {voice.problem}
        </Text>
      )}
      {/* A box that takes words only takes no pasted or dropped files either. */}
      <div {...(attach ? attachments.surfaceProps(styles.surface) : { className: styles.surface })}>
        <AttachmentStrip attachments={attachments} disabled={sending} />
        <ComposerInput
          actions={input}
          draft={kept}
          commands={commands}
          prompts={prompts}
          placeholder={placeholder}
          suggestion={empty && readyToSend && !voice.on && suggestion?.id !== dismissed ? suggestion : null}
          label={label}
          canSend={canSend}
          typingShell={typingShell}
          confirmSend={confirmSend}
          deliver={deliver}
          clearShift={shiftAdd.line ? shiftAdd.clear : undefined}
        />
        <div className={styles.row}>
          <HStack gap="gap-sm" align="center" className={styles.pickers}>
            {attach && <PlusMenu focusBox={() => input.current?.focus()} attachments={attachments} folders={folders}
              disabled={sending} label={label} />}
            {pickers}
          </HStack>
          {/* The row's right end: the session's cost, then voice and Send. It never wraps, and stays
              on the row's first line however the controls before it wrap (extra-folder chips), so it never moves. */}
          <HStack gap="gap-sm" align="center" className={styles.actions}>
            {cost}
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
            {kind === 'command' && (
              <Button size="xs" hierarchy="ghost" disabled={!canSend} title="Run as a check. Keep output local and show failures on Home." onClick={() => input.current?.send(true)}>
                Watch
              </Button>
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
            ) : confirmSend ? (
              <Button hierarchy="primary" size="sm" disabled={!canSend} onClick={() => input.current?.send()}>{confirmSend}</Button>
            ) : (
              <Button
                hierarchy="primary"
                size="sm"
                iconOnly
                startIcon={<ArrowUp />}
                aria-label={labelled('Send', label)}
                className={styles.round}
                disabled={!canSend}
                onClick={() => input.current?.send()}
              />
            )}
          </HStack>
        </div>
      </div>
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
        (typingShell || note) && (
          <Text variant="body-xs" tone="tertiary" className={styles.line}>
            {typingShell ? <><span>{SHELL_NOTE}</span>{kind === 'command' && " · Watch keeps the output here instead."}</> : note}
          </Text>
        )
      )}
    </div>
  )
}

interface InputActions {
  focus(): void
  send(watched?: boolean): void
}

function ComposerInput({
  actions, draft, commands, prompts, placeholder, suggestion, label, canSend, typingShell, confirmSend, deliver, clearShift,
}: {
  actions: RefObject<InputActions>
  draft: Draft
  commands: ComposerShellProps['commands']
  prompts: () => readonly string[]
  placeholder: string
  suggestion: ComposerShellProps['suggestion']
  label?: string
  canSend: boolean
  typingShell: boolean
  confirmSend?: string
  deliver(text: string, picked: string | undefined, watched: boolean): void
  clearShift?: () => void
}) {
  const [text, setText] = useDraft(draft)
  const slash = useSlashMenu({
    text,
    setText,
    target: typingShell ? null : commands.target,
    fileTarget: typingShell ? null : commands.files,
    filesVersion: commands.filesVersion,
    fileExtras: commands.fileExtras,
    orbit: commands.orbit,
    canSend,
    list: useContext(CommandList),
    files: useContext(FileList),
  })
  const history = usePromptHistory(prompts, text, setText)
  const [markdown] = useState(() => new ComposerMarkdown())
  const nativeGeometry = typeof (HTMLTextAreaElement.prototype as TextareaGeometry).createValueRange === 'function'
  const mirror = useMemo(() => {
    if (typingShell || nativeGeometry) return null
    markdown.sync(text)
    const runs = markdown.runs()
    if (!runs) return null
    const links = new Map<string, DraftLink>()
    for (const { decoration } of markdown.lines) {
      for (const link of decoration.links ?? []) if (!links.has(link.href)) links.set(link.href, link)
    }
    return { runs, links: [...links.values()] }
  }, [markdown, text, typingShell, nativeGeometry])
  const decorations = useRef<HTMLDivElement>(null)
  const scrollDecorations = (box: HTMLTextAreaElement | null) => {
    if (box && decorations.current) decorations.current.scrollTop = box.scrollTop
  }
  const boxRef = slash.boxProps.ref
  useLayoutEffect(() => scrollDecorations(boxRef.current), [boxRef, mirror])
  const hint = !text && !slash.open ? suggestion : null
  const takeHint = () => {
    // A draft can change before the textarea and its suggestion render again.
    const box = slash.boxProps.ref.current
    if (!hint || !box || box.value || draft.text || draft.files.length ||
      draft.reading.count || draft.sending || draft.dismissedSuggestion === hint.id) return
    updateDraft(draft, { dismissedSuggestion: hint.id, text: hint.text })
    return hint.text
  }

  // The line under the box after an add stays until new words are typed.
  useEffect(() => {
    if (text) clearShift?.()
  }, [text]) // eslint-disable-line react-hooks/exhaustive-deps

  const sendText = (message: string, watched = false) => {
    slash.sendOrRun(message, () => deliver(message, slash.pickedFor(message), watched))
  }
  const send = (watched = false) => {
    if (canSend && !draft.sending && !draft.reading.count && (draft.text.trim() || draft.files.length)) sendText(draft.text, watched)
  }
  useImperativeHandle(actions, () => ({ focus: () => slash.boxProps.ref.current?.focus(), send }))

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // An input method (pinyin, kana) owns the keys that select and confirm its candidate.
    if (e.defaultPrevented || composing(e)) return
    // While the `/` menu is open, its keys are its own (Enter and Tab complete, not send), but for the arrows while a
    // recalled prompt shows.
    if (history(e, slash.open) || slash.onKeyDown(e)) return
    const useHint = hint && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey
    if (useHint) {
      if (e.key === 'Tab' || e.key === 'ArrowRight') {
        if (takeHint()) e.preventDefault()
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        updateDraft(draft, { dismissedSuggestion: hint.id })
        return
      }
    }
    if (e.key !== 'Enter') return
    if (e.shiftKey) {
      if (!typingShell && !e.altKey && !e.ctrlKey && !e.metaKey && continueList(e.currentTarget, markdown)) e.preventDefault()
      return
    }
    e.preventDefault()
    if (e.repeat || confirmSend) return
    if (useHint) {
      const accepted = takeHint()
      if (accepted) sendText(accepted)
    } else send()
  }

  return (
    <>
      <SlashMenu menu={slash} />
      <div className={styles.editor}>
        {nativeGeometry && !typingShell && <ComposerDecorations boxRef={boxRef} markdown={markdown} text={text} />}
        {mirror && (
          <div ref={decorations} className={styles.markdownDraft} aria-hidden>
            {mirror.runs.map(({ kind, text }, index) => (
              <div key={index} data-markdown-block={kind}>{text}{text.endsWith('\n') && '\u200b'}</div>
            ))}
          </div>
        )}
        <textarea
          {...slash.boxProps}
          aria-label={label ?? 'Message'}
          rows={1}
          className={styles.input}
          placeholder={hint ? '' : placeholder}
          aria-description={hint ? `Suggested reply. ${hint.text} Press Tab or Right Arrow to edit, Enter to send, or Escape to dismiss.` : undefined}
          onKeyDown={onKeyDown}
          onScroll={nativeGeometry ? undefined : ({ currentTarget }) => scrollDecorations(currentTarget)}
        />
        {mirror && <DraftPreviews links={mirror.links} />}
        {hint && <div className={styles.suggestion} aria-hidden>{hint.text}</div>}
      </div>
    </>
  )
}

function VoiceStatus({ line }: { line: NonNullable<ComposerVoice['line']> }) {
  return (
    <div role="status" className={styles.voice}>
      <Text variant="body-emphasis-sm" tone={line.tone}>
        {line.text}
      </Text>
      {line.caption && <VoiceCaption key={line.text} text={line.caption} />}
    </div>
  )
}

/** Follow the current speaker unless the reader scrolled back. A speaker change starts fresh. */
function VoiceCaption({ text }: { text: string }) {
  const words = useRef<HTMLParagraphElement>(null)
  const following = useRef(true)
  useLayoutEffect(() => {
    if (following.current && words.current) words.current.scrollTop = words.current.scrollHeight
  }, [text])

  return (
    <Text
      ref={words}
      variant="body-md"
      tone="primary"
      className={styles.caption}
      onScroll={({ currentTarget: el }) => {
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 1
      }}
    >
      {text}
    </Text>
  )
}

/** Muting, silencing a spoken reply and ending voice are separate from stopping the session's turn. */
function VoiceControls({ voice, label }: { voice: Pick<ComposerVoice, 'on' | 'muted' | 'speaking' | 'start' | 'end' | 'silence' | 'toggleMute'>; label?: string | undefined }) {
  const endTip = useHoverTooltip<HTMLButtonElement>(voice.on ? 'End voice. The session keeps working' : null)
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
      <Button
        {...endTip.trigger}
        hierarchy="ghost"
        size="sm"
        iconOnly
        startIcon={<PhoneOff color="var(--fg-system-destructive)" />}
        aria-label={labelled('End voice', label)}
        className={styles.endVoice}
        onClick={voice.end}
      />
      {endTip.tooltip}
    </>
  )
}
