// Deterministic, zero-AI filtering. Runs locally before any alert and again when the feed renders,
// so changing a filter or blocking a company takes effect on existing cards immediately.

export function parseList(value) {
  const items = Array.isArray(value) ? value : String(value ?? '').split(',');
  return items.map((s) => String(s ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Matches the word at the start of a word, case-insensitively, in any script:
// "Senior" matches "Senior Engineer"; "Intern" matches "Internship"; "Lead" does not match "Pleaded".
export function matchesWord(text, word) {
  if (!word) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(word)}`, 'iu').test(String(text ?? ''));
}

export function normalizeCompany(name) {
  return String(name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function isCompanyBlocked(company, blockedCompanies = []) {
  const n = normalizeCompany(company);
  return !!n && blockedCompanies.some((b) => normalizeCompany(b) === n);
}

export function passesFilters(job, radar = {}, blockedCompanies = []) {
  const title = job.title || '';
  const mustInclude = parseList(radar.mustInclude);
  if (mustInclude.length && !mustInclude.some((w) => matchesWord(title, w))) return false;
  const exclude = parseList(radar.excludeTitleWords);
  if (exclude.some((w) => matchesWord(title, w))) return false;
  if (isCompanyBlocked(job.company, blockedCompanies)) return false;
  return true;
}
