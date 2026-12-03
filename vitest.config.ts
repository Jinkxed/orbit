import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [react()],
  // Orbit's copy of the parts of the Section design system it uses; electron.vite.config.ts matches.
  resolve: { alias: [{ find: /^@orbit\/design-system/, replacement: resolve(__dirname, 'src/design-system') }] },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./tests/setup.ts'],
    // Vitest blanks CSS by default; the color-theme tests read these two raw, as the app does.
    css: { include: [/tokens\.css/, /renderer\/theme\.css/] },
    include: ['tests/**/*.test.{ts,tsx}'],
    exclude: ['tests/live/**', 'node_modules/**'],
  },
})
