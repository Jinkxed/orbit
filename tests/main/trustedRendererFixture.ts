import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { registerTrustedRenderer } from '../../src/main/trustedIpc'
import { ORBIT_PAGE } from './orbitEvent'

export const APP_URL = ORBIT_PAGE

export function rendererFixture({ trusted = true, url = APP_URL, zoom = 1 } = {}) {
  let destroyed = false
  const sent: [string, ...unknown[]][] = []
  const frame = {
    url,
    detached: false,
    send: (channel: string, ...args: unknown[]) => { sent.push([channel, ...args]) },
  }
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => destroyed,
    getZoomFactor: () => zoom,
  })
  if (trusted) registerTrustedRenderer(sender as unknown as WebContents)
  const commit = () => sender.emit('did-navigate')
  commit()
  const navigate = () => sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url })
  const destroy = () => { destroyed = true; sender.emit('destroyed') }
  return {
    sender,
    sent,
    event: { sender, senderFrame: frame },
    navigate,
    commit,
    crash: () => sender.emit('render-process-gone'),
    destroy,
  }
}
