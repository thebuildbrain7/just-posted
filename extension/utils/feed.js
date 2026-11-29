// Pure feed logic shared by the service worker and the side panel:
// dedupe + first-seen timestamps, chronological sorting, notification planning.

import { passesFilters, isCompanyBlocked } from './filterEngine.js';

export const MAX_NOTIFICATIONS_PER_CYCLE = 3;

const UNIT_MS = {
  second: 1000,
  minute: 60 * 1000,
  hour: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  month: 30 * 24 * 60 * 60 * 1000
};

// "6 minutes ago" -> 360000, "Just now" -> 0, unknown -> null
export function parsePostedAgo(text) {
  const t = String(text ?? '').toLowerCase();
  if (!t) return null;
  if (/just now|moments? ago/.test(t)) return 0;
  const m = t.match(/(\d+)\s*(second|minute|hour|day|week|month)s?/);
  if (!m) return null;
  return Number(m[1]) * UNIT_MS[m[2]];
}

/**
 * Merge freshly parsed jobs for one radar into the seen-jobs registry.
 * Unseen jobs get firstSeenAt = now. Already-seen IDs are skipped silently (no duplicate alerts).
 * On a radar's first poll (initialized === false) jobs fill the feed but nothing is returned for alerting.
 */
export function mergeResults({ radar, jobs, seenJobs, blockedCompanies = [], now = Date.now() }) {
  const next = { ...seenJobs };
  const alertable = [];
  let added = 0;
  for (const job of jobs) {
    if (next[job.jobId]) continue;
    const ago = parsePostedAgo(job.postedText);
    const rec = {
      jobId: job.jobId,
      radarId: radar.id,
      title: job.title,
      company: job.company,
      location: job.location,
      postedText: job.postedText,
      postedDatetime: job.postedDatetime,
      postedAtEstimate: ago === null ? null : now - ago,
      url: job.url,
      firstSeenAt: now,
      order: job.order ?? added,
      status: 'new'
    };
    next[job.jobId] = rec;
    added++;
    if (radar.initialized && passesFilters(rec, radar, blockedCompanies)) alertable.push(rec);
  }
  return { seenJobs: next, alertable, added };
}

// Newest discovered first. Jobs discovered in the same check (e.g. a radar's first check) are
// ordered by LinkedIn's posting time, newest first; jobs without a posting time go last in that group.
export function compareFeed(a, b) {
  if (b.firstSeenAt !== a.firstSeenAt) return b.firstSeenAt - a.firstSeenAt;
  const pa = Number.isFinite(a.postedAtEstimate) ? a.postedAtEstimate : -Infinity;
  const pb = Number.isFinite(b.postedAtEstimate) ? b.postedAtEstimate : -Infinity;
  if (pa !== pb) return pb > pa ? 1 : -1;
  return (a.order || 0) - (b.order || 0);
}

/**
 * Jobs to show in the side panel, newest discovered first.
 * Filters are re-applied at render time using the radar's current rules and the blocklist.
 */
export function buildFeed(state, { radarId = 'all', showApplied = false, limit = 150 } = {}) {
  const radars = new Map((state.radars || []).map((r) => [r.id, r]));
  return Object.values(state.seenJobs || {})
    .filter((j) => {
      const radar = radars.get(j.radarId);
      if (!radar) return false;
      if (radarId !== 'all' && j.radarId !== radarId) return false;
      if (j.status === 'hidden') return false;
      if (j.status === 'applied' && !showApplied) return false;
      if (isCompanyBlocked(j.company, state.blockedCompanies)) return false;
      return passesFilters(j, radar, state.blockedCompanies);
    })
    .sort(compareFeed)
    .slice(0, limit);
}

/**
 * Up to 3 individual notifications; more than that collapses into one summary
 * (e.g. after the laptop wakes from sleep) so the user isn't spammed.
 */
export function planNotifications(alertable, radarsById = {}, now = Date.now()) {
  if (!alertable.length) return [];
  if (alertable.length <= MAX_NOTIFICATIONS_PER_CYCLE) {
    return alertable.map((j) => {
      const radarName = radarsById[j.radarId]?.name || 'Radar';
      return {
        id: `job|${j.jobId}|${now}`,
        title: j.company ? `${j.title} — ${j.company}` : j.title,
        message: `${j.location || 'Location not listed'} • Found just now (${radarName})`
      };
    });
  }
  const sorted = [...alertable].sort(compareFeed);
  const preview = sorted.slice(0, 3).map((j) => `• ${j.title}${j.company ? ` — ${j.company}` : ''}`).join('\n');
  return [{
    id: `summary|${now}`,
    title: `${alertable.length} new jobs found`,
    message: `${preview}${alertable.length > 3 ? `\n+${alertable.length - 3} more in the side panel` : ''}`
  }];
}

export function formatAgo(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// Countdown text. Minutes AND seconds under 10 min, so "2m 10s" isn't rounded up to a misleading "3m".
export function formatIn(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const s = Math.ceil(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.round(s / 60)}m`;
}
