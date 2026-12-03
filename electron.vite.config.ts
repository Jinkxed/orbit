import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    // Sandboxed preloads cannot be ESM, so emit CJS as out/preload/index.js.
    build: {
      rollupOptions: {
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
