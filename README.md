# Just Posted

**Get alerts for new LinkedIn jobs within minutes of posting, newest first.**

LinkedIn's new AI job search dropped "Most recent" sorting, and its shortest time filter is now "past 24 hours". Just Posted is a free Chrome extension that keeps watching LinkedIn's public job listings for your search. It shows new jobs at the top of a side panel and sends a desktop notification the moment one appears, so you can apply early.

<p>
  <img src="docs/setup-demo.png" width="300" alt="Creating a radar">
  &nbsp;
  <img src="docs/feed-demo.png" width="300" alt="The feed, newest jobs first (demo data)">
</p>

- Desktop alert plus chime for new jobs
- Newest-first feed with "Posted ~3m ago" labels
- Filters: words a title must include or must not include, block a company, under 10 applicants, Easy Apply, remote
- Copy Vault: save your answers (phone, notice period, salary…) once and copy them in one click
- No login, no LinkedIn cookies, no servers, no tracking. Everything stays in your browser.

> **Best results:** a **specific job title** + a **city or country** + the **10m** setting (checks every 2 minutes).

---

## Install (about 2 minutes)

Chrome doesn't let any program install an unpacked extension on its own; that's a security rule. So whichever way you install, **you'll do 3 clicks yourself**. The AI-agent option just does the downloading and tells you exactly where to click.

### Option A: let your AI coding agent do the setup

Open your AI coding agent (Antigravity, Codex, Claude Code, Cursor or similar), paste this, and follow what it tells you:

```text
Please set up the "Just Posted" Chrome extension for me.

1. Download https://github.com/thebuildbrain7/just-posted into a permanent folder
   (for example Documents/JustPosted) with "git clone", or by downloading and unzipping the ZIP.
   Do NOT use a temporary folder: Chrome loads the extension from this folder every time it starts.
2. Read extension/manifest.json and tell me in plain words which permissions it asks for.
3. Open chrome://extensions in Google Chrome (edge://extensions for Microsoft Edge).
4. Tell me exactly where to click: turn on "Developer mode" (top right), click "Load unpacked",
   and choose the folder .../JustPosted/extension. Give me the full path to paste.
5. Remind me to pin it (puzzle-piece icon in the toolbar) and click the radar icon to open it.

Do not change any of the extension's files.
```

### Option B: do it yourself

1. On this page, click the green **Code** button, then **Download ZIP**, and unzip it into a folder you'll keep, for example `Documents\JustPosted`.
2. Open `chrome://extensions` in Chrome (or `edge://extensions` in Edge).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the **`extension`** folder inside what you unzipped.
5. Click the puzzle-piece icon in the toolbar, **pin** Just Posted, and click it to open the side panel.

Chrome may show a "Developer mode extensions" notice now and then. That's normal for extensions installed this way.

### Updating

- **AI agent:** *"Update Just Posted in Documents/JustPosted to the latest version from GitHub (git pull, or re-download the ZIP into the same folder), then remind me to click reload on it in chrome://extensions."*
- **By hand:** download the ZIP again, replace the old folder's contents (keep the same folder), then click **reload** on Just Posted in `chrome://extensions`.

---

## How to use it

1. **Create a radar.** Enter a job title (optional; leave it empty for all jobs) and a location, pick a time window, and click **Start Radar**. The feed fills within seconds, without alerts.
2. **Leave Chrome open.** The radar keeps checking by itself. The side panel can be closed. New jobs go to the top of the feed and trigger a desktop notification.
3. **Apply fast.** Click the notification or the round **open** button on a job card. The job opens in your normal, signed-in LinkedIn tab. No Incognito needed.
4. **Keep the feed clean** with **Mark applied**, **Hide** and **Block company**.

| Time window | Checks LinkedIn every ("Auto") | |
|---|---|---|
| **10m** | **2 minutes** | best for applying early |
| 15m | 3 minutes | |
| 30m / 1h | 5 minutes | still searches the newest 10 minutes most of the time |

You can run up to 3 radars. They share one "check budget": with several on, they take turns (with Auto, one check every 2 minutes in total), so each radar is checked a little less often, but LinkedIn never sees more traffic than from a single radar.

---

## What it can't do (honest limits)

- **It's only as fresh as LinkedIn's public data.** Usually that's minutes old. Sometimes LinkedIn's logged-out results lag 15+ minutes behind, and the feed tells you when that happens.
- **LinkedIn limits how often one internet connection can look.** It allows a few checks, then asks for a break, so now and then you'll see "Short break · resuming in 5m" at the top. That's normal: the radar pauses and carries on by itself, and the 10m window covers the pause, so no jobs are missed. If LinkedIn limits it again soon after, the next pause is a little longer (7, then 10 minutes at most) until a few checks in a row succeed.
- **It reads about 60 jobs per check.** For very broad searches (all jobs in a big country), some new jobs can be missed. Use a job title or a city.
- **It can break if LinkedIn changes its pages.** The radar shows a "parser warning" when that happens. Update when a fix is posted.
- **Notifications blocked?** Allow Chrome in your Windows or macOS notification settings, and check Focus Assist / Do Not Disturb.

---

## Privacy and permissions

Everything runs inside your own browser. The extension reads only LinkedIn's **public, logged-out** job search pages, with cookies turned off, so your LinkedIn account isn't used or touched. It sends nothing anywhere else and has no analytics. Uninstalling it deletes all its data.

| Permission | Why |
|---|---|
| `www.linkedin.com/jobs/search/*`, `www.linkedin.com/jobs-guest/*` | read LinkedIn's public job listings |
| `alarms` | check on a schedule |
| `notifications` | new-job alerts |
| `storage` | your radars, feed and Copy Vault, kept on your computer |
| `sidePanel` | the side panel |
| `offscreen` | play the alert chime |

It does **not** ask for access to your tabs, your cookies, or other websites.

---

## Disclaimer

Just Posted is an independent, free, personal project. It is **not affiliated with, endorsed by or connected to LinkedIn**. It reads LinkedIn's public job listings at a low rate for personal job-search use. LinkedIn's terms restrict automated access, so use it responsibly and at your own risk. Applications always happen manually, by you, on LinkedIn.

## For developers

The extension source is in [`extension/`](extension/README.md), with technical notes and unit tests (`node --test tests/`). The browser tests (Playwright, using your installed Chrome) are in [`e2e/`](e2e/).

## License

[MIT](LICENSE)
