import { plural } from '../../shared/text'
import { Button, Field, HStack, Tag, Text, Textarea, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { useState } from 'react'
import type { ReactNode } from 'react'
import type { AgentChoice, CompareKind, CompareRequest, OpinionPacket, ReviewPacket } from '../../shared/types'
import { Hash, Row, Section, lookupCandidates, toggle } from '../composer/HandoffPreview'
import preview from '../composer/HandoffPreview.module.css'
import { ModelPicker } from '../composer/ModelPicker'
import { PROVIDER_LABEL, useShownChoice } from '../composer/send'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { MadeBy } from '../goal/Generated'
import shared from '../goal/shared.module.css'
import { useAction } from '../state/useAction'
import { FileIcon } from '../theme/icons'
import styles from './ComparePreview.module.css'

export interface ComparePreviewProps {
  kind: CompareKind
  /** The packet to preview: an OpinionPacket for a second opinion, a ReviewPacket for a review. Open while mounted. */
  packet: OpinionPacket | ReviewPacket
  /** The agent the preview starts on: the other provider than the compared run, at its default model and effort. */
  defaultChoice: AgentChoice
  onCancel(): void
  /** Starts the comparison. A rejection keeps the dialog open with the error; a retry sends the same requestId. */
  onSend(req: CompareRequest): Promise<void>
}

export const FOLDER_NOTE: Record<OpinionPacket['folder'], string> = {
  fresh: "Runs in a clean folder with copies of the source files, so it cannot see the first answer's files",
  answered: 'Runs in the original folder (the first answer wrote no files)',
}

const CHANGED_NOTE = 'Changed since recorded; left out'
const IN_PLACE_NOTE = 'These files stay readable in the original folder'

/** SHA-256 hex of text as UTF-8, matching main's hash of the stored answer. */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * What a second opinion or review sends before it starts. A second opinion shows what goes out and what is withheld
 * (never the first answer itself); a review shows the exact answer text or file version under review. Decisions can
 * be left out; the request carries everything shown so main can reject when a kept item changed since.
 */
export function ComparePreview({ kind, packet, defaultChoice, onCancel, onSend }: ComparePreviewProps) {
  const title = kind === 'review' ? 'Review' : 'Second opinion'
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onCancel()}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${preview.content}`}>
          {/* Mounted only while open: every opening starts with nothing removed, the default agent and a new requestId. */}
          <PreviewBody kind={kind} title={title} packet={packet} defaultChoice={defaultChoice} onSend={onSend} />
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}

function PreviewBody({
  kind,
  title,
  packet,
  defaultChoice,
  onSend,
}: Omit<ComparePreviewProps, 'onCancel'> & { title: string }) {
  // The packet's shape says which it is; kind always agrees with it.
  const opinion = 'answeredRunId' in packet ? packet : null
  const review = 'answeredRunId' in packet ? null : packet
  // Files changed since recorded start (and stay) left out: main rejects a kept file that no longer matches.
  // In the original folder the agent can read every file there, so leaving one out of the list withholds nothing.
  const inPlace = opinion?.folder === 'answered'
  const [changed] = useState(() => new Set((opinion?.files ?? []).filter((f) => f.changedSince).map((f) => f.versionId)))
  const [requestId] = useState(() => crypto.randomUUID())
  const [picked, setChoice] = useState<AgentChoice>(defaultChoice)
  // A pick whose provider is hidden meanwhile answers on the preferred agent instead.
  const choice = useShownChoice(picked)
  const [note, setNote] = useState('')
  const [removedDecisions, setRemovedDecisions] = useState<Set<string>>(() => lookupCandidates(packet))
  const [removedFiles, setRemovedFiles] = useState<Set<string>>(changed)
  // One send at a time; a rejection keeps the dialog open with the error.
  const { run, busy: sending, error } = useAction()
  const who = PROVIDER_LABEL[choice.provider]

  const send = () =>
    void run(async () => {
      const files = opinion
        ? opinion.files.map((f) => ({ versionId: f.versionId, sha256: f.sha256, changedSince: f.changedSince }))
        : review?.file
          ? [{ versionId: review.file.versionId, sha256: review.file.sha256, changedSince: false }]
          : []
      // The hash of exactly the answer text shown here; main rejects the start when the stored answer differs.
      const answerSha256 = review && review.answerText !== null ? await sha256Hex(review.answerText) : null
      // Likewise the question a second opinion answers: main rejects the start when it is not this one any more.
      const questionSha256 = opinion ? await sha256Hex(opinion.question) : null
      await onSend({
        requestId,
        kind,
        target: 'answeredRunId' in packet ? { kind: 'answer', runId: packet.answeredRunId } : packet.target,
        ...choice,
        note,
        removed: { decisionIds: [...removedDecisions], versionIds: [...removedFiles] },
        // Everything shown goes back, removed or not, so main sends exactly this preview.
        shown: {
          decisions: packet.decisions.map((d) => ({ id: d.id, text: d.text, madeBy: d.madeBy })),
          files,
          answerSha256,
          questionSha256,
        },
      })
    })

  const decisions = packet.decisions.length > 0 && (
    <Part label="Decisions">
      <ul aria-label="Decisions" className={shared.list}>
        {packet.decisions.map((d) => {
          const removed = removedDecisions.has(d.id)
          return (
            <Row key={d.id} removed={removed} kind="decision" name={d.text} onToggle={() => setRemovedDecisions((s) => toggle(s, d.id))}>
              <Text variant="body-md" tone={removed ? 'tertiary' : 'primary'} className={`${shared.verbatim} ${preview.itemText}`}>
                {d.text}
              </Text>
              <MadeBy decision={d} />
            </Row>
          )
        })}
      </ul>
    </Part>
  )

  return (
    <VStack gap="padding-2xl">
      <VStack gap="gap-sm">
        <Dialog.Title asChild>
          <Text variant="heading-h3" as="h2">
            {title}
          </Text>
        </Dialog.Title>
        <Dialog.Description asChild>
          <Text variant="body-sm" tone="secondary">
            {opinion
              ? `${who} answers the same question without seeing the first answer.`
              : review?.file
                ? `${who} reviews this exact version of the file.`
                : `${who} reviews this exact answer against what it was asked.`}
          </Text>
        </Dialog.Description>
      </VStack>

      <VStack gap="padding-2xl">
        <HStack gap="gap-lg" align="center">
          <Text variant="body-title-sm" as="span">
            Agent
          </Text>
          <ModelPicker choice={choice} onChange={setChoice} disabled={sending} />
        </HStack>
        <Field label={opinion ? 'Note (optional)' : 'Instructions'}>
          <Textarea
            rows={2}
            className={styles.input}
            placeholder={opinion ? `Anything ${who} should know` : `What ${who} should look for`}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
      </VStack>

      <div className={preview.body}>
        <Section title="What goes out">
          <Part label="Goal">
            <Text variant="body-md" className={shared.verbatim}>
              {packet.objective}
            </Text>
          </Part>

          {opinion && (
            <>
              <Part label="Question">
                <Text variant="body-md" className={shared.verbatim}>
                  {opinion.question}
                </Text>
              </Part>
              {decisions}
              {opinion.files.length > 0 && (
                <Part label="Source files">
                  <ul aria-label="Source files" className={shared.list}>
                    {opinion.files.map((f) => {
                      const removed = removedFiles.has(f.versionId)
                      const locked = changed.has(f.versionId)
                      return (
                        <Row
                          key={f.versionId}
                          removed={removed}
                          kind="file"
                          name={f.path}
                          onToggle={locked || inPlace ? undefined : () => setRemovedFiles((s) => toggle(s, f.versionId))}
                        >
                          <Text variant="body-md" tone={removed ? 'tertiary' : 'primary'} className={`${shared.verbatim} ${preview.itemText}`}>
                            {f.path}
                          </Text>
                          <Hash sha256={f.sha256} />
                          {locked && (
                            <Tag color="warning">
                              {CHANGED_NOTE}
                            </Tag>
                          )}
                        </Row>
                      )
                    })}
                  </ul>
                  {inPlace && (
                    <Text variant="body-sm" tone="secondary">
                      {IN_PLACE_NOTE}
                    </Text>
                  )}
                </Part>
              )}
              <Text variant="body-sm" tone="secondary">
                {FOLDER_NOTE[opinion.folder]}
              </Text>
            </>
          )}

          {review && (
            <>
              {review.file ? (
                <Part label="File under review">
                  <HStack gap="gap-sm" align="center" wrap>
                    <FileIcon path={review.file.path} />
                    <Text variant="body-md" className={shared.verbatim}>
                      {review.file.path}
                    </Text>
                    <Hash sha256={review.file.sha256} />
                  </HStack>
                </Part>
              ) : (
                <Part label="Answer under review">
                  <div role="region" aria-label="Answer under review" tabIndex={0} className={styles.answer}>
                    <Text variant="body-md" className={`${shared.verbatim} ${styles.answerText}`}>
                      {review.answerText}
                    </Text>
                  </div>
                </Part>
              )}
              <Part label="Requirement">
                <Text variant="body-md" className={shared.verbatim}>
                  {review.requirement}
                </Text>
              </Part>
              {decisions}
            </>
          )}
        </Section>

        {opinion && (
          <Section title="Withheld">
            <ul aria-label="Withheld" className={shared.list}>
              <li>
                <Text variant="body-md">The first answer</Text>
              </li>
              <li>
                <Text variant="body-md">{plural(opinion.withheld.decisions, 'decision from it', 'decisions from it')}</Text>
              </li>
              <li>
                <Text variant="body-md">{plural(opinion.withheld.files, 'file it wrote', 'files it wrote')}</Text>
              </li>
            </ul>
          </Section>
        )}
      </div>

      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
      <HStack gap="gap-lg" justify="end">
        <Dialog.Close asChild>
          <Button hierarchy="ghost" size="sm">
            Cancel
          </Button>
        </Dialog.Close>
        <Button hierarchy="primary" size="sm" disabled={sending} onClick={send}>
          {opinion ? 'Get second opinion' : 'Request review'}
        </Button>
      </HStack>
    </VStack>
  )
}

/** One labeled part of what goes out. */
function Part({ label, children }: { label: string; children: ReactNode }) {
  return (
    <VStack gap="gap-sm">
      <Text variant="body-xs" tone="tertiary">
        {label}
      </Text>
      {children}
    </VStack>
  )
}
