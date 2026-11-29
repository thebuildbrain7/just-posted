// Just Posted — background service worker (Manifest V3).
// Polls LinkedIn's public (logged-out) job search with NO cookies, dedupes by job ID,
// filters locally, alerts, and backs off on rate limits. Never touches linkedin.com tabs.

import { buildGuestUrl, buildSearchPageUrl, windowMinutes, queryKey, normalizeTimeWindow, jobViewUrl, tprOffsetSeconds } from './utils/urlBuilder.js';
import { parseJobCards, looksLikeChallengePage } from './utils/parser.js';
import { parseList, normalizeCompany } from './utils/filterEngine.js';
import { mergeResults, planNotifications, parsePostedAgo } from './utils/feed.js';
import {
  getState, setState, withDefaults, pruneSeenJobs, newId,
  MAX_RADARS, POLL_INTERVALS, DEFAULT_SETTINGS, intervalForRadar, requestGapMinutes, pickDueRadar
} from './utils/storage.js';

const ALARM = 'radar-poll';
const BACKOFF_MINUTES = [5, 7, 10]; // max 10 min, so the 10m window still covers the whole pause
// After a rate limit, the next pause stays long until this many checks in a row succeed
// (live tests: resetting after one success gave a 429 → 5 min → 429 → 5 min loop).
const RECOVER_AFTER_OK = 3;
// Random extra delay per cycle: 25% of the interval, max 30 s (1 min -> 0-15 s, 2+ min -> 0-30 s).
const jitterFor = (minutes) => Math.min(30 * 1000, minutes * 60000 * 0.25);
const BETWEEN_RADARS_MS = 3000;
const FETCH_TIMEOUT_MS = 20 * 1000;
const MIN_MANUAL_GAP_MS = 60 * 1000; // "Check now" at most once a minute (rate-limit protection)
const ICON = 'assets/icon128.png';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (max) => Math.floor(Math.random() * max);

// ---------- Serialised storage writes (poller + side panel never clobber each other) ----------
let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

// ---------- Scheduling (chrome.alarms only — never setInterval) ----------
async function scheduleAt(when) {
  await chrome.alarms.create(ALARM, { when: Math.max(when, Date.now() + 1000) });
}

// Each radar has its own interval ("Auto": 10m window -> 2 min, 15m -> 3, 30m/1h -> 5; or a fixed
// interval from Settings), but all radars share one request budget: a scheduled cycle checks ONE radar,
// and never sooner than the fastest interval after the previous request (see requestGapMinutes).
// One alarm is kept, set for whichever comes later: the next radar due, or the end of the shared gap.
const DUE_TOLERANCE_MS = 20 * 1000;
const lastFetchOf = (radars) => Math.max(0, ...radars.map((r) => r.lastCheckedAt || 0));

function nextDueAt(settings, radars, now = Date.now()) {
  const due = radars.filter((r) => r.enabled)
    .map((r) => (r.lastCheckedAt || now) + intervalForRadar(r, settings) * 60000);
  if (!due.length) return null;
  return Math.max(Math.min(...due), lastFetchOf(radars) + requestGapMinutes(radars, settings) * 60000);
}

async function ensureAlarm({ soon = false, exact = false } = {}) {
  const { settings, radars } = await getState();
  const active = settings.masterEnabled && radars.some((r) => r.enabled);
  if (!active) {
    await chrome.alarms.clear(ALARM);
    return;
  }
  const existing = await chrome.alarms.get(ALARM);
  const now = Date.now();
  const target = settings.backoffUntil > now
    ? settings.backoffUntil
    : soon ? now + 5000 : Math.max(nextDueAt(settings, radars, now), now + 5000);
  // Normally only move the alarm earlier; `exact` also moves it later (e.g. a slower interval was chosen).
  if (!existing || soon || exact || existing.scheduledTime > target) await scheduleAt(target);
}

// ---------- Fetching ----------
// Primary source: LinkedIn's full public search page (~60 cards per request).
// Fallback: the 10-card guest endpoint, only if the page isn't recognisable (e.g. layout change).
// LinkedIn's time filter is loose, and its logged-out results can lag real time by 15+ minutes.
// So every job new to the radar goes into the feed (with its honest "Posted ~Xm ago" label), but only
// jobs within the chosen window (+2 min for LinkedIn's rounded-down labels) trigger a notification.
const AGE_SLACK_MS = 2 * 60 * 1000;

function withinWindow(job, timeWindow) {
  const ago = parsePostedAgo(job.postedText);
  return ago === null || ago <= windowMinutes(timeWindow) * 60000 + AGE_SLACK_MS;
}

// Fast lane + sweep (still ONE request per check):
// LinkedIn returns at most ~60 cards in relevance order, so a big window (e.g. 30 min, 200 matches)
// can push the newest jobs off the page. Most checks therefore ask for only the last 10 minutes, so
// all 60 slots go to the newest jobs. Because the radar runs continuously, the feed still builds up
// the user's whole window. The FULL window is requested on the first check and at least every
// 10 minutes ("sweep"), to catch jobs LinkedIn adds late.
const FAST_LANE = 'r600';
const SWEEP_EVERY_MS = 10 * 60 * 1000;

export function queryWindowFor(radar, now = Date.now()) {
  const full = normalizeTimeWindow(radar.timeWindow);
  if (windowMinutes(full) <= windowMinutes(FAST_LANE)) return { tw: full, sweep: true };
  if (!radar.initialized || now - (radar.lastSweepAt || 0) >= SWEEP_EVERY_MS) return { tw: full, sweep: true };
  return { tw: FAST_LANE, sweep: false };
}

async function fetchRadar(radar) {
  const q = queryWindowFor(radar);
  const asked = { ...radar, timeWindow: q.tw };
  const extraSeconds = tprOffsetSeconds(); // never repeat the exact same link (LinkedIn would return a stored answer)
  let result = await fetchSource(buildSearchPageUrl(asked, { extraSeconds }), { page: true });
  if ((result.kind === 'ok' && result.parserWarning) || result.kind === 'error') {
    const api = await fetchSource(buildGuestUrl(asked, { extraSeconds }), { page: false });
    if (api.kind === 'ok' && !api.parserWarning) result = api;
  }
  if (result.kind !== 'ok') return result;
  return {
    ...result,
    queryWindow: q.tw,
    sweep: q.sweep,
    // "Fresh" is always judged against the user's chosen window, whichever window was searched.
    freshCount: result.jobs.filter((j) => withinWindow(j, radar.timeWindow)).length
  };
}

// Short, text-only description of a page the radar couldn't read (title + start of the visible text),
// kept so a real LinkedIn layout change can be diagnosed. Never stores markup.
function describePage(html) {
  const title = (String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  const main = (String(html).match(/<main[\s\S]*?<\/main>/i) || [String(html)])[0];
  const text = main.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  return `${title.replace(/\s+/g, ' ').trim()} — ${text}`.slice(0, 240);
}

async function fetchSource(url, { page }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'omit', // never send LinkedIn cookies
      cache: 'no-store',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { Accept: 'text/html,*/*;q=0.8' }
    });
    if (res.status === 429 || res.status === 999) return { kind: 'limited', status: res.status, why: `${res.status}` };
    if (res.redirected && /authwall|login|checkpoint|uas\//i.test(res.url)) return { kind: 'limited', status: res.status, why: 'sign-in wall' };
    const html = await res.text();
    // LinkedIn answers 400 (empty body) when a search has no results.
    if (res.status === 400 && !html.trim()) return { kind: 'ok', jobs: [], parserWarning: false };
    if (!res.ok) return { kind: 'error', status: res.status };
    const jobs = parseJobCards(html);
    if (!jobs.length && looksLikeChallengePage(html)) return { kind: 'limited', status: res.status, why: 'robot check' };
    // A real search page is recognisable even when nothing matches: either its results header/list, or
    // LinkedIn's "We couldn't find a match…" page (no-results__ / two-pane-serp-page markup, seen 26 Nov 2026).
    // The guest endpoint has no such marker: an empty body means "no results", anything else unparsed is a warning.
    const recognised = page && /results-context-header|jobs-search__results-list|no-results__|two-pane-serp-page/.test(html);
    const parserWarning = jobs.length === 0 && html.trim().length > 0 && !recognised;
    return { kind: 'ok', jobs, parserWarning, sample: parserWarning ? describePage(html) : '' };
  } catch (err) {
    return { kind: 'error', status: 0, message: err?.name === 'AbortError' ? 'timeout' : String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Applying results ----------
async function applyResults(radar, fetchedKey, result) {
  return withLock(async () => {
    const state = await getState();
    const idx = state.radars.findIndex((r) => r.id === radar.id);
    if (idx === -1) return [];
    const current = state.radars[idx];
    // The radar was edited while we were fetching: discard stale results.
    if (queryKey(current) !== fetchedKey) return [];
    const now = Date.now();
    const merged = mergeResults({
      radar: current,
      jobs: result.jobs,
      seenJobs: state.seenJobs,
      blockedCompanies: state.blockedCompanies,
      now
    });
    const seenJobs = merged.seenJobs;
    // Notify only for jobs posted within the chosen window; older ones still appear in the feed.
    const alertable = merged.alertable.filter((j) => withinWindow(j, current.timeWindow));
    state.radars[idx] = {
      ...current,
      initialized: true,
      lastCheckedAt: now,
      lastResultCount: result.jobs.length,
      lastFreshCount: result.freshCount ?? result.jobs.length,
      lastQueryWindow: result.queryWindow || current.timeWindow,
      lastSweepAt: result.sweep ? now : (current.lastSweepAt || 0),
      lastStatus: result.parserWarning ? 'parser_warning' : 'ok',
      lastWarningSample: result.parserWarning ? (result.sample || '') : '',
      lastError: ''
    };
    const unreadCount = state.unreadCount + alertable.length;
    const okStreak = (state.settings.okStreak || 0) + 1;
    await setState({
      radars: state.radars,
      seenJobs: pruneSeenJobs(seenJobs, now),
      unreadCount,
      settings: {
        ...state.settings, backoffUntil: 0, lastErrorText: '', okStreak,
        consecutiveErrors: okStreak >= RECOVER_AFTER_OK ? 0 : state.settings.consecutiveErrors
      }
    });
    await updateBadge(unreadCount);
    return alertable;
  });
}

async function applyBackoff(radar, result) {
  return withLock(async () => {
    const state = await getState();
    const errors = state.settings.consecutiveErrors + 1;
    const minutes = BACKOFF_MINUTES[Math.min(errors, BACKOFF_MINUTES.length) - 1];
    const backoffUntil = Date.now() + minutes * 60000;
    const text = result.kind === 'limited'
      ? 'LinkedIn rate-limited'
      : result.status ? `LinkedIn error ${result.status}` : `Network error${result.message ? ` (${result.message})` : ''}`;
    const radars = state.radars.map((r) => (r.id === radar.id
      ? { ...r, lastCheckedAt: Date.now(), lastStatus: 'error', lastError: result.why ? `${text} (${result.why})` : text }
      : r));
    await setState({
      radars,
      settings: { ...state.settings, consecutiveErrors: errors, okStreak: 0, backoffUntil, lastErrorText: text }
    });
    await scheduleAt(backoffUntil);
  });
}

// ---------- The poll cycle ----------
let polling = false;
let initQueued = false;

// First fetch for new/edited radars. If a cycle is running, run right after it instead of
// waiting for the next scheduled cycle.
function pollUninitializedSoon() {
  if (polling) { initQueued = true; return; }
  pollCycle({ uninitializedOnly: true, reschedule: false });
}

async function pollCycle({ uninitializedOnly = false, reschedule = true, force = false } = {}) {
  if (polling) return { skipped: 'busy' };
  polling = true;
  try {
    const { settings, radars } = await getState();
    const now = Date.now();
    if (!settings.masterEnabled) {
      if (reschedule) await chrome.alarms.clear(ALARM);
      return { skipped: 'paused' };
    }
    if (settings.backoffUntil > now) {
      await scheduleAt(settings.backoffUntil);
      return { skipped: 'backoff', until: settings.backoffUntil };
    }
    const enabled = radars.filter((r) => r.enabled);
    const gapMin = requestGapMinutes(radars, settings);
    let targets;
    if (uninitializedOnly) targets = enabled.filter((r) => !r.initialized); // first fill of a new/edited radar
    else if (force) targets = enabled; // "Check now"
    else {
      // Scheduled: one radar per cycle (the most overdue), and only once the shared gap has passed.
      const gapOk = now - lastFetchOf(radars) >= gapMin * 60000 - DUE_TOLERANCE_MS;
      const pick = gapOk ? pickDueRadar(enabled, settings, now, DUE_TOLERANCE_MS) : null;
      targets = pick ? [pick] : [];
    }
    // Schedule the next cycle BEFORE fetching, so a worker shutdown can't lose the schedule.
    if (reschedule && enabled.length) {
      const after = radars.map((r) => (targets.includes(r) ? { ...r, lastCheckedAt: now } : r));
      await scheduleAt(nextDueAt(settings, after, now) + rand(jitterFor(gapMin)));
    }
    if (!targets.length) return { skipped: 'no-radars-due' };

    const fresh = [];
    let limited = false;
    for (let i = 0; i < targets.length; i++) {
      if (i > 0) await sleep(BETWEEN_RADARS_MS + rand(2000));
      const radar = targets[i];
      const key = queryKey(radar);
      const result = await fetchRadar(radar);
      if (result.kind !== 'ok') {
        await applyBackoff(radar, result);
        limited = true;
        break; // stop hitting LinkedIn this cycle
      }
      fresh.push(...await applyResults(radar, key, result));
    }
    if (fresh.length) await sendAlerts(fresh);
    return { checked: targets.length, newJobs: fresh.length, limited };
  } finally {
    polling = false;
    if (initQueued) {
      initQueued = false;
      setTimeout(() => pollCycle({ uninitializedOnly: true, reschedule: false }), BETWEEN_RADARS_MS);
    }
  }
}

// ---------- Alerts ----------
async function sendAlerts(fresh) {
  const { settings, radars } = await getState();
  const byId = Object.fromEntries(radars.map((r) => [r.id, r]));
  if (settings.notificationsEnabled) {
    for (const n of planNotifications(fresh, byId)) {
      try {
        await chrome.notifications.create(n.id, {
          type: 'basic',
          iconUrl: ICON,
          title: n.title,
          message: n.message,
          priority: 2
        });
      } catch (e) { /* notifications may be blocked at the OS level */ }
    }
  }
  if (settings.soundEnabled) await playChime();
}

async function updateBadge(count) {
  if (count === undefined) count = (await getState()).unreadCount;
  await chrome.action.setBadgeBackgroundColor({ color: '#0f766e' });
  await chrome.action.setBadgeText({ text: count > 0 ? (count > 99 ? '99+' : String(count)) : '' });
}

// ---------- Offscreen document (audio chime) ----------
let creatingOffscreen = null;
async function ensureOffscreen() {
  if (chrome.runtime.getContexts) {
    const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (ctx.length) return;
  }
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Play a short chime when a new job is found.'
    }).catch((e) => {
      if (!String(e?.message).includes('Only a single offscreen')) throw e;
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function playChime() {
  try {
    await ensureOffscreen();
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'chime' });
  } catch (e) { /* sound is best-effort */ }
}

// ---------- Messages from the side panel ----------
// Job title is optional: an empty title watches ALL new jobs in the location.
const autoName = (keywords, location) => `${keywords || 'All jobs'} · ${location}`;

function sanitizeRadar(input, existing) {
  const keywords = String(input.keywords ?? '').replace(/\s+/g, ' ').trim();
  const location = String(input.location ?? '').replace(/\s+/g, ' ').trim();
  if (!location) throw new Error('Enter a location.');
  let name = String(input.name ?? '').trim();
  // A name that was auto-generated follows the title/location when they change.
  if (!name || (existing && name === autoName(existing.keywords, existing.location))) name = autoName(keywords, location);
  return {
    ...(existing || {}),
    id: existing?.id || newId('radar'),
    name: name.slice(0, 60),
    keywords,
    location,
    timeWindow: normalizeTimeWindow(input.timeWindow),
    under10Applicants: !!input.under10Applicants,
    easyApplyOnly: !!input.easyApplyOnly,
    remoteOnly: !!input.remoteOnly,
    mustInclude: parseList(input.mustInclude),
    excludeTitleWords: parseList(input.excludeTitleWords),
    enabled: existing ? existing.enabled !== false : true,
    initialized: existing?.initialized ?? false,
    lastCheckedAt: existing?.lastCheckedAt ?? 0
  };
}

async function lastFetchAt() {
  return lastFetchOf((await getState()).radars);
}

const handlers = {
  async saveRadar({ radar }) {
    const saved = await withLock(async () => {
      const state = await getState();
      const idx = state.radars.findIndex((r) => r.id === radar.id);
      if (idx === -1 && state.radars.length >= MAX_RADARS) {
        throw new Error(`You can run up to ${MAX_RADARS} radars. Delete one first.`);
      }
      const existing = idx === -1 ? null : state.radars[idx];
      const next = sanitizeRadar(radar, existing);
      const patch = {};
      if (existing && queryKey(existing) !== queryKey(next)) {
        next.initialized = false; // new search: refill silently, don't alert on the whole result set
        next.lastSweepAt = 0;     // and start with a full-window sweep
        next.lastStatus = '';
        next.lastResultCount = undefined;
        // Drop jobs found by the old search (e.g. old location) so they don't linger in the feed.
        // Jobs the user marked as applied are kept as a record.
        patch.seenJobs = Object.fromEntries(Object.entries(state.seenJobs)
          .filter(([, j]) => j.radarId !== next.id || j.status === 'applied'));
      }
      if (idx === -1) state.radars.push(next); else state.radars[idx] = next;
      await setState({ ...patch, radars: state.radars });
      return next;
    });
    await ensureAlarm();
    if (saved.enabled && !saved.initialized) pollUninitializedSoon();
    return { radar: saved };
  },

  async deleteRadar({ id }) {
    await withLock(async () => {
      const state = await getState();
      const seenJobs = Object.fromEntries(Object.entries(state.seenJobs).filter(([, j]) => j.radarId !== id));
      await setState({ radars: state.radars.filter((r) => r.id !== id), seenJobs });
    });
    await ensureAlarm();
    return {};
  },

  async toggleRadar({ id, enabled }) {
    let turnedOn = false;
    await withLock(async () => {
      const state = await getState();
      state.radars = state.radars.map((r) => {
        if (r.id !== id) return r;
        turnedOn = !r.enabled && enabled;
        return { ...r, enabled: !!enabled };
      });
      await setState({ radars: state.radars });
    });
    await ensureAlarm();
    return { turnedOn };
  },

  async setSettings({ patch }) {
    const clean = {};
    if ('masterEnabled' in patch) clean.masterEnabled = !!patch.masterEnabled;
    if ('soundEnabled' in patch) clean.soundEnabled = !!patch.soundEnabled;
    if ('notificationsEnabled' in patch) clean.notificationsEnabled = !!patch.notificationsEnabled;
    if ('pollIntervalMinutes' in patch) {
      const v = Number(patch.pollIntervalMinutes);
      clean.pollIntervalMinutes = patch.pollIntervalMinutes === 'auto' ? 'auto'
        : POLL_INTERVALS.includes(v) ? v : DEFAULT_SETTINGS.pollIntervalMinutes;
    }
    const before = await withLock(async () => {
      const state = await getState();
      await setState({ settings: { ...state.settings, ...clean } });
      return state.settings;
    });
    if (clean.masterEnabled === true && !before.masterEnabled) {
      await ensureAlarm({ soon: true });
    } else if ('pollIntervalMinutes' in clean && clean.pollIntervalMinutes !== before.pollIntervalMinutes) {
      // Re-plan from each radar's last check with the new interval(s), sooner or later.
      await ensureAlarm({ exact: true });
    } else {
      await ensureAlarm();
    }
    return {};
  },

  async setJobStatus({ jobId, status }) {
    if (!['new', 'applied', 'hidden'].includes(status)) throw new Error('Bad status');
    await withLock(async () => {
      const state = await getState();
      if (!state.seenJobs[jobId]) return;
      state.seenJobs[jobId] = { ...state.seenJobs[jobId], status };
      await setState({ seenJobs: state.seenJobs });
    });
    return {};
  },

  async blockCompany({ company }) {
    const name = String(company ?? '').replace(/\s+/g, ' ').trim();
    if (!name) return {};
    await withLock(async () => {
      const state = await getState();
      if (state.blockedCompanies.some((c) => normalizeCompany(c) === normalizeCompany(name))) return;
      await setState({ blockedCompanies: [...state.blockedCompanies, name] });
    });
    return {};
  },

  async unblockCompany({ company }) {
    await withLock(async () => {
      const state = await getState();
      await setState({
        blockedCompanies: state.blockedCompanies.filter((c) => normalizeCompany(c) !== normalizeCompany(company))
      });
    });
    return {};
  },

  async saveVault({ items }) {
    const clean = (Array.isArray(items) ? items : []).slice(0, 50).map((it) => ({
      id: String(it.id || newId('cv')),
      label: String(it.label ?? '').slice(0, 80),
      value: String(it.value ?? '').slice(0, 5000)
    }));
    await withLock(() => setState({ copyVault: clean }));
    return {};
  },

  async checkNow() {
    const gap = Date.now() - await lastFetchAt();
    if (gap < MIN_MANUAL_GAP_MS) return { skipped: 'too-soon', waitMs: MIN_MANUAL_GAP_MS - gap };
    return pollCycle({ reschedule: true, force: true });
  },

  async markAllRead() {
    await withLock(() => setState({ unreadCount: 0 }));
    await updateBadge(0);
    return {};
  },

  async testChime() {
    await playChime();
    return {};
  }
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;
  const handler = handlers[msg.type];
  if (!handler) return false;
  handler(msg).then(
    (r) => sendResponse({ ok: true, ...(r || {}) }),
    (e) => sendResponse({ ok: false, error: String(e?.message || e) })
  );
  return true; // async response
});

// ---------- Notification clicks ----------
chrome.notifications.onClicked.addListener(async (id) => {
  chrome.notifications.clear(id);
  const [kind, jobId] = id.split('|');
  if (kind === 'job' && /^\d+$/.test(jobId)) {
    await chrome.tabs.create({ url: jobViewUrl(jobId), active: true });
    return;
  }
  // Summary notification: try to open the side panel (may require a user gesture on some Chrome versions).
  try {
    const win = await chrome.windows.getLastFocused();
    await chrome.sidePanel.open({ windowId: win.id });
  } catch (e) { /* the badge still shows the unread count */ }
});

// ---------- Lifecycle ----------
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) pollCycle({ reschedule: true });
});

async function init() {
  try { await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }); } catch (e) {}
  await withLock(async () => {
    const raw = await chrome.storage.local.get(null);
    const filled = withDefaults(raw);
    const missing = Object.fromEntries(Object.entries(filled).filter(([k]) => !(k in raw)));
    if (Object.keys(missing).length) await setState(missing);
  });
  await ensureAlarm();
  await updateBadge();
}

chrome.runtime.onInstalled.addListener(init);
chrome.runtime.onStartup.addListener(init);
