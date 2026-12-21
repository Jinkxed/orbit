import { Text } from '@orbit/design-system'
import { useState } from 'react'
import { fileNames, isFile } from '../../shared/attachments'
import type { StoredAttachment } from '../../shared/attachments'
import { FileIcon } from '../theme/icons'
import styles from './images.module.css'

/** Where a saved attached image loads from: the bridge's `attachments.url`. */
export type ImageUrl = (path: string) => string

const withClass = (base: string | undefined, className?: string) => (className ? `${base} ${className}` : base)

/** One image at thumbnail height; one that fails to load is left out rather than shown broken. */
function Thumbnail({ src, alt }: { src: string; alt: string }) {
  const [broken, setBroken] = useState(false)
  if (broken) return null
  return <img loading="lazy" decoding="async" src={src} alt={alt} className={styles.image} onError={() => setBroken(true)} />
}

/** Images in a row at thumbnail height. */
export function ImageRow({ urls, className }: { urls: string[]; className?: string }) {
  return (
    <div className={withClass(styles.images, className)}>
      {urls.map((src, i) => (
        <Thumbnail key={i} src={src} alt={`Attached image ${i + 1}`} />
      ))}
    </div>
  )
}

/**
 * One file by name: a hairline around its icon and its name on one line, cut short when long (the full name on hover).
 * `tile` fills a composer tile's height; otherwise it is a chip at the thread's text size.
 */
export function FileChip({ name, tile, as: Tag = 'div' }: { name: string; tile?: boolean; as?: 'div' | 'li' }) {
  return (
    <Tag className={tile ? `${styles.file} ${styles.fileTile}` : styles.file} title={name}>
      <FileIcon path={name} size={tile ? 'sm' : 'xs'} />
      <Text variant="body-sm" as="span" className={styles.fileName}>
        {name}
      </Text>
    </Tag>
  )
}

/** Files sent with a message (all but the inline images), by name, as a row of chips. */
export function FileChips({ names, className }: { names: string[]; className?: string }) {
  return (
    <ul aria-label="Sent files" className={withClass(styles.files, className)}>
      {names.map((name, i) => (
        <FileChip key={i} name={name} as="li" />
      ))}
    </ul>
  )
}

/**
 * Files Chad sent, as main saved them under Orbit's attachments folder: the images as thumbnails, each loaded from its
 * `url`, then the other files as chips.
 */
export function SentAttachments({ images, url, className }: { images: StoredAttachment[]; url: ImageUrl; className?: string }) {
  const pictures = images.flatMap((i) => (isFile(i) ? [] : [url(i.path)]))
  const files = fileNames(images)
  return (
    <>
      {pictures.length > 0 && <ImageRow urls={pictures} className={className} />}
      {files.length > 0 && <FileChips names={files} className={className} />}
    </>
  )
}
