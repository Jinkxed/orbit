import { Button, HStack, Text, ToggleGroup } from '@orbit/design-system'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { choiceForModel, findModel, modelRoute, startingChoice } from '../../shared/models'
import { withImages } from '../../shared/attachments'
import { ORBIT_COMMANDS } from '../../shared/commands'
import type { Attachment } from '../../shared/attachments'
import { SCRATCH, FORK_CONTEXT_AS_OF, FORK_MID_TURN } from '../../shared/thread'
import type { NewSession } from '../../shared/thread'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { isPermissionProfile } from '../../shared/types'
import type { AgentChoice, OrbitBridge, PermissionProfile } from '../../shared/types'
import { folderName } from '../board/folders'
import { errorMessage } from '../../shared/errors'
import { isHiddenProvider } from '../../shared/agents'
import { sameFolders } from '../../shared/extraFolders'
import { NO_SHIFT_FOLDER, shiftable, shiftModelOf } from '../shifts/ShiftLinks'
import { useAction } from '../state/useAction'
import { useAgents } from '../state/useAgents'
import { dotUnavailable } from '../../shared/dot'
import { useDot } from '../state/useDot'
import { useSettingsChoice } from '../state/useSettingsChoice'
import { useCovered } from '../state/covered'
import type { VoiceStart } from '../views'
import { useEndSessionVoice } from '../voice/VoiceProvider'
import { ComposerShell, HELD, LOCAL, type ConfirmSubmission, type ShellProps, type ShellShift } from './ComposerShell'
import { updateDraft, useDraftHolder, useDraftSnapshot, useDraftValue, type Draft } from './drafts'
import { DelegationPicker } from './DelegationPicker'
import { FolderPicker } from './FolderPicker'
import { NO_FOLDERS, useExtraFolders, useRecentFolders } from './FolderSet'
import { ModelPicker } from './ModelPicker'
import { PermissionPicker } from './PermissionPicker'
import { EffortPicker } from './RunSettings'
import { useShownChoice } from './send'
import type { ComposerMode } from './SessionComposer'
import styles from './SessionComposer.module.css'

export const FOLDER_KEY = 'composer.folder'
export const PERMISSION_KEY = 'composer.permission'

type StartComposerMode = Extract<ComposerMode, { kind: 'start' }>
type Settings = OrbitBridge['settings']

type StartHow = 'fresh' | 'fork'

/** The board's composer: model, folder and permission pickers; sends start a session (under a card, in child mode). */
export function StartComposer({ mode, blocked = null, note = null, draft, ...shell }: ShellProps & { mode: StartComposerMode }) {
  const action = useAction()
  const picks = useStartPicks(mode)
  const copilot = picks.choice.provider === 'copilot'
  useEndSessionVoice()
  const child = mode.child ?? null
  const [how, setHow] = useState<StartHow>('fresh')
  // Bumped by `/model`, which opens the model picker.
  const [modelRequest, setModelRequest] = useState(0)
  // Between OpenRouter and its engine's own models on the parent's provider: Codex cannot move a thread between model
  // providers, so that fork, like one across providers, carries the parent's context.
  const offRoute =
    child !== null &&
    child.defaults.provider === picks.choice.provider &&
    modelRoute(child.defaults.model, child.defaults.provider) !== modelRoute(picks.choice.model, picks.choice.provider)
  // Fork follows the provider picked: off (with why) when a new session there cannot fork from the top session. The
  // parent's own provider is blocked for its own route (a native fork); off it, a running turn does not stop the fork.
  const providerBlock = child?.defaults.forkBlocked[picks.choice.provider] ?? null
  const forkBlocked = child && (copilot || child.defaults.provider === 'copilot') ? 'Copilot sessions do not support forks' :
    offRoute && providerBlock === FORK_MID_TURN ? null : providerBlock
  const forking = how === 'fork' && !forkBlocked
  // A fork carrying the parent's context reads its record as it stands: while the parent works, that is as of its last
  // finished turn.
  const forkAcross = forking && child !== null && (child.defaults.provider !== picks.choice.provider || offRoute)
  const forkNote = forkAcross && child?.defaults.live ? FORK_CONTEXT_AS_OF : null
  // A provider that cannot fork puts the choice back to Fresh, so returning to one that can does not fork unasked.
  useEffect(() => {
    if (forkBlocked) setHow('fresh')
  }, [forkBlocked])
  // A provider that runs nowhere on this Mac (the dot) takes no folder and no permission profile: neither picker shows,
  // nothing waits for a folder, and its starts go to Scratch, which main never makes for it.
  const traits = PROVIDER_TRAITS[picks.choice.provider]
  const supportsExtraFolders = traits.local && !copilot
  const dot = useDot().status
  // A pick of the dot that cannot start now holds the draft with why, never sending it to an agent CLI instead.
  const dotReason = traits.oneConversation ? dotUnavailable(dot) : null
  const folder = traits.local ? picks.folder : SCRATCH
  // Extra folders live in the draft until a session takes them. A child's draft starts with its top session's folders.
  const kept = useDraftHolder(draft)
  const draftSending = useDraftValue(kept, 'sending')
  const sending = action.busy || draftSending
  // Definition review runs locally even when the selected provider cannot start interviews.
  const interviewLimited = !traits.local || copilot
  const localReview = useDraftSnapshot(kept, () => !!mode.interview && interviewLimited &&
    !kept.files.length && /^\s*(?:\{|```)/.test(kept.text))
  const interviewBlock = mode.interview && interviewLimited && !localReview ? 'Choose Claude, Codex or Gemini to save an agent in Orbit.' : null
  const delegation = useDraftValue(kept, 'delegation')
  const own = child?.defaults.extraFolders ?? NO_FOLDERS
  const extras = useDraftValue(kept, 'extraFolders') ?? own
  const extraFolders = supportsExtraFolders && extras.length > 0 ? { extraFolders: extras } : {}
  const folders = useExtraFolders(action, {
    extras,
    main: picks.folder,
    recent: picks.recent,
    save: async (next) => updateDraft(kept, { extraFolders: sameFolders(next, own) ? null : next }),
    chooseFolder: mode.chooseFolder,
  })
  const newSession = (text: string, images: Attachment[], command?: string): NewSession => ({
    ...picks.choice, folder: folder!, permissionProfile: picks.permission, text,
    ...extraFolders,
    ...(delegation && traits.local && !copilot && !child ? { delegation } : {}),
    ...withImages(images),
    ...(child ? { parent: { ref: child.defaults.parent, fork: forking } } : {}),
    ...(command === undefined ? {} : { command }),
  })
  // A session started takes the draft's folders with it, as the box's text goes.
  const dispatch = async (input: NewSession, voice?: VoiceStart): Promise<unknown> => {
    const { extraFolders, delegation } = kept
    const started = await (voice ? mode.onStart(input, voice) : mode.onStart(input))
    if (started !== HELD && started !== LOCAL) updateDraft(kept, {
      ...(!copilot && kept.extraFolders === extraFolders && { extraFolders: null }),
      ...(!copilot && kept.delegation === delegation && { delegation: undefined }),
    })
    return started
  }
  const destination = JSON.stringify([folder, picks.choice, picks.permission, child?.defaults.parent, forking, mode.interview, mode.pluginDraft])
  const folderCheck = useFolderCheck(mode.checkFolder, kept, destination, dispatch)
  // Add to a shift: the box's words to Night shift, in its folder (Scratch is none), on the model picked here (none
  // picked: the shift model, as on the Shifts page), linked to the thread a child session's box is in. Not on a provider
  // that runs nowhere on this Mac (the dot). Files and extra folders stay in the box: a shift item takes neither.
  const shift = mode.shift
  // Offered once the box has read its folders, as its folder picker shows: before that its folder is not yet known.
  const shellShift: ShellShift | undefined =
    shift && picks.ready && shiftable(picks.choice.provider)
      ? {
          ...shift,
          item: (text) => {
            if (!picks.folder || picks.folder === SCRATCH) throw new Error(NO_SHIFT_FOLDER)
            return { task: text, folder: picks.folder, ...(delegation && !child && { delegation }), ...shiftModelOf(picks.picked ? picks.choice : null), sourceRunId: shift.sourceRunId ?? null }
          },
        }
      : undefined
  return (
    <ComposerShell
      {...shell}
      confirmSend={mode.pluginDraft ? 'Send with context' : undefined}
      draft={kept}
      action={action}
      blocked={blocked ?? (mode.pluginDraft && !traits.local ? 'Choose a local provider.' : null) ?? interviewBlock ?? (localReview ? null : dotReason) ?? (traits.local && picks.ready && !picks.folder ? 'Choose a folder to start in' : null)}
      note={note ?? forkBlocked ?? forkNote}
      canSend={folder !== null}
      settingsError={picks.error}
      lead={(confirm) => (
        <>
          {child && (
            <HStack gap="gap-sm" align="center" justify="between" className={styles.lead}>
              <Text variant="body-sm" tone="secondary" as="span">
                {child.originalParent ? `New child session under ${child.originalParent}` : 'New child session in this card'}
              </Text>
              <Button hierarchy="ghost" size="xs" onClick={child.onCancel} disabled={sending}>
                Cancel
              </Button>
            </HStack>
          )}
          {folderCheck.suggested && picks.folder && traits.local && (
            <HStack gap="gap-sm" align="center" justify="between" className={styles.lead} role="status" wrap>
              <Text variant="body-sm" tone="secondary" as="span">
                This reads like work in {folderName(folderCheck.suggested)}
              </Text>
              {/* Folder names read exactly as on disk. */}
              <HStack gap="gap-xs" align="center" wrap>
                <Button hierarchy="secondary" size="xs" onClick={() => folderCheck.confirm(confirm, picks.setFolder)} disabled={sending}>
                  Start in {folderName(folderCheck.suggested)}
                </Button>
                <Button hierarchy="ghost" size="xs" onClick={() => folderCheck.confirm(confirm)} disabled={sending}>
                  Keep {folderName(picks.folder)}
                </Button>
              </HStack>
            </HStack>
          )}
        </>
      )}
      commands={{
        // A fork across providers starts with the parent's context around Chad's words, so it takes no slash command.
        target: traits.local && picks.folder && !forkAcross && !mode.interview && !mode.pluginDraft ? { provider: picks.choice.provider, folder: picks.folder } : null,
        // Its files all the same: the fork's first message is Chad's words inside the parent's context.
        files: traits.local && picks.folder ? { provider: picks.choice.provider, folder: picks.folder } : null,
        fileExtras: supportsExtraFolders ? extras : NO_FOLDERS,
        orbit: [{ command: ORBIT_COMMANDS.model, run: () => setModelRequest((n) => n + 1) }],
      }}
      onSend={(text, images, command) => folderCheck.start(newSession(text, images, command))}
      onVoiceStart={(text, images, retainWords) => folderCheck.start(newSession(text, images), { said: text }, retainWords)}
      shift={shellShift}
      folders={supportsExtraFolders ? folders.menu : undefined}
      pickers={
        <>
          {/* A child session never runs on a provider that keeps one conversation of its own (the dot). */}
          <ModelPicker choice={picks.choice} onChange={picks.setPicked} disabled={sending} openRequest={modelRequest} offerOneConversation={!child} offerCopilot={!mode.interview} />
          <EffortPicker
            compact
            model={picks.choice.model}
            provider={picks.choice.provider}
            effort={picks.choice.effort}
            disabled={sending}
            onPick={(effort) => picks.setPicked({ ...picks.choice, effort })}
          />
          {traits.local && (
            <>
              {!child && !copilot && <DelegationPicker choice={picks.choice} disabled={sending} strategy={delegation} onPick={(next) => updateDraft(kept, { delegation: next })} />}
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
              <PermissionPicker value={picks.permission} provider={picks.choice.provider} disabled={sending} onChange={picks.setPermission} />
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
          {supportsExtraFolders && folders.chips}
        </>
      }
    />
  )
}

/** A folder result and its controls belong to one draft revision in one composer destination. */
function useFolderCheck(
  checkFolder: StartComposerMode['checkFolder'],
  draft: Draft,
  destination: string,
  dispatch: (input: NewSession, voice?: VoiceStart) => Promise<unknown>,
) {
  const covered = useCovered()
  const scope = useMemo(() => ({}), [draft, destination, checkFolder, covered])
  const active = useRef<object | null>(null)
  useLayoutEffect(() => {
    active.current = covered ? null : scope
    return () => { active.current = null }
  }, [covered, scope])

  interface Checked {
    scope: object
    revision: number
    input: NewSession
    voice: VoiceStart | undefined
    suggested: string | null
  }
  const [shown, setShown] = useState<Checked | null>(null)
  const pending = useRef<Checked | null>(null)
  const show = useCallback((next: Checked | null) => {
    pending.current = next
    setShown(next)
  }, [])
  const unchanged = useDraftSnapshot(draft, () => shown?.revision === draft.revision)
  const isCurrent = (checked: Pick<Checked, 'scope' | 'revision'>) =>
    active.current === checked.scope && checked.revision === draft.revision
  const visible = !covered && unchanged && shown?.scope === scope
  useEffect(() => {
    if (shown && !visible && pending.current === shown) show(null)
  }, [shown, visible, show])
  const suggested = visible ? shown.suggested : null
  return {
    suggested,
    confirm: (submit: ConfirmSubmission, setFolder?: (folder: string) => void) => {
      // Recheck at click time too, in case React has not removed the old buttons yet.
      if (!suggested || !shown || pending.current !== shown || !isCurrent(shown) || draft.sending) return
      submit(shown.input.text, () => {
        if (!isCurrent(shown)) return Promise.resolve(HELD)
        show(null)
        if (setFolder) setFolder(suggested)
        return dispatch(setFolder ? { ...shown.input, folder: suggested } : shown.input, shown.voice)
      }, shown.voice !== undefined)
    },
    start: async (input: NewSession, said?: VoiceStart, retainWords?: () => void): Promise<unknown> => {
      const previous = pending.current
      const same = previous && previous.input.text === input.text && isCurrent(previous) ? previous : null
      const voice = said ?? same?.voice
      const capture = { scope, revision: draft.revision, input, voice }
      if (!isCurrent(capture)) return HELD
      const hold = (suggested: string | null) => {
        // Dictation becomes part of this draft only when it is held. Bind the controls to that revision.
        retainWords?.()
        show({ ...capture, revision: draft.revision, suggested })
      }
      if (checkFolder && PROVIDER_TRAITS[input.provider].local && same?.suggested !== null) {
        if (previous) show(null)
        let suggestedFolder: string | null
        try {
          suggestedFolder = await checkFolder(input.folder, input.text)
        } catch (err) {
          if (!isCurrent(capture)) return HELD
          hold(null)
          throw new Error(`Orbit could not check the folder (${errorMessage(err)}). Send again to start anyway.`)
        }
        if (!isCurrent(capture)) return HELD
        if (suggestedFolder) {
          hold(suggestedFolder)
          return HELD
        }
      }
      const started = await dispatch(input, voice)
      if (pending.current) show(null)
      return started
    },
  }
}

/** Home's remembered folder (null for none), which work added to a shift and Tasks' sends start in too. */
export const readHomeFolder = (settings: Settings): Promise<string | null> => settings.get(FOLDER_KEY)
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
  const { preferred, saved, hidden } = useAgents()
  // Follows the preferred agent and the default stored in Settings (detection can settle it after mount, and Settings can
  // change it under a covered board) until a model is picked here; a pick then stays, unless its provider is hidden (then
  // the preferred agent's).
  const [picked, setPicked] = useState<AgentChoice | null>(null)
  const choice = useShownChoice(
    picked ?? (child && findModel(child.model, child.provider) ? choiceForModel(child.model, child.fast, child, child.provider) : startingChoice(preferred, saved, child?.fast)),
    child !== null,
  )
  // Children begin in the parent's folder and interviews in Scratch. Neither changes Home's folder.
  const [localFolder, setLocalFolder] = useState(child?.folder ?? (mode.interview ? SCRATCH : null))
  const localPick = child !== null || mode.interview
  // Read once on mount: the caller may pass a fresh mode object, and fresh functions, each render.
  const { list: read, set: setRead } = useRecentFolders(mode.folders)
  const recentLoaded = read !== null
  const recent = read === null ? NO_FOLDERS : child?.folder && !read.includes(child.folder) ? [child.folder, ...read] : read
  const folder = useSettingsChoice<string | null>(mode.settings, null, localPick ? noFolder : readHomeFolder)
  const permission = useSettingsChoice<PermissionProfile>(mode.settings, 'auto', readPermission)

  return {
    choice,
    /** A model (or effort) was picked here and shows: the shown choice is Chad's, not the default's (or, hidden, the preferred agent's). */
    picked: picked !== null && !isHiddenProvider(hidden, picked.provider),
    setPicked,
    // The remembered folder only while it still exists (the recent list holds only folders that do, and every pick), or
    // Scratch, which always does; with neither (a fresh install), Scratch, so the first session needs no folder.
    folder: localPick
      ? (localFolder ?? recent[0] ?? null)
      : folder.value === SCRATCH || (folder.value !== null && recent.includes(folder.value))
        ? folder.value
        : (recent[0] ?? SCRATCH),
    recent,
    // Copilot maps the standard profile to manual approvals in its adapter.
    permission: choice.provider === 'copilot' ? 'auto' : permission.value,
    ready: recentLoaded && folder.ready,
    error: folder.error ?? (choice.provider === 'copilot' ? null : permission.error),
    setFolder: (next: string) => {
      if (next !== SCRATCH) setRead((list) => (list?.includes(next) ? list : [next, ...(list ?? [])]))
      if (localPick) setLocalFolder(next)
      else folder.write(next, [[FOLDER_KEY, next]])
    },
    setPermission: (next: PermissionProfile) => permission.write(next, [[PERMISSION_KEY, next]]),
  }
}
