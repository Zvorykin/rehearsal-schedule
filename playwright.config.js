const fs = require('node:fs');
const { defineConfig } = require('@playwright/test');

// Uses the system Chromium if there is one; otherwise run `npx playwright install chromium` once.
const executablePath = ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(file => fs.existsSync(file));

module.exports = defineConfig({
  testDir: 'tests',
  testMatch: '*.spec.js',
  fullyParallel: true,
  workers: 4,
  timeout: 15000,
  expect: { timeout: 4000 },
  reporter: [['list'], ['./tests/page-coverage.js']],
  use: {
    launchOptions: { executablePath },
    viewport: { width: 1200, height: 900 },
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    trace: 'retain-on-failure',
  },
});
