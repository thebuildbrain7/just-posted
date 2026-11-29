// End-to-end test: loads the real unpacked extension in your installed Google Chrome and drives the
// side panel against live LinkedIn. Sends 3 requests to LinkedIn over ~2.5 minutes.
//
//   cd e2e && npm install && npm test        (no browser download needed)
//
// What it checks:
//  1. A radar can be created from the onboarding form and fills the feed.
//  2. Editing the radar's location (United States -> "uae") leaves ONLY UAE jobs in the feed.
//  3. The radar re-checks LinkedIn by itself on the 1-minute timer (no clicks); a job it hasn't seen
//     goes to the top of the feed and raises a desktop notification; the next check is ~1 min later.
//  4. During a rate-limit pause, Check now is disabled with an explanation and re-enables when it ends.
//  5. With a (fake) LinkedIn login cookie in the browser, the radar's requests carry NO Cookie header.
//  6. No errors in the side panel or service worker.

import { chromium } from 'playwright';
import { intervalForRadar } from '../linkedin-fresh-job-radar/utils/storage.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = '1';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../linkedin-fresh-job-radar');
const SHOTS = path.join(here, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fjr-e2e-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --mock-linkedin: every LinkedIn request is answered by a local stand-in (no traffic to LinkedIn).
// Without it, steps 1–2 use live LinkedIn and step 3 (the automatic re-check) uses the stand-in,
// replaying the real results, so the test adds only 2 requests to LinkedIn's rate limit.
const MOCK_ALL = process.argv.includes('--mock-linkedin');
const GUEST = /^https:\/\/www\.linkedin\.com\/(jobs-guest|jobs\/search)\//; // both public sources the extension may read
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
const cardHtml = (j) => `<li><div class="base-card base-search-card job-search-card" data-entity-urn="urn:li:jobPosting:${j.jobId}">
  <h3 class="base-search-card__title">${esc(j.title)}</h3>
  <h4 class="base-search-card__subtitle"><a class="hidden-nested-link">${esc(j.company)}</a></h4>
  <div class="base-search-card__metadata"><span class="job-search-card__location">${esc(j.location)}</span>
  <time class="job-search-card__listdate--new" datetime="2026-11-24">${esc(j.postedText || '5 minutes ago')}</time></div></div></li>`;
const FAKE = {
  us: [...Array(10)].map((_, i) => ({ jobId: String(4400000000 + i), title: `Admin Assistant ${i + 1}`, company: `US Company ${i + 1}`, location: ['Houston, TX', 'Austin, TX', 'Denver, CO'][i % 3], postedText: `${i + 3} minutes ago` })),
  uae: [...Array(10)].map((_, i) => ({ jobId: String(4500000000 + i), title: `Admin Officer ${i + 1}`, company: `UAE Company ${i + 1}`, location: ['Dubai, United Arab Emirates', 'Abu Dhabi, United Arab Emirates'][i % 2], postedText: `${i + 2} minutes ago` }))
};
let replay = null; // when set, the stand-in returns exactly these jobs
async function standIn(route) {
  const loc = (new URL(route.request().url()).searchParams.get('location') || '').toLowerCase();
  const jobs = replay || (/uae|united arab/.test(loc) ? FAKE.uae : FAKE.us);
  await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: jobs.map(cardHtml).join('\n') });
}
const SRC = MOCK_ALL ? 'stand-in LinkedIn' : 'live LinkedIn';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

// Uses the installed Google Chrome. Chrome 137+ ignores --load-extension, so the unpacked extension
// is loaded through the DevTools protocol (Extensions.loadUnpacked), which needs this debugging flag.
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chrome',
  headless: true,
  viewport: { width: 400, height: 900 },
  ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--enable-unsafe-extension-debugging']
});

const errors = [];
const requests = [];
context.on('request', async (req) => {
  if (!req.url().includes('linkedin.com')) return;
  const headers = await req.allHeaders().catch(() => ({}));
  requests.push({ url: req.url(), cookie: headers.cookie || headers.Cookie || null });
});
context.on('weberror', (e) => errors.push(`weberror: ${e.error().message}`));

try {
  if (MOCK_ALL) await context.route(GUEST, standIn);
  // Pretend the user is signed in to LinkedIn in this browser.
  await context.addCookies([{
    name: 'li_at', value: 'FAKE_E2E_LOGIN_COOKIE', domain: '.linkedin.com', path: '/',
    secure: true, httpOnly: true, sameSite: 'None'
  }]);

  const cdp = await context.browser().newBrowserCDPSession();
  const { id: extId } = await cdp.send('Extensions.loadUnpacked', { path: EXT });

  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.goto(`chrome-extension://${extId}/sidepanel.html`);
  const sw = context.serviceWorkers().find((w) => w.url().includes(extId))
    || await context.waitForEvent('serviceworker', { predicate: (w) => w.url().includes(extId), timeout: 15000 });
  check('extension loads in installed Chrome and its service worker starts', !!sw, `${extId}, ${sw.url().split(extId)[1]}`);

  const state = () => page.evaluate(() => chrome.storage.local.get(null));
  const waitForRadar = async (pred, label, timeout = 40000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const s = await state();
      const r = s.radars?.[0];
      if (s.settings?.consecutiveErrors > 0) throw new Error(`${label}: LinkedIn error/rate limit — ${s.settings.lastErrorText}`);
      if (r && pred(r)) return s;
      await sleep(500);
    }
    throw new Error(`${label}: timed out`);
  };
  const feedLocations = () => page.$$eval('#feed .job .job-loc', (els) => els.map((e) => e.textContent.trim()));

  // ---- 1. Onboarding: admin in United States, last 1 hour ----
  await page.fill('#onboarding-form input[placeholder^="e.g. Sales Operations"]', 'admin');
  await page.fill('#onboarding-form input[placeholder="e.g. Dubai, United Arab Emirates"]', 'United States');
  await page.click('#onboarding-form .pill:has-text("1h")');
  await page.click('#onboarding-form button:has-text("Start Radar")');
  await waitForRadar((r) => r.initialized, 'first search');
  await page.waitForSelector('#feed .job', { timeout: 10000 });
  const usLocs = await feedLocations();
  check(`Start Radar fills the feed from ${SRC}`, usLocs.length > 0, `${usLocs.length} jobs, e.g. ${usLocs.slice(0, 2).join(' / ')}`);
  await page.screenshot({ path: path.join(SHOTS, '1-feed-united-states.png'), fullPage: true });

  // ---- 2. Edit the same radar to location "uae" (what the user did) ----
  if (!MOCK_ALL) {
    console.log('…waiting 25 s before the second LinkedIn request (rate-limit courtesy)');
    await sleep(25000);
  } else {
    await sleep(2000);
  }
  await page.click('button[data-tab="radars"]');
  await page.click('#radar-list button:has-text("Edit")');
  await page.fill('#radar-editor input[placeholder="e.g. Dubai, United Arab Emirates"]', 'uae');
  await page.click('#radar-editor button:has-text("Save changes")');
  await waitForRadar((r) => r.location === 'uae' && r.initialized, 'edited search');
  await page.click('button[data-tab="feed"]');
  await sleep(500);
  const uaeLocs = await feedLocations();
  const UAE = /united arab emirates|dubai|abu dhabi|sharjah|ajman|ras al|fujairah|umm al/i;
  const outside = uaeLocs.filter((l) => !UAE.test(l));
  check('after changing location to "uae", feed has no jobs from elsewhere', uaeLocs.length > 0 && outside.length === 0,
    outside.length ? `outside UAE: ${outside.join(' / ')}` : `${uaeLocs.length} jobs, all in UAE`);
  const s = await state();
  const staleStored = Object.values(s.seenJobs).filter((j) => !UAE.test(j.location));
  check('no old-search jobs left in storage', staleStored.length === 0, staleStored.map((j) => j.location).join(' / '));
  await page.screenshot({ path: path.join(SHOTS, '2-feed-uae.png'), fullPage: true });

  // ---- 3. Automatic re-check on the 1-minute timer, no clicks ----
  const before = await state();
  const prevCheck = before.radars[0].lastCheckedAt;
  const victim = Object.values(before.seenJobs).sort((a, b) => a.order - b.order)[0];
  if (!MOCK_ALL) {
    // Replay the real UAE results from a stand-in so this step adds no LinkedIn traffic.
    replay = Object.values(before.seenJobs).sort((a, b) => a.order - b.order);
    await context.route(GUEST, standIn);
  }
  // Keep the test short: switch Settings to a fixed 1-minute interval. The extension then re-plans the
  // next check for 1 minute after the last one, which also exercises the Settings path.
  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'setSettings', patch: { pollIntervalMinutes: 1 } }));
  // Forget one job, so the automatic check must treat it as brand new and alert.
  await page.evaluate(async (id) => {
    const { seenJobs } = await chrome.storage.local.get('seenJobs');
    delete seenJobs[id];
    await chrome.storage.local.set({ seenJobs });
  }, victim.jobId);
  const pending = await page.evaluate(() => chrome.alarms.get('radar-poll'));
  console.log(`…waiting for the automatic check (alarm in ${Math.round((pending.scheduledTime - Date.now()) / 1000)} s)`);
  const after = await waitForRadar((r) => r.lastCheckedAt > prevCheck, 'automatic check', 110000);
  check('radar re-checks LinkedIn by itself (no clicks)', true, `${Math.round((after.radars[0].lastCheckedAt - prevCheck) / 1000)} s after the previous check`);
  const back = after.seenJobs[victim.jobId];
  check('a job it had not seen is treated as new', !!back && back.firstSeenAt > prevCheck,
    back ? `"${back.title}"` : `"${victim.title}" was not in LinkedIn's results this time`);
  await sleep(600);
  const top = await page.$eval('#feed .job .job-title', (a) => a.textContent).catch(() => '');
  check('the new job is at the top of the feed', top === victim.title, `top: "${top}"`);
  const notes = await page.evaluate(() => chrome.notifications.getAll());
  const noteIds = Object.keys(notes);
  check('a desktop notification was created for it', noteIds.some((id) => id.startsWith(`job|${victim.jobId}|`)), noteIds.join(', ') || 'none');
  const next = await page.evaluate(() => chrome.alarms.get('radar-poll'));
  const gap = Math.round((next.scheduledTime - after.radars[0].lastCheckedAt) / 1000);
  const mins = intervalForRadar(after.radars[0], after.settings);
  const lo = mins * 60, hi = lo + Math.min(30, mins * 15); // interval + random delay (25%, max 30 s)
  check(`next automatic check follows the ${mins}-minute setting (${lo}–${hi} s)`, gap >= lo - 2 && gap <= hi + 2, `${gap} s`);
  await page.screenshot({ path: path.join(SHOTS, '3-after-auto-check.png') });
  if (!MOCK_ALL) { await context.unroute(GUEST, standIn); replay = null; }

  // ---- 4. Rate-limit pause (simulated, no LinkedIn request) ----
  const realSettings = (await state()).settings;
  await page.evaluate((st) => chrome.storage.local.set({
    settings: { ...st, backoffUntil: Date.now() + 8000, consecutiveErrors: 1, lastErrorText: 'LinkedIn rate-limited' }
  }), realSettings);
  await sleep(700);
  const paused = await page.evaluate(() => ({
    status: document.getElementById('status').textContent,
    disabled: document.getElementById('check-now').disabled,
    title: document.getElementById('check-now').title
  }));
  check('rate-limited: amber countdown shown and Check now disabled with a reason',
    /auto-resuming in/.test(paused.status) && paused.disabled && /resume automatically/.test(paused.title), paused.status);
  await page.screenshot({ path: path.join(SHOTS, '4-rate-limited.png') });
  await sleep(8500); // pause ends ~7.3 s from here; the pause must be lifted within ~1 s
  // The button may still show its normal 30 s cooldown after a recent check; what matters is the pause is gone.
  const resumed = await page.evaluate(() => {
    const b = document.getElementById('check-now');
    return { pauseGone: !/slow down/.test(b.title), amberGone: !document.getElementById('status').classList.contains('amber'), title: b.title };
  });
  check('rate-limit pause lifts on time (button + status bar)', resumed.pauseGone && resumed.amberGone, resumed.title);
  await page.evaluate((st) => chrome.storage.local.set({ settings: st }), { ...realSettings, backoffUntil: 0, consecutiveErrors: 0, lastErrorText: '' });

  // ---- 5. Cookie check ----
  const guest = requests.filter((r) => GUEST.test(r.url));
  check('service worker requests were captured', guest.length >= 3, `${guest.length} requests`);
  check('no Cookie header sent even though a LinkedIn login cookie exists', guest.length > 0 && guest.every((r) => !r.cookie),
    guest.find((r) => r.cookie)?.cookie || 'none sent');
  check("requests only go to LinkedIn's public job search", requests.every((r) => GUEST.test(r.url)),
    requests.map((r) => new URL(r.url).pathname).join(', '));

  // ---- 6. Errors ----
  check('no errors in side panel or service worker', errors.length === 0, errors.join(' | '));
} catch (e) {
  check('run completed', false, e.message);
} finally {
  await context.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed. Screenshots: ${SHOTS}`);
process.exit(failed ? 1 : 0);
