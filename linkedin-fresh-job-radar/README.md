# Just Posted: developer notes

A Chrome/Edge/Brave extension (Manifest V3) that watches LinkedIn's public, logged-out job listings and shows new jobs **newest first**, minutes after they're posted. No AI, no servers, no cookies, no LinkedIn login.

## Install (unpacked)

1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and pick this `linkedin-fresh-job-radar` folder.
4. Click the radar icon in the toolbar (pin it first) to open the side panel.
5. Enter a location (and optionally a job title; leave it empty to watch all new jobs there), then click **Start Radar**.

## How it works

| Piece | File |
| --- | --- |
| Scheduler, cookie-less fetch, backoff, notifications, badge | `background.js` |
| Feed, radars, settings, blocklist, Copy Vault | `sidepanel.html/.css/.js` |
| Chime player (synthesised with Web Audio, no audio file) | `offscreen.html/.js` |
| Guest URL builder (verified params only) | `utils/urlBuilder.js` |
| Job card parser (regex, runs in the service worker) | `utils/parser.js` |
| Deterministic filters | `utils/filterEngine.js` |
| Dedupe, chronological sort, notification planning | `utils/feed.js` |
| Storage defaults + 7-day / 1,000-job pruning | `utils/storage.js` |

- Each check makes **one** request to LinkedIn's full public search page, `https://www.linkedin.com/jobs/search/?…` (about 60 job cards), with `credentials: 'omit'` and `cache: 'no-store'`. There's no pagination. Only if that page is unreadable or fails (but isn't rate-limited) does it fall back to the 10-card guest endpoint `…/jobs-guest/jobs/api/seeMoreJobPostings/search` for that check.
- **Fast lane + sweep, still one request per check:** LinkedIn returns about 60 cards in relevance order, so a big window, for example 30 minutes with 200 matches, can push the newest jobs off the page. For radars with a window over 10 minutes, most checks ask LinkedIn for only the newest 10 minutes, and because the radar runs continuously, the feed still builds up the whole window. The full window is requested on the first check and at least every 10 minutes, to catch jobs LinkedIn adds late. The radar card shows which window the last check searched.
- **No repeated links:** LinkedIn returns a *stored* answer when the exact same logged-out search link is requested again. Measured 26 Nov 2026: the same link 40 s later returned the identical 52 jobs, up to 27 min old; changing `r600` to `r623` returned 31 jobs, all 1–10 min old, 28 of them new. So each check nudges the time window by 1–119 s, derived from the clock, so no link repeats for about 40 minutes. Much of what looked like a "loose" time filter was this stored answer.
- LinkedIn's time filter is loose, and its logged-out results can run 15–45 minutes behind real time; this was observed on 25 Nov 2026 after heavy testing from one connection. Every job new to the radar goes into the feed with its "Posted ~Xm ago" label, but **only jobs posted within the chosen window plus 2 minutes trigger a notification**, because LinkedIn's labels are rounded down. When LinkedIn returns nothing that recent, the feed says so.
- **Check interval, "Auto" by default:** each radar follows its window. **10m is checked every 2 minutes (best results)**, 15m every 3, and 30m or 1h every 5, to stay under LinkedIn's rate limits. A fixed 1/2/3/5/10 minutes can be chosen in Settings instead. **All radars share one request budget** (`requestGapMinutes`): each scheduled check fetches ONE radar, the one furthest past its own interval (`pickDueRadar`), and never sooner than the fastest radar's interval after the previous request. So 3 radars on Auto take turns at one request every 2 minutes in total (each radar about every 6 minutes), instead of each running its own timer. One `chrome.alarms` alarm is set for whichever comes later, the next radar due or the end of the shared gap, plus a random delay of 25% of the gap (max 30 s); maximum 3 radars. Measured before this change (27 and 29 Nov 2026): 3 radars on their own timers sent ~7.5 requests per 10 minutes and were paused by LinkedIn for 18–20 of 32 minutes, in both the US and the UAE. "Check now" checks all radars (3–5 s apart), at most once a minute, and the button shows its countdown.
- On `429`, `999`, an anti-bot challenge page, an auth-wall redirect or a network error, it stops and backs off 5 → 7 → 10 minutes (capped at 10 so the next 10m check still covers the whole pause). Checks resume after the pause, but the ladder only resets after 3 successful checks in a row, so 429 → success → 429 escalates to 7 minutes instead of looping at 5.
- A radar's first poll fills the feed silently. After that, only unseen jobs that pass your filters trigger an alert. More than 3 at once become one summary notification.
- Filters are re-applied whenever the feed renders, so blocking a company or adding an exclusion hides existing cards immediately.

## Design decisions

- **Parsing** uses a lightweight regex parser in the service worker. It was checked against a live guest response from November 2026, where all 10 cards parsed with every field filled. The offscreen document is used only for sound.
- **Chime** is synthesised in the offscreen document, so there is no `chime.mp3`.
- **Added files:** `utils/parser.js` and `utils/feed.js` hold pure, testable logic.
- **Source:** reads LinkedIn's full public search page, not only the 10-card guest endpoint. In a live side-by-side test (Data Analyst, US, 10 minutes, 25 Nov 2026), the 10-card endpoint caught only 18% of the jobs the real page showed. The page returns 60 per request, so it needs one extra host permission, `https://www.linkedin.com/jobs/search/*`. It is still logged out, still sends no cookies, and still makes one request per check.
- **Empty searches:** a `400` with an empty body is treated as "0 results", not an error.
- **"Posted ~Xm ago"** is estimated from LinkedIn's "N minutes ago" text at the moment the job was found, so it stays accurate as time passes.

## Known limits

- LinkedIn rate-limits quickly. During development, a second request sent 2 seconds after the first got a `429`. Measured on 25 Nov 2026: one radar at 1 minute ran 5 checks in a row with no rate limit, but extra traffic from the same connection at the same time (a second radar, tests) triggered it. With the shared budget, the number of radars no longer adds traffic, but a fixed 1-minute interval still means one request a minute. If you start seeing the amber rate-limit status often, use Auto or 2+ minutes, especially on a shared or office IP. "Check now" with 3 radars still sends 3 requests in a few seconds.
- Each check reads one page of about 60 cards, in LinkedIn's relevance order; `sortBy=DD` is ignored logged out. In a very busy search, for example a whole country with no job title, more than 60 jobs can match and some fresh ones fall beyond the page. Narrower searches, or splitting by city, avoid this.
- The Chrome Web Store may reject a listing that uses "LinkedIn" in the extension name (trademark policy). That is why this extension is called Just Posted.

## Tests

```powershell
node --test tests/
```

`tests/utils.test.js` covers the pure modules. `tests/background.test.js` runs the real `background.js` against mocked `chrome.*` APIs and a fake LinkedIn: silent first poll, cookie-less fetch, dedupe, filters, notifications, summary bursts, the backoff ladder, pause/resume, the 3-radar cap and the vault.

**End-to-end test** (real extension in your installed Google Chrome, against live LinkedIn, 2 requests):

```powershell
cd ..\e2e; npm install; npm test
```

It plants a fake LinkedIn login cookie, creates a radar from the onboarding form, changes its location, and checks that the feed only shows jobs from the new location, that no `Cookie` header is sent, and that no errors are logged. Screenshots go to `e2e/screenshots/`.

For a Chrome Web Store zip, leave out `tests/`, `package.json` and this README.
