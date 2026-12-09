import { Text } from '@orbit/design-system'
import { X } from 'lucide-react'
import { useRef } from 'react'
import type { ReactNode } from 'react'
import { isFile } from '../../shared/attachments'
import { imageDataUrl } from '../../shared/thread'
import { FileChip } from '../thread/SentAttachments'
import type { PendingAttachment } from './drafts'
import type { PendingAttachments } from './useAttachments'
import styles from './Attachments.module.css'

/**
 * The attached files as a row of small tiles above the text, each with its own remove button: an image as its
 * thumbnail, any other file as its icon and file name.
 */
export function AttachmentStrip({ attachments, disabled }: { attachments: PendingAttachments; disabled?: boolean }) {
  if (attachments.files.length === 0) return null
  // Images are numbered among themselves, so "Attached image 2" is the second image whatever files sit between.
  let imageIndex = 0
  return (
    <ul className={styles.strip} aria-label="Attached files">
      {attachments.files.map((file) => {
        const label = isFile(file) ? file.name : `image ${++imageIndex}`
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

/** One attached file's face: an image's thumbnail, or a file's icon and name (the full name on hover). */
function Tile({ file, label }: { file: PendingAttachment; label: string }) {
  if (isFile(file)) return <FileChip name={file.name} tile />
  return <img src={imageDataUrl(file.mediaType, file.data) ?? undefined} alt={`Attached ${label}`} decoding="async" className={styles.image} />
}

/**
 * The system's file picker behind a composer's "Attach files" (its `+` button, or that menu's row), for any file:
 * `open` shows it, and what is picked attaches. `input` is its hidden field, rendered once beside the button.
 */
export function useFilePicker(attachments: PendingAttachments): { open(): void; input: ReactNode } {
  const input = useRef<HTMLInputElement>(null)
  return {
    open: () => input.current?.click(),
    input: (
      <input
        ref={input}
        type="file"
        multiple
        accept={attachments.accept}
        hidden
        data-testid="attach-input"
        onChange={(e) => {
          attachments.add(Array.from(e.target.files ?? []))
          // The same file can be picked again after it is removed.
          e.target.value = ''
        }}
      />
    ),
  }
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
