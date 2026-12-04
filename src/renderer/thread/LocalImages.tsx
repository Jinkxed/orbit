import { Button, HStack, Text, VStack } from '@orbit/design-system'
import * as Dialog from '@radix-ui/react-dialog'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { createContext, useCallback, useContext, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { errorMessage } from '../../shared/errors'
import { imageKey, localImageUrl } from '../../shared/localImages'
import type { LocalImageRef } from '../../shared/localImages'
import { basename } from '../../shared/text'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import shared from '../goal/shared.module.css'
import { OpenLink } from '../openExternal'
import styles from './LocalImages.module.css'

/** Opens a link to a file (OpenLink's shape): the link as written, and the folder a relative one is in. */
type OpenFile = (href: string, folder: string | null) => void

/** Opens the viewer on the thumbnail clicked; the app's ImageViewer provides it around every page. */
const ShowImage = createContext<(thumb: HTMLElement) => void>(() => {})

/**
 * Marks a page whose thumbnails the viewer steps through (a thread, a goal's page); without one, the clicked row's.
 * Pages stay mounted, hidden, under Settings, so the scope is the page shown, never the whole document.
 */
const IMAGE_SCOPE = 'data-image-scope'

/** The image a thumbnail shows, from its data attributes. */
const thumbImage = (t: HTMLElement): LocalImageRef => ({ href: t.dataset.imageHref!, folder: t.dataset.imageFolder ?? null })

/**
 * The images the viewer steps through for a clicked thumbnail: every image in its scope, in page order, each once (an
 * image the agent read and then linked shows on its step and under its message, but is one image).
 */
function imagesAround(thumb: HTMLElement): { images: LocalImageRef[]; index: number } {
  const scope = thumb.closest(`[${IMAGE_SCOPE}]`) ?? thumb.parentElement ?? thumb
  const unique = new Map(
    [...scope.querySelectorAll<HTMLElement>('[data-image-href]')].map((t) => {
      const image = thumbImage(t)
      return [imageKey(image), image] as const
    }),
  )
  const images = [...unique.values()]
  return { images, index: Math.max(0, [...unique.keys()].indexOf(imageKey(thumbImage(thumb)))) }
}

/**
 * The full-size viewer for the local images thumbnails show: one image at a time with its name, the arrow keys and
 * buttons stepping through the others in the same scope (IMAGE_SCOPE), and the file opened in its default app or
 * shown in Finder. A failure to open or show says why under the image, until the next image or action.
 */
export function ImageViewer({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState<{ images: LocalImageRef[]; index: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The thumbnail the viewer opened from: focus goes back to it on close, as it would to a dialog's own trigger.
  const opener = useRef<HTMLElement | null>(null)
  const show = useCallback((thumb: HTMLElement) => {
    opener.current = thumb
    setError(null)
    setShown(imagesAround(thumb))
  }, [])
  const current = shown?.images[shown.index]
  const count = shown?.images.length ?? 0
  const step = (by: number) => {
    if (!shown || count < 2) return
    setError(null)
    setShown({ ...shown, index: (shown.index + by + count) % count })
  }
  const act = (run: (href: string, folder: string | null) => Promise<void>) => {
    if (!current) return
    setError(null)
    run(current.href, current.folder).catch((err: unknown) => setError(errorMessage(err)))
  }
  return (
    <ShowImage.Provider value={show}>
      {children}
      <Dialog.Root open={current !== undefined} onOpenChange={(open) => !open && setShown(null)}>
        <DialogPortal>
          <Dialog.Overlay className={dialog.overlay} />
          <Dialog.Content
            className={`${dialog.content} ${styles.viewer}`}
            aria-describedby={undefined}
            onCloseAutoFocus={(e) => {
              const thumb = opener.current
              opener.current = null
              if (thumb?.isConnected) {
                e.preventDefault()
                thumb.focus()
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault()
                step(e.key === 'ArrowLeft' ? -1 : 1)
              }
            }}
          >
            {current && (
              <VStack gap="gap-lg">
                <HStack gap="gap-md" align="center" justify="between">
                  <Dialog.Title asChild>
                    <Text variant="body-emphasis-md" as="h2" className={styles.name} title={current.href}>
                      {basename(current.href)}
                    </Text>
                  </Dialog.Title>
                  {count > 1 && (
                    <Text variant="body-sm" tone="tertiary" as="span">
                      {`${shown!.index + 1} of ${count}`}
                    </Text>
                  )}
                </HStack>
                <div className={styles.stage}>
                  {count > 1 && (
                    <Button hierarchy="ghost" size="sm" iconOnly startIcon={<ChevronLeft />} aria-label="Previous image" onClick={() => step(-1)} />
                  )}
                  <img key={imageKey(current)} src={localImageUrl(current.href, current.folder)} alt={basename(current.href)} className={styles.full} />
                  {count > 1 && (
                    <Button hierarchy="ghost" size="sm" iconOnly startIcon={<ChevronRight />} aria-label="Next image" onClick={() => step(1)} />
                  )}
                </div>
                {error && (
                  <Text variant="body-sm" tone="system-destructive" role="alert">
                    {error}
                  </Text>
                )}
                <HStack gap="gap-md" justify="end">
                  <Button hierarchy="secondary" size="sm" onClick={() => act((h, f) => window.orbit.revealLink(h, f))}>
                    Show in Finder
                  </Button>
                  <Button hierarchy="secondary" size="sm" onClick={() => act((h, f) => window.orbit.openLink(h, f))}>
                    Open
                  </Button>
                  <Dialog.Close asChild>
                    <Button hierarchy="primary" size="sm" autoFocus>
                      Close
                    </Button>
                  </Dialog.Close>
                </HStack>
              </VStack>
            )}
          </Dialog.Content>
        </DialogPortal>
      </Dialog.Root>
    </ShowImage.Provider>
  )
}

/**
 * One local image as a thumbnail that opens the viewer. One main will not serve (no file there, not an image, a folder
 * macOS has not let Orbit into) is left out rather than shown broken. It loads only as it nears the screen: a long
 * thread's history can hold many.
 */
export function LocalImage({ image, small = false, onOpenLink }: { image: LocalImageRef; small?: boolean; onOpenLink?: OpenFile | undefined }) {
  const [broken, setBroken] = useState(false)
  const show = useContext(ShowImage)
  const shellOpen = useContext(OpenLink)
  const open = onOpenLink ?? shellOpen
  // An embedded image's words, given up for the thumbnail, come back as a link to the file (LocalImageRef.label).
  if (broken && image.label) {
    return (
      <a
        href={image.href}
        className={shared.link}
        title={image.href}
        onClick={(e) => {
          e.preventDefault()
          open(image.href, image.folder)
        }}
      >
        {image.label}
      </a>
    )
  }
  if (broken) return null
  const name = basename(image.href)
  return (
    <button
      type="button"
      className={small ? `${styles.thumb} ${styles.small}` : styles.thumb}
      title={image.href}
      aria-label={`View ${name}`}
      data-image-href={image.href}
      data-image-folder={image.folder ?? undefined}
      onClick={(e) => {
        e.stopPropagation()
        show(e.currentTarget)
      }}
    >
      <img
        src={localImageUrl(image.href, image.folder)}
        alt={name}
        loading="lazy"
        decoding="async"
        className={styles.image}
        onError={() => setBroken(true)}
      />
    </button>
  )
}

/** Local images in a row, each once, as first named (an image named twice shows once). */
export function LocalImageRow({
  images,
  small = false,
  className,
  onOpenLink,
}: {
  images: LocalImageRef[]
  small?: boolean
  className?: string
  /** Opens an embedded image's fallback link, as the message's other links open (Markdown's handler); the shell's when not given. */
  onOpenLink?: OpenFile | undefined
}) {
  const unique = new Map<string, LocalImageRef>()
  for (const image of images) if (!unique.has(imageKey(image))) unique.set(imageKey(image), image)
  if (unique.size === 0) return null
  return (
    <div className={className ? `${styles.row} ${className}` : styles.row}>
      {[...unique].map(([key, image]) => (
        <LocalImage key={key} image={image} small={small} onOpenLink={onOpenLink} />
      ))}
    </div>
  )
}
