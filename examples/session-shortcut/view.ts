/// <reference path="./orbit-plugin-v0.0.1.d.ts" />

declare const layout: 'original' | 'revised'

const surface = document.createElement('main')
const heading = document.createElement('h1')
const instructions = document.createElement('p')

heading.textContent = layout === 'original' ? 'Session shortcut' : 'Conversation shortcut'
surface.append(heading, instructions)
surface.style.padding = '24px'
surface.style.fontFamily = 'system-ui'
surface.style.maxWidth = '38rem'
if (layout === 'revised') {
  surface.style.margin = '32px auto'
  surface.style.border = '2px solid currentColor'
  surface.style.borderRadius = '16px'
  surface.style.textAlign = 'center'
}
document.body.append(surface)

const unsubscribe = window.orbitPlugin.views.onOpen((entry) => {
  document.body.style.backgroundColor = entry.theme.background ?? 'Canvas'
  document.body.style.color = entry.theme.foreground ?? 'CanvasText'
  instructions.textContent = entry.kind === 'action'
    ? 'Use Return to conversation in Orbit to go back.'
    : 'Open a shortcut from a conversation on Home.'
})
window.addEventListener('pagehide', unsubscribe, { once: true })
