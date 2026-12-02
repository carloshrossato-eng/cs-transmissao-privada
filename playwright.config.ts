import { defineConfig } from '@playwright/test';

// Usa o Chrome/Edge já instalado (sem baixar navegador). Troque com E2E_CHANNEL=msedge.
export default defineConfig({
  testDir: 'e2e',
  timeout: 45_000,
  workers: 1,
  reporter: 'list',
  use: {
    channel: process.env.E2E_CHANNEL ?? 'chrome',
    headless: true,
  },
});
