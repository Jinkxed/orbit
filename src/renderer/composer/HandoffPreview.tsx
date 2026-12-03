import { Button, HStack, Stack, Tag, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { SHORT_HASH } from '../../shared/handoffText'
import type { HandoffPacket, HandoffRequest } from '../../shared/types'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { MadeBy } from '../goal/Generated'
import shared from '../goal/shared.module.css'
import { useAction } from '../state/useAction'
import { FileIcon } from '../theme/icons'
import styles from './HandoffPreview.module.css'

export interface HandoffPreviewProps {
  /** The agent receiving the handoff, e.g. "Codex". */
  to: string
  /** Chad's message; it goes first, ahead of the context. */
  instruction: string
  /** The packet to preview; the dialog is open while it is set. */
  packet: HandoffPacket | null
  onCancel(): void
  /** Starts the run with this packet minus what was removed. A rejection keeps the dialog open with the error. */
  onSend(request: HandoffRequest): Promise<void>
}

/**
 * What the next agent receives before it starts: Chad's message, then the goal's decisions, open questions and
 * files. Decisions and files can be left out; the files sent are exactly the versions shown here.
 */
export function HandoffPreview({ to, instruction, packet, onCancel, onSend }: HandoffPreviewProps) {
  return (
    <Dialog.Root open={packet !== null} onOpenChange={(open) => !open && onCancel()}>
      <DialogPortal>
        <Dialog.Overlay className={dialog.overlay} />
        <Dialog.Content className={`${dialog.content} ${styles.content}`}>
          {/* Mounted only while open, so every preview starts with nothing removed. */}
          {packet && <PreviewBody to={to} instruction={instruction} packet={packet} onSend={onSend} />}
        </Dialog.Content>
      </DialogPortal>
    </Dialog.Root>
  )
}

export function toggle(set: Set<string>, id: string): Set<string> {
  const next = new Set(set)
  if (!next.delete(id)) next.add(id)
  return next
}

/** Unconfirmed decisions a connector lookup found: their text came from outside the run, so they start removed. */
export const lookupCandidates = (packet: Pick<HandoffPacket, 'decisions'>): Set<string> =>
  new Set(packet.decisions.filter((d) => d.source === 'lookup' && d.madeBy === 'generated').map((d) => d.id))

function PreviewBody({ to, instruction, packet, onSend }: Omit<HandoffPreviewProps, 'packet' | 'onCancel'> & { packet: HandoffPacket }) {
  const [removedDecisions, setRemovedDecisions] = useState<Set<string>>(() => lookupCandidates(packet))
  const [removedFiles, setRemovedFiles] = useState<Set<string>>(new Set())
  // One send at a time, as in the composer; a rejection keeps the dialog open with the error.
  const { run, busy: sending, error } = useAction()
  const empty = packet.decisions.length + packet.openQuestions.length + packet.files.length === 0

  const send = () =>
    void run(() =>
      onSend({
        fromRunId: packet.fromRunId,
        removed: { decisionIds: [...removedDecisions], versionIds: [...removedFiles] },
        // Everything shown goes back, so main sends exactly this preview and nothing that appeared since.
        decisions: packet.decisions.map((d) => ({ id: d.id, text: d.text, madeBy: d.madeBy })),
        questionIds: packet.openQuestions.map((q) => q.id),
        files: packet.files.map((f) => ({ versionId: f.versionId, sha256: f.sha256, changedSince: f.changedSince })),
      }),
    )

  return (
    <VStack gap="padding-2xl">
      <VStack gap="gap-sm">
        <Dialog.Title asChild>
          <Text variant="heading-h3" as="h2">
            Hand off to {to}
          </Text>
        </Dialog.Title>
        <Dialog.Description asChild>
          <Text variant="body-sm" tone="secondary">
            {to} gets your message first, then this context from the goal.
          </Text>
        </Dialog.Description>
      </VStack>

      <div className={styles.body}>
        <Section title="Your message">
          <Text variant="body-md" className={shared.verbatim}>
            {instruction}
          </Text>
        </Section>

        <Section title="Goal">
          <Text variant="body-md" className={shared.verbatim}>
            {packet.objective}
          </Text>
        </Section>

        {packet.decisions.length > 0 && (
          <Section title="Decisions">
            <ul aria-label="Decisions" className={shared.list}>
              {packet.decisions.map((d) => {
                const removed = removedDecisions.has(d.id)
                return (
                  <Row
                    key={d.id}
                    removed={removed}
                    kind="decision"
                    name={d.text}
                    onToggle={() => setRemovedDecisions((s) => toggle(s, d.id))}
                  >
                    <Text variant="body-md" tone={removed ? 'tertiary' : 'primary'} className={`${shared.verbatim} ${styles.itemText}`}>
                      {d.text}
                    </Text>
                    <MadeBy decision={d} />
                  </Row>
                )
              })}
            </ul>
          </Section>
        )}

        {packet.openQuestions.length > 0 && (
          <Section title="Open questions">
            <ul aria-label="Open questions" className={shared.list}>
              {packet.openQuestions.map((q) => (
                <li key={q.id}>
                  <Text variant="body-md" className={shared.verbatim}>
                    {q.text}
                  </Text>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {packet.files.length > 0 && (
          <Section title="Files">
            <ul aria-label="Files" className={shared.list}>
              {packet.files.map((f) => {
                const removed = removedFiles.has(f.versionId)
                return (
                  <Row
                    key={f.versionId}
                    removed={removed}
                    kind="file"
                    name={f.path}
                    onToggle={() => setRemovedFiles((s) => toggle(s, f.versionId))}
                  >
                    <Text variant="body-md" tone={removed ? 'tertiary' : 'primary'} className={`${shared.verbatim} ${styles.itemText}`}>
                      {f.path}
                    </Text>
                    <Hash sha256={f.sha256} />
                    {f.changedSince && (
                      <Tag color="warning">
                        Changed since
                      </Tag>
                    )}
                  </Row>
                )
              })}
            </ul>
          </Section>
        )}

        {empty && (
          <Text variant="body-sm" tone="tertiary">
            No decisions, open questions or files recorded for this goal yet.
          </Text>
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
          Send
        </Button>
      </HStack>
    </VStack>
  )
}

/** A file version's short hash; the full hash shows on hover. */
export function Hash({ sha256 }: { sha256: string }) {
  return (
    <Text variant="body-xs" tone="tertiary" className={styles.hash} title={sha256 || undefined}>
      {sha256.slice(0, SHORT_HASH)}
    </Text>
  )
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.section}>
      <Text variant="body-emphasis-sm" as="h3" className={styles.heading}>
        {title}
      </Text>
      {children}
    </section>
  )
}

/**
 * One removable item. The item's own text is never a button label; it only names the button for assistive tech.
 * Without onToggle the item is fixed as it is, with no button.
 */
export function Row({
  removed,
  kind,
  name,
  onToggle,
  children,
}: {
  removed: boolean
  kind: 'decision' | 'file'
  name: string
  onToggle?(): void
  children: ReactNode
}) {
  return (
    <li className={removed ? `${styles.row} ${styles.removed}` : styles.row}>
      <Stack direction="row" gap="gap-sm" align="center" wrap className={styles.rowText}>
        {kind === 'file' && <FileIcon path={name} />}
        {children}
      </Stack>
      {onToggle && (
        <Button hierarchy="ghost" size="xs" aria-label={`${removed ? 'Include' : 'Remove'} ${kind}: ${name}`} onClick={onToggle}>
          {removed ? 'Include' : 'Remove'}
        </Button>
      )}
    </li>
  )
}
