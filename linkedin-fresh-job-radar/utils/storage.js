// chrome.storage.local helpers, defaults and pruning.
// Pure functions (withDefaults, pruneSeenJobs, intervalForRadar) are exported so they can be unit-tested.

import { normalizeTimeWindow } from './urlBuilder.js';

export const MAX_RADARS = 3;
export const MAX_SEEN_JOBS = 1000;
export const SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const POLL_INTERVALS = [1, 2, 3, 5, 10];

// "Auto" check interval: follows each radar's time window. A 10-minute radar is the fastest-alert
// setup, so it checks every 2 minutes. Longer windows check less often to stay under LinkedIn's
// rate limits (with the fast lane they still search the newest 10 minutes most of the time).
export const AUTO_INTERVALS = { r600: 2, r900: 3, r1800: 5, r3600: 5 };

export function intervalForRadar(radar, settings = {}) {
  const v = settings.pollIntervalMinutes;
  if (v !== 'auto' && POLL_INTERVALS.includes(Number(v))) return Number(v);
  return AUTO_INTERVALS[normalizeTimeWindow(radar?.timeWindow)] || 2;
}

// Shared request budget. LinkedIn rate-limits per connection, not per radar: live tests with 3 radars
// (each on its own timer) sent ~7.5 requests per 10 min and were paused for 18–20 of 32 minutes.
// So all radars together never check more often than the fastest single radar would on its own;
// with several radars on, they take turns.
export function requestGapMinutes(radars, settings = {}) {
  const on = (radars || []).filter((r) => r.enabled);
  return on.length ? Math.min(...on.map((r) => intervalForRadar(r, settings))) : 2;
}

// Roughly how often a radar really gets checked once radars take turns ("about every N min").
export function effectiveIntervalForRadar(radar, radars, settings = {}) {
  const on = (radars || []).filter((r) => r.enabled).length || 1;
  return Math.max(intervalForRadar(radar, settings), requestGapMinutes(radars, settings) * on);
}

// The one radar to check next: the enabled radar furthest past its own interval (ties: checked longest ago).
// Returns null when none is due yet. `toleranceMs` lets a slightly early alarm still count as due.
export function pickDueRadar(radars, settings = {}, now = Date.now(), toleranceMs = 0) {
  let best = null, bestScore = -Infinity;
  for (const r of radars || []) {
    if (!r.enabled) continue;
    const interval = intervalForRadar(r, settings) * 60000;
    const since = r.lastCheckedAt ? now - r.lastCheckedAt : Infinity;
    if (since < interval - toleranceMs) continue;
    const score = since / interval;
    if (score > bestScore || (score === bestScore && (r.lastCheckedAt || 0) < (best.lastCheckedAt || 0))) { best = r; bestScore = score; }
  }
  return best;
}

export const DEFAULT_SETTINGS = {
  masterEnabled: true,
  pollIntervalMinutes: 'auto',
  soundEnabled: true,
  notificationsEnabled: true,
  backoffUntil: 0,
  consecutiveErrors: 0,
  okStreak: 0, // successful checks in a row since the last rate limit (backoff resets after 3)
  lastErrorText: ''
};

export const DEFAULT_VAULT = [
  { id: 'cv_name', label: 'Full Name', value: '' },
  { id: 'cv_phone', label: 'Phone', value: '' },
  { id: 'cv_portfolio', label: 'Portfolio / GitHub URL', value: '' },
  { id: 'cv_salary', label: 'Expected Salary', value: '' },
  { id: 'cv_notice', label: 'Notice Period', value: '' },
  { id: 'cv_pitch', label: 'Short Intro Pitch', value: '' }
];

export function withDefaults(raw = {}) {
  return {
    settings: { ...DEFAULT_SETTINGS, ...(raw.settings || {}) },
    radars: Array.isArray(raw.radars) ? raw.radars : [],
    blockedCompanies: Array.isArray(raw.blockedCompanies) ? raw.blockedCompanies : [],
    seenJobs: raw.seenJobs && typeof raw.seenJobs === 'object' ? raw.seenJobs : {},
    copyVault: Array.isArray(raw.copyVault) ? raw.copyVault : DEFAULT_VAULT.map((v) => ({ ...v })),
    unreadCount: Number.isFinite(raw.unreadCount) ? raw.unreadCount : 0
  };
}

// Drop jobs older than 7 days and keep at most the 1,000 most recently discovered.
export function pruneSeenJobs(seenJobs, now = Date.now()) {
  const cutoff = now - SEEN_TTL_MS;
  const kept = Object.values(seenJobs || {})
    .filter((j) => j && j.jobId && (j.firstSeenAt || 0) >= cutoff)
    .sort((a, b) => (b.firstSeenAt - a.firstSeenAt) || ((a.order || 0) - (b.order || 0)))
    .slice(0, MAX_SEEN_JOBS);
  const out = {};
  for (const j of kept) out[j.jobId] = j;
  return out;
}

export async function getState() {
  return withDefaults(await chrome.storage.local.get(null));
}

export async function setState(patch) {
  await chrome.storage.local.set(patch);
}

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}
