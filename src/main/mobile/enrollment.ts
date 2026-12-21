import { randomInt, randomUUID } from 'node:crypto'

interface TrialHost {
  invite(now: number): string
  handle(peer: string, request: unknown): Promise<{ status: string }>
  confirm(peer: string): boolean
  revoke(): void
}

// Only the disposable listener accepts the QR. A second listener admits the
// confirmed WireGuard key alone. No session request ever runs on the first.
export function enrollment(host?: TrialHost, now = Date.now(), version: 2 | 3 = 2) {
  const token = host?.invite(now) ?? randomUUID()
  const expires = now + 120_000
  const code = String(randomInt(1_000_000)).padStart(6, '0')
  let candidate: string | undefined
  let endpoint: string | undefined
  let closed = false
  let contested = false
  let attempts = 0
  const available = () => !closed && Date.now() < expires
  const denied: { status: string; code?: string; address?: string } = { status: 'denied' }

  function revoke() {
    closed = true
    endpoint = undefined
    host?.revoke()
  }

  return {
    token, expires, revoke,
    // The QR reached a second device: someone else saw it.
    get contested() { return contested },
    async receive(peer: string, request: { action?: unknown; text?: unknown; orbit?: unknown } | null) {
      if (!available() || !request || !peer) return denied
      if (request.action === 'pair' && request.text === token && candidate) {
        // The same device retrying keeps its invite.
        if (candidate !== peer) {
          contested = true
          revoke()
        }
        return denied
      }
      // A live QR relabelled as a pilot must not enroll a client that skips
      // local device authentication or labels real commands simulated.
      if (!host && request.action === 'pair' && request.orbit !== version) return denied
      if (request.action === 'pair' && request.text === token) {
        candidate = peer
        const confirmed = !host || (await host.handle(peer, request)).status === 'confirm'
        if (available() && confirmed) return { status: 'confirm', code }
        revoke()
      }
      if (request.action !== 'claim' || candidate !== peer || !available()) return denied
      return endpoint ? { status: 'paired', address: endpoint } : { status: 'waiting' }
    },
    async approve(input: string, open: (peer: string) => Promise<string>) {
      if (!available() || !candidate || endpoint) return 'denied'
      if (input !== code) {
        if (++attempts < 3) return 'retry'
        revoke()
        return 'denied'
      }
      const address = await open(candidate)
      if (!available() || (host && !host.confirm(candidate))) return 'denied'
      endpoint = address
      return 'approved'
    },
  }
}
