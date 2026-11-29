// Lightweight, dependency-free parser for LinkedIn guest job card HTML.
// Runs inside the MV3 service worker (no DOMParser there), so it uses tolerant regexes
// and falls back to the job URL when data-entity-urn is missing.

import { jobViewUrl } from './urlBuilder.js';

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(str) {
  return String(str ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, ent) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      try { return Number.isFinite(code) ? String.fromCodePoint(code) : match; } catch { return match; }
    }
    const v = NAMED_ENTITIES[ent.toLowerCase()];
    return v === undefined ? match : v;
  });
}

function toText(html) {
  const stripped = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ');
  return decodeEntities(stripped).replace(/\s+/g, ' ').trim();
}

function grab(chunk, re) {
  const m = chunk.match(re);
  return m ? toText(m[1]) : '';
}

const RE_URN = /urn:li:jobPosting:(\d+)/;
const RE_VIEW_URL = /\/jobs\/view\/(?:[^"'?\s<>]*?-)?(\d{6,})(?=[/?"'&#\s]|$)/;
const RE_TITLE = /class="[^"]*\bbase-search-card__title\b[^"]*"[^>]*>([\s\S]*?)<\/h3>/i;
const RE_SR_ONLY = /class="[^"]*\bsr-only\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i;
const RE_COMPANY = /class="[^"]*\bbase-search-card__subtitle\b[^"]*"[^>]*>([\s\S]*?)<\/h4>/i;
const RE_LOCATION = /class="[^"]*\bjob-search-card__location\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i;
const RE_TIME = /<time\b([^>]*)>([\s\S]*?)<\/time>/i;
const RE_DATETIME = /\bdatetime="([^"]*)"/i;

export function extractJobId(chunk) {
  const urn = chunk.match(RE_URN);
  if (urn) return urn[1];
  const view = chunk.match(RE_VIEW_URL);
  return view ? view[1] : null;
}

/**
 * Parse guest search HTML into job objects, in the order LinkedIn returned them.
 * @returns {{jobId:string,title:string,company:string,location:string,postedText:string,postedDatetime:string,url:string,order:number}[]}
 */
export function parseJobCards(html) {
  const chunks = String(html ?? '').split(/<li[\s>]/i).slice(1);
  const jobs = [];
  const seen = new Set();
  for (const chunk of chunks) {
    const jobId = extractJobId(chunk);
    if (!jobId || seen.has(jobId)) continue;
    seen.add(jobId);
    const time = chunk.match(RE_TIME);
    const dt = time ? time[1].match(RE_DATETIME) : null;
    jobs.push({
      jobId,
      title: grab(chunk, RE_TITLE) || grab(chunk, RE_SR_ONLY) || 'Untitled job',
      company: grab(chunk, RE_COMPANY),
      location: grab(chunk, RE_LOCATION),
      postedText: time ? toText(time[2]) : '',
      postedDatetime: dt ? dt[1] : '',
      url: jobViewUrl(jobId),
      order: jobs.length
    });
  }
  return jobs;
}

// LinkedIn's anti-bot challenge page (served with 429, sometimes 200) uses a meta refresh.
export function looksLikeChallengePage(html) {
  return /<meta[^>]+http-equiv=["']?refresh/i.test(String(html ?? ''));
}
