import type { UserMessage } from '../../src/shared/attachments'
import { commandCall, type SlashCommand } from '../../src/shared/commands'

/** A message with text and no images, as main carries one. */
export const msg = (text: string): UserMessage => ({ text, images: [] })

/** Chad's typed message as main marks it where it enters (the IPC handlers): with the command it calls among `listed`, else text. */
export const typed = (text: string, listed: readonly SlashCommand[]): UserMessage => {
  const command = commandCall(text, listed)
  return command ? { ...msg(text), command } : msg(text)
}
