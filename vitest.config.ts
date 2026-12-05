import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Load .env so integration tests can find Redis and Postgres.
try {
  process.loadEnvFile('.env');
} catch {
  // No .env: unit tests do not need it.
}

export default defineConfig({
  // The web app's server files start with `import "server-only"`, which throws outside
  // Next.js's server bundle. In tests it is replaced by an empty module.
  resolve: {
    alias: { 'server-only': fileURLToPath(new URL('./test/server-only-stub.ts', import.meta.url)) },
  },
  test: {
    include: ['{packages,services,tools}/*/src/**/*.test.ts', 'apps/web/tests/unit/**/*.test.{ts,tsx}'],
    // Integration tests share one Redis and one Postgres, so run files one at a time.
    fileParallelism: false,
    globalSetup: ['./test/global-setup.ts'],
    testTimeout: 15_000,
  },
});
