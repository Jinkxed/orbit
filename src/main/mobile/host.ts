import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { SafeStorage } from 'electron'
import { isRecord } from '../../shared/guards'
import { type DotUpdatesClock, SYSTEM_CLOCK } from '../clock'
import { stmt, transaction } from '../store/db'
import { mobileAlerts } from './alerts'
import { dropWaitingFollowUps } from './controls'
import { cancelMobileSearch } from './explore'
import { enrollment } from './enrollment'
import { mobileDisplay, mobileHome } from './home'
import { retireInactiveDeliveries } from './receipts'
import { mobileRun, selected, type MobileDeps, type Target } from './run'

type Scope = Target | 'home'
interface Grant { target: Scope; peer: string; identity: object; interactive?: boolean; work?: boolean }
type Vault = Pick<SafeStorage, 'encryptStringAsync' | 'decryptStringAsync' | 'isAsyncEncryptionAvailable'>

export function mobilePipe(bin: string, pairing = false) {
  const child = spawn(join(bin, pairing ? 'orbit-pairing' : 'orbit-mobile'), [], {
    // No inherited debug, test automation or provider settings in either helper.
    env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ORBIT_PAIR_LIVE: '1' },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const output = createInterface({ input: child.stdout })
  const lines = output[Symbol.asyncIterator]()
  const closed = once(output, 'close').then(() => undefined, () => undefined)
  const stop = () => { child.stdin.end(); child.kill() }
  child.on('error', () => child.stdout.destroy())
  child.stdin.on('error', stop)
  return {
    lines, closed, stop,
    send: (line: string) => { if (child.stdin.writable) child.stdin.write(line + '\n') },
    async start(peer?: string, identity?: object): Promise<{ address: string; identity: object }> {
      child.stdin.write(JSON.stringify({ peer, identity }) + '\n')
      const first = await lines.next()
      if (first.done) throw new Error('Mobile helper unavailable')
      const result = JSON.parse(first.value)
      if (!result.address || (peer && !result.identity)) throw new Error('Invalid mobile helper')
      return result
    },
  }
}

type Pipe = ReturnType<typeof mobilePipe>
type StatusHelper = { peer: string; pipe: Pipe; expires: number; address?: string }
const statusLeaseMs = 24 * 60 * 60 * 1000

// A saved pairing whose helper stops on its own is started again after a wait that doubles from `first` to `cap`, so a
// helper that keeps failing starts at most once every five minutes. A connection that stayed up for `held` starts the
// doubling over. The helper's own failures are quick (a crash) or end its 30 s relay timeout (no network), so the first
// wait outlasts a crash and the cap keeps a long outage to twelve starts an hour.
export const reconnectWait = { first: 5_000, cap: 300_000, held: 60_000 }

export class MobileHost {
  private close?: () => void
  private connected = false
  private connectedAt = 0
  // The pending automatic reconnect's timer, set only between an unexpected stop and its retry.
  private retry?: unknown
  private failures = 0
  // Identifies this connection attempt even after a disconnect. The same
  // saved phone must still be revocable if the gateway exits during consent.
  private attempt = 0
  get revision() { return this.attempt }

  target?: Scope
  constructor(private deps: MobileDeps, private vault: Vault, private launch: (pairing: boolean) => Pipe, private problem: () => void,
    private changed: () => void = () => {}, private clock: DotUpdatesClock = SYSTEM_CLOCK,
    // Whether a start could reach the relay. While it is false a pending retry waits and starts nothing.
    private online: () => boolean = () => true) {}

  get state() {
    if (this.connected) return 'paired'
    if (this.close || this.retrying) return 'connecting'
    return this.hasGrant ? 'offline' : 'off'
  }

  get retrying() {
    return this.retry !== undefined
  }

  private cancelRetry() {
    if (this.retry !== undefined) this.clock.clearTimeout(this.retry)
    this.retry = undefined
  }

  // Waits `first` doubled `steps` times (at most `cap`), then restores the saved pairing.
  private reconnect(steps: number) {
    this.retry = this.clock.setTimeout(() => {
      this.retry = undefined
      // Offline, a start would only wait out the relay timeout and fail, so it checks again later, less often each time.
      if (!this.online()) return this.reconnect(steps + 1)
      this.open(undefined, true)
    }, Math.min(reconnectWait.cap, reconnectWait.first * 2 ** steps))
  }

  // After the Mac wakes, a pending retry runs soon instead of finishing a wait that sleep stretched. A failure after
  // it waits on from the failures so far: waking says nothing about the helper.
  wake() {
    if (!this.retrying) return
    this.cancelRetry()
    this.reconnect(0)
  }

  get hasGrant() {
    return !!stmt(this.deps.db, 'SELECT 1 FROM mobile_grant').get()
  }

  private grant?: Grant
  // Lets turning controls off stop the current connection's status helper.
  private endStatus?: () => void
  // A cancelled pairing window left open on its notice.
  private notice?: Pipe
  get interactive() {
    return this.connected && this.grant?.target === 'home' && this.grant.interactive === true
  }

  get workEnabled() {
    return this.interactive && this.grant?.work === true
  }

  async setControls(enabled: boolean) {
    const grant = this.grant
    if (!this.connected || grant?.target !== 'home' || (enabled ? this.workEnabled : !this.interactive)) return
    const updated = { ...grant, interactive: enabled, work: enabled }
    const sealed = await this.vault.encryptStringAsync(JSON.stringify(updated))
    if (this.grant !== grant) return
    stmt(this.deps.db, 'UPDATE mobile_grant SET sealed=? WHERE id=1').run(sealed)
    this.grant = updated
    if (!enabled) {
      cancelMobileSearch(this.deps.db)
      dropWaitingFollowUps(this.deps.db)
      this.endStatus?.()
    }
    this.attempt++
    this.changed()
  }

  private disconnect() {
    this.cancelRetry()
    cancelMobileSearch(this.deps.db)
    dropWaitingFollowUps(this.deps.db)
    this.grant = undefined
    this.closeNotice()
    const close = this.close
    this.close = undefined
    // Invalidate active() before cancelling preparation. Revoke may never be followed by a new connection.
    retireInactiveDeliveries(this.deps.db)
    close?.()
    this.connected = false
    this.target = undefined
  }

  private closeNotice() {
    this.notice?.stop()
    this.notice = undefined
  }

  stop() {
    this.disconnect()
    this.changed()
  }

  revoke() {
    this.disconnect()
    const { db } = this.deps
    try {
      transaction(db, () => {
        db.exec('DELETE FROM mobile_grant; DELETE FROM mobile_receipts; DELETE FROM mobile_starts')
      })
    } finally {
      this.changed()
    }
  }

  // Pairs a new phone with a target, or reconnects the saved pairing at once, even while an automatic retry waits.
  start(target?: Scope) {
    if (!target) this.cancelRetry()
    if (this.close || (target ? this.state !== 'off' : this.state !== 'offline')) return
    this.failures = 0
    this.open(target)
  }

  private markConnected() {
    this.connected = true
    this.connectedAt = this.clock.now()
    this.changed()
  }

  // A connection owns all its helpers. Neither a late PIN nor an outstanding
  // Keychain read can bring back access after the user cancels or quits.
  // An automatic retry shows no dialog: one that cannot read the saved pairing leaves it offline for a Reconnect.
  private open(target?: Scope, automatic = false) {
    this.closeNotice()
    const pipes = new Set<Pipe>()
    let status: StatusHelper | undefined
    let statusTimer: NodeJS.Timeout | undefined
    const stopStatus = () => {
      const current = status
      status = undefined
      clearTimeout(statusTimer)
      statusTimer = undefined
      current?.pipe.stop()
    }
    const liveStatus = () => {
      if (status && Date.now() >= status.expires) stopStatus()
      return status
    }
    const renewStatus = (helper: StatusHelper) => {
      clearTimeout(statusTimer)
      helper.expires = Date.now() + statusLeaseMs
      statusTimer = setTimeout(() => { if (status === helper) stopStatus() }, statusLeaseMs)
      statusTimer.unref()
    }
    const active = () => this.close === close
    const close = () => {
      clearTimeout(timer)
      stopStatus()
      for (const pipe of pipes) pipe.stop()
    }
    // Set once a saved pairing is read and valid: from then on a failure is the helper's, and is retried.
    let restorable = false
    const fail = () => {
      if (!active()) return
      const again = restorable || this.connected
      const held = this.connected && this.clock.now() - this.connectedAt >= reconnectWait.held
      this.disconnect()
      if (again) {
        if (held) this.failures = 0
        this.reconnect(this.failures++)
      }
      this.changed()
      if (!again && !automatic) this.problem()
    }
    const launch = (pairing = false) => {
      if (!active()) throw new Error('Cancelled')
      const pipe = this.launch(pairing)
      pipes.add(pipe)
      return pipe
    }
    const { db } = this.deps
    let timer: ReturnType<typeof setTimeout> | undefined
    this.attempt++
    this.close = close
    this.endStatus = stopStatus
    this.target = target
    this.changed()

    // This listener accepts a different WireGuard identity and has no Home
    // dispatcher, so it cannot resolve a link or open a session.
    const statusAddress = (peer: string, summary: () => { status: string; explore: string }) => {
      const existing = liveStatus()
      if (existing?.peer === peer) {
        renewStatus(existing)
        return existing.address
      }
      stopStatus()
      try {
        const pipe = this.launch(false)
        const current: StatusHelper = { peer, pipe, expires: 0 }
        status = current
        renewStatus(current)
        const discard = () => { if (status === current) stopStatus() }
        void pipe.closed.then(discard)
        // Home serves one exchange at a time. Let it respond immediately and
        // include the new address on the next poll, even if relay setup is slow.
        void pipe.start(peer).then(async ({ address }) => {
          if (!active() || liveStatus() !== current || typeof address !== 'string' || !address) return
          current.address = address
          for await (const line of pipe.lines) {
            if (!active() || liveStatus() !== current || !this.interactive) return
            const { peer: sender, request } = JSON.parse(line)
            const result = sender === peer && isRecord(request) && request.action === 'summary' &&
              Object.keys(request).length === 1 ? summary() : { status: 'denied' }
            pipe.send(JSON.stringify(result))
          }
        }).then(discard, discard)
      } catch {
        stopStatus()
      }
      return undefined
    }

    const serve = async (pipe: Pipe, grant: Grant, onRead?: () => Promise<void>) => {
      this.grant = grant
      // Completion also changes linked checks. Older grants exclude Work until the Mac enables it.
      const completion = () => active() && this.workEnabled ? this.deps.saveSessionDone : undefined
      const deps = {
        ...this.deps, interactive: () => active() && this.interactive, controlRevision: () => this.revision,
        get saveSessionDone() { return completion() },
      }
      void pipe.closed.then(fail)
      const display = mobileDisplay(deps)
      const alerts = grant.target === 'home' ? mobileAlerts(deps, grant.peer, display) : undefined
      const handle = grant.target === 'home' ? mobileHome(deps, grant.peer, active, display) : mobileRun(this.deps, grant.target, grant.peer, active)
      for await (const line of pipe.lines) {
        if (!active()) return
        const { peer, request } = JSON.parse(line)
        if (onRead && request?.action !== 'read') { pipe.send('{"status":"denied"}'); continue }
        let result
        if (alerts && isRecord(request) &&
            (request.action === 'summary' || request.action === 'subscribe' || request.action === 'unsubscribe')) {
          // Status updates are part of controls. Unsubscribing stays open so a phone can always stop asking.
          result = { status: 'denied' }
          if (peer === grant.peer) {
            if (request.action === 'unsubscribe') {
              stopStatus()
              result = { status: 'ok' }
            } else if (request.action === 'summary' && !this.interactive) {
              // The answer a paired phone gets for any control while controls are off.
              result = { status: 'locked' }
            } else if (request.action === 'summary') {
              const key = request.text
              const address = typeof key === 'string' && key !== peer && /^nodekey:[0-9a-f]{64}$/.test(key)
                ? statusAddress(key, alerts.summary) : undefined
              if (!active()) return
              const summary = alerts.foreground(request)
              result = summary
              if (address && liveStatus()?.address === address) {
                const reply = { ...summary, address }
                if (Buffer.byteLength(JSON.stringify(reply)) < 64 * 1024) result = reply
                else stopStatus()
              }
            }
          }
        } else if (peer === grant.peer && grant.target === 'home' && isRecord(request) &&
                   typeof request.action === 'string' && request.action.startsWith('work') && !this.workEnabled) {
          // Existing sealed grants predate access to tasks, shifts and saved agents.
          result = { status: 'locked' }
        } else {
          result = await handle(peer, request)
        }
        if (!active()) return
        if (onRead && result.status === 'ok') {
          await onRead()
          if (!active()) return
          onRead = undefined
        }
        pipe.send(JSON.stringify(result))
      }
      fail()
    }

    const restore = async () => {
      const row = stmt(db, 'SELECT sealed FROM mobile_grant').get()
      if (!(row?.sealed instanceof Uint8Array)) throw new Error('Missing mobile grant')
      const decrypted = await this.vault.decryptStringAsync(Buffer.from(row.sealed))
      if (!active()) return
      const grant: Grant = JSON.parse(decrypted.result)
      if (!grant.peer || !grant.identity || (grant.target !== 'home' && !selected(this.deps, grant.target))) throw new Error('Unavailable session')
      this.target = grant.target
      restorable = true
      const pipe = launch()
      await pipe.start(grant.peer, grant.identity)
      if (!active()) return
      this.markConnected()
      await serve(pipe, grant)
    }

    const pair = async (session: Scope) => {
      if (!await this.vault.isAsyncEncryptionAvailable() || !active() || (session !== 'home' && !selected(this.deps, session))) throw new Error('Unavailable')
      const bootstrap = launch()
      const { address } = await bootstrap.start()
      const mac = launch(true)
      const version = session === 'home' ? 3 : 2
      const invite = enrollment(undefined, Date.now(), version)
      timer = setTimeout(fail, Math.max(0, invite.expires - Date.now()))
      mac.send(JSON.stringify({ orbit: version, address, token: invite.token }))
      let saved: { grant: Grant; pipe: Pipe; sealed: Buffer } | undefined
      // A native red-window close sends EOF without a button action. Wait for
      // the actual connected screen before making the new grant persistent.
      let displayed!: () => void
      const shown = new Promise<void>(resolve => { displayed = resolve })
      const consent = async () => {
        for await (const input of mac.lines) {
          if (!active()) return
          // The phone can finish its first read while the window still shows Close.
          if (input === 'displayed') { displayed(); continue }
          if (input === 'revoke') {
            try { this.revoke() } catch { this.problem() }
            return
          }
          if (this.connected) return
          const status = await invite.approve(input, async peer => {
            const pipe = launch()
            const endpoint = await pipe.start(peer)
            const grant = { peer, identity: endpoint.identity, target: session }
            const sealed = await this.vault.encryptStringAsync(JSON.stringify(grant))
            saved = { grant, pipe, sealed }
            return endpoint.address
          })
          if (status === 'denied') return fail()
          mac.send(status === 'approved' ? 'connecting' : 'retry')
        }
        if (active() && !this.connected) this.stop()
      }
      void consent().catch(fail)
      for await (const line of bootstrap.lines) {
        if (!active()) return
        const { peer, request } = JSON.parse(line)
        const result = await invite.receive(peer, request)
        bootstrap.send(JSON.stringify(result))
        if (invite.contested) {
          // End the attempt but leave the window on its notice, so pairing can start again at once.
          pipes.delete(mac)
          this.stop()
          this.notice = mac
          mac.send('cancelled')
          return
        }
        if (result.status === 'confirm') mac.send('code')
        if (result.status === 'paired' && saved) {
          const { grant, pipe, sealed } = saved
          // Keep the bootstrap alive until the phone proves it received the new address.
          return serve(pipe, grant, async () => {
            mac.send('connected')
            await shown
            if (!active()) return
            stmt(db, 'INSERT INTO mobile_grant(id,sealed) VALUES(1,?)').run(sealed)
            clearTimeout(timer)
            this.markConnected()
            invite.revoke()
            bootstrap.stop()
          })
        }
      }
      fail()
    }
    void (target ? pair(target) : restore()).catch(fail)
  }
}
