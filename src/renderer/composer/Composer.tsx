import { Button, HStack, Text, Textarea, VStack } from '@orbit/design-system'
import { useContext, useEffect, useState } from 'react'
import type { Attachment } from '../../shared/attachments'
import { ORBIT_COMMANDS } from '../../shared/commands'
import { continueBlock, OUTSIDE_QUIET_MS, UNKNOWN_MODEL, type ContinueBlock } from '../../shared/outside'
import { STOPPING } from '../../shared/runs'
import { isActive, stopOwed } from '../../shared/status'
import type { AgentChoice, HandoffPacket, HandoffRequest, Run } from '../../shared/types'
import { AttachButton, AttachmentProblem, AttachmentStrip } from './Attachments'
import { HandoffPreview } from './HandoffPreview'
import { ModelPicker } from './ModelPicker'
import { recordSent, sentPrompts, usePromptHistory } from './promptHistory'
import { PROVIDER_LABEL, continueChoice, initialChoice, useShownChoice } from './send'
import type { SendAction } from './send'
import { useAction } from '../state/useAction'
import { useAgents } from '../state/useAgents'
import styles from './Composer.module.css'
import { useAttachments } from './useAttachments'
import { useDraftHolder } from './drafts'
import { RunSettings, type RunAgent } from './RunSettings'
import { SlashMenu } from './SlashMenu'
import { CommandList, FileList, useSlashMenu } from './useSlashMenu'

export interface ComposerProps {
  /** The goal a new run starts in: its `/` menu lists that provider's commands for the goal's folder. */
  goalId: string
  /** The run "Continue" goes to: the goal's most recent run. */
  lastRun: Run | null
  /** A run in this goal is starting or running; no new run may start until it stops. */
  busy: boolean
  /**
   * Resolves once delivered, with any attached files (empty when none); a rejection keeps both and shows the error.
   * `command` names the command a `/` menu row completed, when the text still calls it (main refuses it if it has gone).
   */
  onSend(action: SendAction, text: string, images: Attachment[], command?: string): Promise<void>
  /** Shown while the last run is working, or has a loop scheduled. */
  onStop?(): void
  /** What a handoff from this run would carry; fetched when Chad sends a new run on the other provider. */
  onPreviewHandoff(fromRunId: string): Promise<HandoffPacket>
  /** The last run's effort and speed, which can change while continuing it; absent: the locked picker shows its model only. */
  agent?: RunAgent
}

/**
 * The one composer, anchored under the goal. By default it continues the last run on that run's model, with the
 * picker locked. "New run" is the only way to start a run (and to change model or provider), and it is unavailable
 * while any run in the goal is working, so the composer never launches a second live run. One send at a time: the
 * button locks from the click until the send settles. The parent keys it by goal and last run, so a different last
 * run (one just started, or another goal) mounts a fresh composer that continues it.
 *
 * A new run on the other provider than the last run is a handoff: sending opens a preview of the context packet
 * first, and the run starts only from the preview's Send, with exactly the packet shown.
 *
 * Files of any type attach by paste, drop or the paperclip and go with the message; a message may be files alone.
 *
 * Typing `/` opens the menu of commands for the run it continues, or for the provider a new run starts on; on a new
 * run, `/model` opens the model picker.
 */
export function Composer({ goalId, lastRun, busy, onSend, onStop, onPreviewHandoff, agent }: ComposerProps) {
  const [text, setText] = useState('')
  const [newRun, setNewRun] = useState(lastRun === null)
  // With no run yet, a new run starts on the preferred agent, following it until a model is picked here. A new run
  // never starts on a hidden provider (shownChoice); continuing the last run keeps its own.
  const { preferred } = useAgents()
  const [picked, setPicked] = useState<AgentChoice | null>(null)
  const choice = useShownChoice(picked ?? initialChoice(lastRun, preferred))
  const [preview, setPreview] = useState<HandoffPacket | null>(null)
  // One send at a time: locks from the click until the work settles; a rejection keeps the text and shows the error.
  const { run, busy: sending, error } = useAction()
  const attachments = useAttachments(useDraftHolder(undefined))

  const starting = newRun || lastRun === null
  const shown = starting || !lastRun ? choice : continueChoice(lastRun)
  const working = lastRun !== null && isActive(lastRun.status)
  // Stop ends a turn running, and a loop scheduled between turns too; it stays offered for what a Stop could not stop.
  const stoppable = working || (lastRun !== null && stopOwed(lastRun, Date.now()))
  // An outside session Orbit only observes: continue waits until it is idle where it runs. (GoalView gives no Stop
  // for it: Orbit holds no process for it.)
  const blocked = useContinueBlock(starting ? null : lastRun)
  // Nothing goes into the run while its Stop is under way (main refuses it too).
  const stopping = !starting && lastRun?.stopping === true
  const canSend = attachments.canSend(text) && !sending && !(starting && busy) && !blocked && !stopping
  const handoffFrom = starting && lastRun && choice.provider !== lastRun.provider ? lastRun : null

  // `/model` is offered only while the model picker is live: on a new run. It opens the picker.
  const [modelRequest, setModelRequest] = useState(0)
  const slash = useSlashMenu({
    text,
    setText,
    // A handoff's first message is the instruction with its context packet, never a command: no menu there.
    target: handoffFrom ? null : starting || !lastRun ? { goalId, provider: choice.provider } : { runId: lastRun.id },
    // A handoff's instruction may name files all the same: the goal's folder, as the new run would start in.
    fileTarget: starting || !lastRun ? { goalId, provider: choice.provider } : { runId: lastRun.id },
    orbit: starting ? [{ command: ORBIT_COMMANDS.model, run: () => setModelRequest((n) => n + 1) }] : [],
    canSend,
    list: useContext(CommandList),
    files: useContext(FileList),
  })
  const history = usePromptHistory(sentPrompts, text, setText)

  const send = () => {
    if (!canSend) return
    slash.sendOrRun(text, () => {
      if (handoffFrom) {
        void run(async () => setPreview(await onPreviewHandoff(handoffFrom.id)))
        return
      }
      const action: SendAction =
        starting || !lastRun ? { kind: 'start', ...choice } : { kind: 'continue', runId: lastRun.id }
      const { images, done } = attachments.take()
      void run(async () => {
        const picked = slash.pickedFor(text)
        await (picked === undefined ? onSend(action, text.trim(), images) : onSend(action, text.trim(), images, picked))
        recordSent(text)
        setText('')
        done()
      })
    })
  }

  /** From the preview: the run starts with the packet shown. A rejection stays in the preview. */
  const sendHandoff = async (handoff: HandoffRequest) => {
    // The single-live-run rule holds while the preview is open too.
    if (busy) throw new Error('A run in this goal is still working')
    const { images, done } = attachments.take()
    await onSend({ kind: 'start', ...choice, handoff }, text.trim(), images)
    recordSent(text)
    setPreview(null)
    setText('')
    done()
  }

  const who = PROVIDER_LABEL[shown.provider]
  return (
    <VStack gap="gap-lg" {...attachments.surfaceProps(styles.composer)}>
      <AttachmentStrip attachments={attachments} disabled={sending} />
      <SlashMenu menu={slash} />
      <Textarea
        {...slash.boxProps}
        aria-label="Message"
        rows={3}
        className={styles.input}
        placeholder={starting ? `New ${who} run` : `Message ${who}`}
        onKeyDown={(e) => {
          // While the `/` menu is open, its keys are its own (Enter and Tab complete), but for the arrows while a
          // recalled prompt shows.
          if (history(e, slash.open) || slash.onKeyDown(e)) return
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            send()
          }
        }}
      />
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
      <AttachmentProblem attachments={attachments} />
      {(blocked || stopping) && (
        <Text variant="body-sm" tone="secondary">
          {blocked ? blocked.message : STOPPING}
        </Text>
      )}
      <HStack gap="gap-lg" align="center" justify="between">
        <HStack gap="gap-lg" align="center">
          <AttachButton attachments={attachments} disabled={sending} />
          {!starting && lastRun && agent ? (
            // Continuing the run: its model is fixed, its effort and speed are not.
            <RunSettings agent={agent} disabled={sending} />
          ) : (
            // A goal's runs are agent CLI sessions: the dot is one conversation of its own, never a goal's run.
            <ModelPicker
              choice={shown}
              onChange={setPicked}
              disabled={!starting || sending}
              openRequest={modelRequest}
              note={!starting && lastRun?.model === UNKNOWN_MODEL ? '(session model unknown)' : undefined}
            />
          )}
          {lastRun &&
            (newRun ? (
              <Button hierarchy="ghost" size="xs" disabled={sending} onClick={() => setNewRun(false)}>
                Continue last run
              </Button>
            ) : (
              <Button
                hierarchy="ghost"
                size="xs"
                disabled={busy || sending}
                title={busy ? 'A run in this goal is still working' : undefined}
                onClick={() => {
                  setPicked(null)
                  setNewRun(true)
                }}
              >
                New run
              </Button>
            ))}
        </HStack>
        <HStack gap="gap-lg" align="center">
          {stopping ? (
            // Stop is under way (a Claude run waits for the turn that cancels its loops): said, not offered again.
            <Button hierarchy="ghost" size="sm" disabled>
              {STOPPING}
            </Button>
          ) : (
            stoppable &&
            onStop && (
              <Button hierarchy="ghost" size="sm" onClick={onStop}>
                Stop
              </Button>
            )
          )}
          <Button hierarchy="primary" size="sm" disabled={!canSend} onClick={send}>
            {handoffFrom ? `Hand off to ${who}` : starting ? `Start with ${who}` : `Continue with ${who}`}
          </Button>
        </HStack>
      </HStack>
      <HandoffPreview
        to={who}
        instruction={text.trim()}
        packet={preview}
        onCancel={() => setPreview(null)}
        onSend={sendHandoff}
      />
    </VStack>
  )
}

/**
 * Why continuing `run` (an outside session Orbit only observes) must wait, or null. Main re-checks the record on
 * continue; this only says why the button is off, and turns it on again once the quiet period has passed.
 */
function useContinueBlock(run: Run | null): ContinueBlock | null {
  const [now, setNow] = useState(Date.now)
  const activity = run?.outside?.recordActivityAt
  const block = run ? continueBlock(run, now) : null
  const reason = block?.reason
  useEffect(() => {
    if (!activity || reason !== 'recent') return
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, Date.parse(activity) + OUTSIDE_QUIET_MS - Date.now()) + 50)
    return () => clearTimeout(timer)
  }, [activity, reason])
  return block
}
