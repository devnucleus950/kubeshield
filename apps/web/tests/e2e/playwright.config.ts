// Playwright suite for Phase 4 (section 13, layer 3). Run by scripts/e2e-phase4.sh, which
// starts the whole stack on its own ports and database and passes everything in E2E_* env.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  // One worker: the tests share one database (lockout counts, a disabled user).
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 120_000,
  reporter: [['list']],
  outputDir: process.env.E2E_OUT ?? 'test-results',
  use: {
    baseURL: process.env.E2E_WEB ?? 'http://127.0.0.1:3100',
    viewport: { width: 1280, height: 900 },
    trace: 'off',
  },
});
