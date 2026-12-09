import { Button, HStack, HoverTooltip, Text, ToggleGroup } from '@orbit/design-system'
import { ArrowUp, Mic, MicOff, PhoneOff, Square, VolumeX } from 'lucide-react'
import { useContext, useEffect, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { choiceForModel, findModel, modelLabel, startingChoice } from '../../shared/models'
import { STOPPING } from '../../shared/runs'
import { withImages } from '../../shared/attachments'
import { ORBIT_COMMANDS } from '../../shared/commands'
import type { CommandTarget } from '../../shared/commands'
import type { Attachment } from '../../shared/attachments'
import { EMPTY_COMMAND, shellCommand } from '../../shared/shell'
import { FORK_CONTEXT_AS_OF, SCRATCH } from '../../shared/thread'
import type { ChildDefaults, NewSession, SessionRef } from '../../shared/thread'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { isPermissionProfile } from '../../shared/types'
import type { AgentChoice, OrbitBridge, PermissionProfile, Provider } from '../../shared/types'
import { folderName } from '../board/folders'
import { errorMessage } from '../../shared/errors'
import { useAction } from '../state/useAction'
import { useAgents } from '../state/useAgents'
import { dotDisplayName, dotUnavailable } from '../../shared/dot'
import { useDot } from '../state/useDot'
import { useModels } from '../state/useModels'
import { SettingsError } from '../HousekeepingPicker'
import { useSettingsChoice } from '../state/useSettingsChoice'
import { CostChip, type CostChipProps } from '../usage/CostChip'
import { RatioChip } from '../usage/RatioChip'
import type { VoiceStart } from '../views'
import type { VoiceAnswer } from '../voice/useTurnVoice'
import type { ComposerVoice } from '../voice/useComposerVoice'
import { useEndSessionVoice, useVoiceFor } from '../voice/VoiceProvider'
import { AttachButton, AttachmentProblem, AttachmentStrip } from './Attachments'
import { FolderPicker } from './FolderPicker'
import { ModelPicker } from './ModelPicker'
import { PermissionPicker } from './PermissionPicker'
import { updateDraft, useDraft, useDraftHolder, useDraftValue, type Draft } from './drafts'
import { composing } from './keys'
import { recordSent, sentPrompts, usePromptHistory } from './promptHistory'
import { EffortPicker, RunSettings, type RunAgent } from './RunSettings'
import { PROVIDER_LABEL, useShownChoice } from './send'
import shared from '../shared.module.css'
import styles from './SessionComposer.module.css'
import { SlashMenu } from './SlashMenu'
import { useAttachments } from './useAttachments'
import { CommandList, FileList, useSlashMenu, type OrbitCommand } from './useSlashMenu'

export const FOLDER_KEY = 'composer.folder'
/** What a `!` message does, under the box while one is typed. */
const SHELL_NOTE = "Runs as a shell command in this session's folder; your next message carries its output"

export const PERMISSION_KEY = 'composer.permission'

/** What a send resolves to when it was held back without going (the folder check): the box keeps the message. */
const HELD = Symbol('held')
/** How a composer's send went: it went, a start was held back (HELD), or it failed and its error shows. */
type Submitted = 'sent' | 'held' | 'failed'

/**
 * Starting a session (the board): model, folder and permission pickers. Replying (a thread view): the session's model
 * and folder are fixed, so they show as words.
 */
export type ComposerMode =
  | {
      kind: 'start'
      /**
       * Resolves once started; a rejection keeps the text and shows the error. `voice` when it was started by voice: its
       * thread opens whatever Settings say, and its voice carries on there.
       */
      onStart(input: NewSession, voice?: VoiceStart): Promise<unknown>
      /** Recent working folders, newest first. */
      folders(): Promise<string[]>
      /** The native folder dialog; null when cancelled. */
      chooseFolder(): Promise<string | null>
      /**
       * The recent folder a first message confidently belongs in when it is not the one picked, else null: such a
       * start is held until Chad switches or keeps. No check without it.
       */
      checkFolder?(folder: string, text: string): Promise<string | null>
      /** Where the last folder and permission picked are remembered. */
      settings: OrbitBridge['settings']
      /**
       * A new session under a board card (from its thread view): starts on the card's top session's model and folder,
       * offers Fresh or Fork, sends with the parent, and Cancel goes back to replying. The folder picked here is not
       * remembered as the board's.
       */
      child?: { defaults: ChildDefaults; onCancel(): void }
    }
  | {
      kind: 'reply'
      /** The session's model; null when unknown (an outside session), and then its provider shows instead. */
      model: string | null
      provider: Provider
      /** Home-relative or absolute; null when unknown. */
      folder: string | null
      /** Sends the reply with any attached files (empty when none), naming the `/` menu command it completed, if any. */
      onReply(text: string, images: Attachment[], command?: string): Promise<unknown>
      /**
       * Runs a `!` message's command in the session's folder, starting no turn; the next reply carries it and its
       * output. Without it, a `!` message is sent as typed.
       */
      onShell?(command: string): Promise<unknown>
      /** A `!` was typed: gets the shell ready, so the command does not wait when sent. */
      warmShell?(): void
      /** The session the mic talks to; without it the mic dictates into the box. */
      session?: SessionRef
      /** The session's latest final answer (null while it works): turn-by-turn voice speaks the next new one. */
      answer?: VoiceAnswer | null
      /**
       * The run's effort and speed, which can change mid-session (an Orbit run on a catalog model, controllable):
       * its effort menu and, on a model that offers fast mode, a Fast toggle then show beside the model's words
       * (RunSettings). Absent: the model's words alone.
       */
      agent?: RunAgent
      /** The session's earlier prompts, oldest first, read when Up is pressed: what Up and Down step through. */
      prompts?(): readonly string[]
      /** What the session's work cost, its own and its side sessions', shown just before the week's ratio; none without it. */
      cost?: Pick<CostChipProps, 'own' | 'sides'>
    }

export interface SessionComposerProps {
  mode: ComposerMode
  placeholder?: string
  /** The session works right now: an empty box offers Stop instead of Send. */
  working?: boolean
  onStop?(): void
  /** Chad's Stop is under way: an empty box shows it, disabled, until it is done. */
  stopping?: boolean
  /** Why it may not send now; shown under the box, and Send stays off. */
  blocked?: string | null
  /** A quiet line under the box, such as how a reply will be sent. */
  note?: string | null
  /** Voice through the mic button beside Send; no button without it. */
  voice?: Pick<OrbitBridge, 'voice' | 'settings'>
  /** Replying: `/clear` is offered, and runs this (a fresh session in the same card). Not offered without it. */
  onClear?(): void
  /** Keeps unsent text and attached files when the box unmounts (Home's, while a card or another page is open). */
  draft?: Draft
}

type StartComposerMode = Extract<ComposerMode, { kind: 'start' }>
type ReplyComposerMode = Extract<ComposerMode, { kind: 'reply' }>
type Settings = OrbitBridge['settings']
type ShellProps = Omit<SessionComposerProps, 'mode' | 'onClear'>

/** Spoken words after what is already there: one space between, nothing before them when it is empty. */
const joinWords = (before: string, words: string): string => (before.trim() ? `${before.trimEnd()} ${words}` : words)

/**
 * The message box pinned at the bottom of the board and of a thread view, after the Codex app's: a rounded raised
 * surface that grows with the text (one to ten lines), a row of pickers under it, and a round send button that turns
 * into Stop while the session works. Enter sends, Shift+Enter breaks the line, and Enter while an input method is
 * composing never sends. Files of any type attach by paste, drop or the paperclip, and a message may be files
 * alone. One send at a time; a rejection keeps the text and the files and shows why.
 */
export function SessionComposer({ mode, onClear, ...shell }: SessionComposerProps) {
  return mode.kind === 'start' ? <StartComposer mode={mode} {...shell} /> : <ReplyComposer mode={mode} onClear={onClear} {...shell} />
}

type StartHow = 'fresh' | 'fork'

/** The board's composer: model, folder and permission pickers; sends start a session (under a card, in child mode). */
function StartComposer({ mode, blocked = null, note = null, ...shell }: ShellProps & { mode: StartComposerMode }) {
  const action = useAction()
  const picks = useStartPicks(mode)
  const sending = action.busy
  useEndSessionVoice()
  const child = mode.child ?? null
  const [how, setHow] = useState<StartHow>('fresh')
  // Bumped by `/model`, which opens the model picker.
  const [modelRequest, setModelRequest] = useState(0)
  // Fork follows the provider picked: off (with why) when a new session there cannot fork from the top session.
  const forkBlocked = child?.defaults.forkBlocked[picks.choice.provider] ?? null
  const forking = how === 'fork' && !forkBlocked
  // Across providers a fork carries the parent's context, read from its record as it stands: while the parent works,
  // that is as of its last finished turn.
  const forkNote = forking && child?.defaults.live && child.defaults.provider !== picks.choice.provider ? FORK_CONTEXT_AS_OF : null
  // A provider that cannot fork puts the choice back to Fresh, so returning to one that can does not fork unasked.
  useEffect(() => {
    if (forkBlocked) setHow('fresh')
  }, [forkBlocked])
  // A provider that runs nowhere on this Mac (the dot) takes no folder and no permission profile: neither picker shows,
  // nothing waits for a folder, and its starts go to Scratch, which main never makes for it.
  const traits = PROVIDER_TRAITS[picks.choice.provider]
  const dot = useDot().status
  // A pick of the dot that cannot start now holds the draft with why, never sending it to an agent CLI instead.
  const dotReason = traits.oneConversation ? dotUnavailable(dot) : null
  const folder = traits.local ? picks.folder : SCRATCH
  const newSession = (text: string, images: Attachment[], command?: string): NewSession => ({
    ...picks.choice, folder: folder!, permissionProfile: picks.permission, text,
    ...withImages(images),
    ...(child ? { parent: { ref: child.defaults.parent, fork: forking } } : {}),
    ...(command === undefined ? {} : { command }),
  })
  // A fork across providers starts with the parent's context around Chad's words, never a command: no menu there.
  const forkAcross = forking && child !== null && child.defaults.provider !== picks.choice.provider
  const folderCheck = useFolderCheck(mode, picks)
  return (
    <ComposerShell
      {...shell}
      action={action}
      blocked={blocked ?? dotReason ?? (traits.local && picks.ready && !picks.folder ? 'Choose a folder to start in' : null)}
      note={note ?? forkBlocked ?? forkNote}
      canSend={folder !== null}
      settingsError={picks.error}
      lead={
        <>
          {child && (
            <HStack gap="gap-sm" align="center" justify="between" className={styles.lead}>
              <Text variant="body-sm" tone="secondary" as="span">
                New child session in this card
              </Text>
              <Button hierarchy="ghost" size="xs" onClick={child.onCancel} disabled={sending}>
                Cancel
              </Button>
            </HStack>
          )}
          {folderCheck.suggested && picks.folder && traits.local && (
            <HStack gap="gap-sm" align="center" justify="between" className={styles.lead} role="status">
              <Text variant="body-sm" tone="secondary" as="span">
                This reads like work in {folderName(folderCheck.suggested)}
              </Text>
              {/* Folder names read exactly as on disk. */}
              <HStack gap="gap-xs" align="center">
                <Button hierarchy="secondary" size="xs" className={shared.verbatimControl} onClick={folderCheck.switchFolder} disabled={sending}>
                  Start in {folderName(folderCheck.suggested)}
                </Button>
                <Button hierarchy="ghost" size="xs" className={shared.verbatimControl} onClick={folderCheck.keep} disabled={sending}>
                  Keep {folderName(picks.folder)}
                </Button>
              </HStack>
            </HStack>
          )}
        </>
      }
      commands={{
        target: traits.local && picks.folder && !forkAcross ? { provider: picks.choice.provider, folder: picks.folder } : null,
        // Its files all the same: the fork's first message is Chad's words inside the parent's context.
        files: traits.local && picks.folder ? { provider: picks.choice.provider, folder: picks.folder } : null,
        orbit: [{ command: ORBIT_COMMANDS.model, run: () => setModelRequest((n) => n + 1) }],
      }}
      onSend={(text, images, command) => folderCheck.start(newSession(text, images, command))}
      onVoiceStart={(text, images) => folderCheck.start(newSession(text, images), { said: text })}
      resend={folderCheck.resend}
      pickers={
        <>
          {/* A child session never runs on a provider that keeps one conversation of its own (the dot). */}
          <ModelPicker choice={picks.choice} onChange={picks.setPicked} disabled={sending} openRequest={modelRequest} offerOneConversation={!child} />
          <EffortPicker
            model={picks.choice.model}
            provider={picks.choice.provider}
            effort={picks.choice.effort}
            disabled={sending}
            onPick={(effort) => picks.setPicked({ ...picks.choice, effort })}
          />
          {traits.local && (
            <>
              <FolderPicker
                value={picks.folder}
                recent={picks.recent}
                disabled={sending}
                onChange={picks.setFolder}
                onChoose={() =>
                  void action.run(async () => {
                    const picked = await mode.chooseFolder()
                    if (picked) picks.setFolder(picked)
                  })
                }
              />
              <PermissionPicker value={picks.permission} disabled={sending} onChange={picks.setPermission} />
            </>
          )}
          {child && (
            <ToggleGroup
              aria-label="Start from"
              items={[
                { value: 'fresh', label: 'Fresh', disabled: sending },
                { value: 'fork', label: 'Fork', disabled: sending || forkBlocked !== null },
              ]}
              value={forking ? 'fork' : 'fresh'}
              onValueChange={(v) => setHow(v as StartHow)}
            />
          )}
        </>
      }
    />
  )
}

/** A thread view's composer: the session's model and folder are fixed, so they show as words; sends reply. */
function ReplyComposer({ mode, onClear, ...shell }: ShellProps & { mode: ReplyComposerMode; onClear?: (() => void) | undefined }) {
  const action = useAction()
  return (
    <ComposerShell
      {...shell}
      action={action}
      commands={{
        target: mode.session ? { session: mode.session } : null,
        orbit: onClear ? [{ command: ORBIT_COMMANDS.clear, run: onClear }] : [],
      }}
      onSend={mode.onReply}
      onShell={mode.onShell}
      warmShell={mode.warmShell}
      session={mode.session ?? null}
      answer={mode.answer ?? null}
      prompts={mode.prompts}
      pickers={<ReplyFacts mode={mode} />}
      cost={mode.cost && <CostChip {...mode.cost} className={styles.cost} />}
    />
  )
}

interface ComposerShellProps extends ShellProps {
  action: ReturnType<typeof useAction>
  pickers: ReactNode
  /** The `/` menu's: whose commands it lists (null: no menu), and Orbit's own this composer runs. */
  commands: { target: CommandTarget | null; files?: CommandTarget | null; orbit: OrbitCommand[] }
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
  /** What Up and Down step through, oldest first; absent: the prompts sent from any composer. */
  prompts?: (() => readonly string[]) | undefined
  /** Bumped to send what the box holds now, as Send would. */
  resend?: number
}

function ComposerShell({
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
  prompts = sentPrompts,
  resend = 0,
  draft,
}: ComposerShellProps) {
  const kept = useDraftHolder(draft)
  const [text, setText] = useDraft(kept)
  const attachments = useAttachments(kept)
  const { run, busy, error } = action
  // A send from this box's draft is going out, perhaps from an earlier mount (Home left and come back while it went):
  // this box waits on it too, so the same message cannot go twice.
  const draftSending = useDraftValue(kept, 'sending')
  const sending = busy || draftSending
  const empty = text.trim().length === 0 && attachments.files.length === 0
  const canSend = attachments.canSend(text) && !sending && !blocked && modeReady
  const showStop = (stopping || working) && !!onStop && empty
  // A spoken start is going out: the box's mic is closed, and the new thread's voice picks up once it opens.
  const [voiceStarting, setVoiceStarting] = useState(false)
  const addToBox = (words: string) => setText((t) => joinWords(t, words))
  // `!cmd` while replying: Claude Code's shell mode, which runs the command rather than sending it. Its words are the
  // shell's (git's `@`, a path's `/`), so no menu opens in it.
  const command = onShell ? shellCommand(text) : null
  const slash = useSlashMenu({
    text,
    setText,
    target: command === null ? commands.target : null,
    fileTarget: command === null ? (commands.files === undefined ? commands.target : commands.files) : null,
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
        if (result !== HELD) recordSent(m)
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
      <div {...attachments.surfaceProps(styles.surface)}>
        <AttachmentStrip attachments={attachments} disabled={sending} />
        <SlashMenu menu={slash} />
        <textarea
          {...slash.boxProps}
          aria-label="Message"
          rows={1}
          className={styles.input}
          placeholder={placeholder}
          onKeyDown={onKeyDown}
        />
        <div className={styles.row}>
          <HStack gap="gap-xs" align="center" className={styles.pickers}>
            <AttachButton attachments={attachments} disabled={sending} />
            {pickers}
            {/* The session's cost and the week's ratio stay together at the row's right end, on one line. */}
            <span className={styles.end}>
              {cost}
              <RatioChip className={styles.ratio} />
            </span>
          </HStack>
          <HStack gap="gap-xs" align="center" className={styles.actions}>
            {voice.available && <VoiceControls voice={voice} />}
            {showStop ? (
              <HoverTooltip inline focusable={false} content={stopping ? STOPPING : "Stop the session's turn"}>
                <Button
                  hierarchy="primary"
                  size="sm"
                  iconOnly
                  startIcon={<Square />}
                  aria-label={stopping ? STOPPING : 'Stop'}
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
                aria-label="Send"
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
 * A reply's fixed model (or provider, when the model is unknown) and folder, as quiet words. The ChatGPT dot shows by its
 * own name, and has no folder.
 */
function ReplyFacts({ mode }: { mode: ReplyComposerMode }) {
  const dot = mode.provider === 'dot'
  const dotName = dotDisplayName(useDot().status)
  // The model's name follows the catalog: one discovered later shows its name, not its id.
  useModels()
  const model = dot ? dotName : mode.model && findModel(mode.model, mode.provider) ? modelLabel(mode.model, mode.provider) : PROVIDER_LABEL[mode.provider]
  return (
    <>
      {mode.agent ? (
        <RunSettings agent={mode.agent} />
      ) : (
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.fact}>
          {model}
        </Text>
      )}
      {mode.folder && (
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.fact} title={mode.folder}>
          {folderName(mode.folder)}
        </Text>
      )}
    </>
  )
}

/**
 * The wrong-folder check on a new session's start (mode.checkFolder): a message main finds confidently belongs in
 * another recent folder is held, and `suggested` names that folder until Chad picks: `switchFolder` starts it there,
 * `keep` where it was going. A message let go, or one whose check failed (the failure shows), goes unchecked when sent
 * again, until it starts.
 */
function useFolderCheck(mode: StartComposerMode, picks: Pick<ReturnType<typeof useStartPicks>, 'folder' | 'setFolder'>) {
  // The message checked last and the voice that started it, if any: held while `suggested` names a folder, let go
  // (sent again unchecked, still by voice) once it is null.
  const [pending, setPending] = useState<{ text: string; voice: VoiceStart | undefined; suggested: string | null } | null>(null)
  const [resend, setResend] = useState(0)
  // Another folder picked by hand answers the question.
  useEffect(() => setPending((p) => (p?.suggested ? null : p)), [picks.folder])
  const release = (folder?: string) => {
    if (folder) picks.setFolder(folder)
    setPending((p) => p && { ...p, suggested: null })
    setResend((n) => n + 1)
  }
  return {
    suggested: pending?.suggested ?? null,
    resend,
    switchFolder: () => pending?.suggested && release(pending.suggested),
    keep: () => release(),
    start: async (input: NewSession, said?: VoiceStart): Promise<unknown> => {
      const same = pending?.text === input.text
      const letGo = same && pending.suggested === null
      // The same message sent again, from the box or a button, is still the spoken start it was.
      const voice = said ?? (same ? pending.voice : undefined)
      // A provider that runs nowhere on this Mac (the dot) has no folder to be wrong about.
      if (mode.checkFolder && !letGo && PROVIDER_TRAITS[input.provider].local) {
        let suggested: string | null
        try {
          suggested = await mode.checkFolder(input.folder, input.text)
        } catch (err) {
          setPending({ text: input.text, voice, suggested: null })
          throw new Error(`Orbit could not check the folder (${errorMessage(err)}). Send again to start anyway.`)
        }
        if (suggested) {
          setPending({ text: input.text, voice, suggested })
          return HELD
        }
        setPending(null)
      }
      const started = await (voice ? mode.onStart(input, voice) : mode.onStart(input))
      setPending(null)
      return started
    },
  }
}

const readFolder = (settings: Settings) => settings.get(FOLDER_KEY)
const noFolder = async () => null
/** The remembered composer permission, else Auto. The Tasks page's sends start sessions with it too. */
export const readPermission = async (settings: Settings): Promise<PermissionProfile> => {
  const stored = await settings.get(PERMISSION_KEY)
  return isPermissionProfile(stored) ? stored : 'auto'
}

/**
 * The board composer's picks: the model (the preferred agent's default to begin), the folder (the remembered one, else
 * the newest recent one) and the permission profile (remembered, else Auto). Folder and permission are saved as they
 * change; a failed save puts the pick back; `error` is why a remembered pick could not be read or saved.
 */
function useStartPicks(mode: StartComposerMode) {
  const child = mode.child?.defaults ?? null
  const { preferred, saved } = useAgents()
  // Follows the preferred agent and the default stored in Settings (detection can settle it after mount, and Settings can
  // change it under a covered board) until a model is picked here; a pick then stays, unless its provider is hidden (then
  // the preferred agent's).
  const [picked, setPicked] = useState<AgentChoice | null>(null)
  const choice = useShownChoice(
    picked ?? (child && findModel(child.model, child.provider) ? choiceForModel(child.model, child.fast, child, child.provider) : startingChoice(preferred, saved, child?.fast)),
    child !== null,
  )
  // A child session's folder: the top session's to begin, then Chad's pick; held here, never read from or saved to the
  // board's remembered folder.
  const [childFolder, setChildFolder] = useState(child?.folder ?? null)
  const [recent, setRecent] = useState<string[]>([])
  const [recentLoaded, setRecentLoaded] = useState(false)
  const folder = useSettingsChoice<string | null>(mode.settings, null, child ? noFolder : readFolder)
  const permission = useSettingsChoice<PermissionProfile>(mode.settings, 'auto', readPermission)

  // Loaded once on mount: the caller may pass a fresh mode object, and fresh functions, each render.
  useEffect(() => {
    let live = true
    mode.folders().then(
      (folders) => {
        if (!live) return
        setRecent(child?.folder && !folders.includes(child.folder) ? [child.folder, ...folders] : folders)
        setRecentLoaded(true)
      },
      () => live && setRecentLoaded(true),
    )
    return () => {
      live = false
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  return {
    choice,
    setPicked,
    // The remembered folder only while it still exists (the recent list holds only folders that do, and every pick), or
    // Scratch, which always does; with neither (a fresh install), Scratch, so the first session needs no folder.
    folder: child
      ? (childFolder ?? recent[0] ?? null)
      : folder.value === SCRATCH || (folder.value !== null && recent.includes(folder.value))
        ? folder.value
        : (recent[0] ?? SCRATCH),
    recent,
    permission: permission.value,
    ready: recentLoaded && folder.ready,
    error: folder.error ?? permission.error,
    setFolder: (next: string) => {
      if (next !== SCRATCH) setRecent((list) => (list.includes(next) ? list : [next, ...list]))
      if (child) setChildFolder(next)
      else folder.write(next, [[FOLDER_KEY, next]])
    },
    setPermission: (next: PermissionProfile) => permission.write(next, [[PERMISSION_KEY, next]]),
  }
}

/**
 * The mic beside Send. Off: one mic button that starts voice. On: Mute (the mic stops listening, voice stays on) and a
 * labeled End voice, so neither reads as Stop, which ends the session's turn; while a reply is spoken, Stop speaking
 * comes first. Muting or ending voice never stops the session.
 */
function VoiceControls({ voice }: { voice: Pick<ComposerVoice, 'on' | 'muted' | 'speaking' | 'start' | 'end' | 'silence' | 'toggleMute'> }) {
  if (!voice.on) {
    return (
      <HoverTooltip inline focusable={false} content="Talk instead of typing">
        <Button hierarchy="ghost" size="sm" iconOnly startIcon={<Mic />} aria-label="Start voice" className={styles.round} onClick={() => void voice.start()} />
      </HoverTooltip>
    )
  }
  return (
    <>
      {voice.speaking && (
        <HoverTooltip inline focusable={false} content="Stop the spoken answer. Voice stays on">
          <Button hierarchy="ghost" size="sm" iconOnly startIcon={<VolumeX />} aria-label="Stop speaking" className={styles.round} onClick={voice.silence} />
        </HoverTooltip>
      )}
      <HoverTooltip inline focusable={false} content={voice.muted ? 'Unmute: the session hears you again' : 'Mute: stop listening while the session works'}>
        <Button
          hierarchy="ghost"
          size="sm"
          iconOnly
          startIcon={voice.muted ? <MicOff /> : <Mic />}
          aria-label="Mute"
          aria-pressed={voice.muted}
          className={styles.round}
          onClick={voice.toggleMute}
        />
      </HoverTooltip>
      <HoverTooltip inline focusable={false} content="End voice. The session keeps working">
        <Button hierarchy="secondary" size="sm" startIcon={<PhoneOff />} className={styles.round} onClick={voice.end}>
          End voice
        </Button>
      </HoverTooltip>
    </>
  )
}
