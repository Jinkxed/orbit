// Serves Orbit's renderer in a plain browser with its labeled fixture bridge (sample data; no Electron, no data root), for
// capture.mjs. `electron-vite dev --rendererOnly` is no substitute: it still launches Electron on the real data root.
// Usage: node serve.mjs <repo> <port>
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const wt = process.argv[2], port = Number(process.argv[3] ?? 5199)
const req = createRequire(resolve(wt, 'package.json'))
const { createServer } = await import(pathToFileURL(req.resolve('vite')).href)
const react = (await import(pathToFileURL(req.resolve('@vitejs/plugin-react')).href)).default
const server = await createServer({
  configFile: false,
  root: resolve(wt, 'src/renderer'),
  plugins: [react()],
  define: { 'import.meta.env.VITE_ORBIT_FIXTURES': '"1"' },
  resolve: { alias: [{ find: /^@orbit\/design-system/, replacement: resolve(wt, 'src/design-system') }], dedupe: ['react', 'react-dom'] },
  server: { port, strictPort: true, fs: { allow: [wt] } },
  logLevel: 'warn',
})
await server.listen()
console.log('ready', port)
