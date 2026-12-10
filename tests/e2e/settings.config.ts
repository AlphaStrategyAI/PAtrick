import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'settings-*.spec.ts',
  workers: 2,
  timeout: 60_000,
  expect: { timeout: 12_000 },
  use: { browserName: 'chromium', locale: 'en-US', actionTimeout: 15_000, trace: 'retain-on-failure' },
});
