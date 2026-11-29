// Builds LinkedIn guest (logged-out) job search URLs.
// Only parameters verified to work logged out are used: keywords, location, f_TPR, f_EA, f_AL, start.
// Deliberately omitted: sortBy, f_E, f_JT (ignored by LinkedIn) and f_WT (ignored logged out).

export const GUEST_ENDPOINT = 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';

export const TIME_WINDOWS = {
  r600: { short: '10m', long: '10 minutes' },
  r900: { short: '15m', long: '15 minutes' },
  r1800: { short: '30m', long: '30 minutes' },
  r3600: { short: '1h', long: '1 hour' }
};

export const DEFAULT_TIME_WINDOW = 'r600';

function clean(str) {
  return String(str ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeTimeWindow(tw) {
  return TIME_WINDOWS[tw] ? tw : DEFAULT_TIME_WINDOW;
}

// f_TPR value in seconds, optionally nudged by a few seconds (see tprOffsetSeconds).
function tprParam(radar, extraSeconds = 0) {
  return `f_TPR=r${Number(normalizeTimeWindow(radar.timeWindow).slice(1)) + Math.max(0, Math.round(extraSeconds))}`;
}

// LinkedIn returns a STORED answer when the exact same logged-out search link is requested again
// (measured 26 Nov 2026: same link 40 s later = identical 52 jobs up to 27 min old; link with
// r623 instead of r600 = 31 jobs, all 1–10 min old, 28 new). So each check nudges the window by
// 1–119 seconds, derived from the clock in 20-second steps. Consecutive steps differ by 37 s
// (37 and 119 share no factor), and all 119 values are used before any repeats: about 40 minutes.
export function tprOffsetSeconds(now = Date.now()) {
  return 1 + ((Math.floor(now / 20000) * 37) % 119);
}

export function buildKeywords(radar) {
  let k = clean(radar.keywords);
  if (radar.remoteOnly && !/\bremote\b/i.test(k)) k = k ? `${k} Remote` : 'Remote';
  return k;
}

export function buildGuestUrl(radar, { extraSeconds = 0 } = {}) {
  const parts = [];
  const keywords = buildKeywords(radar);
  const location = clean(radar.location);
  if (keywords) parts.push(`keywords=${encodeURIComponent(keywords)}`);
  if (location) parts.push(`location=${encodeURIComponent(location)}`);
  parts.push(tprParam(radar, extraSeconds));
  if (radar.under10Applicants) parts.push('f_EA=true');
  if (radar.easyApplyOnly) parts.push('f_AL=true');
  parts.push('start=0'); // first page only: never paginate
  return `${GUEST_ENDPOINT}?${parts.join('&')}`;
}

// LinkedIn's full public (logged-out) search page. One request returns ~60 job cards instead of
// the guest endpoint's 10, with the same card markup. Same verified params, no pagination.
export const SEARCH_PAGE = 'https://www.linkedin.com/jobs/search/';

export function buildSearchPageUrl(radar, { extraSeconds = 0 } = {}) {
  const parts = [];
  const keywords = buildKeywords(radar);
  const location = clean(radar.location);
  if (keywords) parts.push(`keywords=${encodeURIComponent(keywords)}`);
  if (location) parts.push(`location=${encodeURIComponent(location)}`);
  parts.push(tprParam(radar, extraSeconds));
  if (radar.under10Applicants) parts.push('f_EA=true');
  if (radar.easyApplyOnly) parts.push('f_AL=true');
  return `${SEARCH_PAGE}?${parts.join('&')}`;
}

export function windowMinutes(tw) {
  return Number(normalizeTimeWindow(tw).slice(1)) / 60;
}

// The parts of a radar that change what LinkedIn returns. If any of these change,
// the radar must re-initialise silently instead of alerting on a whole new result set.
export function queryKey(radar) {
  return buildGuestUrl(radar);
}

export function jobViewUrl(jobId) {
  return `https://www.linkedin.com/jobs/view/${jobId}/`;
}
