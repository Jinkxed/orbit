import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, dialog, net, powerMonitor, safeStorage, type MenuItemConstructorOptions } from 'electron'
import type { MobileAction, MobileStatus } from '../../shared/types'
import { SYSTEM_CLOCK } from '../clock'
import { stmt } from '../store/db'
import { getRun } from '../store/runs'
import { MobileHost, mobilePipe } from './host'
import { type MobileDeps, mobileTitle, selected, targetOf } from './run'

export function mobileMenu(deps: MobileDeps, changed: () => void) {
  const { db } = deps
  const bin = join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'), 'bin')
  if (!existsSync(join(bin, 'orbit-mobile')) || !existsSync(join(bin, 'orbit-pairing'))) return
  const host = new MobileHost(deps, safeStorage, pairing => mobilePipe(bin, pairing), () => {
    void dialog.showMessageBox({ message: 'Couldn’t connect to your iPhone', detail: 'Check the network, Keychain and selected session. Try again in Settings → Mobile.' })
  }, changed, SYSTEM_CLOCK, () => net.isOnline())
  // Electron's main process has no network-up event; a wake is the signal it does give.
  const wake = () => host.wake()
  powerMonitor.on('resume', wake)
  host.start()

  function status(): MobileStatus {
    const { state, revision } = host
    if (state === 'connecting') return { state: host.hasGrant ? 'restoring' : 'pairing', revision, ...(host.retrying && { retrying: true }) }
    if (state === 'paired') return host.target === 'home' ? { state: 'home', revision, interactive: host.interactive, workEnabled: host.workEnabled } : { state: 'session', revision }
    return { state, revision }
  }

  // Both entry points use native consent. A stale click or a late dialog answer
  // cannot cancel or revoke a connection that replaced the one shown.
  let asking = false
  async function confirm(shown: number, message: string, detail: string, button: string) {
    if (asking || shown !== host.revision) return false
    asking = true
    try {
      const { response } = await dialog.showMessageBox({ message, detail, buttons: [button, 'Cancel'], defaultId: 1, cancelId: 1 })
      return response === 0 && shown === host.revision
    } finally {
      asking = false
    }
  }

  const tickets = 'For linked Linear issues, the phone receives workspace names, ticket IDs and statuses.'
  const network = 'Orbit uses Tailcat’s encrypted network and public relay. Access resumes after restart. Revoke it in Settings → Mobile.'
  async function act(action: MobileAction, shown: number) {
    if (shown !== host.revision || asking) return
    const state = host.state
    if (action === 'cancel' && state === 'connecting') return host.stop()
    // The host reconnects only a saved pairing that is offline or waiting to retry.
    if (action === 'reconnect') return host.start()
    if (action === 'pair' && state === 'off') {
      const detail = [
        'This phone can read and reply to current and future single-folder Auto sessions started in Orbit with Claude, Codex and Gemini. It can send attachments with messages and answer supported one-time Claude requests.',
        'It can also start Auto sessions in those projects or Scratch. Agents may run commands without asking.',
        tickets, network,
      ].join('\n\n')
      if (await confirm(shown, 'Give this iPhone access to Orbit Home?', detail, 'Show QR code')) host.start('home')
    }
    if (state === 'paired' && host.target === 'home') {
      if (action === 'disableControls') return host.setControls(false)
      if (action === 'enableControls' && !host.workEnabled) {
        const detail = [
          'Your iPhone can pin cards, mark sessions done or reopen them, search conversations, preview changes and receive private status updates until you disable controls.',
          'It can add and complete tasks, review shifts and start agents on this Mac.',
          'It can also change a session’s model and effort, queue messages with attachments, steer or stop sessions, answer questions and approve supported actions once. Agents can change files or run commands.',
        ].join('\n\n')
        if (await confirm(shown, 'Allow session controls on this iPhone?', detail, 'Allow controls')) await host.setControls(true)
      }
    }
    if (action === 'revoke' && (state === 'offline' || state === 'paired')) {
      const detail = 'This iPhone will lose access to Orbit on this Mac. To connect again, you’ll need a new pairing code.'
      if (await confirm(shown, 'Revoke iPhone access?', detail, 'Revoke access')) host.revoke()
    }
  }

  function submenu(): MenuItemConstructorOptions[] {
    const state = host.state
    const shown = host.revision
    const click = (action: MobileAction) => () => {
      void act(action, shown).catch(() => dialog.showErrorBox('iPhone pairing', action === 'revoke'
        ? 'Could not remove the saved pairing. Try revoking access again before restarting Orbit.'
        : 'Could not open pairing. Try again in Settings → Mobile.'))
    }
    if (state !== 'off') {
      const run = host.target && host.target !== 'home' && getRun(db, host.target.id)
      return [
        { label: state === 'offline' ? 'Connection unavailable' : state === 'connecting' ? 'Connecting…' : 'iPhone paired', enabled: false },
        ...(host.target === 'home' ? [{ label: 'Orbit Home', enabled: false }] : []),
        ...(run ? [{ label: mobileTitle(run), enabled: false }] : []),
        ...(state === 'offline' || host.retrying ? [{ label: 'Reconnect', click: click('reconnect') }] : []),
        state === 'connecting' ? { label: 'Cancel connection', click: click('cancel') } : { label: 'Revoke iPhone access', click: click('revoke') },
      ]
    }
    const rows = stmt(db, `SELECT id FROM runs WHERE provider='claude' AND origin='orbit' AND done_at IS NULL
      AND native_ref IS NOT NULL ORDER BY coalesce(last_event_at, started_at) DESC LIMIT 30`).all()
    const items: MenuItemConstructorOptions[] = []
    for (const row of rows) {
      const run = getRun(db, String(row.id))
      const target = run && targetOf(run)
      if (!run || !target || !selected(deps, target, run)) continue
      const title = mobileTitle(run)
      items.push({ label: title.replace(/\s+/g, ' '), click: async () => {
        const detail = [title, target.folder,
          'The phone can read recent messages, send replies with attachments and answer one-time Bash requests. Claude can act with this session’s current permissions.',
          tickets, network,
        ].join('\n\n')
        if (await confirm(shown, 'Pair an iPhone with this Claude session?', detail, 'Show QR code')) host.start(target)
      } })
      if (items.length === 10) break
    }
    return [
      { label: 'Pair iPhone with Orbit Home…', click: click('pair') },
      { type: 'separator' },
      { label: items.length ? 'Or share one Claude session' : 'Single-session sharing requires Claude Auto', enabled: false },
      ...items,
    ]
  }
  return {
    status, act,
    item: (): MenuItemConstructorOptions => ({ label: 'Orbit for iPhone', submenu: submenu() }),
    stop: () => {
      powerMonitor.off('resume', wake)
      host.stop()
    },
  }
}
