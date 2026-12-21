import { defineConfig } from 'vitest/config'

// Measurements, not tests: run on request with `node --run bench:board`, never as part of the suite.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/bench/**/*.bench.test.ts'],
    testTimeout: 600_000,
  },
})
