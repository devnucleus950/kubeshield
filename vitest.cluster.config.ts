// Tests that need the real kind cluster (`npm run test:cluster`). Kept out of `npm test`.
import { defineConfig } from 'vitest/config';

try {
  process.loadEnvFile('.env');
} catch {
  // No .env: the tests say what is missing.
}

export default defineConfig({
  test: {
    include: ['services/*/cluster-tests/**/*.cluster.test.ts'],
    fileParallelism: false,
    globalSetup: ['./test/global-setup.ts'],
    testTimeout: 90_000,
    hookTimeout: 180_000,
  },
});
