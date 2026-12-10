/** Render the exact dialog on the real dashboard using a loopback-only fixture. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

const { chromium } = createRequire(import.meta.url)('../../seek-bot/node_modules/patchright') as typeof import('../../seek-bot/node_modules/patchright/index.js');
const root = resolve(import.meta.dirname, '..');
const output = resolve(root, '../output/low-matches-preview');
const startedAt = '2026-12-09T20:22:00.000Z';
const html = `<!doctype html><html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Low matches preview</title></head>
<body><div id="root"></div><script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';
import App from '/src/App.tsx';
import '/src/index.css';

createRoot(document.getElementById('root')).render(React.createElement(App));
</script></body></html>`;

const candidate = { id: 'preview', name: 'Sukanth Kumar', email: 'sukanth@example.invalid' };
const notice = {
  runLabel: '10 December · 7:22 am', reviewed: 17, matches: 0, submitted: 0,
  preferencesSummary: 'your latest run looked for senior data, BI and reporting roles that are fully remote in Australia or hybrid in Sydney.',
};
let dismissed = false;
let failDismissal = false;
let otherAccount = false;
let shownAttempts = 0;
let failFirstDisplay = false;
let displayReported: () => void;

const responses: Record<string, unknown> = {
  '/api/applications': [],
  '/api/run/last': { startedAt },
  '/api/today': { runs: 1, reviewed: 17, submitted: 0 },
  '/api/settings': {
    PLATFORMS: 'seek,indeed', KEYWORDS: 'Senior Data Analyst, Senior BI Analyst, Analytics Lead',
    MIN_SALARY: '100000', MAX_AGE_DAYS: '10', ONSITE_CITY: 'Sydney',
  },
  '/api/entitlements': {
    tier: 'intensive', manualRuns: true, firstRunRequired: false, autoRunsPerDay: 3, autoApplyPaused: false,
    canPauseAutoApply: true, autoRunsUsedToday: 1, scheduledMinScore: 60, scheduledJobsPerDay: 100,
    evaluationsPerRun: 500, fineTune: true, advancedFilters: true, indeedApplications: true,
    employerSources: true, runScopes: false, joraSignIn: true,
  },
  '/api/billing/status': {
    configured: true, totalRemaining: null, free: { allowance: 5, used: 5, remaining: 0 },
    paid: { remaining: null, hasActivePass: true, hasActiveIntensivePass: true },
  },
  '/api/setup/status': {
    ready: true, done: 3, total: 3,
    checks: ['resume', 'profile', 'looking'].map(id => ({ id, label: id, done: true, required: true })),
  },
  '/api/run/status': { running: false, hasKey: true, isOwner: true, applied: 0 },
  '/api/signin/session': {
    supported: true, session: null, seek: { signedIn: true }, indeed: { signedIn: true },
    jora: null, employerApplicationsEnabled: true,
  },
  '/api/auto-schedule': {
    enabled: true, applicationMode: 'auto', runsUsedToday: 1, runsPerDay: 3, nextRunAt: null,
    timeZone: 'Australia/Sydney', waitingForSetup: false,
  },
  '/api/board-resumes': { boards: [] },
  '/api/gmail/status': { connected: false },
  '/api/application-reviews': { applications: [] },
  '/api/skipped': { items: [] },
  '/api/attention': [],
  '/api/bonus-runs': { runs: [] },
};

const server = await createServer({
  configFile: false, root, logLevel: 'error', plugins: [react(), {
    name: 'low-matches-preview',
    configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        const path = req.url?.split('?')[0];
        if (path === '/') {
          res.setHeader('Content-Type', 'text/html');
          res.end(await vite.transformIndexHtml('/', html));
          return;
        }
        if (!path?.startsWith('/api/')) return next();
        res.setHeader('Content-Type', 'application/json');
        if (path === '/api/auth/me') {
          const user = otherAccount
            ? { id: 'other', name: 'Another Customer', email: 'other@example.invalid' }
            : { ...candidate, lowMatchesNotice: dismissed ? undefined : notice };
          res.end(JSON.stringify({ user, googleConfigured: true }));
          return;
        }
        if (path === '/api/dashboard/low-matches/dismiss' && req.method === 'POST') {
          res.statusCode = otherAccount ? 404 : failDismissal ? 503 : 200;
          if (res.statusCode === 200) dismissed = true;
          res.end(JSON.stringify({ ok: dismissed }));
          return;
        }
        if (path === '/api/dashboard/low-matches/shown' && req.method === 'POST') {
          res.statusCode = otherAccount ? 404 : failFirstDisplay && shownAttempts === 0 ? 503 : 200;
          shownAttempts++;
          if (res.statusCode === 200) displayReported();
          res.end(JSON.stringify({ ok: res.statusCode === 200 }));
          return;
        }
        if (req.method !== 'GET' || path === '/api/run/stream') {
          res.statusCode = req.method === 'GET' ? 204 : 405;
          res.end();
          return;
        }
        res.end(JSON.stringify(responses[path] ?? {}));
      });
    },
  }],
  server: { host: '127.0.0.1', port: 0 },
});
await server.listen();
const origin = `http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}`;

try {
  const browser = await chromium.launch({
    headless: true, chromiumSandbox: true,
    ...(process.platform === 'win32' ? { channel: 'chrome' } : {
      executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome-stable',
    }),
  });
  try {
    await mkdir(output, { recursive: true });
    for (const [name, width, height, colorScheme] of [
      ['desktop', 1120, 700, 'light'], ['mobile', 390, 720, 'light'], ['dark', 390, 720, 'dark'],
    ] as const) {
      dismissed = false;
      shownAttempts = 0;
      failFirstDisplay = name === 'mobile';
      const page = await browser.newPage({ viewport: { width, height }, colorScheme, deviceScaleFactor: 2 });
      try {
        const pageErrors: Error[] = [];
        page.on('pageerror', err => pageErrors.push(err));
        if (name === 'desktop') {
          await page.addInitScript(() => {
            Object.defineProperty(document, 'hidden', { configurable: true, value: true });
          });
        }
        await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        const shown = new Promise<void>(resolve => { displayReported = resolve; });
        await page.goto(origin);
        await page.getByText('Application settings', { exact: true }).waitFor({ state: 'attached' });
        const dialog = page.getByRole('dialog', { name: 'No jobs matched your preferences' });
        await dialog.waitFor();
        if (name === 'desktop') {
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(shownAttempts, 0, 'a background tab must not report the popup');
          await page.evaluate(() => {
            Object.defineProperty(document, 'hidden', { configurable: true, value: false });
            document.dispatchEvent(new Event('visibilitychange'));
          }, undefined, undefined, false);
        }
        await Promise.race([shown, new Promise<void>((_, reject) => {
          const timer = setTimeout(() => reject(new Error(`No display report for ${name}. Attempts: ${shownAttempts}`)), 8_000);
          timer.unref();
        })]);
        assert.equal(shownAttempts, failFirstDisplay ? 2 : 1, 'display is recorded once after a successful report');
        await dialog.getByText(/adding related job titles or keeping your run instructions focused/).waitFor();
        assert.deepEqual(await dialog.locator('dd').allTextContents(), ['17', '0', '0']);
        const box = await dialog.boundingBox();
        assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height);
        assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
        const dialogBackground = await dialog.evaluate(el => getComputedStyle(el).backgroundColor);
        assert.equal(dialogBackground, colorScheme === 'dark' ? 'rgb(17, 28, 43)' : 'rgb(255, 255, 255)');
        await page.evaluate(async () => { await document.fonts.ready; });
        await page.screenshot({ path: resolve(output, `${name}.png`), animations: 'disabled' });

        if (name === 'desktop') {
          await dialog.getByRole('button', { name: 'Review preferences' }).click();
          await dialog.waitFor({ state: 'hidden' });
          await page.getByRole('textbox', { name: 'Job titles to search' }).waitFor();
        } else if (name === 'mobile') {
          failDismissal = true;
          await dialog.getByRole('button', { name: 'Close', exact: true }).click();
          await dialog.getByRole('alert').waitFor();
          assert.equal(dismissed, false);
          failDismissal = false;
          await dialog.getByRole('button', { name: 'Close', exact: true }).click();
          await dialog.waitFor({ state: 'hidden' });
          assert.equal(new URL(page.url()).search, '');
        } else {
          await page.keyboard.press('Escape');
          await dialog.waitFor({ state: 'hidden' });
        }
        assert.equal(dismissed, true);
        await page.reload();
        await page.getByText('Application settings', { exact: true }).waitFor({ state: 'attached' });
        assert.equal(await dialog.count(), 0);
        assert.equal(shownAttempts, failFirstDisplay ? 2 : 1, 'a dismissed popup cannot record another display');
        assert.deepEqual(pageErrors, []);
        console.log(`Rendered and checked ${name}`);
      } finally {
        await page.close();
      }
    }

    // A fresh browser has no local state, but the account's dismissal still applies.
    const freshPage = await browser.newPage();
    try {
      await freshPage.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await freshPage.goto(origin);
      await freshPage.getByText('Application settings', { exact: true }).waitFor({ state: 'attached' });
      assert.equal(await freshPage.locator('.low-matches-dialog').count(), 0);
      dismissed = false;
      otherAccount = true;
      await freshPage.reload();
      await freshPage.getByText('Application settings', { exact: true }).waitFor({ state: 'attached' });
      assert.equal(await freshPage.locator('.low-matches-dialog').count(), 0);
      assert.equal((await freshPage.request.post(origin + '/api/dashboard/low-matches/dismiss')).status(), 404);
      console.log('Checked fresh-browser persistence and another account');
    } finally {
      await freshPage.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
