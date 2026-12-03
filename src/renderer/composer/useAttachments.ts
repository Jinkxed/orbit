import { useCallback, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent } from 'react'
import {
  attachmentKind,
  base64Bytes,
  cleanFileName,
  FILES_TOO_LARGE,
  isAttachmentMediaType,
  MAX_ATTACHMENTS,
  MAX_MESSAGE_FILE_BYTES,
  PDF_MEDIA_TYPE,
  sizeLimit,
  TOO_MANY_FILES,
  UNSUPPORTED_FILE,
} from '../../shared/attachments'
import type { Attachment, AttachmentKind } from '../../shared/attachments'
import styles from './Attachments.module.css'

/**
 * A file attached to the message being written: what is sent (a PDF with its file name), with an id for its tile and
 * its remove button.
 */
export type PendingAttachment = Attachment & { id: number }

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

/**
 * The files (images and PDFs) attached to one composer's message, shared by every composer that talks to an agent.
 * Files come from a paste or a drop on the composer surface, or from the file picker; each is checked (type, its type's
 * sizeLimit, at most MAX_ATTACHMENTS and MAX_MESSAGE_FILE_BYTES per message) and read to base64 before its tile shows. A rejected file is left out
 * and `problem` says why, until the next attach or removal.
 *
 * A composer spreads `surfaceProps` on its surface, asks `canSend` whether its message may go, and sends what `take`
 * hands it, calling `done` once the send succeeds.
 */
export function useAttachments() {
  const [files, setFiles] = useState<PendingAttachment[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [dragging, setDragging] = useState(false)
  const nextId = useRef(0)
  // The attached files and the count and bytes still being read, as refs: the per-message limits count both at once,
  // so two quick pastes cannot both pass them before React re-renders.
  const list = useRef<PendingAttachment[]>([])
  const inFlight = useRef({ count: 0, bytes: 0 })
  const commit = (next: PendingAttachment[]) => {
    list.current = next
    setFiles(next)
  }

  const add = useCallback((files: File[]) => {
    let reason: string | null = null
    const accepted: { file: File; kind: AttachmentKind }[] = []
    const before = list.current.reduce((n, f) => n + base64Bytes(f.data), inFlight.current.bytes)
    let bytes = before
    for (const file of files) {
      const mediaType = file.type
      if (!isAttachmentMediaType(mediaType)) {
        reason = UNSUPPORTED_FILE
        continue
      }
      const limit = sizeLimit(mediaType)
      if (file.size > limit.bytes) reason = limit.reason
      else if (list.current.length + inFlight.current.count + accepted.length >= MAX_ATTACHMENTS) reason = TOO_MANY_FILES
      else if (bytes + file.size > MAX_MESSAGE_FILE_BYTES) reason = FILES_TOO_LARGE
      else {
        bytes += file.size
        accepted.push({ file, kind: mediaType === PDF_MEDIA_TYPE ? { mediaType, name: cleanFileName(file.name) } : { mediaType } })
      }
    }
    setProblem(reason)
    if (accepted.length === 0) return
    const batch = { count: accepted.length, bytes: bytes - before }
    inFlight.current = { count: inFlight.current.count + batch.count, bytes: inFlight.current.bytes + batch.bytes }
    setReading(true)
    // Read together and added together, so the tiles keep the order the files came in.
    void Promise.allSettled(accepted.map(({ file }) => readDataUrl(file))).then((results) => {
      const read: PendingAttachment[] = []
      results.forEach((r, i) => {
        const data = r.status === 'fulfilled' ? r.value.slice(r.value.indexOf(',') + 1) : ''
        if (!data) return
        read.push({ ...accepted[i]!.kind, data, id: nextId.current++ })
      })
      if (read.length < results.length) setProblem('A file could not be read')
      commit([...list.current, ...read])
      inFlight.current = { count: inFlight.current.count - batch.count, bytes: inFlight.current.bytes - batch.bytes }
      setReading(inFlight.current.count > 0)
    })
  }, [])

  const remove = useCallback((id: number) => {
    commit(list.current.filter((i) => i.id !== id))
    setProblem(null)
  }, [])

  /**
   * What a send carries now, and `done` to call once it is delivered: it clears those files (any attached while the
   * send was in flight stay) and the last problem.
   */
  const take = useCallback(() => {
    const taken = new Set(list.current)
    return {
      images: [...taken].map((a): Attachment => ({ ...attachmentKind(a), data: a.data })),
      done: () => {
        commit(list.current.filter((i) => !taken.has(i)))
        setProblem(null)
      },
    }
  }, [])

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
    /** The message may go: it has text or files, and no file is still being read (so none is left behind). */
    canSend: (text: string) => (text.trim().length > 0 || files.length > 0) && !reading,
    /** Props for the composer surface: its class (with the drop state while files are dragged over) and handlers. */
    surfaceProps: (baseClass: string) => ({ className: dragging ? `${baseClass} ${styles.dropping}` : baseClass, ...handlers }),
  }
}

export type PendingAttachments = ReturnType<typeof useAttachments>
