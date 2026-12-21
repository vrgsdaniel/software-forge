import { defineConfig } from 'playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.pw.ts',
  use: { browserName: 'chromium', headless: true },
  workers: 1,
});
