// Regenerates the two README screenshots (docs/setup-demo.png, docs/feed-demo.png), fully OFFLINE:
// every linkedin.com request is answered with made-up demo jobs, so nothing reaches LinkedIn.
//
//   cd e2e && node docs.e2e.mjs

import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = '1';
const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../linkedin-fresh-job-radar');
const DOCS = path.resolve(here, '../docs');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-docs-'));

const DEMO = [
  ['Admin Officer', 'Emirates Facilities Group', 'Dubai, United Arab Emirates', 1],
  ['Office Administrator', 'Marina Clinics', 'Dubai, United Arab Emirates', 3],
  ['Administrative Assistant', 'Gulf Logistics LLC', 'Abu Dhabi, United Arab Emirates', 4],
  ['HR & Admin Coordinator', 'Palm Retail Co', 'Dubai, United Arab Emirates', 6],
  ['Admin Executive', 'Desert Rose Hotels', 'Sharjah, United Arab Emirates', 8],
  ['Receptionist & Admin', 'Bluewater Dental', 'Dubai, United Arab Emirates', 9]
];
const card = ([title, company, location, mins], i) => `<li><div class="base-card base-search-card job-search-card" data-entity-urn="urn:li:jobPosting:${4900000000 + i}">
  <h3 class="base-search-card__title">${title.replace(/&/g, '&amp;')}</h3><h4 class="base-search-card__subtitle"><a class="hidden-nested-link">${company}</a></h4>
  <div class="base-search-card__metadata"><span class="job-search-card__location">${location}</span>
  <time class="job-search-card__listdate--new" datetime="2026-11-29">${mins} minute${mins > 1 ? 's' : ''} ago</time></div></div></li>`;

const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chrome', headless: true, viewport: { width: 400, height: 720 }, colorScheme: 'light',
  ignoreDefaultArgs: ['--disable-extensions'], args: ['--enable-unsafe-extension-debugging']
});
await ctx.route(/linkedin\.com/, (route) => {
  if (!/^\/(jobs-guest|jobs\/search)\//.test(new URL(route.request().url()).pathname)) return route.abort();
  return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: DEMO.map(card).join('\n') });
});

try {
  const { id } = await (await ctx.browser().newBrowserCDPSession()).send('Extensions.loadUnpacked', { path: EXT });
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/sidepanel.html`);
  await page.waitForSelector('#onboarding', { state: 'visible' });
  await page.waitForTimeout(600); // fonts and glass settle
  await page.screenshot({ path: path.join(DOCS, 'setup-demo.png') });

  const ob = '#onboarding-form';
  await page.fill(`${ob} input[placeholder^="e.g. Sales Operations"]`, 'Admin');
  await page.fill(`${ob} input[placeholder^="e.g. Dubai"]`, 'Dubai, United Arab Emirates');
  await page.click(`${ob} button:has-text("Start Radar")`);
  await page.waitForFunction((n) => document.querySelectorAll('#feed li.job').length >= n, DEMO.length, { timeout: 20000 });
  await page.waitForFunction(() => !document.getElementById('toast').classList.contains('show'), null, { timeout: 10000 });
  await page.waitForTimeout(500); // toast fade-out
  await page.screenshot({ path: path.join(DOCS, 'feed-demo.png') });
  console.log('Saved docs/setup-demo.png and docs/feed-demo.png');
} finally {
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
