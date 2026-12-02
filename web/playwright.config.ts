import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests against a deployed build on Base Sepolia (default: the lium-strike production URL, which runs the
 * test network). The chain and the quote service are real; prices.json is replaced by a fixture so the charts do
 * not depend on US market hours. Wallet tests need E2E_BUYER_KEY_FILE (a Sepolia test key); see e2e/wallet.ts.
 *   E2E_BASE_URL=https://<preview>.vercel.app npx playwright test
 */
export default defineConfig({
  testDir: 'e2e',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'https://lium-strike.vercel.app',
    trace: 'retain-on-failure',
    // The site refuses US and UK visitors (R18). Vercel sets the country from the IP, so a runner in either
    // country sees the 451 page; run from elsewhere.
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 860 } } },
    { name: 'phone', use: { ...devices['Pixel 7'], viewport: { width: 390, height: 844 } } },
  ],
});
