import type { UserMessage } from '../../src/shared/attachments'

/** A message with text and no images, as main carries one. */
export const msg = (text: string): UserMessage => ({ text, images: [] })
