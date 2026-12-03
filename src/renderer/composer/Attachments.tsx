import { Button, Text } from '@orbit/design-system'
import { Paperclip, X } from 'lucide-react'
import { useRef } from 'react'
import { ATTACHMENT_MEDIA_TYPES, isPdf } from '../../shared/attachments'
import { imageDataUrl } from '../../shared/thread'
import { FileChip } from '../thread/SentAttachments'
import type { PendingAttachment, PendingAttachments } from './useAttachments'
import styles from './Attachments.module.css'

/**
 * The attached files as a row of small tiles above the text, each with its own remove button: an image as its
 * thumbnail, a PDF as its icon and file name.
 */
export function AttachmentStrip({ attachments, disabled }: { attachments: PendingAttachments; disabled?: boolean }) {
  if (attachments.files.length === 0) return null
  // Images are numbered among themselves, so "Attached image 2" is the second image whatever PDFs sit between.
  let imageIndex = 0
  return (
    <ul className={styles.strip} aria-label="Attached files">
      {attachments.files.map((file) => {
        const label = isPdf(file) ? file.name : `image ${++imageIndex}`
        return (
          <li key={file.id} className={styles.thumb}>
            <Tile file={file} label={label} />
            <button
              type="button"
              aria-label={`Remove ${label}`}
              className={styles.remove}
              disabled={disabled}
              onClick={() => attachments.remove(file.id)}
            >
              <X size={12} strokeWidth={2.5} aria-hidden />
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/** One attached file's face: an image's thumbnail, or a PDF's icon and name (the full name on hover). */
function Tile({ file, label }: { file: PendingAttachment; label: string }) {
  if (isPdf(file)) return <FileChip name={file.name} tile />
  return <img src={imageDataUrl(file.mediaType, file.data) ?? undefined} alt={`Attached ${label}`} decoding="async" className={styles.image} />
}

/** The paperclip in a composer's control row: opens the file picker for every type that can be attached. */
export function AttachButton({ attachments, disabled }: { attachments: PendingAttachments; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <Button
        hierarchy="ghost"
        size="sm"
        iconOnly
        startIcon={<Paperclip />}
        aria-label="Attach files"
        title="Attach files"
        disabled={disabled}
        onClick={() => input.current?.click()}
      />
      <input
        ref={input}
        type="file"
        accept={ATTACHMENT_MEDIA_TYPES.join(',')}
        multiple
        hidden
        data-testid="attach-input"
        onChange={(e) => {
          attachments.add(Array.from(e.target.files ?? []))
          // The same file can be picked again after it is removed.
          e.target.value = ''
        }}
      />
    </>
  )
}

/** Why a file was not attached, under the composer. */
export function AttachmentProblem({ attachments, className }: { attachments: PendingAttachments; className?: string }) {
  if (!attachments.problem) return null
  return (
    <Text variant="body-sm" tone="system-destructive" role="alert" className={className}>
      {attachments.problem}
    </Text>
  )
}
