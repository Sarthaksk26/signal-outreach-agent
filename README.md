# Signal Outreach Agent

[![CI](https://github.com/Sarthaksk26/signal-outreach-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/Sarthaksk26/signal-outreach-agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A **local-first, human-in-the-loop job discovery and recruiter outreach CRM** with a **24/7 serverless mobile sidecar**. It combines a React/Vite dashboard, Express/TypeScript API, Python `python-jobspy` scraper, multi-provider LLM failover, deterministic SDET-quality guardrails, and Gmail SMTP sending — all persisted in a single **Google Sheet**.

A separate **Telegram + Google Apps Script** bot shares the same sheet, so you can draft leads from a pasted LinkedIn hiring post, review queues, and let a 15-minute cloud trigger send approved emails while your laptop is off.

## Architecture

```text
LOCAL LAPTOP (interactive, on-demand)                           24/7 SERVERLESS (no server)
+-------------------------------------------+                   +-------------------------------------+
| React/Vite Dashboard  --/api--> Express   |                   | Telegram <--webhook--> Apps Script  |
| :5173                          API :4000  |                   | doPost(e): ALLOWED_CHAT_ID lock     |
|   |                             |         |                   |   |-> Gemini -> Groq failover      |
|   | review, inline edits,       |         |                   |   |-> deterministic JS quality gate|
|   | batch controls              |         |                   |   |-> append Leads + inline buttons |
|   v                             v         |                   |   |-> /next, /status, approve/send/skip
| approval queue            JobSpy scraper  |                   |   |                                 |
|                           LLM failover:   |                   |   +-> 15-min trigger: send at most  |
|                           Gemini -> Gemma |                   |       one APPROVED email in window  |
|                           -> Groq -> Ollama|                  |       MailApp + Drive resume attach |
|                           Quality Gate    |                   |       SENT / DRY_RUN_SENT + log     |
|                           Gmail SMTP      |                   +------------------+------------------+
+---------------------------+---------------+                                      |
                            |  Google Sheets API (service account)                 | SpreadsheetApp
                            v                                                      v
+------------------------------------------------------------------------------------------------------+
| GOOGLE SHEETS CRM (single source of truth): Leads!A2:U (21 cols) | Outreach_Log!A2:G | Config!A2:B    |
+------------------------------------------------------------------------------------------------------+
```

Full ASCII diagram, sync protocol, and engineering trade-offs: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Features

- **Local dashboard (`frontend/`):** React 19 + Vite 6. Review queue with inline recruiter/draft editing, live subject / 130-word / 280-char counters, **Copy Note & Open LinkedIn**, approve/skip actions, spaced batch sending, follow-up view, and live mailer status polling.
- **Express API (`backend/`):** Express 5 + TypeScript ESM. Services for scraping, hiring-post parsing, LLM routing, quality gating, contact enrichment, Sheets persistence, SMTP batch sending, and follow-ups.
- **Multi-market discovery (`scraper/`):** `python-jobspy` scraper for India/global markets plus a rate-limited LinkedIn path with jitter. Contract: stdout is only a JSON array; diagnostics go to stderr as warnings.
- **3-provider / 4-tier LLM failover (`llmRouter.ts`):** native Node `fetch` across Gemini primary (`gemini-3.5-flash-lite`) -> Gemini fallback (`gemma-4-31b-it`) -> Groq (`openai/gpt-oss-20b`) -> local Ollama (`qwen3:8b`), skipping tiers without keys, stripping reasoning blocks/code fences, and validating JSON with Zod.
- **Micro-storytelling outreach (`outreachService.ts` + `mobile-bot/Code.gs`):** every draft follows a 3-beat arc — grounded personalization hook from real role/company/location/JD facts, one authentic builder micro-story (release QA + Playwright/TypeScript, or AI QA tooling only when the JD mentions it), and a close that weaves in the dynamic LWD countdown plus a low-friction question. Beat 1 never invents product stories or tech stacks when JD notes are sparse. LinkedIn notes target 200–265 chars with a 280-char hard cap.
- **Deterministic SDET quality gate (`qualityGate.ts`):** mirrored in the mobile bot. Enforces 3 blank-line-separated body paragraphs, a 75–120 word email target with a hard 130-word cap, 280-char LinkedIn notes, 85-char subjects, and at least one real proof point (`Playwright`, `Instagram`, `vivahvedh`, `TypeScript`, `Docker`, `ISTQB`). Blocks clichés, placeholders, unowned/hallucinated skills (including Java and Selenium), and over-length drafts. Failed drafts retry once with issues fed back; unresolved ones go to manual review.
- **Google Sheets CRM (`sheetsService.ts`):** single-batch reads, normalized dedupe, formula-safe `RAW` writes, and exponential backoff on 429/5xx. No SQLite or other database.
- **Gmail SMTP guardrails (`mailerService.ts`):** plain-text email with resume attachment; `dry_run` on by default; live sends enforce `daily_email_cap` against IST-day `EMAIL_SENT`/`FOLLOWUP_SENT` log rows and lock rows as `SENDING` before SMTP. Follow-ups trigger after 4 days, max 2, only for `SENT`, unreplied leads.
- **24/7 mobile bot (`mobile-bot/Code.gs`):** standalone Google Apps Script bot. Paste a LinkedIn hiring post -> structured lead + email + LinkedIn note drafted with Gemini and Groq failover -> same deterministic JS quality gate -> deduped and appended to `Leads`. Commands: `/next`, `/status`; inline buttons: **Approve**, **Send Now**, **Skip**. A 15-minute cloud trigger sends at most one `APPROVED` email per tick during 9:00 AM–6:30 PM IST, with a script lock, daily cap, dry-run redirect, Drive resume attachment, and one-line Telegram confirmation.
- **Privacy, CI, and UI smoke test:** sanitized `profile.example.json` fallback keeps CI secret-free; GitHub Actions runs backend typecheck/tests/build, frontend build, and Python syntax check; a mocked Playwright test verifies the dashboard header, dry-run badge, live 130-word email / 280-char LinkedIn note counters, and approval `PATCH`.

## Tech Stack

| Layer | Tools |
| --- | --- |
| Frontend | React 19, Vite 6, TypeScript, Playwright smoke test |
| Backend | Node 24, Express 5, TypeScript ESM, Zod, Nodemailer, Google Sheets API |
| Scraper | Python 3.12+, `python-jobspy` |
| LLMs | Google AI Studio (Gemini), Groq, local Ollama |
| Database | Google Sheets (`Leads`, `Outreach_Log`, `Config`) |
| Mobile bot | Google Apps Script (V8), Telegram Bot API, Gmail `MailApp`, Google Drive |

## Quick Start

### Prerequisites

- Node.js 24+ and npm
- Python 3.12+ (3.14 works locally; CI uses 3.12)
- A Google Sheet with the tabs below and a Google Cloud service account that has edit access to it
- Gmail account with an App Password for SMTP
- Optional: Gemini, Groq, and Ollama credentials/runtime for LLM drafting

### 1. Install dependencies

PowerShell from the repo root:

```powershell
npm --prefix backend install
npm --prefix frontend install
python -m venv scraper/.venv
scraper\.venv\Scripts\python.exe -m pip install -r scraper\requirements.txt
```

macOS/Linux excludes the Windows path; use `scraper/.venv/bin/python -m pip install -r scraper/requirements.txt` instead.

### 2. Configure `.env` at the repo root

Copy `.env.example` to `.env` and fill in real values. The backend loads this root file regardless of cwd, and resolves `GOOGLE_SERVICE_ACCOUNT_PATH` and `RESUME_SDET_PATH` relative to the repo root.

Required groups:

- `PORT` (default `4000`; Vite proxies `/api` to `http://localhost:4000`)
- `SPREADSHEET_ID`
- `GOOGLE_SERVICE_ACCOUNT_PATH` — put the private service-account JSON under `secrets/` (whole folder is git-ignored)
- `GEMINI_API_KEY`, optional `GEMINI_MODEL`/`GEMINI_FALLBACK_MODEL`
- `GROQ_API_KEY`, optional `GROQ_MODEL`
- optional `LOCAL_LLM_BASE_URL` / `LOCAL_LLM_MODEL` for Ollama
- optional `SERPER_API_KEY` / `HUNTER_API_KEY` — not required for contact enrichment. Leave both blank/unset to run with the zero-key DuckDuckGo HTML fallback and website scraping; set them only if you want Serper search or the Hunter.io email fallback
- `GMAIL_USER`, `GMAIL_APP_PASSWORD`, `TEST_RECIPIENT_EMAIL`
- `RESUME_SDET_PATH` — path to the resume PDF attached to emails (PDFs under `assets/` are git-ignored)

Never commit `.env`; only `.env.example` is tracked.

Contact enrichment is free and zero-key by default: no `SERPER_API_KEY` or `HUNTER_API_KEY` is needed. Use the dashboard `Find Contact` button, `POST /api/leads/:rowIndex/enrich`, or let `processNewLeads` enrich high-fit leads automatically. Existing sheet tabs/columns are unchanged; found backup profiles are appended to `notes` under `Suggested Contacts:`. See [Contact Enrichment & Free Hunter.io Setup](#contact-enrichment--free-hunterio-setup) for the full pipeline.

### 3. Add the candidate profile

- `backend/src/config/profile.json` is **private and git-ignored**. Copy `backend/src/config/profile.example.json` there and fill in your real details/skills.
- If `profile.json` is absent (for example in CI), `profileLoader.ts` falls back to the sanitized `profile.example.json`. Tracked examples contain no personal contact details or compensation expectations, and the loader strips unknown keys. Do not put private fields in tracked files.
- The bot's prompt facts live in `mobile-bot/Code.gs`; keep skills and truthful framing in sync with your profile.

### 4. Prepare the Google Sheet

Create a Google Sheet and share it with the service account email from your Google Cloud project. It needs these tabs and header rows:

| Tab | Range | Columns (in order) |
| --- | --- | --- |
| `Leads` | `A2:U` (21) | `lead_id`, `source`, `market_track`, `company`, `role`, `location`, `job_url`, `recruiter_name`, `recruiter_email`, `linkedin_url`, `fit_score`, `resume_track`, `email_subject`, `email_body`, `linkedin_note`, `eval_status`, `status`, `sent_at`, `followup_count`, `replied`, `notes` |
| `Outreach_Log` | `A2:G` (7) | `timestamp`, `lead_id`, `channel`, `recipient`, `action`, `provider_used`, `error_message` |
| `Config` | `A2:B` | `key`, `value` pairs: `dry_run`, `daily_email_cap` (default 20), `min_delay_sec` (45), `max_delay_sec` (120), `lwd_date` (e.g. `2027-01-25`) |
| `Daily_Metrics` | `A2:G` (7) | `date`, `scraped`, `emails_sent`, `linkedin_sent`, `followups_sent`, `replies`, `interviews` |

`Daily_Metrics` is synced automatically (non-blocking, best-effort) after scrape, sniper ingest, email/follow-up sends, and lead updates that affect replies, interviews, or LinkedIn sends, and can be refreshed on demand via `POST /api/metrics/sync`. Both the backend and the Apps Script bot update today's IST (`Asia/Kolkata`, `YYYY-MM-DD`) row in place or append a new day, and auto-create the tab if it is missing. `replies` and `interviews` are snapshots of total `Leads` rows marked replied / set to `INTERVIEW`.

### 5. Run locally

```powershell
# Terminal 1 — backend API on http://localhost:4000
npm --prefix backend run dev

# Terminal 2 — dashboard on http://localhost:5173
npm --prefix frontend run dev
```

### 6. Optional: turn on the 24/7 Telegram bot

Follow [`mobile-bot/SETUP.md`](mobile-bot/SETUP.md). It walks through pasting `Code.gs` into the Sheet's Apps Script project, setting Script Properties (no secrets in code), uploading the resume to Drive, deploying the Web App, registering the webhook with `setWebhook`, running `checkSetup()`, and creating the 15-minute `processOneApprovedEmail` trigger.

## Contact Enrichment & Free Hunter.io Setup

`enrichmentService.ts` fills only missing `recruiter_name`, `recruiter_email`, or `linkedin_url` values, in three cost-ordered steps:

1. **Free JD + company website extraction (zero keys):** parses emails and LinkedIn URLs already present in the JD/notes, discovers the official company site, scrapes `/careers` and `/contact`, filters junk/portal addresses, and verifies candidate domains with DNS MX checks.
2. **Free LinkedIn X-Ray (zero keys by default):** searches DuckDuckGo HTML for the recruiter profile, fills the top clean result, and appends alternate profiles to `notes` under `Suggested Contacts:`. Optional `SERPER_API_KEY` upgrades the search provider; if nothing is found, the dashboard exposes a 1-click **Find on LinkedIn ↗** fallback.
3. **Optional free Hunter.io fallback:** set `HUNTER_API_KEY` in `.env` (free tier: 50 credits/month). Hunter is called **only** when steps 1–2 found no valid email and an official company domain is known — never for job portals (`naukri.com`, `indeed.com`, `linkedin.com`, `glassdoor.com`) or free webmail (`gmail.com`, etc.). It first tries **Email Finder** when a real recruiter name + domain are known (accepts only confident >= 70, non-junk results that pass MX), then falls back to **Domain Search** prioritizing HR/recruiting contacts by confidence (with clean `careers@`/`jobs@`/`hr@`/`talent@` fallback) and backfills a missing recruiter name or LinkedIn URL. Results are cached in memory per domain / name+domain so repeated clicks never double-call Hunter in one session. A 401, 429/402 quota limit, or timeout degrades gracefully with a non-fatal status note (e.g. `Hunter quota reached — using free fallback only`) and never leaks the API key; `/api/health` exposes only a boolean `hunterConfigured` flag.

Leave `HUNTER_API_KEY` blank to keep enrichment fully zero-key.

## Commands & Verification

From the repo root:

```powershell
npm --prefix backend run typecheck
npm --prefix backend run test
npm --prefix backend run build
npm --prefix frontend run build
npm --prefix frontend run test:e2e
```

- Backend tests are hermetic (60 tests across `phase1`/`phase2`/`phase3`/`enrichment`); they inject fake Sheets clients, transporters, LLM/fetch, and MX resolvers, and need no `.env`, network, Google credentials, or Ollama.
- Playwright starts Vite and mocks `**/api/**` (`/api/health`, `/api/leads`, `/api/followups/due`, `/api/mailer/status`, `/api/scrape`, `/api/leads/process`, `/api/metrics/sync`, `POST /api/leads/:rowIndex/enrich`, `PATCH /api/leads/:rowIndex`, send-one, follow-ups, and batch endpoints), then runs 13 tests checking the LWD countdown, `DRY RUN: ON` badge, live 130-word email body / `X / 280 chars` LinkedIn note counters, button visibility/disabled matrix across tabs, header/batch busy/cap states, the URL-only sniper guard toast, `Find Contact` enrichment updates and LinkedIn fallback link, and `PATCH /api/leads/:rowIndex` actions. One-time browser install from `frontend/`: `npx playwright install chromium`.
- Single backend test: from `backend/`, run `npx vitest run src/__tests__/phase2.test.ts` (add `-t "name"` for one case).
- Python scraper syntax check: `python -m py_compile scraper/fetch_jobs.py`.
- `mobile-bot/Code.gs` is standalone Apps Script; deploy it directly in the Sheet, not through Node.

## Safety & Security

- **Secrets stay local:** `.gitignore` excludes `.env`/`.env.*` (except `.env.example`), `secrets/`, service-account JSONs, PDFs under `assets/` (except `.gitkeep`), `backend/src/config/profile.json`, virtualenvs, build output, and test artifacts. Never stage or log private files.
- **Dry-run default:** `Config.dry_run` missing/blank means dry-run. Only exact `TRUE` is dry-run; any other value (e.g. `FALSE`) sends live. Dry-run redirects to `TEST_RECIPIENT_EMAIL`, prefixes subjects with `[DRY RUN -> <original>]`, logs separately, and never updates live counters/`sent_at`.
- **Human approval:** nothing is emailed automatically without explicit approval (`Approve for Batch`/`Send Now` or Telegram buttons). Local senders lock rows as `SENDING` before handoff and enforce the IST-day `daily_email_cap`; dry-run uses a fixed 2-second batch delay.
- **Truthful drafting:** the prompt and quality gates separate 2+ years of manual/release QA from hands-on Playwright/TypeScript automation work and block unowned skills, clichés, hallucinated stories/tech stacks, and over-length drafts (130-word email cap, 280-char LinkedIn note cap). Do not weaken the gate to improve pass rate.
- **Telegram allowlist:** every `doPost(e)` checks `ALLOWED_CHAT_ID` and silently returns HTTP 200 for anything else. Script Properties hold all bot credentials; error messages redact token/key values.
- **No live testing against real credentials:** use unit tests, Playwright mocks, or dry-run when validating changes. Do not run scrape/batch/follow-up flows against real accounts just to test.

## CI

`.github/workflows/ci.yml` runs on pushes to `main` and pull requests:

1. `backend-ci` — Node 24: `npm ci`, `npm run typecheck`, `npm run test`, `npm run build` (no `.env`/secrets; profile falls back to example).
2. `frontend-ci` — Node 24: `npm ci`, `npm run build`.
3. `scraper-syntax` — Python 3.12: `python -m py_compile scraper/fetch_jobs.py`.

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — full dual-surface ASCII diagram, sync contract, and trade-offs (Google Sheets + service account vs SQLite/OAuth, deterministic quality gate on LLM output, HITL LinkedIn vs ban risk, single-sender lock preventing laptop/cloud collisions).
- [`mobile-bot/SETUP.md`](mobile-bot/SETUP.md) — step-by-step Telegram + Apps Script deployment.
- [`AGENTS.md`](AGENTS.md) — repository layout, commands, schema, quality gate, and secret-handling rules for contributors/agents.

## License

[MIT](LICENSE)
