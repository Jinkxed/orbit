import type { ThreadItem } from '../../../shared/thread'

/** Walk messages newest first and each message's images in their original order. */
export function imageBudget(left: number) {
  return (length: number): boolean => {
    if (!(length <= left)) return false
    left -= length
    return true
  }
}

type UserItem = Extract<ThreadItem, { kind: 'user' }>

export function withKeptImages(item: UserItem, kept: string[]): UserItem {
  const { images, ...rest } = item
  if (!images || kept.length === images.length) return item
  return {
    ...rest,
    ...(kept.length ? { images: kept } : {}),
    imagesOmitted: (item.imagesOmitted ?? 0) + images.length - kept.length,
  }
}
