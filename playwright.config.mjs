import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.VRSTORE_TEST_PORT ?? 3100);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './test/browser',
  timeout: 45000,
  fullyParallel: false,
  workers: 1,
  use: { baseURL, channel: process.env.CI ? undefined : 'msedge', trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 900 } } },
    { name: 'mobile', use: { ...devices['Pixel 7'], defaultBrowserType: 'chromium', viewport: { width: 390, height: 844 } } }
  ],
  webServer: { command: 'node test/browser-server.mjs', url: `${baseURL}/readyz`, timeout: 60000, reuseExistingServer: false }
});
