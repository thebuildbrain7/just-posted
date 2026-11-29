// Runs the real background.js against mocked chrome.* APIs and a fake LinkedIn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeChrome, waitFor } from './chromeMock.js';
import { card, SAMPLE_HTML, CHALLENGE_HTML, NO_RESULTS_PAGE } from './fixtures.js';

const chrome = makeChrome();
globalThis.chrome = chrome;

const calls = [];
let responder = () => ({ status: 200, body: SAMPLE_HTML });
globalThis.fetch = async (url, opts) => {
  calls.push({ url, opts });
  const r = await responder(url);
  if (r.throw) throw new TypeError('Failed to fetch');
  return {
    status: r.status,
    ok: r.status >= 200 && r.status < 300,
    redirected: !!r.finalUrl,
    url: r.finalUrl || url,
    text: async () => r.body || ''
  };
};

const bg = await import('../background.js');
for (const f of chrome._listeners.installed) await f({ reason: 'install' });

const S = () => chrome._store;
const radar1 = () => S().radars[0];
const MIN = 60000;
// "r623" -> "r600": the window a request asked for, ignoring the 1–119 s nudge that keeps links unique.
const baseWindow = (v) => { const s = Number(String(v).slice(1)); return `r${[3600, 1800, 900, 600].find((b) => s >= b && s < b + 120)}`; };
// Simulates the next scheduled alarm. By default it first moves every radar's last check back an hour,
// so all radars are due (each radar now has its own interval); pass { advance: false } to test due-gating.
// A scheduled cycle checks ONE radar (the most overdue): { first } makes the matching radar by far the most
// overdue (the others were checked 3 min ago: past the shared 2-min gap, but barely due).
const fireAlarm = ({ advance = true, first = null } = {}) => {
  if (advance) for (const r of S().radars || []) if (r.lastCheckedAt) r.lastCheckedAt = first ? (first(r) ? r.lastCheckedAt - 600 * MIN : Date.now() - 3 * MIN) : r.lastCheckedAt - 60 * MIN;
  for (const f of chrome._listeners.alarm) f({ name: 'radar-poll' });
};
const extra = (n, title = `Sales Ops Analyst ${n}`) =>
  card({ id: String(4200000000 + n), title, company: `Company ${n}`, location: 'Dubai', posted: '2 minutes ago' });

test('install writes defaults and schedules nothing without radars', () => {
  assert.equal(S().settings.masterEnabled, true);
  assert.equal(S().settings.pollIntervalMinutes, 'auto');
  assert.equal(S().copyVault.length, 6);
  assert.equal(chrome._alarms['radar-poll'], undefined);
});

test('saveRadar validates input', async () => {
  const r = await chrome.send({ type: 'saveRadar', radar: { keywords: 'Sales Operations', location: '' } });
  assert.equal(r.ok, false);
  assert.match(r.error, /location/i);
});

test('new radar: immediate silent first poll, cookie-less fetch, alarm scheduled', async () => {
  const before = Date.now();
  const r = await chrome.send({ type: 'saveRadar', radar: { keywords: 'Sales Operations', location: 'Dubai, United Arab Emirates', under10Applicants: true } });
  assert.equal(r.ok, true);
  assert.equal(r.radar.name, 'Sales Operations · Dubai, United Arab Emirates');
  await waitFor(() => radar1()?.initialized);

  assert.equal(calls.length, 1);
  // Full public search page (one request, ~60 cards), same verified params, no pagination.
  // The window is nudged 1–119 s so the exact link never repeats (LinkedIn would return a stored answer).
  const m = calls[0].url.match(/^https:\/\/www\.linkedin\.com\/jobs\/search\/\?keywords=Sales%20Operations&location=Dubai%2C%20United%20Arab%20Emirates&f_TPR=r(\d+)&f_EA=true$/);
  assert.ok(m && Number(m[1]) >= 601 && Number(m[1]) <= 719, calls[0].url);
  assert.equal(calls[0].opts.credentials, 'omit');
  assert.equal(calls[0].opts.cache, 'no-store');
  assert.ok(!('Cookie' in (calls[0].opts.headers || {})));

  assert.equal(Object.keys(S().seenJobs).length, 3);
  assert.equal(chrome._notifications.length, 0, 'first poll is silent');
  assert.equal(radar1().lastResultCount, 3);
  assert.equal(radar1().lastStatus, 'ok');
  const alarm = chrome._alarms['radar-poll'];
  assert.ok(alarm && alarm.scheduledTime >= before + 2 * MIN && alarm.scheduledTime <= Date.now() + 2 * MIN + 30000);
});

test('filter edits do not re-initialise the radar', async () => {
  const r = await chrome.send({ type: 'saveRadar', radar: { ...radar1(), excludeTitleWords: 'Senior, Intern' } });
  assert.equal(r.ok, true);
  assert.equal(radar1().initialized, true);
  assert.deepEqual(radar1().excludeTitleWords, ['Senior', 'Intern']);
});

test('scheduled poll alerts only on new jobs that pass filters; badge + chime', async () => {
  responder = () => ({ status: 200, body: SAMPLE_HTML + extra(1) + extra(2, 'Senior Sales Ops Lead') });
  const before = Date.now();
  fireAlarm();
  await waitFor(() => chrome._notifications.length >= 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(chrome._notifications.length, 1);
  const n = chrome._notifications[0];
  assert.equal(n.title, 'Sales Ops Analyst 1 — Company 1');
  assert.equal(n.message, 'Dubai • Found just now (Sales Operations · Dubai, United Arab Emirates)');
  assert.equal(n.iconUrl, 'assets/icon128.png');
  assert.ok(S().seenJobs['4200000002'], 'filtered job still recorded');
  assert.equal(S().unreadCount, 1);
  assert.equal(chrome._badge, '1');
  assert.deepEqual(chrome._runtimeMessages.at(-1), { target: 'offscreen', type: 'chime' });
  const alarm = chrome._alarms['radar-poll'];
  assert.ok(alarm.scheduledTime >= before + 2 * MIN && alarm.scheduledTime <= Date.now() + 2 * MIN + 30000, '2-min interval: next poll with 0-30s jitter');
});

test('same results again: zero duplicate alerts', async () => {
  const count = calls.length;
  fireAlarm();
  await waitFor(() => calls.length > count);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(chrome._notifications.length, 1);
});

test('clicking a job notification opens the exact job page', async () => {
  for (const f of chrome._listeners.notifClick) await f(chrome._notifications[0].id);
  assert.deepEqual(chrome._tabs.at(-1), { url: 'https://www.linkedin.com/jobs/view/4200000001/', active: true });
});

test('a burst of >3 new jobs becomes one summary notification', async () => {
  responder = () => ({ status: 200, body: SAMPLE_HTML + [3, 4, 5, 6, 7].map((n) => extra(n)).join('') });
  fireAlarm();
  await waitFor(() => chrome._notifications.length >= 2);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(chrome._notifications.length, 2);
  assert.equal(chrome._notifications[1].title, '5 new jobs found');
  assert.equal(chrome._badge, '6');
});

test('429 → 5 min backoff, no fetching during backoff; then 7, 10, 10; 3 successes in a row reset', async () => {
  responder = () => ({ status: 429, body: CHALLENGE_HTML });
  let count = calls.length;
  fireAlarm();
  await waitFor(() => S().settings.consecutiveErrors === 1);
  const st = S().settings;
  assert.ok(Math.abs(st.backoffUntil - (Date.now() + 5 * MIN)) < 2000);
  assert.equal(st.lastErrorText, 'LinkedIn rate-limited');
  assert.equal(chrome._alarms['radar-poll'].scheduledTime, st.backoffUntil);
  assert.equal(radar1().lastStatus, 'error');
  assert.equal(radar1().lastError, 'LinkedIn rate-limited (429)', 'the card says which refusal it was');

  count = calls.length;
  fireAlarm();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.length, count, 'no request while backing off');
  const cn = await chrome.send({ type: 'checkNow' });
  assert.equal(calls.length, count, 'manual check also respects backoff');
  assert.ok(cn.skipped);

  const expire = () => { S().settings.backoffUntil = 0; };
  responder = () => ({ status: 999, body: '' });
  expire(); fireAlarm();
  await waitFor(() => S().settings.consecutiveErrors === 2);
  assert.ok(Math.abs(S().settings.backoffUntil - (Date.now() + 7 * MIN)) < 2000);

  responder = () => ({ throw: true });
  expire(); fireAlarm();
  await waitFor(() => S().settings.consecutiveErrors === 3);
  assert.ok(Math.abs(S().settings.backoffUntil - (Date.now() + 10 * MIN)) < 2000);
  assert.match(S().settings.lastErrorText, /Network error/);

  expire(); fireAlarm();
  await waitFor(() => S().settings.consecutiveErrors === 4);
  assert.ok(Math.abs(S().settings.backoffUntil - (Date.now() + 10 * MIN)) < 2000, 'capped at 10 min');

  responder = () => ({ status: 200, body: SAMPLE_HTML });
  expire(); fireAlarm();
  await waitFor(() => radar1().lastStatus === 'ok');
  assert.equal(S().settings.backoffUntil, 0, 'checks resume after one success');
  assert.equal(S().settings.consecutiveErrors, 4, 'but one success does not reset the backoff ladder');
  fireAlarm(); await waitFor(() => S().settings.okStreak === 2);
  fireAlarm(); await waitFor(() => S().settings.consecutiveErrors === 0);
  assert.equal(S().settings.okStreak, 3);
});

test('a rate limit soon after recovering escalates (7 min) instead of looping at 5 min', async () => {
  responder = () => ({ status: 429, body: '' });
  fireAlarm(); await waitFor(() => S().settings.consecutiveErrors === 1);
  S().settings.backoffUntil = 0;
  responder = () => ({ status: 200, body: SAMPLE_HTML });
  fireAlarm(); await waitFor(() => S().settings.okStreak === 1);
  responder = () => ({ status: 429, body: '' });
  fireAlarm(); await waitFor(() => S().settings.consecutiveErrors === 2);
  assert.ok(Math.abs(S().settings.backoffUntil - (Date.now() + 7 * MIN)) < 2000, '429 → ok → 429 = 7 min pause');
  S().settings.backoffUntil = 0;
  responder = () => ({ status: 200, body: SAMPLE_HTML });
  for (let i = 1; i <= 3; i++) { fireAlarm(); await waitFor(() => S().settings.okStreak === i); }
  assert.equal(S().settings.consecutiveErrors, 0);
});

test('challenge page with 200 and auth-wall redirects count as rate limits', async () => {
  responder = () => ({ status: 200, body: CHALLENGE_HTML });
  S().radars[0].lastCheckedAt = 0;
  fireAlarm();
  await waitFor(() => S().settings.consecutiveErrors === 1);
  responder = () => ({ status: 200, body: '<html>sign in</html>', finalUrl: 'https://www.linkedin.com/authwall?x=1' });
  S().settings.backoffUntil = 0;
  fireAlarm();
  await waitFor(() => S().settings.consecutiveErrors === 2);
  responder = () => ({ status: 200, body: SAMPLE_HTML });
  S().settings.backoffUntil = 0;
  for (let i = 1; i <= 3; i++) { fireAlarm(); await waitFor(() => S().settings.okStreak === i); }
  assert.equal(S().settings.consecutiveErrors, 0);
});

test('400 with empty body = zero results; unreadable 200 = parser warning', async () => {
  responder = () => ({ status: 400, body: '' });
  fireAlarm();
  await waitFor(() => radar1().lastResultCount === 0 && radar1().lastStatus === 'ok');
  responder = () => ({ status: 200, body: '<div class="new-layout">jobs moved</div>' });
  fireAlarm();
  await waitFor(() => radar1().lastStatus === 'parser_warning');
  assert.equal(S().settings.consecutiveErrors, 0);
  assert.match(radar1().lastWarningSample, /jobs moved/, 'a short text sample of the unreadable page is kept');
  responder = () => ({ status: 200, body: SAMPLE_HTML });
});

test('LinkedIn\'s "We couldn\'t find a match" page = 0 results: no warning, no second request', async () => {
  responder = () => ({ status: 200, body: NO_RESULTS_PAGE });
  const from = calls.length;
  const prev = radar1().lastCheckedAt;
  fireAlarm();
  await waitFor(() => radar1().lastCheckedAt > prev && radar1().lastStatus === 'ok');
  assert.equal(radar1().lastResultCount, 0);
  assert.equal(radar1().lastWarningSample, '');
  assert.deepEqual(calls.slice(from).map((c) => new URL(c.url).pathname), ['/jobs/search/'], 'no fallback request');
  responder = () => ({ status: 200, body: SAMPLE_HTML });
});

test('manual "Check now" is refused within 1 minute of the last fetch', async () => {
  const r = await chrome.send({ type: 'checkNow' });
  assert.equal(r.skipped, 'too-soon');
  assert.ok(r.waitMs > 30000 && r.waitMs <= 60000, 'lock is 1 minute, not 30 s');
});

test('changing the search re-initialises silently (no alert storm)', async () => {
  const notes = chrome._notifications.length;
  const oldIds = Object.keys(S().seenJobs);
  assert.ok(oldIds.length > 3);
  await chrome.send({ type: 'setJobStatus', jobId: '4100000001', status: 'applied' });
  responder = () => ({ status: 200, body: [10, 11, 12, 13].map((n) => extra(n)).join('') });
  await chrome.send({ type: 'saveRadar', radar: { ...radar1(), keywords: 'Sales Analyst' } });
  await waitFor(() => radar1().initialized && radar1().keywords === 'Sales Analyst');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(chrome._notifications.length, notes);
  // Jobs from the old search are gone (regression: old-location jobs lingered in the feed)...
  const remaining = Object.keys(S().seenJobs);
  assert.deepEqual(remaining.filter((id) => oldIds.includes(id)), ['4100000001'], 'only the applied job is kept');
  assert.equal(remaining.length, 5, 'applied job + 4 from the new search');
  await chrome.send({ type: 'setJobStatus', jobId: '4100000001', status: 'new' });
  assert.equal(radar1().name, 'Sales Analyst · Dubai, United Arab Emirates', 'auto name follows the search');
  responder = () => ({ status: 200, body: SAMPLE_HTML });
});

test('max 3 radars; deleting a radar removes its jobs', async () => {
  const a = await chrome.send({ type: 'saveRadar', radar: { keywords: 'Designer', location: 'London', name: 'London design' } });
  // No job title: watches all new jobs in the location.
  const b = await chrome.send({ type: 'saveRadar', radar: { keywords: '', location: 'Toronto' } });
  assert.ok(a.ok && b.ok);
  assert.equal(b.radar.name, 'All jobs · Toronto');
  const c = await chrome.send({ type: 'saveRadar', radar: { keywords: 'Chef', location: 'Paris' } });
  assert.equal(c.ok, false);
  assert.match(c.error, /up to 3/);
  await waitFor(() => S().radars.every((r) => r.initialized), { timeout: 12000 });
  const toronto = calls.find((x) => x.url.includes('location=Toronto'));
  assert.ok(toronto && !toronto.url.includes('keywords='), 'title-less radar sends no keywords');
  const id = a.radar.id;
  await chrome.send({ type: 'deleteRadar', id });
  assert.equal(S().radars.length, 2);
  assert.ok(Object.values(S().seenJobs).every((j) => j.radarId !== id));
});

test('older cards go to the feed but only cards within the window notify', async () => {
  const toronto = () => S().radars.find((r) => r.location === 'Toronto');
  const page = (posts) => '<section class="results-context-header">x</section>' +
    posts.map((p, i) => card({ id: String(4700000000 + i), title: `Clerk ${i}`, company: `Co ${i}`, location: 'Toronto, ON', posted: p })).join('');
  responder = (url) => (url.includes('Toronto')
    ? { status: 200, body: page(['25 minutes ago', '11 minutes ago', '13 minutes ago', 'Just now', '1 hour ago']) }
    : { status: 200, body: SAMPLE_HTML });
  const prev = toronto().lastCheckedAt;
  const notesBefore = chrome._notifications.length;
  fireAlarm({ first: (r) => r.location === 'Toronto' });
  await waitFor(() => toronto().lastCheckedAt > prev, { timeout: 12000 });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(toronto().lastResultCount, 5);
  assert.equal(toronto().lastFreshCount, 2, '10m window + 2 min: "11 minutes ago" and "Just now"');
  for (let i = 0; i < 5; i++) assert.ok(S().seenJobs[String(4700000000 + i)], 'every new card is in the feed');
  const notified = chrome._notifications.slice(notesBefore).map((n) => n.id.split('|')[1]).sort();
  assert.deepEqual(notified, ['4700000001', '4700000003'], 'only the fresh ones notify');
});

test('unrecognisable search page falls back to the small guest endpoint', async () => {
  const toronto = () => S().radars.find((r) => r.location === 'Toronto');
  responder = (url) => {
    if (!url.includes('Toronto')) return { status: 200, body: SAMPLE_HTML };
    if (url.includes('/jobs/search/')) return { status: 200, body: '<html><div class="brand-new-layout">jobs</div></html>' };
    return { status: 200, body: card({ id: '4800000001', title: 'Fallback Clerk', company: 'Co', location: 'Toronto, ON', posted: 'Just now' }) };
  };
  const prev = toronto().lastCheckedAt;
  const from = calls.length;
  fireAlarm({ first: (r) => r.location === 'Toronto' });
  await waitFor(() => toronto().lastCheckedAt > prev, { timeout: 12000 });
  const torontoCalls = calls.slice(from).filter((c) => c.url.includes('Toronto')).map((c) => new URL(c.url).pathname);
  assert.deepEqual(torontoCalls, ['/jobs/search/', '/jobs-guest/jobs/api/seeMoreJobPostings/search']);
  assert.equal(toronto().lastStatus, 'ok');
  assert.ok(S().seenJobs['4800000001']);
  responder = () => ({ status: 200, body: SAMPLE_HTML });
});

test('fast lane + sweep: which window each check asks LinkedIn for', () => {
  const now = 10_000_000;
  const r30 = { timeWindow: 'r1800', initialized: true, lastSweepAt: now - 4 * MIN };
  assert.deepEqual(bg.queryWindowFor({ ...r30, initialized: false }, now), { tw: 'r1800', sweep: true }, 'first check: full window');
  assert.deepEqual(bg.queryWindowFor(r30, now), { tw: 'r600', sweep: false }, 'normal check: newest 10 min');
  assert.deepEqual(bg.queryWindowFor({ ...r30, lastSweepAt: now - 10 * MIN }, now), { tw: 'r1800', sweep: true }, 'sweep every 10 min');
  assert.deepEqual(bg.queryWindowFor({ timeWindow: 'r600', initialized: true, lastSweepAt: now }, now), { tw: 'r600', sweep: true }, '10m radar: always its own window');
  assert.deepEqual(bg.queryWindowFor({ timeWindow: 'r3600', initialized: true, lastSweepAt: now - MIN }, now), { tw: 'r600', sweep: false });
});

test('30-minute radar end to end: sweep first, then fast lane, sweep again after 10 min', async () => {
  const toronto = () => S().radars.find((r) => r.location === 'Toronto');
  const torontoWindow = (from) => calls.slice(from).filter((c) => c.url.includes('Toronto') && c.url.includes('/jobs/search/'))
    .map((c) => baseWindow(new URL(c.url).searchParams.get('f_TPR')));
  responder = () => ({ status: 200, body: SAMPLE_HTML });

  let from = calls.length;
  await chrome.send({ type: 'saveRadar', radar: { ...toronto(), timeWindow: 'r1800' } });
  await waitFor(() => toronto().initialized && toronto().timeWindow === 'r1800', { timeout: 12000 });
  assert.deepEqual(torontoWindow(from), ['r1800'], 'first check after the change asks for the full 30 min');
  assert.equal(toronto().lastQueryWindow, 'r1800');

  from = calls.length;
  let prev = toronto().lastCheckedAt;
  fireAlarm({ first: (r) => r.location === 'Toronto' });
  await waitFor(() => toronto().lastCheckedAt > prev, { timeout: 12000 });
  assert.deepEqual(torontoWindow(from), ['r600'], 'next check asks for only the newest 10 min');
  assert.equal(toronto().lastQueryWindow, 'r600');

  S().radars.find((r) => r.location === 'Toronto').lastSweepAt = Date.now() - 11 * MIN; // 11 minutes pass
  from = calls.length;
  prev = toronto().lastCheckedAt;
  fireAlarm({ first: (r) => r.location === 'Toronto' });
  await waitFor(() => toronto().lastCheckedAt > prev, { timeout: 12000 });
  assert.deepEqual(torontoWindow(from), ['r1800'], 'sweep again after 10 minutes');
  assert.equal(calls.slice(from).filter((c) => c.url.includes('Toronto')).length, 1, 'still one request per check');
});

test('Auto interval: 10m radar checks every 2 min, 30m radar every 5 min, each on its own schedule', async () => {
  const toronto = () => S().radars.find((r) => r.location === 'Toronto'); // 30m window
  assert.equal(radar1().timeWindow, 'r600');
  assert.equal(toronto().timeWindow, 'r1800');
  responder = () => ({ status: 200, body: SAMPLE_HTML });
  // Both were last checked 3 minutes ago: the 10m radar (2 min) is due, the 30m radar (5 min) is not.
  const threeAgo = Date.now() - 3 * MIN;
  for (const r of S().radars) r.lastCheckedAt = threeAgo;
  const from = calls.length;
  const before = Date.now();
  fireAlarm({ advance: false });
  await waitFor(() => radar1().lastCheckedAt > threeAgo);
  await new Promise((r) => setTimeout(r, 100));
  const asked = calls.slice(from).map((c) => new URL(c.url).searchParams.get('location'));
  assert.deepEqual(asked, ['Dubai, United Arab Emirates'], 'only the due 10m radar was checked');
  assert.equal(toronto().lastCheckedAt, threeAgo, '30m radar untouched until its 5 minutes are up');
  // Next alarm: the 10m radar again in 2 min, or the 30m radar at 3+5=8 min ago+... i.e. in 2 min. Both ≈2 min.
  const next = chrome._alarms['radar-poll'].scheduledTime;
  assert.ok(next >= before + 2 * MIN - 1000 && next <= Date.now() + 2 * MIN + 30000, `next alarm in ${Math.round((next - before) / 1000)} s`);
});

test('shared budget: one radar per scheduled check, never sooner than the 2-min gap, radars take turns', async () => {
  responder = () => ({ status: 200, body: SAMPLE_HTML });
  const dubai = () => S().radars.find((r) => r.location.startsWith('Dubai')); // 10m window: every 2 min
  const toronto = () => S().radars.find((r) => r.location === 'Toronto'); // 30m window: every 5 min
  const long = Date.now() - 60 * MIN;
  for (const r of S().radars) r.lastCheckedAt = long; // both overdue
  let from = calls.length;
  const t0 = Date.now();
  fireAlarm({ advance: false });
  await waitFor(() => dubai().lastCheckedAt > long);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls.length - from, 1, 'one request, not one per radar');
  assert.equal(toronto().lastCheckedAt, long, 'the more overdue 10m radar went first; Toronto waits its turn');
  assert.ok(chrome._alarms['radar-poll'].scheduledTime >= t0 + 2 * MIN - 1000, 'next check no sooner than the shared 2-min gap');

  from = calls.length;
  fireAlarm({ advance: false }); // an alarm arriving early: the gap has not passed
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls.length, from, 'no request inside the shared gap');

  for (const r of S().radars) r.lastCheckedAt -= 2 * MIN + 1000; // 2 minutes pass
  fireAlarm({ advance: false });
  await waitFor(() => toronto().lastCheckedAt > long);
  assert.equal(calls.length - from, 1, 'then Toronto gets its turn, still one request');
});

test('master pause clears the alarm and stops polling; resume schedules a check', async () => {
  await chrome.send({ type: 'setSettings', patch: { masterEnabled: false } });
  assert.equal(chrome._alarms['radar-poll'], undefined);
  const count = calls.length;
  fireAlarm();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.length, count);
  await chrome.send({ type: 'setSettings', patch: { masterEnabled: true } });
  assert.ok(chrome._alarms['radar-poll'].scheduledTime <= Date.now() + 6000);
});

test('interval change reschedules; invalid interval falls back to Auto', async () => {
  await chrome.send({ type: 'setSettings', patch: { pollIntervalMinutes: 10 } });
  assert.equal(S().settings.pollIntervalMinutes, 10);
  await chrome.alarms.create('radar-poll', { when: Date.now() + 10 * MIN });
  await chrome.send({ type: 'setSettings', patch: { pollIntervalMinutes: 3 } });
  assert.ok(chrome._alarms['radar-poll'].scheduledTime <= Date.now() + 3 * MIN + 100);
  await chrome.send({ type: 'setSettings', patch: { pollIntervalMinutes: 7 } });
  assert.equal(S().settings.pollIntervalMinutes, 'auto');
});

test('job status, blocklist (deduped), vault and mark-all-read', async () => {
  const jobId = Object.keys(S().seenJobs)[0];
  await chrome.send({ type: 'setJobStatus', jobId, status: 'applied' });
  assert.equal(S().seenJobs[jobId].status, 'applied');
  assert.equal((await chrome.send({ type: 'setJobStatus', jobId, status: 'bogus' })).ok, false);

  await chrome.send({ type: 'blockCompany', company: 'Globex' });
  await chrome.send({ type: 'blockCompany', company: '  globex ' });
  assert.deepEqual(S().blockedCompanies, ['Globex']);
  await chrome.send({ type: 'unblockCompany', company: 'GLOBEX' });
  assert.deepEqual(S().blockedCompanies, []);

  await chrome.send({ type: 'saveVault', items: [{ id: 'cv_notice', label: 'Notice Period', value: '30 days' }] });
  assert.deepEqual(S().copyVault, [{ id: 'cv_notice', label: 'Notice Period', value: '30 days' }]);

  await chrome.send({ type: 'markAllRead' });
  assert.equal(S().unreadCount, 0);
  assert.equal(chrome._badge, '');
});
