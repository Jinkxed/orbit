import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    // index.js picks keeper mode or the app first (src/main/index.ts); the app is an entry of its own, out/main/app.js,
    // so the paths it finds from __dirname (the preload, the renderer) stay relative to out/main. The terminal host is
    // one too (out/main/terminalHost.js), the entry of the utility process that owns every pty.
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          app: resolve(__dirname, 'src/main/app.ts'),
          terminalHost: resolve(__dirname, 'src/main/terminal/host.ts'),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    // Sandboxed preloads need separate CommonJS bundles with no local require().
    build: {
      isolatedEntries: true,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          plugin: resolve(__dirname, 'src/preload/plugin.ts'),
        },
        output: { format: 'cjs', entryFileNames: '[name].js' },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react()],
    // ORBIT_FIXTURES=1 turns on the labeled in-memory fixture bridge when no preload bridge exists (plain browser).
    define: {
      'import.meta.env.VITE_ORBIT_FIXTURES': JSON.stringify(process.env['ORBIT_FIXTURES'] ?? process.env['VITE_ORBIT_FIXTURES'] ?? '0'),
    },
    // Orbit's copy of the parts of the Section design system it uses; tsconfig.web.json and vitest.config.ts match.
    resolve: { alias: [{ find: /^@orbit\/design-system/, replacement: resolve(__dirname, 'src/design-system') }] },
  },
})
