export const PLUGIN_SCHEME = 'orbit-plugin'

const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

/** One generated document and one already-verified script, with no filesystem or network fallback. */
export function pluginProtocol(host: string, name: string, code: Uint8Array) {
  const document = new URL('/', `${PLUGIN_SCHEME}://${host}`).href
  const script = new URL('/entry.js', document).href
  const scriptBytes = new Uint8Array(code)
  const allows = (url: string) => url === document || url === script
  const handle = ({ url, method }: Request): Response => {
    if (method !== 'GET' || !allows(url)) return new Response(null, { status: 404 })
    const headers = {
      'Content-Security-Policy': POLICY,
      // Chromium 152+ also applies this to speculative connections and WebRTC.
      'Connection-Allowlist': '(response-origin); webrtc=block',
      'X-DNS-Prefetch-Control': 'off',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    }
    if (url === script) return new Response(scriptBytes, { headers: { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' } })
    const title = name.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!)
    return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body></body></html>`, {
      headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
    })
  }
  return { document, allows, handle }
}
