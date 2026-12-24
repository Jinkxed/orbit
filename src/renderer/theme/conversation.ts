import { registerLevel, registerThemes } from './core'

export const conversationStyles = [
  { id: 'chat', label: 'Chat' },
  { id: 'shell', label: 'Shell' },
  { id: 'trace', label: 'Trace' },
] as const

/** Only the thread styles read this attribute. Colors and text highlighting keep following their own levels. */
export function register(): void {
  registerThemes(conversationStyles.map(style => ({ ...style, level: 'conversation', data: {} })))
  registerLevel({
    level: 'conversation', label: 'Conversation style', defaultId: 'chat',
    apply: ({ id }) => { document.documentElement.dataset.conversation = id },
  })
}
