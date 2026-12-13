import path from 'path'
import { fileURLToPath } from 'url'
import { defineConfig } from 'vitest/config'

const dirname = path.dirname(fileURLToPath(import.meta.url))

// Keep vitest at version 4 or newer. Version 3 gave a worker 60 seconds to
// read the answer to each progress report it sent to the main process, and
// reported an unhandled "[vitest-worker]: Timeout calling onTaskUpdate" when
// it could not, which failed the run although every test passed. The
// integration tests keep a worker's event loop busy for that long when the
// machine or its disk is slow. Version 4 has no such timeout.
export default defineConfig({
  // Keep the cache inside this package. A bare `vitest` otherwise walks up to
  // a workspace-level config and tries to write node_modules/.vite-temp there.
  cacheDir: path.resolve(dirname, 'node_modules/.vite'),
  test: {
    environment: 'node',
    include: [
      'tests/**/*.test.ts',
      'tests/**/*.int.spec.ts',
      'test/**/*.spec.ts',
      // Unit tests colocated with the source they cover.
      'src/**/*.test.ts',
    ],
    hookTimeout: 60000,
    testTimeout: 60000,
    globalSetup: ['./tests/globalSetup.ts'],
    env: {
      // @payloadcms/drizzle caches the last-pushed schema at module scope and
      // skips repushing it when unchanged. Every integration test here spins
      // up a fresh empty database against the same collection schema, so
      // force the push every time.
      PAYLOAD_FORCE_DRIZZLE_PUSH: 'true',
      // The default test database (SQLite) has no transactions, and the
      // plugin says so every time a Payload instance starts. The test of
      // that warning turns it back on.
      PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING: 'true',
    },
  },
})
