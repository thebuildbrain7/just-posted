import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildGuestUrl, buildSearchPageUrl, windowMinutes, buildKeywords, jobViewUrl, queryKey, tprOffsetSeconds } from '../utils/urlBuilder.js';
import { parseJobCards, decodeEntities, looksLikeChallengePage, extractJobId } from '../utils/parser.js';
import { matchesWord, passesFilters, parseList, isCompanyBlocked } from '../utils/filterEngine.js';
import { mergeResults, buildFeed, planNotifications, parsePostedAgo, formatAgo, formatIn } from '../utils/feed.js';
import { pruneSeenJobs, withDefaults, intervalForRadar, requestGapMinutes, effectiveIntervalForRadar, pickDueRadar, MAX_SEEN_JOBS, SEEN_TTL_MS, DEFAULT_VAULT } from '../utils/storage.js';
import { SAMPLE_HTML, CHALLENGE_HTML } from './fixtures.js';

const baseRadar = {
  id: 'radar_1', name: 'UAE Sales Ops', keywords: 'Sales Operations', location: 'Dubai, United Arab Emirates',
  timeWindow: 'r600', under10Applicants: false, easyApplyOnly: false, remoteOnly: false,
  mustInclude: [], excludeTitleWords: [], enabled: true, initialized: true
};

// ---------- urlBuilder ----------
test('builds the verified guest URL with only supported params', () => {
  const url = buildGuestUrl({ ...baseRadar, under10Applicants: true, easyApplyOnly: true });
  assert.equal(url,
    'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search' +
    '?keywords=Sales%20Operations&location=Dubai%2C%20United%20Arab%20Emirates&f_TPR=r600&f_EA=true&f_AL=true&start=0');
  for (const banned of ['sortBy', 'f_E=', 'f_JT', 'f_WT']) assert.ok(!url.includes(banned), banned);
});

test('remote only appends "Remote" to keywords once (no f_WT)', () => {
  assert.equal(buildKeywords({ keywords: 'Designer', remoteOnly: true }), 'Designer Remote');
  assert.equal(buildKeywords({ keywords: 'Remote Designer', remoteOnly: true }), 'Remote Designer');
  assert.ok(!buildGuestUrl({ ...baseRadar, remoteOnly: true }).includes('f_WT'));
});

test('full search page URL uses the same verified params, no start/pagination', () => {
  assert.equal(buildSearchPageUrl({ ...baseRadar, easyApplyOnly: true, remoteOnly: true }),
    'https://www.linkedin.com/jobs/search/?keywords=Sales%20Operations%20Remote&location=Dubai%2C%20United%20Arab%20Emirates&f_TPR=r600&f_AL=true');
  assert.deepEqual(['r600', 'r900', 'r1800', 'r3600', 'bogus'].map(windowMinutes), [10, 15, 30, 60, 10]);
});

test('no job title = all jobs in the location (no keywords param)', () => {
  assert.equal(buildGuestUrl({ location: 'United Arab Emirates', timeWindow: 'r600' }),
    'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?location=United%20Arab%20Emirates&f_TPR=r600&start=0');
  assert.ok(buildGuestUrl({ location: 'Dubai', remoteOnly: true }).includes('keywords=Remote&'));
});

test('invalid time window falls back to 10 minutes; start is always 0', () => {
  const url = buildGuestUrl({ ...baseRadar, timeWindow: 'r86400' });
  assert.ok(url.includes('f_TPR=r600'));
  assert.ok(url.endsWith('start=0'));
});

test('queryKey changes only when the search itself changes', () => {
  assert.equal(queryKey(baseRadar), queryKey({ ...baseRadar, excludeTitleWords: ['Senior'], name: 'x' }));
  assert.notEqual(queryKey(baseRadar), queryKey({ ...baseRadar, timeWindow: 'r900' }));
  assert.equal(jobViewUrl('123'), 'https://www.linkedin.com/jobs/view/123/');
});

// ---------- parser ----------
test('parses job cards, decodes entities, dedupes IDs, falls back to URL for the ID', () => {
  const jobs = parseJobCards(SAMPLE_HTML);
  assert.equal(jobs.length, 3);
  assert.deepEqual(jobs[0], {
    jobId: '4100000001',
    title: 'Sales Operations Specialist',
    company: 'Acme & Sons',
    location: 'Dubai, United Arab Emirates',
    postedText: '4 minutes ago',
    postedDatetime: '2026-11-24',
    url: 'https://www.linkedin.com/jobs/view/4100000001/',
    order: 0
  });
  assert.equal(jobs[1].postedText, 'Just now');
  assert.equal(jobs[2].jobId, '4100000003'); // no data-entity-urn: from URL slug ("1-800-" must not confuse it)
  assert.equal(jobs[2].company, 'Initech'); // company without a link
});

test('extracts IDs from plain /jobs/view/ URLs and ignores short numbers', () => {
  assert.equal(extractJobId('<a href="https://www.linkedin.com/jobs/view/4486481208/">'), '4486481208');
  assert.equal(extractJobId('<a href="https://www.linkedin.com/jobs/view/engineer-at-3m-4486481208?x=1">'), '4486481208');
  assert.equal(extractJobId('<a href="https://www.linkedin.com/jobs/view/engineer-at-1-800">'), null);
});

test('empty/garbage HTML yields no jobs; challenge page is detected', () => {
  assert.deepEqual(parseJobCards(''), []);
  assert.deepEqual(parseJobCards('<div>nothing</div>'), []);
  assert.equal(looksLikeChallengePage(CHALLENGE_HTML), true);
  assert.equal(looksLikeChallengePage(SAMPLE_HTML), false);
  assert.equal(decodeEntities('A &amp; B &#39;C&#39; &#x2014; &bogus;'), "A & B 'C' — &bogus;");
});

// ---------- filterEngine ----------
test('word matching is case-insensitive, word-start based and unicode-aware', () => {
  assert.ok(matchesWord('Senior Data Analyst', 'senior'));
  assert.ok(matchesWord('Internship - Marketing', 'Intern'));
  assert.ok(matchesWord('Pleaded Lead', 'Lead'));
  assert.ok(!matchesWord('Pleaded', 'Lead'));
  assert.ok(matchesWord('Sr. C++ Developer', 'C++'));
  assert.ok(matchesWord('مدير مبيعات', 'مدير'));
  assert.ok(!matchesWord('Anything', ''));
});

test('passesFilters applies must-include, exclusions and the company blocklist', () => {
  const job = { title: 'Sales Operations Specialist', company: 'Acme Corp' };
  assert.ok(passesFilters(job, baseRadar, []));
  assert.ok(!passesFilters(job, { ...baseRadar, excludeTitleWords: ['Specialist'] }, []));
  assert.ok(passesFilters(job, { ...baseRadar, mustInclude: ['Analyst', 'Specialist'] }, []));
  assert.ok(!passesFilters(job, { ...baseRadar, mustInclude: ['Analyst'] }, []));
  assert.ok(!passesFilters(job, baseRadar, ['  acme   corp ']));
  assert.ok(!isCompanyBlocked('', ['']));
  assert.deepEqual(parseList(' Senior, , Intern ,Director '), ['Senior', 'Intern', 'Director']);
});

// ---------- feed ----------
test('first poll fills the feed silently; later polls alert only on unseen, passing jobs', () => {
  const jobs = parseJobCards(SAMPLE_HTML);
  const first = mergeResults({ radar: { ...baseRadar, initialized: false }, jobs, seenJobs: {}, now: 1000 });
  assert.equal(Object.keys(first.seenJobs).length, 3);
  assert.equal(first.alertable.length, 0);

  const again = mergeResults({ radar: baseRadar, jobs, seenJobs: first.seenJobs, now: 2000 });
  assert.equal(again.alertable.length, 0, 'no duplicate alerts');
  assert.equal(again.seenJobs['4100000001'].firstSeenAt, 1000, 'first-seen time is kept');

  const newJob = { ...jobs[0], jobId: '4100000009', title: 'Senior Sales Ops Lead', order: 0 };
  const okJob = { ...jobs[0], jobId: '4100000010', title: 'Sales Ops Analyst', postedText: '6 minutes ago', order: 1 };
  const third = mergeResults({
    radar: { ...baseRadar, excludeTitleWords: ['Senior'] }, jobs: [newJob, okJob], seenJobs: again.seenJobs, now: 3_600_000
  });
  assert.deepEqual(third.alertable.map((j) => j.jobId), ['4100000010']);
  assert.ok(third.seenJobs['4100000009'], 'filtered jobs are still recorded so they never re-alert');
  assert.equal(third.seenJobs['4100000010'].postedAtEstimate, 3_600_000 - 6 * 60000);
});

test('feed is sorted by firstSeenAt desc, then LinkedIn order; hides hidden/applied/blocked', () => {
  const seenJobs = {
    a: { jobId: 'a', radarId: 'radar_1', title: 'Ops A', company: 'X', firstSeenAt: 100, order: 1, status: 'new' },
    b: { jobId: 'b', radarId: 'radar_1', title: 'Ops B', company: 'X', firstSeenAt: 100, order: 0, status: 'new' },
    c: { jobId: 'c', radarId: 'radar_1', title: 'Ops C', company: 'Y', firstSeenAt: 300, order: 5, status: 'new' },
    d: { jobId: 'd', radarId: 'radar_1', title: 'Ops D', company: 'X', firstSeenAt: 400, order: 0, status: 'hidden' },
    e: { jobId: 'e', radarId: 'radar_1', title: 'Ops E', company: 'X', firstSeenAt: 500, order: 0, status: 'applied' },
    f: { jobId: 'f', radarId: 'radar_1', title: 'Ops F', company: 'Blocked Inc', firstSeenAt: 600, order: 0, status: 'new' },
    g: { jobId: 'g', radarId: 'gone', title: 'Ops G', company: 'X', firstSeenAt: 700, order: 0, status: 'new' }
  };
  const state = { radars: [baseRadar], seenJobs, blockedCompanies: ['Blocked Inc'] };
  assert.deepEqual(buildFeed(state).map((j) => j.jobId), ['c', 'b', 'a']);
  assert.deepEqual(buildFeed(state, { showApplied: true }).map((j) => j.jobId), ['e', 'c', 'b', 'a']);
  const withExclusion = { ...state, radars: [{ ...baseRadar, excludeTitleWords: ['Ops C'] }] };
  assert.deepEqual(buildFeed(withExclusion).map((j) => j.jobId), ['b', 'a']);
});

test('jobs found in the same check are sorted by posting time, newest first', () => {
  const seenJobs = {
    x: { jobId: 'x', radarId: 'radar_1', title: 'Ops X', firstSeenAt: 100, order: 0, postedAtEstimate: 100 - 11 * 60000, status: 'new' },
    y: { jobId: 'y', radarId: 'radar_1', title: 'Ops Y', firstSeenAt: 100, order: 1, postedAtEstimate: 100 - 3 * 60000, status: 'new' },
    z: { jobId: 'z', radarId: 'radar_1', title: 'Ops Z', firstSeenAt: 100, order: 2, postedAtEstimate: null, status: 'new' },
    n: { jobId: 'n', radarId: 'radar_1', title: 'Ops N', firstSeenAt: 200, order: 0, postedAtEstimate: 200 - 40 * 60000, status: 'new' }
  };
  // n was discovered later, so it is on top even though it was posted earlier; within the first batch: 3m, 11m, unknown.
  assert.deepEqual(buildFeed({ radars: [baseRadar], seenJobs, blockedCompanies: [] }).map((j) => j.jobId), ['n', 'y', 'x', 'z']);
});

test('notifications: up to 3 individual, more collapse into one summary', () => {
  const mk = (i) => ({ jobId: String(i), radarId: 'radar_1', title: `Job ${i}`, company: 'Acme', location: 'Dubai', firstSeenAt: i, order: 0 });
  const three = planNotifications([mk(1), mk(2), mk(3)], { radar_1: baseRadar }, 42);
  assert.equal(three.length, 3);
  assert.deepEqual(three[0], { id: 'job|1|42', title: 'Job 1 — Acme', message: 'Dubai • Found just now (UAE Sales Ops)' });
  const five = planNotifications([1, 2, 3, 4, 5].map(mk), { radar_1: baseRadar }, 42);
  assert.equal(five.length, 1);
  assert.equal(five[0].title, '5 new jobs found');
  assert.match(five[0].message, /\+2 more/);
  assert.deepEqual(planNotifications([], {}), []);
});

test('posted-ago parsing and time formatting', () => {
  assert.equal(parsePostedAgo('Just now'), 0);
  assert.equal(parsePostedAgo('6 minutes ago'), 360000);
  assert.equal(parsePostedAgo('1 hour ago'), 3600000);
  assert.equal(parsePostedAgo('Reposted'), null);
  assert.equal(formatAgo(10_000), 'just now');
  assert.equal(formatAgo(4 * 60000), '4m ago');
  assert.equal(formatAgo(3 * 3600000), '3h ago');
  assert.equal(formatIn(90_000), '1m 30s');
  assert.equal(formatIn(130_000), '2m 10s', 'never rounded up to a misleading "3m"');
  assert.equal(formatIn(20_000), '20s');
  assert.equal(formatIn(12 * 60000), '12m');
});

test('each check nudges the window 1–119 s so the exact link never repeats for ~40 min', () => {
  const t0 = 1_800_000_000_000;
  const seen = new Set();
  for (let i = 0; i < 119; i++) {
    const s = tprOffsetSeconds(t0 + i * 20000);
    assert.ok(s >= 1 && s <= 119);
    seen.add(s);
  }
  assert.equal(seen.size, 119, 'all 119 values used before any repeats (39.7 minutes)');
  assert.ok(Math.abs(tprOffsetSeconds(t0 + 20000) - tprOffsetSeconds(t0)) >= 30, 'consecutive checks differ clearly');
  assert.equal(tprOffsetSeconds(t0), tprOffsetSeconds(t0 + 19_999), 'stable within a 20 s step');
  assert.ok(buildSearchPageUrl({ location: 'Dubai', timeWindow: 'r600' }, { extraSeconds: 23 }).includes('f_TPR=r623'));
  assert.ok(buildSearchPageUrl({ location: 'Dubai', timeWindow: 'r600' }).includes('f_TPR=r600&') ||
    buildSearchPageUrl({ location: 'Dubai', timeWindow: 'r600' }).endsWith('f_TPR=r600'));
  assert.equal(queryKey({ location: 'Dubai', timeWindow: 'r600' }), queryKey({ location: 'Dubai', timeWindow: 'r600' }), 'radar identity is not nudged');
});

// ---------- storage ----------
test('pruning keeps the newest 1,000 jobs from the last 7 days', () => {
  const now = 10 * SEEN_TTL_MS;
  const seen = {};
  for (let i = 0; i < 1200; i++) seen[i] = { jobId: String(i), firstSeenAt: now - i * 1000 };
  seen.old = { jobId: 'old', firstSeenAt: now - SEEN_TTL_MS - 1 };
  const pruned = pruneSeenJobs(seen, now);
  assert.equal(Object.keys(pruned).length, MAX_SEEN_JOBS);
  assert.ok(pruned['0'] && !pruned['1100'] && !pruned.old);
});

test('Auto interval follows the window; a fixed setting overrides it', () => {
  const auto = { pollIntervalMinutes: 'auto' };
  assert.deepEqual(['r600', 'r900', 'r1800', 'r3600', undefined].map((tw) => intervalForRadar({ timeWindow: tw }, auto)), [2, 3, 5, 5, 2]);
  assert.equal(intervalForRadar({ timeWindow: 'r3600' }, { pollIntervalMinutes: 2 }), 2);
  assert.equal(intervalForRadar({ timeWindow: 'r600' }, { pollIntervalMinutes: 10 }), 10);
  assert.equal(intervalForRadar({ timeWindow: 'r1800' }, { pollIntervalMinutes: 7 }), 5, 'invalid fixed value falls back to Auto');
  assert.equal(withDefaults({}).settings.pollIntervalMinutes, 'auto');
});

test('defaults fill missing state including the Copy Vault fields', () => {
  const s = withDefaults({ settings: { pollIntervalMinutes: 5 } });
  assert.equal(s.settings.pollIntervalMinutes, 5);
  assert.equal(s.settings.masterEnabled, true);
  assert.deepEqual(s.copyVault.map((v) => v.label), DEFAULT_VAULT.map((v) => v.label));
  assert.deepEqual(s.radars, []);
});

test('shared request budget: gap, effective interval and which radar goes next', () => {
  const now = 100 * 60000;
  const auto = { pollIntervalMinutes: 'auto' };
  const r10 = { id: 'a', enabled: true, timeWindow: 'r600', lastCheckedAt: now - 3 * 60000 };
  const r15 = { id: 'b', enabled: true, timeWindow: 'r900', lastCheckedAt: now - 4 * 60000 };
  const r30 = { id: 'c', enabled: true, timeWindow: 'r1800', lastCheckedAt: now - 20 * 60000 };
  const off = { id: 'd', enabled: false, timeWindow: 'r600', lastCheckedAt: 0 };
  assert.equal(requestGapMinutes([r10, r15, r30], auto), 2, 'fastest radar sets the shared gap');
  assert.equal(requestGapMinutes([r30], auto), 5);
  assert.equal(requestGapMinutes([], auto), 2);
  assert.equal(requestGapMinutes([r30, r10], { pollIntervalMinutes: 10 }), 10);
  assert.equal(effectiveIntervalForRadar(r10, [r10], auto), 2, 'alone: its own interval');
  assert.equal(effectiveIntervalForRadar(r10, [r10, r15, r30, off], auto), 6, '3 radars on: about every 6 min');
  assert.equal(effectiveIntervalForRadar(r30, [r30, off], auto), 5);
  // Most overdue relative to its own interval: r30 (20/5 = 4) beats r10 (3/2) and r15 (4/3).
  assert.equal(pickDueRadar([r10, r15, r30, off], auto, now).id, 'c');
  assert.equal(pickDueRadar([r10, r15], auto, now).id, 'a', 'r10 3/2 beats r15 4/3');
  assert.equal(pickDueRadar([{ ...r10, lastCheckedAt: now - 60000 }], auto, now), null, 'not due yet');
  assert.equal(pickDueRadar([{ ...r10, lastCheckedAt: now - 110000 }], auto, now, 20000).id, 'a', 'tolerance lets an early alarm count');
  assert.equal(pickDueRadar([r10, { ...r15, lastCheckedAt: undefined }], auto, now).id, 'b', 'never-checked radar goes first');
  assert.equal(pickDueRadar([off], auto, now), null, 'switched-off radars are skipped');
});
