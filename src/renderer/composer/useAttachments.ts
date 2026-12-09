import { useCallback, useMemo, useState } from 'react'
import type { ClipboardEvent, DragEvent } from 'react'
import {
  attachmentKind,
  base64Bytes,
  FILES_TOO_LARGE,
  IMAGE_MEDIA_TYPES,
  isFile,
  isImageMediaType,
  kindOf,
  MAX_ATTACHMENTS,
  MAX_MESSAGE_FILE_BYTES,
  sizeLimit,
  TASKS_IMAGES_ONLY,
  TOO_MANY_FILES,
} from '../../shared/attachments'
import type { Attachment, AttachmentKind } from '../../shared/attachments'
import styles from './Attachments.module.css'
import { updateDraft, useDraftValue } from './drafts'
import type { Draft, PendingAttachment } from './drafts'

/** The file as a data URL, read with FileReader. */
function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read'))
    reader.readAsDataURL(file)
  })
}

/** The files a paste carries: its file list, else its file items (some sources only fill one of the two). */
function pastedFiles(data: DataTransfer): File[] {
  const files = Array.from(data.files ?? [])
  if (files.length > 0) return files
  return Array.from(data.items ?? [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((f): f is File => f !== null)
}

const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')

// Tile ids, unique across composers: a draft's files outlive the composer that attached them.
let nextId = 0

/**
 * The files (images, PDFs, any other file) attached to one composer's message, shared by every composer that talks to
 * an agent. Files come from a paste or a drop on the composer surface, or from the file picker; each is checked (its
 * type's sizeLimit, at most MAX_ATTACHMENTS and MAX_MESSAGE_FILE_BYTES per message) and read to base64 before its tile
 * shows. A rejected file is left out and `problem` says why, until the next attach or removal.
 *
 * A composer spreads `surfaceProps` on its surface, asks `canSend` whether its message may go, and sends what `take`
 * hands it, calling `done` once the send succeeds.
 *
 * The files, the reads in flight and the problem live in the composer's draft (useDraftHolder), so a draft that
 * outlives its box brings them back when the box mounts again, and a read or a send that finishes after the box has
 * gone lands in whichever box shows it. They are read from the draft, not React state, when checked: the per-message
 * limits count the files and the reads in flight at once, so two quick pastes cannot both pass them before React
 * re-renders.
 *
 * `imagesOnly` (Tasks, whose session reads only images): any other file is left out with TASKS_IMAGES_ONLY, and the
 * picker offers images only.
 */
export function useAttachments(kept: Draft, { imagesOnly = false }: { imagesOnly?: boolean } = {}) {
  const files = useDraftValue(kept, 'files')
  const reading = useDraftValue(kept, 'reading').count > 0
  const problem = useDraftValue(kept, 'problem')
  const [dragging, setDragging] = useState(false)

  const add = useCallback(
    (files: File[]) => {
      let reason: string | null = null
      const accepted: { file: File; kind: AttachmentKind }[] = []
      const before = kept.files.reduce((n, f) => n + base64Bytes(f.data), kept.reading.bytes)
      let bytes = before
      for (const file of files) {
        const kind = kindOf(file)
        const limit = sizeLimit(kind.mediaType)
        if (imagesOnly && !isImageMediaType(kind.mediaType)) reason = TASKS_IMAGES_ONLY
        else if (file.size > limit.bytes) reason = limit.reason
        else if (kept.files.length + kept.reading.count + accepted.length >= MAX_ATTACHMENTS) reason = TOO_MANY_FILES
        else if (bytes + file.size > MAX_MESSAGE_FILE_BYTES) reason = FILES_TOO_LARGE
        else {
          bytes += file.size
          accepted.push({ file, kind })
        }
      }
      if (accepted.length === 0) return updateDraft(kept, { problem: reason })
      const batch = { count: accepted.length, bytes: bytes - before }
      const reads = (sign: 1 | -1) => ({
        count: kept.reading.count + sign * batch.count,
        bytes: kept.reading.bytes + sign * batch.bytes,
      })
      updateDraft(kept, { problem: reason, reading: reads(1) })
      // Read together and added together, so the tiles keep the order the files came in.
      void Promise.allSettled(accepted.map(({ file }) => readDataUrl(file))).then((results) => {
        const read: PendingAttachment[] = []
        results.forEach((r, i) => {
          if (r.status !== 'fulfilled') return
          const { kind } = accepted[i]!
          const data = r.value.slice(r.value.indexOf(',') + 1)
          // An empty file is a file (an empty .env, say); an image with no bytes is no image.
          if (!data && !isFile(kind)) return
          read.push({ ...kind, data, id: nextId++ })
        })
        updateDraft(kept, {
          files: [...kept.files, ...read],
          reading: reads(-1),
          ...(read.length < results.length && { problem: 'A file could not be read' }),
        })
      })
    },
    [kept, imagesOnly],
  )

  const remove = useCallback(
    (id: number) => {
      updateDraft(kept, { files: kept.files.filter((i) => i.id !== id), problem: null })
    },
    [kept],
  )

  /**
   * What a send carries now, and `done` to call once it is delivered: it clears those files (any attached while the
   * send was in flight stay) and the last problem.
   */
  const take = useCallback(() => {
    const taken = new Set(kept.files)
    return {
      images: [...taken].map((a): Attachment => ({ ...attachmentKind(a), data: a.data })),
      done: () => {
        updateDraft(kept, { files: kept.files.filter((i) => !taken.has(i)), problem: null })
      },
    }
  }, [kept])

  // Handlers for the composer surface: files on the clipboard attach (text on it still pastes as usual), files
  // dragged over it show the drop state, and dropped ones attach.
  const handlers = useMemo(
    () => ({
      onPaste: (e: ClipboardEvent) => {
        const files = pastedFiles(e.clipboardData)
        if (files.length === 0) return
        // The paste is only the files when its text is nothing but their names (a file copied in Finder carries its
        // name as text): then nothing else should land in the box. Other text alongside still pastes.
        const names = new Set(files.map((f) => f.name))
        const text = e.clipboardData.getData('text/plain')
        if (text.split('\n').map((l) => l.trim()).every((l) => !l || names.has(l))) e.preventDefault()
        add(files)
      },
      onDragEnter: (e: DragEvent) => {
        if (!carriesFiles(e)) return
        e.preventDefault()
        setDragging(true)
      },
      onDragOver: (e: DragEvent) => {
        if (!carriesFiles(e)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
      },
      onDragLeave: (e: DragEvent) => {
        // Moving onto a child is not leaving the surface.
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
        setDragging(false)
      },
      onDrop: (e: DragEvent) => {
        if (!carriesFiles(e)) return
        e.preventDefault()
        setDragging(false)
        add(Array.from(e.dataTransfer.files))
      },
    }),
    [add],
  )

  return {
    files,
    problem,
    add,
    remove,
    take,
    /** The file types the picker offers: undefined for any file. */
    accept: imagesOnly ? IMAGE_MEDIA_TYPES.join(',') : undefined,
    /** The message may go: it has text or files, and no file is still being read (so none is left behind). */
    canSend: (text: string) => (text.trim().length > 0 || files.length > 0) && !reading,
    /** Props for the composer surface: its class (with the drop state while files are dragged over) and handlers. */
    surfaceProps: (baseClass: string) => ({ className: dragging ? `${baseClass} ${styles.dropping}` : baseClass, ...handlers }),
  }
}

export type PendingAttachments = ReturnType<typeof useAttachments>
