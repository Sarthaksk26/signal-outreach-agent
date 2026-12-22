# AGENTS.md

Signal Outreach Agent is a local-first, human-in-the-loop job discovery and recruiter outreach CRM with two clients over one Google Sheets database:

1. **Local stack:** React/Vite dashboard + Express/TypeScript API + Python `python-jobspy` scraper + Node LLM/SMTP workers.
2. **24/7 serverless mobile bot:** Telegram + bound Google Apps Script (`mobile-bot/Code.gs`) with a 15-minute cloud sender.

Google Sheets is the only persistence layer. See `README.md` for setup and `docs/ARCHITECTURE.md` for the diagram and trade-offs; `mobile-bot/SETUP.md` covers the Apps Script deployment.

## Layout
- `backend/` — Express 5 + TypeScript ESM. `src/server.ts` builds the app via `createApp(deps)`; routes are `/api/*`. Services live in `src/services/`; unit tests in `src/__tests__/phase{1,2,3}.test.ts`. Candidate config loader: `src/config/profileLoader.ts`.
- `frontend/` — React 19 + Vite 6. `src/api.ts` is the only HTTP client; `src/types.ts` duplicates backend API types (no shared package — update both when shapes change). Playwright config in `playwright.config.ts`; smoke test in `e2e/dashboard.spec.ts`.
- `scraper/` — `fetch_jobs.py` (`python-jobspy`), spawned as a child process by `backend/src/services/scraperService.ts`.
- `mobile-bot/` — `Code.gs` (standalone Apps Script; paste into the Sheet's Apps Script project) and `SETUP.md`.
- `docs/ARCHITECTURE.md` — dual local/cloud architecture diagram and engineering trade-offs.
- `.github/workflows/ci.yml` — backend typecheck/test/build, frontend build, Python syntax check.
- No workspaces or root `package.json`: script each subproject with `npm --prefix backend ...` / `npm --prefix frontend ...`.

## Commands (PowerShell, from repo root)
- Setup: `npm --prefix backend install`, `npm --prefix frontend install`, `python -m venv scraper/.venv`, `scraper\.venv\Scripts\python.exe -m pip install -r scraper\requirements.txt`.
- Optional one-time Playwright browser install (from `frontend/`): `npx playwright install chromium`.
- Dev: `npm --prefix backend run dev` (tsx watch, port 4000), `npm --prefix frontend run dev` (port 5173, proxies `/api` to `http://localhost:4000`).
- Verify: `npm --prefix backend run typecheck`, `npm --prefix backend run test`, `npm --prefix backend run build`, `npm --prefix frontend run build`, `npm --prefix frontend run test:e2e`.
- Single backend test (from `backend/`): `npx vitest run src/__tests__/phase2.test.ts`, add `-t "name"` for one case.
- CI (`.github/workflows/ci.yml`) has three jobs: `backend-ci` (Node 24: `npm ci`, typecheck, test, build, no `.env`/secrets), `frontend-ci` (Node 24: `npm ci`, build), `scraper-syntax` (Python 3.12: `python -m py_compile scraper/fetch_jobs.py`). There is no lint script.

## Environment & runtime quirks
- Root `.env` is loaded by `backend/src/env.ts` from the repo root regardless of cwd. `GOOGLE_SERVICE_ACCOUNT_PATH` and `RESUME_SDET_PATH` resolve relative to repo root. `SPREADSHEET_ID` and `GOOGLE_SERVICE_ACCOUNT_PATH` are required by `getEnv()`, so `npm run dev` fails without `.env`; unit tests inject fakes and never call `getEnv()`.
- Port defaults are aligned: `.env.example`, `env.ts`, and Vite's proxy all use `4000`. Keep `PORT=4000` unless you also update `frontend/vite.config.ts`.
- Backend is NodeNext ESM: relative imports need `.js` extensions (`./env.js`). The candidate profile is not statically imported; `loadCandidateProfile()` reads `backend/src/config/profile.json` if present, otherwise falls back to `backend/src/config/profile.example.json` (also works from compiled `dist/config` by locating `src/config`). Zod strips unknown keys from the private profile.
- Scraper venv path is hardcoded to `scraper/.venv` (`Scripts/python.exe` on Windows, `bin/python` elsewhere). Contract: `fetch_jobs.py --limit N --hours H` prints ONLY a JSON array to stdout; diagnostics go to stderr (surfaced as warnings), non-zero exit fails the API call (180s timeout), and the backend sets `PYTHONUTF8=1`.
- Apps Script (V8 runtime) has no npm imports/modules; all entry points in `Code.gs` are global: `doPost(e)`, `processOneApprovedEmail()`, `sendEmailForRow(rowIndex)`, `setWebhook(webAppUrl)`, `checkSetup()`. It uses `UrlFetchApp` (not Node `fetch`), `SpreadsheetApp`, `MailApp`, `DriveApp`, `LockService`, and `PropertiesService`.

## Secrets & privacy (strict)
- **Never modify, print, log, read aloud, or commit the contents** of `.env`, anything under `secrets/`, any PDF under `assets/` (for example the private resume), or `backend/src/config/profile.json`. Treat their existence as private local runtime state.
- `.gitignore` must keep ignoring: `.env`, `.env.*` (except `.env.example`), `secrets/`, `*service-account*.json`, `assets/*.pdf` (except `assets/.gitkeep`), `backend/src/config/profile.json`, `node_modules/`, `dist/`, `frontend/dist/`, `scraper/.venv/`, `__pycache__/`, `*.pyc`, `*.log`, `playwright-report/`, `test-results/`. Do not force-add ignored files.
- `backend/src/config/profile.example.json` is the tracked sanitized template: no compensation expectations, no personal phone/address, no personal email, only generic qualification facts/skills. Put real candidate details only in ignored `profile.json`.
- `.env.example` is tracked and contains placeholders only (example service-account path `./secrets/google-key.json`). Never put real keys in it. `GOOGLE_SERVICE_ACCOUNT_PATH` points to the private JSON key under `secrets/`.
- `mobile-bot/Code.gs` must never hardcode secrets. It reads Script Properties only: `TELEGRAM_BOT_TOKEN`, `ALLOWED_CHAT_ID`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `RESUME_DRIVE_FILE_ID`, `TEST_RECIPIENT_EMAIL` (optional: `WEBAPP_URL`, `GEMINI_MODEL`, `GROQ_MODEL`). Every `doPost(e)` verifies `String(chatId) === String(ALLOWED_CHAT_ID)` and silently returns HTTP 200 otherwise. Error helpers redact token/key values before logging or Telegram replies.
- Before committing, scan staged paths/contents and abort if any real secret, private-profile field, or ignored artifact is staged. Do not exercise live/semi-live flows with real credentials to test changes.

## Data model & workflow
- Google Sheets is the only persistence. Tabs and column order are pinned in `backend/src/services/sheetsService.ts` and mirrored in `mobile-bot/Code.gs`; there are no migrations.
  - `Leads!A2:U` (21 cols): `lead_id`, `source`, `market_track`, `company`, `role`, `location`, `job_url`, `recruiter_name`, `recruiter_email`, `linkedin_url`, `fit_score`, `resume_track`, `email_subject`, `email_body`, `linkedin_note`, `eval_status`, `status`, `sent_at`, `followup_count`, `replied`, `notes`.
  - `Outreach_Log!A2:G` (7 cols): `timestamp`, `lead_id`, `channel`, `recipient`, `action`, `provider_used`, `error_message`.
  - `Config!A2:B` (key/value): `dry_run`, `daily_email_cap` (default 20), `min_delay_sec` (45), `max_delay_sec` (120), `lwd_date`.
  - A `Daily_Metrics` tab (`A2:G`: `date`, `scraped`, `emails_sent`, `linkedin_sent`, `followups_sent`, `replies`, `interviews`) is auto-created when missing and upserted per IST `YYYY-MM-DD` day after scrape, sniper ingest, email/follow-up sends, and `LINKEDIN_SENT`/replied/`INTERVIEW` updates; `POST /api/metrics/sync` refreshes it on demand. `replies` and `interviews` are totals across all `Leads` rows.
- Adding/renaming a `LeadFields` field means updating `backend/src/types.ts`, `LEADS_COLUMNS`, `emptyLeadFields`, `LEADS_COLUMNS` in `mobile-bot/Code.gs`, the actual sheet header, and `frontend/src/types.ts`. Backend writes use `RAW`; Apps Script prefixes formula-trigger characters so text stays literal.
- `rowIndex` is the 1-based sheet row (data starts at row 2), not `lead_id`; API `:rowIndex` params and Telegram callback indices must be integers >= 2.
- Lead statuses: `NEW` -> `READY_FOR_REVIEW` | `NEEDS_MANUAL_EDIT` | `SKIPPED_LOW_FIT` | `INVALID_EMAIL` -> `APPROVED` -> `SENDING` -> `SENT` | `DRY_RUN_SENT` | `FAILED` (plus `SKIPPED` and `LINKEDIN_SENT`).
- Ledger/safety: `Config.dry_run` missing/blank defaults to true; only exact `TRUE` is dry-run (any other value, e.g. `FALSE`, sends live). Local dry-run redirects to `TEST_RECIPIENT_EMAIL` with `[DRY RUN -> ...]` subject prefix and fixed 2s batch delay. Live sends lock the row to `SENDING` before SMTP, enforce the daily cap against IST-day `EMAIL_SENT`/`FOLLOWUP_SENT` rows in `Outreach_Log`, and attach the resume PDF. Local dry-run logs `EMAIL_DRY_RUN`, while bot dry-run marks `DRY_RUN_SENT` and logs `EMAIL_DRY_RUN` without incrementing `sent_at`.
- Follow-ups (`followupService.ts`): only `status=SENT`, `replied != TRUE`, `recruiter_email` set, >= 4 days since `sent_at`, max 2. Dry-run follow-ups do not increment `followup_count` or `sent_at` (only live sends do).

## LLM drafting & quality gate
- Local `llmRouter.ts`: native Node `fetch` failover across Gemini primary (`GEMINI_MODEL`, default `gemini-3.5-flash-lite`) -> Gemini fallback (`GEMINI_FALLBACK_MODEL`) -> Groq (`openai/gpt-oss-20b`) -> local Ollama (`qwen3:8b`), skipping tiers lacking a key, stripping reasoning blocks and markdown code fences, validating JSON with Zod.
- Mobile bot: Gemini primary -> Groq failover via `UrlFetchApp.fetch`; same deterministic JS quality gate (`evaluateDraft_`) runs before accepting a tier's draft.
- `qualityGate.ts` is deterministic and mirrored in JS: banned clichés, unresolved placeholders, unowned skills, subject <= 85 chars, 3 body paragraphs with a 75–120 word target and 130-word hard max, LinkedIn note target 200–265 chars with a 280-char hard cap, and a required proof-point anchor; follow-ups must be 20-55 words. Prompts in `outreachService.ts`, `followupService.ts`, and `mobile-bot/Code.gs` use the 3-beat micro-storytelling arc and duplicate these rules and candidate facts (`allowed_skills`, `lwd_date`, truthful framing separating 2+ years manual/release QA from hands-on Playwright/TS work). Change prompts, gates, and `CANDIDATE_PROFILE` together.
- Failed local drafts retry once with issues fed back; still-failing leads become `NEEDS_MANUAL_EDIT`; `fit_score < 3` becomes `SKIPPED_LOW_FIT`. Don't weaken the gate to make output pass.

## Mobile bot behavior
- Telegram input: `/next` sends the next `READY_FOR_REVIEW` lead with inline buttons `Approve` (`approve:<rowIndex>`), `Send Now` (`send:<rowIndex>`), `Skip` (`skip:<rowIndex>`); `/status` reports today's sent count vs `daily_email_cap`, dry-run state, days left to LWD, and `READY_FOR_REVIEW`/`APPROVED` counts; raw hiring post drafts a lead, dedupes against `Leads` (email, normalized company+role, URL), appends a row, logs to `Outreach_Log`, and replies with draft + buttons.
- Callbacks update lead status (`APPROVED`, `SKIPPED`) or call `sendEmailForRow(rowIndex)`, answer the callback, and edit the message to confirm.
- `processOneApprovedEmail()` is a 15-minute trigger: `LockService.getScriptLock().tryLock(10000)`, only 9:00 AM-6:30 PM IST (constants at top of `Code.gs`), caps live sends using today's IST `EMAIL_SENT` rows in `Outreach_Log`, sends one `APPROVED` lead per tick via plain-text `MailApp.sendEmail()` with the Drive resume renamed to a fixed filename, flips `APPROVED` -> `SENDING` -> `SENT` (or `DRY_RUN_SENT`/`FAILED`), logs, and sends one Telegram confirmation (`Sent X/cap: Company - Role`). Bot dry-run redirects to `TEST_RECIPIENT_EMAIL` with `[DRY RUN -> ...]` prefix.

## Testing notes
- `npm --prefix backend run test` runs the 3 phase suites; they are hermetic unit tests using injected fakes (sheets client, transporter, LLM/fetch, MX resolver) — no `.env`, Google credentials, network, or Ollama needed. `profileLoader` falls back to `profile.example.json` in CI where private `profile.json` is absent.
- Frontend build verifies types/bundle. Playwright `npm --prefix frontend run test:e2e` starts Vite and mocks `**/api/**` (including `/api/health`, `/api/leads`, `/api/followups/due`, `/api/mailer/status`) — no backend or credentials required. It checks the LWD countdown, `DRY RUN: ON` badge, live LinkedIn note `X / 280 chars` counter, and that `Approve for Batch` sends `PATCH /api/leads/:rowIndex`.
- Don't exercise live/semi-live flows (scrape, batch send, follow-up) against real credentials to test changes; use unit tests, Playwright mocks, or dry-run.
