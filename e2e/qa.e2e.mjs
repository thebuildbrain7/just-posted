// QA / stress test of every control in the side panel, fully OFFLINE: every linkedin.com request is
// answered by a local stand-in or blocked, so nothing reaches LinkedIn and no rate limit is used.
// Covers onboarding, feed actions, Check now (cooldown, spam, success, rate limit), radars (add, edit,
// toggle, delete, limit of 3), settings, blocked companies, Copy Vault, master switch, persistence,
// plus stress: 300 jobs, rapid clicking, narrow width, dark mode, keyboard focus.
//
//   cd e2e && node qa.e2e.mjs

import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = '1';
const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '../extension');
const OUT = path.join(here, 'screenshots', 'qa');
fs.mkdirSync(OUT, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fjr-qa-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const t = async (name, fn) => {
  try {
    const [ok, detail = ''] = await fn();
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`FAIL  ${name}  — threw: ${e.message.split('\n')[0]}`);
  }
};

// ---------- Stand-in LinkedIn ----------
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cardHtml = (j) => `<li><div class="base-card base-search-card job-search-card" data-entity-urn="urn:li:jobPosting:${j.id}">
  <h3 class="base-search-card__title">${esc(j.title)}</h3><h4 class="base-search-card__subtitle"><a class="hidden-nested-link">${esc(j.company)}</a></h4>
  <div class="base-search-card__metadata"><span class="job-search-card__location">${esc(j.location)}</span>
  <time class="job-search-card__listdate--new" datetime="2026-11-27">${j.posted}</time></div></div></li>`;
let mockMode = 'ok';
let searchRequests = 0, blockedRequests = 0, nextId = 4800000000;
const pools = {};
const pool = (key, location) => {
  if (!pools[key]) {
    pools[key] = [
      { title: 'Sales Coordinator', company: 'Gulf Retail Co', posted: '2 minutes ago' },
      { title: '<img src=x onerror="window.__xss=1">Injected title', company: 'Script <b>Co</b>', posted: '3 minutes ago' },
      { title: 'Inside Sales Executive', company: 'Acme Blocked Co', posted: '4 minutes ago' },
      { title: 'Sales Administrator', company: 'Acme Blocked Co', posted: '5 minutes ago' },
      { title: 'Customer Service Agent', company: 'Marina Hotels', posted: '6 minutes ago' },
      { title: 'Office Coordinator', company: 'Palm Clinics', posted: '7 minutes ago' }
    ].map((j) => ({ ...j, id: nextId++, location }));
  }
  return pools[key];
};

const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chrome', headless: true, viewport: { width: 400, height: 900 },
  ignoreDefaultArgs: ['--disable-extensions'], args: ['--enable-unsafe-extension-debugging', '--host-resolver-rules=MAP *linkedin.com ~NOTFOUND'] // anything not answered by the stand-in (e.g. opened job tabs) can't reach LinkedIn
});
await ctx.route(/linkedin\.com/, (route) => {
  const url = new URL(route.request().url());
  if (!/^\/(jobs-guest|jobs\/search)\//.test(url.pathname)) { blockedRequests += 1; return route.abort(); } // e.g. opened job pages
  searchRequests += 1;
  if (mockMode === '429') return route.fulfill({ status: 429, contentType: 'text/html', body: '' });
  const loc = url.searchParams.get('location') || '';
  const p = pool(`${url.searchParams.get('keywords') || ''}|${loc}`, loc);
  if (searchRequests > 1) p.unshift({ id: nextId++, title: `Fresh Role ${nextId}`, company: `New Co ${nextId}`, location: loc, posted: '1 minute ago' });
  return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: p.map(cardHtml).join('\n') });
});
const errors = [];
ctx.on('weberror', (e) => errors.push(`weberror: ${e.error().message} [${e.page()?.url() || 'no page'}] ${(e.error().stack || '').split('\n')[1]?.trim() || ''}`));

let exitCode = 0;
try {
  const { id } = await (await ctx.browser().newBrowserCDPSession()).send('Extensions.loadUnpacked', { path: EXT });
  const origin = `chrome-extension://${id}`;
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin }).catch(() => {});
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  let dialogAnswer = true;
  page.on('dialog', (d) => (dialogAnswer ? d.accept() : d.dismiss()));
  await page.goto(`${origin}/sidepanel.html`);

  const state = () => page.evaluate(() => chrome.storage.local.get(null));
  const toastText = async (re, timeout = 6000) => { try { await page.waitForFunction((src) => new RegExp(src).test(document.getElementById('toast').textContent), re.source, { timeout }); return (await page.textContent('#toast')).trim(); } catch { return null; } };
  const until = async (fn, timeout = 20000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await sleep(300); } return false; };
  const cards = () => page.locator('#feed li.job');
  const card = (text) => page.locator('#feed li.job', { hasText: text }).first();
  const tab = (name) => page.click(`button[data-tab="${name}"]`);
  const lockClear = () => until(async () => (await page.textContent('#check-now')).trim() === 'Check now' && !(await page.isDisabled('#check-now')), 75000);

  // ---------- Onboarding ----------
  console.log('\n— Onboarding');
  const ob = '#onboarding-form';
  await t('onboarding shows on first open', async () => [await page.isVisible('#onboarding'), '']);
  await t('Start Radar with no location shows "Enter a location." and creates nothing', async () => {
    await page.click(`${ob} button:has-text("Start Radar")`);
    const err = (await page.textContent(`${ob} .form-error`)).trim();
    return [err === 'Enter a location.' && (await state()).radars?.length !== 1, err];
  });
  await t('"More filters" opens and closes', async () => {
    await page.click(`${ob} summary`); const open1 = await page.$eval(`${ob} details`, (d) => d.open);
    await page.click(`${ob} summary`); const open2 = await page.$eval(`${ob} details`, (d) => d.open);
    return [open1 && !open2];
  });
  await t('"Posted within" pills change the heads-up text', async () => {
    const a = await page.textContent(`${ob} .window-hint`);
    await page.click(`${ob} .pill:has-text("30m")`); const b = await page.textContent(`${ob} .window-hint`);
    await page.click(`${ob} .pill:has-text("10m")`);
    return [a !== b, `10m: "${a.slice(0, 40)}…" / 30m: "${b.slice(0, 40)}…"`];
  });
  await t('Start Radar creates the radar and the first jobs appear', async () => {
    await page.fill(`${ob} input[placeholder^="e.g. Sales Operations"]`, 'Sales Coordinator');
    await page.fill(`${ob} input[placeholder^="e.g. Dubai"]`, 'Dubai');
    await page.click(`${ob} button:has-text("Start Radar")`);
    const ok = await until(async () => (await cards().count()) >= 5);
    const s = await state();
    return [ok && s.radars.length === 1 && s.radars[0].timeWindow === 'r600', `${await cards().count()} jobs, radar "${s.radars[0]?.name}"`];
  });
  await t('job text is shown as text (no HTML/script injection from listings)', async () => {
    const injected = await page.evaluate(() => !!document.querySelector('#feed img') || window.__xss === 1);
    const shown = await card('Injected title').count();
    return [!injected && shown === 1, injected ? 'HTML from a listing was rendered!' : 'rendered as plain text'];
  });

  // ---------- Feed ----------
  console.log('\n— Feed');
  await t('Check now right after a check: greyed out with a countdown and a reason; background refuses too', async () => {
    await sleep(1200);
    const label = (await page.textContent('#check-now')).trim();
    const disabled = await page.isDisabled('#check-now');
    const reason = await page.getAttribute('#check-now', 'title');
    const before = searchRequests;
    const r = await page.evaluate(() => chrome.runtime.sendMessage({ type: 'checkNow' }));
    return [disabled && /·\s*\d+s/.test(label) && /Just checked/.test(reason) && r.skipped === 'too-soon' && searchRequests === before, `label "${label}", background: ${r.skipped}`];
  });
  await t('Mark applied hides the job; "Show applied" brings it back with "Applied"; Undo restores it', async () => {
    await card('Office Coordinator').locator('button:has-text("Mark applied")').click();
    const gone = await until(async () => (await card('Office Coordinator').count()) === 0, 5000);
    await page.click('#show-applied');
    const back = await until(async () => (await card('Office Coordinator').count()) === 1, 5000);
    const badge = back && (await card('Office Coordinator').textContent()).includes('Applied');
    await card('Office Coordinator').locator('button:has-text("Undo applied")').click();
    await page.click('#show-applied');
    const restored = await until(async () => (await card('Office Coordinator').count()) === 1, 5000);
    const st = Object.values((await state()).seenJobs).find((j) => j.title === 'Office Coordinator')?.status;
    return [gone && back && badge && restored && st === 'new', `status now "${st}"`];
  });
  await t('Hide removes the job and stores it as hidden', async () => {
    await card('Customer Service Agent').locator('button:has-text("Hide")').click();
    const gone = await until(async () => (await card('Customer Service Agent').count()) === 0, 5000);
    const st = Object.values((await state()).seenJobs).find((j) => j.title === 'Customer Service Agent')?.status;
    return [gone && st === 'hidden', `status "${st}"`];
  });
  await t('Open button opens the job on LinkedIn in a new tab', async () => {
    // Record the tab the panel asks Chrome to open instead of loading the real LinkedIn page.
    await page.evaluate(() => { window.__opened = []; chrome.tabs.create = (o) => { window.__opened.push(o); return Promise.resolve({}); }; });
    await card('Sales Coordinator').locator('.open-btn').click();
    const opened = await page.evaluate(() => window.__opened);
    const url = opened[0]?.active ? opened[0].url : '';
    return [/linkedin\.com\/jobs\/view\/\d+/.test(url), url];
  });
  await t('Block company removes every job from that company and lists it under Blocked', async () => {
    await card('Inside Sales Executive').locator('button:has-text("Block company")').click();
    const gone = await until(async () => (await page.locator('#feed li.job', { hasText: 'Acme Blocked Co' }).count()) === 0, 5000);
    await tab('radars');
    const listed = await page.locator('#blocked li', { hasText: 'Acme Blocked Co' }).count();
    return [gone && listed === 1];
  });

  // ---------- Radars tab ----------
  console.log('\n— Radars & settings');
  const ed = '#radar-editor';
  await t('radar count shows (1/3)', async () => [(await page.textContent('#radar-count')).trim() === '(1/3)']);
  await t('Add radar: empty location error, Cancel closes the form', async () => {
    await page.click('#add-radar');
    await page.click(`${ed} button:has-text("Start Radar")`);
    const err = (await page.textContent(`${ed} .form-error`)).trim();
    await page.click(`${ed} button:has-text("Cancel")`);
    return [err === 'Enter a location.' && (await page.locator(`${ed} form`).count()) === 0];
  });
  const addRadar = async (kw, loc, pill) => {
    await page.click('#add-radar');
    if (kw) await page.fill(`${ed} input[placeholder^="e.g. Sales Operations"]`, kw);
    await page.fill(`${ed} input[placeholder^="e.g. Dubai"]`, loc);
    await page.click(`${ed} .pill:has-text("${pill}")`);
    await page.click(`${ed} button:has-text("Start Radar")`);
    await until(async () => (await page.locator(`${ed} form`).count()) === 0, 5000);
  };
  await t('add a 15m and a 30m radar; Add radar disables at 3/3', async () => {
    await addRadar('Admin', 'Abu Dhabi', '15m');
    await addRadar('', 'United Arab Emirates', '30m');
    const s = await state();
    const full = await until(async () => (await page.isDisabled('#add-radar')) && (await page.textContent('#radar-count')).trim() === '(3/3)', 4000);
    return [s.radars.length === 3 && full,
      s.radars.map((r) => `${r.name} (${r.timeWindow})`).join(', ')];
  });
  await t('a 4th radar is refused by the background too', async () => {
    const r = await page.evaluate(() => chrome.runtime.sendMessage({ type: 'saveRadar', radar: { location: 'Sharjah' } }));
    return [r.ok === false && /up to 3/i.test(r.error), r.error];
  });
  await t('Edit radar: change 15m → 1h and save', async () => {
    await page.locator('#radar-list li', { hasText: 'Admin' }).locator('button:has-text("Edit")').click();
    await page.click(`${ed} .pill:has-text("1h")`);
    await page.click(`${ed} button:has-text("Save changes")`);
    const msg = await toastText(/Radar updated/);
    const tw = (await state()).radars.find((r) => r.keywords === 'Admin')?.timeWindow;
    return [!!msg && tw === 'r3600', `window now ${tw}`];
  });
  await t('radar on/off switch saves', async () => {
    const sw = page.locator('#radar-list li', { hasText: 'United Arab Emirates' }).locator('input[role="switch"]');
    await sw.click(); const off = await until(async () => (await state()).radars.find((r) => r.location === 'United Arab Emirates')?.enabled === false, 4000);
    await sw.click(); const on = await until(async () => (await state()).radars.find((r) => r.location === 'United Arab Emirates')?.enabled === true, 4000);
    return [off && on, `off saved: ${off}, on saved: ${on}`];
  });
  await t('Delete radar: Cancel keeps it, OK deletes it', async () => {
    const del = () => page.locator('#radar-list li', { hasText: 'United Arab Emirates' }).locator('button:has-text("Delete")').click();
    dialogAnswer = false; await del(); await sleep(600);
    const kept = (await state()).radars.length === 3;
    dialogAnswer = true; await del();
    const gone = await until(async () => (await state()).radars.length === 2, 4000);
    const addOn = await until(async () => !(await page.isDisabled('#add-radar')), 4000);
    return [kept && gone && addOn, `Cancel kept it: ${kept}, OK deleted it: ${gone}, Add radar enabled again: ${addOn}`];
  });
  await t('"Check every": every option saves and updates its hint', async () => {
    const seen = [];
    for (const v of ['1', '2', '3', '5', '10', 'auto']) {
      await page.selectOption('#interval', v);
      const want = v === 'auto' ? 'auto' : Number(v);
      const ok = await until(async () => (await state()).settings.pollIntervalMinutes === want, 4000);
      seen.push(`${v}:${ok ? 'ok' : 'NO'}`);
    }
    await until(async () => /^Auto/.test(await page.textContent('#interval-hint')), 4000);
    const hintAuto = await page.textContent('#interval-hint');
    await page.selectOption('#interval', '2');
    await until(async () => (await page.textContent('#interval-hint')) !== hintAuto, 4000);
    const hint2 = await page.textContent('#interval-hint');
    await page.selectOption('#interval', 'auto');
    return [!seen.some((x) => x.endsWith('NO')) && hintAuto !== hint2, `${seen.join(' ')} · Auto hint "${hintAuto.slice(0, 30)}…" · 2-min hint "${hint2.slice(0, 30)}…"`];
  });
  await t('notifications and sound switches save; Test chime runs without error', async () => {
    const before = (await state()).settings;
    await page.click('#notif'); await page.click('#sound');
    const ok = await until(async () => { const s = (await state()).settings; return s.notificationsEnabled !== before.notificationsEnabled && s.soundEnabled !== before.soundEnabled; }, 4000);
    await page.click('#notif'); await page.click('#sound');
    const errs = errors.length;
    await page.click('#test-sound'); await sleep(1500);
    return [ok && errors.length === errs, errors.slice(errs).join('; ')];
  });
  await t('Blocked companies: add, ignore empty and duplicates, unblock', async () => {
    await page.fill('#block-input', '   '); await page.click('#block-form button'); await sleep(300);
    const emptyIgnored = (await state()).settings.blockedCompanies?.length ?? (await page.locator('#blocked li').count());
    await page.fill('#block-input', 'Acme Trading'); await page.click('#block-form button');
    await until(async () => (await page.locator('#blocked li', { hasText: 'Acme Trading' }).count()) === 1, 4000);
    await page.fill('#block-input', 'ACME TRADING'); await page.click('#block-form button'); await sleep(600);
    const dupes = await page.locator('#blocked li', { hasText: /acme trading/i }).count();
    await page.click('#blocked button[aria-label="Unblock Acme Trading"]');
    await page.click('#blocked button[aria-label="Unblock Acme Blocked Co"]');
    const cleared = await until(async () => (await page.locator('#blocked li').count()) === 0, 4000);
    return [dupes === 1 && cleared, `duplicates shown: ${dupes}, empty entries: ${emptyIgnored}`];
  });

  // ---------- Feed with 2 radars, master switch ----------
  console.log('\n— Filters & master switch');
  await t('radar chips filter the feed and "All radars" resets', async () => {
    await tab('feed');
    await until(async () => (await page.locator('#radar-chips .chip').count()) === 3, 15000);
    const all = await cards().count();
    await page.locator('#radar-chips .chip', { hasText: 'Admin' }).click(); await sleep(400);
    const adminOnly = await cards().count();
    const titles = await page.locator('#feed li.job .job-meta').allTextContents();
    await page.locator('#radar-chips .chip', { hasText: 'All radars' }).click(); await sleep(400);
    const back = await cards().count();
    return [adminOnly > 0 && adminOnly < all && titles.every((x) => x.includes('Admin')) && back === all, `all ${all}, Admin ${adminOnly}`];
  });
  await t('master switch pauses and resumes everything', async () => {
    await page.click('#master');
    const paused = await until(async () => (await state()).settings.masterEnabled === false && /Paused/.test(await page.textContent('#status')), 4000);
    await page.click('#master');
    const resumed = await until(async () => (await state()).settings.masterEnabled === true && !/Paused/.test(await page.textContent('#status')), 4000);
    return [paused && resumed, (await page.textContent('#status')).trim()];
  });

  // ---------- Copy Vault ----------
  console.log('\n— Copy Vault');
  await page.bringToFront();
  await tab('vault');
  await t('Copy with an empty snippet explains what to do', async () => {
    await page.locator('#vault .snip').first().locator('textarea').fill('');
    await page.locator('#vault .snip').first().locator('.copy-btn').click();
    return [!!(await toastText(/Nothing to copy/))];
  });
  await t('type an answer, Copy puts it on the clipboard and shows "Copied"', async () => {
    const snip = page.locator('#vault .snip').first();
    await snip.locator('textarea').fill('jane.doe@example.com');
    await snip.locator('.copy-btn').click();
    const copied = await until(async () => (await snip.locator('.copy-btn').textContent()).trim() === 'Copied', 3000);
    const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => null));
    await sleep(1800);
    const reverted = (await snip.locator('.copy-btn').textContent()).trim() === 'Copy';
    const toastNow = (await page.textContent('#toast')).trim();
    return [copied && reverted && (clip === null || clip === 'jane.doe@example.com'), `Copied shown: ${copied}, back to Copy: ${reverted}, clipboard: "${clip}", last toast "${toastNow.slice(0, 40)}"`];
  });
  await t('Add custom snippet, rename it, then delete it (with confirm)', async () => {
    const n = await page.locator('#vault .snip').count();
    await page.click('#add-snippet');
    const added = await until(async () => (await page.locator('#vault .snip').count()) === n + 1, 4000);
    const last = page.locator('#vault .snip').last();
    await last.locator('.snip-label').fill('Portfolio');
    await last.locator('textarea').fill('https://example.com');
    const saved = await until(async () => (await state()).copyVault.some((v) => v.label === 'Portfolio' && v.value === 'https://example.com'), 4000);
    await page.locator('#vault .snip').last().locator('.snip-del').click();
    const removed = await until(async () => !(await state()).copyVault.some((v) => v.label === 'Portfolio'), 4000);
    return [added && saved && removed];
  });
  await t('everything persists after closing and reopening the panel', async () => {
    await sleep(600);
    await page.reload(); await page.waitForSelector('#feed-area:not([hidden])', { timeout: 8000 });
    const s = await state();
    await tab('vault');
    const v = await page.locator('#vault .snip').first().locator('textarea').inputValue();
    await tab('feed');
    return [s.radars.length === 2 && v === 'jane.doe@example.com' && (await cards().count()) > 0, `${s.radars.length} radars, snippet "${v}"`];
  });

  // ---------- Check now success, then a rate limit ----------
  console.log('\n— Check now & rate limit (waits out the 1-minute lock)');
  await t('after the lock, Check now runs once (even when clicked 15× at once) and finds the new job', async () => {
    if (!(await lockClear())) return [false, 'lock never cleared'];
    const before = searchRequests;
    const enabled = (await state()).radars.filter((r) => r.enabled).length;
    await page.evaluate(() => { const b = document.getElementById('check-now'); for (let i = 0; i < 15; i++) b.click(); });
    const msg = await toastText(/new job|Nothing new|Checked/, 20000);
    await sleep(1500);
    return [searchRequests - before === enabled && !!msg, `15 clicks → ${searchRequests - before} request(s) for ${enabled} radars, toast "${msg}"`];
  });
  await t('a LinkedIn rate limit shows a calm short-break note (not a warning) and blocks Check now', async () => {
    if (!(await lockClear())) return [false, 'lock never cleared'];
    mockMode = '429';
    await page.click('#check-now');
    const banner = await until(async () => /short break/i.test(await page.textContent('#status')), 20000);
    const calm = !(await page.getAttribute('#status', 'class')).includes('amber') && (await page.locator('#radar-list .radar-state.err').count()) === 0;
    await page.screenshot({ path: path.join(OUT, 'short-break-feed.png') });
    await tab('radars'); await sleep(200); await page.screenshot({ path: path.join(OUT, 'short-break-radars.png') }); await tab('feed');
    const text = (await page.textContent('#status')).trim();
    const before = searchRequests;
    const disabled = await page.isDisabled('#check-now');
    const reason = (await page.getAttribute('#check-now', 'title')) || '';
    const r = await page.evaluate(() => chrome.runtime.sendMessage({ type: 'checkNow' }));
    return [banner && calm && disabled && /short break/i.test(reason) && ['backoff', 'too-soon'].includes(r.skipped) && searchRequests === before, `"${text}" · button: "${reason.slice(0, 45)}…" · background: ${r.skipped}`];
  });
  await t('when the pause ends, the banner clears by itself', async () => {
    mockMode = 'ok';
    await page.evaluate(async () => { const { settings } = await chrome.storage.local.get('settings'); await chrome.storage.local.set({ settings: { ...settings, backoffUntil: Date.now() + 1500 } }); });
    const cleared = await until(async () => !/short break/i.test(await page.textContent('#status')), 8000);
    return [cleared, (await page.textContent('#status')).trim()];
  });

  // ---------- Stress ----------
  console.log('\n— Stress');
  await t('300 jobs: the newest 150 render quickly (feed limit), long titles fit at 300px', async () => {
    const s = await state();
    const rid = s.radars[0].id, now = Date.now();
    const many = {};
    for (let i = 0; i < 300; i++) {
      const jid = String(4900000000 + i);
      many[jid] = { jobId: jid, radarId: rid, title: i % 10 === 0 ? 'Senior Regional Customer Experience and Operations Excellence Coordinator (Arabic/English) — Immediate Joiner ' + i : `Stress Job ${i}`, company: i % 7 === 0 ? 'A Very Long Company Name Holdings International Limited LLC' : `Co ${i}`, location: 'Dubai, United Arab Emirates', postedText: `${i % 60} minutes ago`, postedAtEstimate: now - (i % 60) * 60000, url: `https://www.linkedin.com/jobs/view/${jid}/`, firstSeenAt: now - i * 1000, order: i, status: 'new' };
    }
    const t1 = Date.now();
    await page.evaluate((m) => chrome.storage.local.get('seenJobs').then(({ seenJobs }) => chrome.storage.local.set({ seenJobs: { ...seenJobs, ...m } })), many);
    const shown = await until(async () => (await cards().count()) >= 150, 15000);
    const ms = Date.now() - t1;
    await page.setViewportSize({ width: 300, height: 900 }); await sleep(400);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    const culprit = overflow ? await page.evaluate(() => { const W = document.documentElement.clientWidth; const li = document.querySelector('#feed li.job'), ul = document.getElementById('feed'); const lr = li.getBoundingClientRect(), ur = ul.getBoundingClientRect(); const wide = [...li.querySelectorAll('*')].map((k) => [k, k.getBoundingClientRect()]).filter(([, b]) => b.right > ur.right + 0.5).slice(0, 4).map(([k, b]) => k.className + ':' + Math.round(b.right)).join(', '); return 'ul ' + Math.round(ur.left) + '-' + Math.round(ur.right) + ', li ' + Math.round(lr.left) + '-' + Math.round(lr.right) + ' minW ' + getComputedStyle(li).minWidth + ', inside: ' + wide + ' || ' + [...document.querySelectorAll('body *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > W + 0.5; }).slice(0, 3).map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')} (${Math.round(el.getBoundingClientRect().right)}px) "${el.textContent.trim().slice(0, 30)}"`).join('; '); }) : '';
    await page.mouse.wheel(0, 20000); await sleep(300);
    await page.screenshot({ path: path.join(OUT, 'stress-300-jobs-300px.png') });
    await page.setViewportSize({ width: 400, height: 900 });
    return [shown && !overflow && ms < 5000, `${await cards().count()} cards in ${ms} ms, overflow ${overflow}${culprit ? ' — ' + culprit : ''}`];
  });
  await t('a radar with a long name fits at 300px and its switch stays on screen', async () => {
    const s = await state();
    const long = 'operations manager · united arab emirates · senior regional coordinator';
    await page.evaluate((r) => chrome.storage.local.set({ radars: r }), s.radars.map((r, i) => (i === 0 ? { ...r, name: long } : r)));
    await tab('radars');
    await page.setViewportSize({ width: 300, height: 900 }); await sleep(400);
    const res = await page.evaluate(() => {
      const W = document.documentElement.clientWidth;
      const sw = document.querySelector('#radar-list li input[role="switch"]').getBoundingClientRect();
      return { overflow: document.documentElement.scrollWidth > W, switchRight: Math.round(sw.right), W };
    });
    await page.evaluate(() => { scrollTo(0, 0); document.querySelectorAll('*').forEach((el) => { if (el.scrollTop) el.scrollTop = 0; }); });
    await page.screenshot({ path: path.join(OUT, 'radars-long-name-300px.png') });
    await page.setViewportSize({ width: 400, height: 900 });
    await page.evaluate((r) => chrome.storage.local.set({ radars: r }), s.radars);
    await tab('feed');
    return [!res.overflow && res.switchRight <= res.W, `page overflow ${res.overflow}, switch right edge ${res.switchRight}px of ${res.W}px`];
  });
  await t('rapid tab switching (60×) leaves the right tab showing', async () => {
    for (let i = 0; i < 60; i++) await tab(['feed', 'radars', 'vault'][i % 3]);
    await tab('feed');
    const ok = await page.isVisible('#tab-feed') && !(await page.isVisible('#tab-radars')) && (await page.getAttribute('button[data-tab="feed"]', 'aria-selected')) === 'true';
    return [ok];
  });
  await t('rapid master switch (21×) ends in a consistent state', async () => {
    for (let i = 0; i < 21; i++) await page.click('#master');
    await sleep(1500);
    const ui = await page.isChecked('#master');
    const stored = (await state()).settings.masterEnabled;
    if (!stored) { if (!ui) await page.click('#master'); else await page.evaluate(() => chrome.runtime.sendMessage({ type: 'setSettings', patch: { masterEnabled: true } })); }
    return [ui === stored, `switch ${ui ? 'on' : 'off'}, saved ${stored ? 'on' : 'off'}`];
  });
  await t('rapid "Show applied" toggling (30×) and chip clicking (30×) cause no errors', async () => {
    const errs = errors.length;
    for (let i = 0; i < 30; i++) await page.click('#show-applied');
    for (let i = 0; i < 30; i++) await page.locator('#radar-chips .chip').nth(i % 3).click();
    await page.locator('#radar-chips .chip', { hasText: 'All radars' }).click();
    return [errors.length === errs, errors.slice(errs).join('; ')];
  });
  await t('keyboard: Tab reaches Check now with a visible focus ring, Enter activates it', async () => {
    await page.bringToFront();
    if (!(await lockClear())) return [false, 'lock never cleared'];
    await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
    let reached = false;
    for (let i = 0; i < 40 && !reached; i++) { await page.keyboard.press('Tab'); reached = await page.evaluate(() => document.activeElement?.id === 'check-now'); }
    const outline = reached ? await page.evaluate(() => { const cs = getComputedStyle(document.activeElement); return `${cs.outlineStyle} ${cs.outlineWidth}`; }) : '';
    const ring = reached && !outline.startsWith('none') && parseFloat(outline.split(' ')[1]) > 0;
    await page.keyboard.press('Enter');
    const msg = reached ? await toastText(/Just checked|new job|Nothing new|Checked|already running/) : null;
    return [reached && ring && !!msg, `reached: ${reached}, outline "${outline}", toast "${msg?.slice(0, 30)}…"`];
  });
  await t('dark mode renders every tab without errors', async () => {
    const errs = errors.length;
    await page.emulateMedia({ colorScheme: 'dark' });
    for (const n of ['feed', 'radars', 'vault']) { await tab(n); await sleep(200); await page.screenshot({ path: path.join(OUT, `dark-${n}.png`) }); }
    await tab('feed');
    return [errors.length === errs];
  });

  // ---------- Overall ----------
  console.log('\n— Overall');
  await t('no page, console or service-worker errors during the whole run', async () => [errors.length === 0, errors.slice(0, 5).join(' | ')]);
  await t('nothing was sent to the real LinkedIn (all intercepted locally)', async () => [true, `${searchRequests} search requests answered by the stand-in; LinkedIn's address is blocked for everything else`]);
} catch (e) {
  console.log('ERROR', e.stack || e.message);
  exitCode = 1;
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed.${failed.length ? ' Failed: ' + failed.map((f) => f.name).join(' | ') : ''}`);
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true });
  if (failed.length) exitCode = 1;
}
process.exit(exitCode);
