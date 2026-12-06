// Side panel UI: live chronological feed, radar management, settings, blocklist and Copy Vault.
// All mutations go through the service worker (serialised), the panel re-renders from storage changes.
// Job data comes from LinkedIn, so it is only ever inserted with textContent (never innerHTML).

import { TIME_WINDOWS, DEFAULT_TIME_WINDOW, windowMinutes } from './utils/urlBuilder.js';
import { buildFeed, formatAgo, formatIn } from './utils/feed.js';
import { MAX_RADARS, withDefaults, newId, intervalForRadar, effectiveIntervalForRadar, requestGapMinutes } from './utils/storage.js';

const ALARM = 'radar-poll';
const FRESH_MS = 10 * 60 * 1000;

const $ = (id) => document.getElementById(id);

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

let S = withDefaults({});
const ui = {
  tab: 'feed',
  radarFilter: 'all',
  showApplied: false,
  editing: null, // radar id, 'new', or null
  editorFor: undefined,
  onboardingBuilt: false,
  checking: false
};

// ---------- Messaging ----------
async function send(type, data = {}) {
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type, ...data });
  } catch (e) {
    toast('The extension restarted. Please try again.');
    throw e;
  }
  if (!res?.ok) {
    const err = new Error(res?.error || 'Something went wrong.');
    err.handled = false;
    throw err;
  }
  return res;
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const ta = h('textarea', { value: text, readonly: true, style: 'position:fixed;top:0;left:0;opacity:0' });
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    ta.remove();
    return ok;
  }
}

function openTab(url) {
  chrome.tabs.create({ url, active: true });
}

// ---------- Radar form (used for onboarding and editing) ----------
function radarForm({ radar = null, submitLabel, onDone, onCancel }) {
  const r = radar || { timeWindow: DEFAULT_TIME_WINDOW };
  const group = `tw_${Math.random().toString(36).slice(2, 8)}`;
  const hasAdvanced = !!(radar && (radar.mustInclude?.length || radar.excludeTitleWords?.length ||
    radar.under10Applicants || radar.easyApplyOnly || radar.remoteOnly));

  const keywords = h('input', { type: 'text', id: `${group}_kw`, value: r.keywords || '', placeholder: 'e.g. Sales Operations (or leave empty)', autocomplete: 'off' });
  const location = h('input', { type: 'text', id: `${group}_loc`, value: r.location || '', placeholder: 'e.g. Dubai, United Arab Emirates', autocomplete: 'off', required: true });
  const name = h('input', { type: 'text', id: `${group}_name`, value: radar?.name || '', placeholder: 'Defaults to "Title · Location"', autocomplete: 'off', maxlength: 60 });
  const must = h('input', { type: 'text', id: `${group}_must`, value: (r.mustInclude || []).join(', '), placeholder: 'e.g. Analyst, Specialist', autocomplete: 'off' });
  const exclude = h('input', { type: 'text', id: `${group}_ex`, value: (r.excludeTitleWords || []).join(', '), placeholder: 'e.g. Senior, Intern, Director', autocomplete: 'off' });
  const under10 = h('input', { type: 'checkbox', role: 'switch', checked: r.under10Applicants });
  const easy = h('input', { type: 'checkbox', role: 'switch', checked: r.easyApplyOnly });
  const remote = h('input', { type: 'checkbox', role: 'switch', checked: r.remoteOnly });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });

  const pills = h('div', { class: 'pills', role: 'radiogroup', 'aria-label': 'Posted within' },
    Object.entries(TIME_WINDOWS).map(([value, tw]) =>
      h('label', { class: 'pill' },
        h('input', { type: 'radio', name: group, value, checked: (r.timeWindow || DEFAULT_TIME_WINDOW) === value }),
        h('span', { text: tw.short })
      )));
  // Heads-up that updates with the chosen window: which setup gives the best results, and how often it checks.
  const windowHint = h('p', { class: 'hint window-hint' });
  const updateWindowHint = () => {
    const tw = form.querySelector(`input[name="${group}"]:checked`)?.value || DEFAULT_TIME_WINDOW;
    windowHint.textContent = windowHintText(tw);
  };
  pills.addEventListener('change', () => updateWindowHint());

  const submit = h('button', { class: 'btn primary', type: 'submit', text: submitLabel });

  const form = h('form', { class: 'form', novalidate: true },
    h('div', { class: 'field' }, h('label', { for: keywords.id }, 'Job title ', h('span', { class: 'opt', text: '(optional: empty = all jobs)' })), keywords),
    h('div', { class: 'field' }, h('label', { for: location.id, text: 'Location' }), location),
    h('div', { class: 'field' }, h('span', { class: 'label', text: 'Posted within' }), pills, windowHint),
    h('details', { class: 'adv', open: hasAdvanced },
      h('summary', { text: 'More filters' }),
      h('div', { class: 'field' }, h('label', { for: must.id }, 'Title must include ', h('span', { class: 'opt', text: '(any of)' })), must),
      h('div', { class: 'field' }, h('label', { for: exclude.id }, 'Exclude title words ', h('span', { class: 'opt', text: '(comma-separated)' })), exclude),
      h('label', { class: 'check-row' }, h('span', {}, 'Under 10 applicants', h('small', { text: 'Low-competition jobs only' })), under10),
      h('label', { class: 'check-row' }, h('span', {}, 'Easy Apply only', h('small', { text: 'Apply in one step on LinkedIn' })), easy),
      h('label', { class: 'check-row' }, h('span', {}, 'Remote only', h('small', { text: 'Adds "Remote" to the search words' })), remote),
      h('div', { class: 'field', style: 'margin-top:8px' }, h('label', { for: name.id }, 'Radar name ', h('span', { class: 'opt', text: '(optional)' })), name)
    ),
    error,
    h('div', { class: 'form-actions' },
      submit,
      onCancel ? h('button', { class: 'btn ghost', type: 'button', text: 'Cancel', onclick: onCancel }) : null
    )
  );

  updateWindowHint();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.hidden = true;
    if (!location.value.trim()) { error.textContent = 'Enter a location.'; error.hidden = false; location.focus(); return; }
    submit.disabled = true;
    try {
      const res = await send('saveRadar', {
        radar: {
          id: radar?.id,
          name: name.value,
          keywords: keywords.value,
          location: location.value,
          timeWindow: form.querySelector(`input[name="${group}"]:checked`)?.value || DEFAULT_TIME_WINDOW,
          mustInclude: must.value,
          excludeTitleWords: exclude.value,
          under10Applicants: under10.checked,
          easyApplyOnly: easy.checked,
          remoteOnly: remote.checked
        }
      });
      onDone?.(res.radar);
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
  return form;
}

// ---------- Header / status ----------
// Kept in sync with the 1 s status ticker so the button re-enables the moment a pause or cooldown ends.
// The service worker refuses a manual check within 60 s of the last one (rate-limit protection);
// the button shows that cooldown up front instead of failing with a message after the click.
const MANUAL_COOLDOWN_MS = 60 * 1000;
function updateCheckNow() {
  const btn = $('check-now');
  const st = S.settings;
  const now = Date.now();
  const lastFetch = Math.max(0, ...S.radars.map((r) => r.lastCheckedAt || 0));
  const cooldown = MANUAL_COOLDOWN_MS - (now - lastFetch);
  let reason = '';
  let label = 'Check now';
  if (ui.checking) { reason = 'Checking LinkedIn now…'; label = 'Checking…'; }
  else if (!st.masterEnabled) reason = 'Radars are paused. Turn them on at the top right.';
  else if (st.backoffUntil > now && isBreak(st.lastErrorText)) reason = `Short break: LinkedIn limits how often it can be checked. Checks resume automatically in ${formatIn(st.backoffUntil - now)}.`;
  else if (st.backoffUntil > now) reason = `LinkedIn asked us to slow down. Checks resume automatically in ${formatIn(st.backoffUntil - now)}. Checking sooner would extend the block.`;
  else if (!S.radars.some((r) => r.enabled)) reason = 'All radars are switched off.';
  else if (cooldown > 0) {
    reason = `Just checked. Available again in ${Math.ceil(cooldown / 1000)}s (protects you from LinkedIn rate limits).`;
    label = `Check now · ${Math.ceil(cooldown / 1000)}s`;
  }
  btn.disabled = !!reason;
  btn.title = reason || 'Check LinkedIn right now';
  btn.textContent = label;
  // Re-render exactly when a rate-limit pause ends, instead of waiting for the next 5 s tick.
  clearTimeout(resumeTimer);
  if (st.backoffUntil > now) resumeTimer = setTimeout(renderStatus, st.backoffUntil - now + 100);
}
let resumeTimer = null;

// A rate limit is a normal, short pause (LinkedIn allows a few checks, then asks for a break), not an error.
const isBreak = (text) => /^LinkedIn rate-limited/.test(text || '');

async function renderStatus() {
  const el = $('status');
  const st = S.settings;
  const now = Date.now();
  updateCheckNow();
  $('master').checked = st.masterEnabled;
  $('master-label').textContent = st.masterEnabled ? 'On' : 'Paused';
  if (!S.radars.length) { el.hidden = true; return; }
  let cls = 'live';
  let text;
  if (!st.masterEnabled) { cls = 'paused'; text = 'Paused: no checks are running'; }
  else if (st.backoffUntil > now && isBreak(st.lastErrorText)) { cls = 'paused'; text = `Short break · resuming in ${formatIn(st.backoffUntil - now)}`; }
  else if (st.backoffUntil > now) {
    cls = 'amber';
    text = `${st.lastErrorText || 'LinkedIn rate-limited'} — auto-resuming in ${formatIn(st.backoffUntil - now)}`;
  } else if (!S.radars.some((r) => r.enabled)) { cls = 'paused'; text = 'All radars are switched off'; }
  else if (ui.checking) text = 'Checking LinkedIn…';
  else {
    let alarm = null;
    try { alarm = await chrome.alarms.get(ALARM); } catch (e) { alarm = null; }
    text = alarm ? `Live · next check in ${formatIn(alarm.scheduledTime - now)}` : 'Live';
  }
  el.className = `status ${cls}`;
  el.textContent = text;
  el.hidden = false;
}

// ---------- Feed ----------
function radarNotes(radars) {
  const notes = [];
  for (const r of radars) {
    if (!r.enabled) continue;
    if (!r.initialized) {
      notes.push(h('div', { class: 'note info', text: `Searching "${r.name}"… first results in a few seconds.` }));
    } else if (r.lastStatus === 'parser_warning') {
      notes.push(h('div', { class: 'note' },
        `Parser warning for "${r.name}": LinkedIn sent a page the radar couldn't read. If this keeps happening, LinkedIn may have changed its layout.`,
        r.lastWarningSample ? h('div', { class: 'note-sample', text: `What LinkedIn sent: “${r.lastWarningSample}”` }) : null));
    } else if (r.lastStatus === 'ok' && r.lastResultCount > 0 && r.lastFreshCount === 0) {
      notes.push(h('div', { class: 'note info', text: `LinkedIn returned ${r.lastResultCount} jobs for "${r.name}", but none posted in the last ${TIME_WINDOWS[r.timeWindow]?.long || '10 minutes'}. Its logged-out results can run 15+ minutes behind. They still show in the feed, and you'll get an alert as soon as a fresh one appears.` }));
    } else if (r.lastStatus === 'ok' && r.lastResultCount === 0 && r.timeWindow === 'r600') {
      const switchTo = (tw) => async () => {
        try { await send('saveRadar', { radar: { ...r, timeWindow: tw } }); toast(`"${r.name}" now looks back ${TIME_WINDOWS[tw].long}.`); }
        catch (e) { toast(e.message); }
      };
      notes.push(h('div', { class: 'note info' },
        `0 jobs in the last 10m for "${r.name}". Try a wider window:`,
        h('div', { class: 'note-actions' },
          h('button', { class: 'link', type: 'button', text: 'Switch to 15m', onclick: switchTo('r900') }),
          h('button', { class: 'link', type: 'button', text: 'Switch to 30m', onclick: switchTo('r1800') })
        )));
    }
  }
  return notes;
}

// Each radar owns one colour (--r0..--r2 in sidepanel.css), by its position in the list.
const radarColor = (radarId) => `--rc: var(--r${Math.max(0, S.radars.findIndex((r) => r.id === radarId)) % 3})`;

function jobCard(job, radarsById, now) {
  const age = now - job.firstSeenAt;
  // Freshness: warm accents under 10 min, softer under 30 min, then the tile goes quiet.
  const ramp = job.status !== 'new' ? '' : age < FRESH_MS ? ' fresh' : age < 3 * FRESH_MS ? ' warm' : '';
  const postedMs = Number.isFinite(job.postedAtEstimate) ? now - job.postedAtEstimate : age;
  const posted = Number.isFinite(job.postedAtEstimate) ? formatAgo(postedMs) : (job.postedText || '');
  const radar = radarsById[job.radarId];
  // Freshness bar (warm → cool): how far through the radar's time window the job is.
  const pos = Math.min(1, Math.max(0, postedMs / (windowMinutes(radar?.timeWindow) * 60000)));
  const setStatus = (status, msg) => async () => {
    try { await send('setJobStatus', { jobId: job.jobId, status }); if (msg) toast(msg); }
    catch (e) { toast(e.message); }
  };
  const cls = `job${ramp}${age < 4000 ? ' filed' : ''}${job.status === 'applied' ? ' applied' : ''}`;
  return h('li', { class: cls, style: radarColor(job.radarId) },
    h('a', {
      class: 'job-title', href: job.url, target: '_blank', rel: 'noopener', text: job.title,
      onclick: (e) => { e.preventDefault(); openTab(job.url); }
    }),
    job.company ? h('div', { class: 'job-co', text: job.company }) : null,
    job.location ? h('div', { class: 'job-loc', text: job.location }) : null,
    h('div', { class: 'job-fresh' },
      h('span', { class: 'fresh-track', 'aria-hidden': 'true' }, h('span', { class: 'fresh-knob', style: `--pos: ${pos.toFixed(3)}` })),
      h('span', { class: 'fresh-label' },
        posted ? h('span', { class: 'when-posted', title: 'Posted on LinkedIn' }, h('span', { class: 'sr-only', text: 'Posted ' }), posted) : null,
        h('span', { class: 'when-seen', title: 'When the radar found it', text: ` · seen ${formatAgo(age)}` })
      )
    ),
    (S.radars.length > 1 && radar) || job.status === 'applied' ? h('div', { class: 'job-meta' },
      S.radars.length > 1 && radar ? h('span', { class: 'job-radar' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), radar.name) : null,
      job.status === 'applied' ? h('span', { class: 'job-applied', text: 'Applied' }) : null
    ) : null,
    h('div', { class: 'job-actions' },
      h('button', { class: 'open-btn', type: 'button', 'aria-label': `Open job: ${job.title}`, title: 'Open job on LinkedIn', onclick: () => openTab(job.url) }),
      h('div', { class: 'job-links' },
      job.status === 'applied'
        ? h('button', { class: 'link', type: 'button', text: 'Undo applied', onclick: setStatus('new') })
        : h('button', { class: 'link', type: 'button', text: 'Mark applied', onclick: setStatus('applied', 'Marked as applied.') }),
      h('button', { class: 'link', type: 'button', text: 'Hide', onclick: setStatus('hidden', 'Job hidden.') }),
      job.company ? h('button', {
        class: 'link danger', type: 'button', text: 'Block company',
        onclick: async () => {
          try { await send('blockCompany', { company: job.company }); toast(`Blocked ${job.company}. Undo in Radars → Blocked companies.`); }
          catch (e) { toast(e.message); }
        }
      }) : null
      )
    )
  );
}

function renderFeedTab() {
  const hasRadars = S.radars.length > 0;
  $('onboarding').hidden = hasRadars;
  $('feed-area').hidden = !hasRadars;

  if (!hasRadars) {
    if (!ui.onboardingBuilt) {
      $('onboarding-form').replaceChildren(radarForm({
        submitLabel: 'Start Radar',
        onDone: () => { ui.onboardingBuilt = false; toast('Radar started! First results in a few seconds.'); }
      }));
      ui.onboardingBuilt = true;
    }
    $('feed-count').textContent = '';
    return;
  }
  ui.onboardingBuilt = false;

  if (ui.radarFilter !== 'all' && !S.radars.some((r) => r.id === ui.radarFilter)) ui.radarFilter = 'all';

  // Radar filter chips (only useful with 2+ radars)
  const chips = $('radar-chips');
  if (S.radars.length > 1) {
    const chip = (id, label, full = label) => h('button', {
      class: 'chip', type: 'button', 'aria-pressed': String(ui.radarFilter === id), title: full, 'aria-label': full, style: id === 'all' ? null : radarColor(id),
      onclick: () => { ui.radarFilter = id; renderFeedTab(); }
    }, id === 'all' ? null : h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', { class: 'chip-label', text: label }));
    // Tab label = the radar's title part (before " · location") so narrow tabs stay distinct; title keeps the full name.
    chips.replaceChildren(chip('all', 'All radars'), ...S.radars.map((r) => chip(r.id, r.name.split(' · ')[0], r.name)));
    chips.setAttribute('style', ui.radarFilter === 'all' ? '' : radarColor(ui.radarFilter));
    chips.hidden = false;
  } else {
    chips.replaceChildren();
    chips.hidden = true;
  }

  $('show-applied').checked = ui.showApplied;
  updateCheckNow();

  const scoped = ui.radarFilter === 'all' ? S.radars : S.radars.filter((r) => r.id === ui.radarFilter);
  $('radar-notes').replaceChildren(...radarNotes(scoped));

  const now = Date.now();
  const radarsById = Object.fromEntries(S.radars.map((r) => [r.id, r]));
  const jobs = buildFeed(S, { radarId: ui.radarFilter, showApplied: ui.showApplied });
  $('feed').replaceChildren(...jobs.map((j) => jobCard(j, radarsById, now)));

  const empty = $('feed-empty');
  if (!jobs.length) {
    const waiting = scoped.some((r) => r.enabled && !r.initialized);
    empty.textContent = waiting ? '' : 'No jobs right now. New ones show up here the moment the radar finds them, newest first.';
    empty.hidden = waiting;
  } else {
    empty.hidden = true;
  }

  const freshCount = jobs.filter((j) => j.status === 'new' && now - j.firstSeenAt < FRESH_MS).length;
  $('feed-count').textContent = freshCount ? String(freshCount) : '';
}

// ---------- Radars tab ----------
function windowHintText(tw) {
  const every = intervalForRadar({ timeWindow: tw }, S.settings);
  if (S.settings.pollIntervalMinutes !== 'auto') {
    return `Checks every ${every} min (set in Radars → Settings).${tw === 'r600' ? '' : ' For the fastest alerts, choose 10m with "Auto".'}`;
  }
  if (tw === 'r600') return 'Best results: checks every 2 minutes, so new jobs reach you within minutes of being posted.';
  return `Checks every ${every} minutes to stay under LinkedIn's limits. For the fastest alerts, choose 10m (checks every 2 minutes).`;
}

function radarSummary(r) {
  const shared = r.enabled && S.radars.filter((x) => x.enabled).length > 1;
  const every = shared ? `about every ${effectiveIntervalForRadar(r, S.radars, S.settings)} min` : `every ${intervalForRadar(r, S.settings)} min`;
  const bits = [r.keywords || 'All jobs', r.location, TIME_WINDOWS[r.timeWindow]?.short || '10m', every];
  if (r.under10Applicants) bits.push('<10 applicants');
  if (r.easyApplyOnly) bits.push('Easy Apply');
  if (r.remoteOnly) bits.push('Remote');
  return bits.join(' · ');
}

function radarState(r, now) {
  if (!r.enabled) return { text: 'Switched off', err: false };
  if (r.lastStatus === 'error' && isBreak(r.lastError)) return { text: 'Short break after a LinkedIn limit · resumes automatically', err: false, title: r.lastError };
  if (r.lastStatus === 'error') return { text: `Last check failed: ${r.lastError || 'error'} · ${formatAgo(now - (r.lastCheckedAt || now))}`, err: true };
  if (!r.initialized) return { text: 'Waiting for first check…', err: false };
  if (r.lastCheckedAt) {
    const n = r.lastResultCount ?? 0;
    const fresh = r.lastFreshCount ?? n;
    const win = TIME_WINDOWS[r.timeWindow]?.short || '10m';
    const asked = r.lastQueryWindow && r.lastQueryWindow !== r.timeWindow
      ? ` (searched the newest ${TIME_WINDOWS[r.lastQueryWindow]?.short || '10m'}; full ${win} every 10 min)`
      : '';
    return { text: `Checked ${formatAgo(now - r.lastCheckedAt)}${asked} · ${n} job${n === 1 ? '' : 's'} from LinkedIn · ${fresh} posted in the last ${win}`, err: false };
  }
  return { text: 'Waiting for first check…', err: false };
}

function renderRadarsTab() {
  const now = Date.now();
  $('radar-count').textContent = `(${S.radars.length}/${MAX_RADARS})`;
  const addBtn = $('add-radar');
  addBtn.disabled = S.radars.length >= MAX_RADARS || !!ui.editing;
  addBtn.title = S.radars.length >= MAX_RADARS ? `Up to ${MAX_RADARS} radars, to keep LinkedIn from rate-limiting you` : '';

  // Editor: rebuilt only when what we're editing changes, so typing is never interrupted.
  if (ui.editing && ui.editing !== 'new' && !S.radars.some((r) => r.id === ui.editing)) ui.editing = null;
  if (ui.editorFor !== ui.editing) {
    ui.editorFor = ui.editing;
    const radar = ui.editing && ui.editing !== 'new' ? S.radars.find((r) => r.id === ui.editing) : null;
    const close = () => { ui.editing = null; renderRadarsTab(); };
    $('radar-editor').replaceChildren(ui.editing ? radarForm({
      radar,
      submitLabel: radar ? 'Save changes' : 'Start Radar',
      onDone: () => { toast(radar ? 'Radar updated.' : 'Radar started!'); close(); },
      onCancel: close
    }) : '');
  }

  $('radar-list').replaceChildren(...S.radars.map((r) => {
    const state = radarState(r, now);
    const filters = [];
    if (r.mustInclude?.length) filters.push(`Must include: ${r.mustInclude.join(', ')}`);
    if (r.excludeTitleWords?.length) filters.push(`Excluding: ${r.excludeTitleWords.join(', ')}`);
    return h('li', { class: `radar${r.enabled ? '' : ' off'}`, style: radarColor(r.id) },
      h('div', { class: 'radar-head' },
        h('span', { class: 'radar-name', text: r.name, title: r.name }),
        h('input', {
          type: 'checkbox', role: 'switch', checked: r.enabled, 'aria-label': `${r.name} on`,
          onchange: async (e) => {
            try { await send('toggleRadar', { id: r.id, enabled: e.target.checked }); }
            catch (err) { toast(err.message); }
          }
        })
      ),
      h('div', { class: 'radar-sum', text: radarSummary(r) }),
      filters.length ? h('div', { class: 'radar-sum', text: filters.join(' · ') }) : null,
      h('div', { class: `radar-state${state.err ? ' err' : ''}`, text: state.text, title: state.title }),
      h('div', { class: 'radar-actions' },
        h('button', { class: 'link', type: 'button', text: 'Edit', onclick: () => { ui.editing = r.id; renderRadarsTab(); } }),
        h('button', {
          class: 'link danger', type: 'button', text: 'Delete',
          onclick: async () => {
            if (!confirm(`Delete the radar "${r.name}" and the jobs it found?`)) return;
            try { await send('deleteRadar', { id: r.id }); toast('Radar deleted.'); } catch (err) { toast(err.message); }
          }
        })
      )
    );
  }));
  if (!S.radars.length && !ui.editing) {
    $('radar-list').replaceChildren(h('li', { class: 'empty', text: 'No radars yet. Add one to start watching for new jobs.' }));
  }

  $('interval').value = String(S.settings.pollIntervalMinutes);
  const onCount = S.radars.filter((r) => r.enabled).length;
  $('interval-hint').textContent = (S.settings.pollIntervalMinutes === 'auto'
    ? 'Auto: 10m radars check every 2 min (best results); 15m every 3 min; 30m and 1h every 5 min.'
    : 'Every radar uses this interval. Choose Auto to check 10m radars every 2 min and longer ones less often.')
    + (onCount > 1 ? ` With ${onCount} radars on, they take turns: one check every ${requestGapMinutes(S.radars, S.settings)} min in total, to stay under LinkedIn's limits.` : '');
  $('notif').checked = S.settings.notificationsEnabled;
  $('sound').checked = S.settings.soundEnabled;

  $('blocked').replaceChildren(...S.blockedCompanies.map((c) => h('li', {},
    h('span', { text: c }),
    h('button', {
      class: 'icon-x', type: 'button', 'aria-label': `Unblock ${c}`,
      onclick: async () => { try { await send('unblockCompany', { company: c }); } catch (e) { toast(e.message); } }
    })
  )));
}

// ---------- Copy Vault ----------
let vaultSaveTimer = null;
function collectVault() {
  return [...$('vault').querySelectorAll('.snip')].map((li) => ({
    id: li.dataset.id,
    label: li.querySelector('.snip-label').value,
    value: li.querySelector('textarea').value
  }));
}
function saveVaultSoon() {
  clearTimeout(vaultSaveTimer);
  vaultSaveTimer = setTimeout(async () => {
    vaultSaveTimer = null;
    try { await send('saveVault', { items: collectVault() }); } catch (e) { toast(e.message); }
  }, 400);
}

function renderVault({ force = false } = {}) {
  const list = $('vault');
  if (!force && (vaultSaveTimer || list.contains(document.activeElement))) return; // don't disturb typing
  list.replaceChildren(...S.copyVault.map((item) => {
    const area = h('textarea', { rows: item.value.length > 60 ? 3 : 1, value: item.value, placeholder: 'Type your answer once…', 'aria-label': item.label || 'Snippet', oninput: saveVaultSoon });
    const copyBtn = h('button', { class: 'btn ghost small copy-btn', type: 'button', text: 'Copy' });
    copyBtn.addEventListener('click', async () => {
      if (!area.value) { toast('Nothing to copy yet. Type your answer first.'); area.focus(); return; }
      const ok = await copyToClipboard(area.value);
      if (!ok) { toast("Couldn't copy. Select the text and press Ctrl+C."); return; }
      copyBtn.textContent = 'Copied';
      copyBtn.classList.add('done');
      setTimeout(() => { copyBtn.textContent = 'Copy'; copyBtn.classList.remove('done'); }, 1500);
    });
    return h('li', { class: 'snip', 'data-id': item.id },
      h('div', { class: 'snip-head' },
        h('input', { class: 'snip-label', type: 'text', value: item.label, 'aria-label': 'Snippet name', maxlength: 80, oninput: saveVaultSoon }),
        h('button', {
          class: 'snip-del icon-x', type: 'button', 'aria-label': `Delete ${item.label}`,
          onclick: async () => {
            if (item.value && !confirm(`Delete "${item.label}"?`)) return;
            const items = collectVault().filter((x) => x.id !== item.id);
            try { await send('saveVault', { items }); } catch (e) { toast(e.message); }
          }
        })
      ),
      h('div', { class: 'snip-body' }, area, copyBtn)
    );
  }));
}

// ---------- Tabs ----------
function showTab(tab) {
  ui.tab = tab;
  document.querySelectorAll('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  for (const t of ['feed', 'radars', 'vault']) $(`tab-${t}`).hidden = t !== tab;
}

// ---------- Render + sync ----------
function renderAll() {
  renderStatus();
  renderFeedTab();
  renderRadarsTab();
  renderVault();
}

async function load() {
  S = withDefaults(await chrome.storage.local.get(null));
}

function clearUnreadIfVisible() {
  if (document.visibilityState === 'visible' && S.unreadCount > 0) send('markAllRead').catch(() => {});
}

let syncTimer;
chrome.storage.onChanged.addListener((_changes, area) => {
  if (area !== 'local') return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    await load();
    renderAll();
    clearUnreadIfVisible();
  }, 60);
});

document.addEventListener('visibilitychange', clearUnreadIfVisible);

// ---------- Static event wiring ----------
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

$('master').addEventListener('change', async (e) => {
  try {
    await send('setSettings', { patch: { masterEnabled: e.target.checked } });
    toast(e.target.checked ? 'Radars resumed.' : 'All radars paused.');
  } catch (err) { toast(err.message); }
});

$('show-applied').addEventListener('change', (e) => { ui.showApplied = e.target.checked; renderFeedTab(); });

$('check-now').addEventListener('click', async () => {
  ui.checking = true;
  renderStatus();
  renderFeedTab();
  try {
    const r = await send('checkNow');
    if (r.skipped === 'too-soon') toast(`Just checked. Try again in ${Math.ceil(r.waitMs / 1000)}s (this protects you from LinkedIn rate limits).`);
    else if (r.skipped === 'backoff') toast('Taking a short break after a LinkedIn limit. Checks resume automatically.');
    else if (r.skipped === 'busy') toast('A check is already running.');
    else if (r.limited) toast('LinkedIn asked for a short break. Checks resume automatically.');
    else if (r.checked) toast(r.newJobs ? `${r.newJobs} new job${r.newJobs === 1 ? '' : 's'} found!` : 'Checked. Nothing new yet.');
  } catch (e) { toast(e.message); }
  finally {
    ui.checking = false;
    renderStatus();
    renderFeedTab();
  }
});

$('add-radar').addEventListener('click', () => { ui.editing = 'new'; renderRadarsTab(); });

$('interval').addEventListener('change', async (e) => {
  const value = e.target.value === 'auto' ? 'auto' : Number(e.target.value);
  try {
    await send('setSettings', { patch: { pollIntervalMinutes: value } });
    toast(value === 'auto' ? 'Auto: 10m radars check every 2 min, longer windows every 3–5 min.' : `Every radar now checks every ${value} minute${value === 1 ? '' : 's'}.`);
  }
  catch (err) { toast(err.message); }
});
$('notif').addEventListener('change', (e) => send('setSettings', { patch: { notificationsEnabled: e.target.checked } }).catch((err) => toast(err.message)));
$('sound').addEventListener('change', (e) => send('setSettings', { patch: { soundEnabled: e.target.checked } }).catch((err) => toast(err.message)));
$('test-sound').addEventListener('click', () => send('testChime').catch((err) => toast(err.message)));

$('block-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('block-input');
  const name = input.value.trim();
  if (!name) return;
  try { await send('blockCompany', { company: name }); input.value = ''; toast(`Blocked ${name}.`); }
  catch (err) { toast(err.message); }
});

$('add-snippet').addEventListener('click', async () => {
  const items = [...collectVault(), { id: newId('cv'), label: 'New snippet', value: '' }];
  try {
    await send('saveVault', { items });
    S.copyVault = items;
    renderVault({ force: true });
    const last = $('vault').lastElementChild?.querySelector('.snip-label');
    if (last) { last.focus(); last.select(); }
  } catch (e) { toast(e.message); }
});

// Live countdowns ("next check in 1m 45s", Check now cooldown) every second; "Seen 2m ago" below.
setInterval(renderStatus, 1000);
// Skipped while the pointer is over a list, so a rebuild can never land between mousedown and click.
setInterval(() => {
  if (!$('feed').matches(':hover')) renderFeedTab();
  if (!$('radar-list').matches(':hover')) renderRadarsTab();
}, 20000);

// ---------- Boot ----------
(async function boot() {
  await load();
  showTab('feed');
  renderAll();
  clearUnreadIfVisible();
})();
