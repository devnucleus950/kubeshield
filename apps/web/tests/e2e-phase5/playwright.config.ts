// Browser tests for Phase 5. Run by scripts/e2e-phase5.sh only: they need the whole stack,
// a real responder and the kind cluster.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 150_000,
  reporter: [['list']],
  outputDir: process.env.E2E_OUT ?? 'test-results',
  use: { baseURL: process.env.E2E_WEB ?? 'http://127.0.0.1:3200', viewport: { width: 1280, height: 900 }, trace: 'off' },
});
