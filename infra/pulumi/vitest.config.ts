import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    // The stack tests share Pulumi's mock runtime, which is process-wide.
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      reporter: [['text', { skipFull: false }]],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
})
