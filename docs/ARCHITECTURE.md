# Architecture

Signal Outreach Agent is a **single-database, two-surface** outreach CRM. A local laptop stack handles discovery, LLM drafting, bulk review, and batch email. A serverless Google Apps Script sidecar handles 24/7 Telegram review and cloud sending. Both surfaces share one Google Sheet as the source of truth, so a lead drafted on Telegram can be reviewed in the local dashboard and vice versa.

## System Diagram

```text
+--------------------------------------------------------------------------------------------------+
| LOCAL LAPTOP (interactive, on-demand)                                                             |
|                                                                                                  |
|  +--------------------------+        /api/* (Vite proxy :5173 -> :4000)      +------------------+  |
|  | React/Vite Dashboard     | <--------------------------------------------> | Express 5 + TS   |  |
|  | - review / approve queue |                                                | API (:4000)      |  |
|  | - inline draft editing   |                                                +--------+---------+  |
|  | - live 280-char counter  |                                                         |            |
|  | - batch controls & polls |                                                         |            |
|  +--------------------------+                                                         |            |
|                                                                                       |            |
|        +--------------------+      +----------------------+      +--------------------+            |
|        | Python Scraper     |      | 3-Provider / 4-Tier  |      | Gmail SMTP Worker  |            |
|        | fetch_jobs.py      |      | LLM Router           |      | Nodemailer STARTTLS|            |
|        | (python-jobspy,    |      | 1. Gemini 3.5 Flash  |      | - spaced delay/cap |            |
|        |  market + LinkedIn |      |    Lite (primary)    |      | - dry-run redirect |            |
|        |  rate-limit jitter)|      | 2. Gemma fallback    |      | - SENDING lock     |            |
|        | stdout: JSON only  |      | 3. Groq gpt-oss-20b  |      | - resume PDF attach|            |
|        +---------+----------+      | 4. Ollama qwen3:8b   |      +---------+----------+            |
|                  |                 +----------+-----------+                |                       |
|                  | child process              | Zod + deterministic        | SMTP via Gmail        |
|                  | + MX validation            | SDET Quality Gate          | App Password          |
+------------------+----------------------------+----------------------------+-----------------------+
                                                |                            |
                                                |  Google Sheets API         |
                                                |  Service Account +         |
                                                |  exponential backoff, RAW  |
                                                v                            v
+--------------------------------------------------------------------------------------------------+
| GOOGLE SHEETS CRM - single source of truth                                                        |
|                                                                                                  |
|  Leads!A2:U (21 columns)        Outreach_Log!A2:G (7 columns)        Config!A2:B (key/value)       |
|  - lead identity + source       - timestamp, lead_id, channel       - dry_run (TRUE default)     |
|  - recruiter + fit score        - recipient, action, provider       - daily_email_cap (20)       |
|  - drafted subject/body/note    - error_message                     - min/max_delay_sec           |
|  - eval_status, status, sent_at                                     - lwd_date                   |
|  - follow-up count, replied, notes                                                               |
|                                                                                                  |
|  Daily_Metrics!A2:G (7 columns): date (IST YYYY-MM-DD), scraped, emails_sent, linkedin_sent,    |
|  followups_sent, replies (all Leads replied=TRUE), interviews (all Leads status=INTERVIEW).      |
|  Auto-created when missing; today's row is upserted in place and new days are appended.          |
+--------------------------------------------------------------------------------------------------+
                                                ^
                                                |  Bound script: SpreadsheetApp + DriveApp
                                                |  + MailApp + UrlFetchApp + PropertiesService
+-----------------------------------------------+--------------------------------------------------+
| 24/7 SERVERLESS MOBILE INTERFACE (Google Apps Script, no server)                                 |
|                                                                                                  |
|  Telegram  <--- HTTPS webhook --->  doPost(e)  ---> ALLOWED_CHAT_ID check (silent HTTP 200 fail)  |
|     |                                    |                                                       |
|     |                                    +--> paste LinkedIn hiring post                           |
|     |                                    |      -> extract lead fields (regex + LLM)              |
|     |                                    |      -> Gemini 3.5 Flash Lite -> Groq failover         |
|     |                                    |      -> deterministic JS Quality Gate                  |
|     |                                    |      -> dedupe vs Leads, append row + log              |
|     |                                    |      -> reply with draft + inline keyboard             |
|     |                                    |                                                       |
|     |                                    +--> /next   -> next READY_FOR_REVIEW + buttons            |
|     |                                    +--> /status -> sent/cap, dry_run, LWD days, queue counts  |
|     |                                                                                            |
|     +-- inline buttons: Approve (approve:<row>), Send Now (send:<row>), Skip (skip:<row>)         |
|             |                                                                                    |
|             +--> callback_query: update status or call sendEmailForRow(rowIndex)                  |
|                                                                                                  |
|  Time trigger (every 15 min): processOneApprovedEmail()                                          |
|     LockService.getScriptLock() -> 09:00-18:30 IST window -> daily cap check                     |
|     -> pick one APPROVED lead -> status SENDING -> MailApp.sendEmail() with Drive resume blob     |
|     -> status SENT or DRY_RUN_SENT or FAILED -> Outreach_Log -> 1-line Telegram confirmation      |
+--------------------------------------------------------------------------------------------------+
```

## Components

### Local laptop stack

- **Dashboard (`frontend/`):** React 19 + Vite 6. Polls `/api/health`, `/api/leads`, `/api/followups/due`, and `/api/mailer/status`. Review tabs expose inline editing, live character/word counters, copy-note-to-LinkedIn, approval, immediate send, and batch controls.
- **API (`backend/src/server.ts`):** Express 5 + TypeScript ESM. Services:
  - `scraperService.ts` spawns `scraper/fetch_jobs.py --limit N --hours H`, reads stdout JSON, and surfaces stderr as non-fatal warnings.
  - `llmRouter.ts` performs native `fetch` failover across Gemini primary, Gemini fallback, Groq, and local Ollama. It strips reasoning blocks/markdown fences, parses JSON, and validates with Zod.
  - `qualityGate.ts` is a deterministic gate on LLM output. Failed drafts are retried once with the issue list; still-failing drafts become `NEEDS_MANUAL_EDIT`; `fit_score < 3` becomes `SKIPPED_LOW_FIT`.
  - `sheetsService.ts` is the only persistence layer: single-batch reads, row updates, normalized deduplication, `RAW` value writes, and exponential backoff on HTTP 429/5xx.
  - `mailerService.ts` / `followupService.ts` send plain-text Gmail SMTP email with resume attachment, dry-run redirection, daily cap enforcement, and SENDING-before-SMTP locking.
- **Candidate profile (`backend/src/config/`):** `profileLoader.ts` loads the private, git-ignored `profile.json` when present and otherwise falls back to the sanitized tracked `profile.example.json`. Unknown keys are stripped by Zod, and tracked examples contain no compensation or personal contact fields. This keeps local runs personalized and CI/hermetic runs reproducible without secrets.

### 24/7 serverless mobile interface

- **Telegram bot (`mobile-bot/Code.gs`):** Bound to the CRM spreadsheet via `Extensions -> Apps Script`; all credentials live in Script Properties. `doPost(e)` verifies the incoming chat ID equals `ALLOWED_CHAT_ID`, otherwise silently returning HTTP 200 so unauthorized callers learn nothing.
- **LLM + quality gate:** Pasted LinkedIn hiring posts go to Gemini (`gemini-3.5-flash-lite`) with Groq (`openai/gpt-oss-20b`) failover through `UrlFetchApp.fetch`. The same deterministic cliché, placeholder, unowned-skill, length, and proof-point rules run in JS before a draft is accepted.
- **Mobile commands:** `/next` shows the oldest `READY_FOR_REVIEW` lead; `/status` reports today's sent count vs `daily_email_cap`, dry-run state, days left to LWD, and queue counts. Inline callbacks handle `approve:<rowIndex>`, `send:<rowIndex>`, and `skip:<rowIndex>`.
- **Spaced cloud sender:** `processOneApprovedEmail()` runs on a 15-minute time trigger, holds a script lock, checks the IST send window (default 09:00-18:30) and live daily cap, sends at most one `APPROVED` lead, attaches the resume from Google Drive, logs to `Outreach_Log`, and sends one Telegram confirmation line.

## Shared Sync Contract

Both surfaces read and write the same row schema and status vocabulary. The table below is the coordination protocol; there is no message queue or separate database.

| Concern | Shared rule |
| --- | --- |
| Row identity | 1-based sheet row index (`>= 2`); stored in UI state and Telegram callback data |
| Queue handoff | Telegram/local writes `READY_FOR_REVIEW` -> human clicks Approve -> `APPROVED` |
| Send claim | Sender writes `SENDING` before SMTP/MailApp handoff, then `SENT`, `DRY_RUN_SENT`, or `FAILED` |
| Deduplication | Same checks on both surfaces: normalized recruiter email, normalized `company|role`, normalized URL |
| Daily cap | Count rows in `Outreach_Log` for the current IST day with action `EMAIL_SENT` (live only) against `Config.daily_email_cap` |
| Dry run | `Config.dry_run` blank/missing defaults on; only exact `TRUE` is dry-run; redirect to `TEST_RECIPIENT_EMAIL`, prefix `[DRY RUN -> ...]`, never increment live counters or `sent_at` |
| Follow-ups | Local backend only: `status=SENT`, `replied != TRUE`, >= 4 days since `sent_at`, max 2 |
| Audit trail | Every ingest/approval/send/failure/dry-run appends to `Outreach_Log`; errors are sanitized |

Because Sheets has no transactions, both senders use a "status as lease" pattern (`SENDING`) plus an Apps Script lock for cloud concurrency. Local batch sends and cloud triggers may still race on unrelated rows, but both filter to `APPROVED` and re-read rows before acting; a crash after marking `SENDING` leaves the row requiring manual requeue rather than risking a duplicate recruiter email.

## Engineering Trade-offs

### 1. Google Sheets + Service Account instead of SQLite or Google OAuth

**Chosen:** Google Sheets is the database; the local backend uses a service account key JSON, and Apps Script accesses the bound sheet natively.

- **Why it wins:** zero database hosting, human-editable CRM view from phone/desktop, easy sharing and backup, and one shared dataset between a laptop and a 24/7 cloud trigger. A service account avoids interactive OAuth consent, token refresh, and "app not verified" friction for a headless local API.
- **Costs:** no transactions or row locks, per-minute API quotas, row-index fragility if rows are manually inserted/sorted, and coarse full-row updates.
- **Mitigations:** single-batch reads, exponential backoff for 429/5xx, `RAW` writes, formula-injection-safe values, explicit status leases before send, status-only writes where possible, and keeping queue mutations in the dashboard/bot rather than manual row edits.
- **Rejected alternatives:** SQLite is simpler locally and transactional, but cannot be reached by a serverless Apps Script bot without adding a hosted backend; per-user OAuth would work for a multi-tenant SaaS but adds consent and secret-rotation complexity for a single-operator tool.

### 2. Deterministic SDET Quality Gate on LLM outputs

**Chosen:** Treat LLM prose as untrusted input and run code-based checks before any draft reaches the review queue or is accepted from a fallback tier.

- **Why it wins:** prompts alone drift with model changes; deterministic checks make policy testable and cheap. The gate blocks AI clichés, unresolved placeholders, unowned skills (hallucinations relative to `allowed_skills`), subject/body/note length violations, and drafts missing a concrete proof point. The truthful framing separates 2+ years of manual/release QA from hands-on Playwright/TypeScript and Dockerized project work.
- **Costs:** regex/rule checks can be gamed and can reject valid phrasing; rules and prompts must be kept in sync across TypeScript and Apps Script; "truthful" cannot be fully proven by static rules.
- **Mitigations:** one retry with the issues fed back, deterministic mapping to `NEEDS_MANUAL_EDIT`/`SKIPPED_LOW_FIT`, shared test coverage for gate functions, and human approval before any email or LinkedIn message. The gate is not weakened to inflate pass rates.

### 3. Human-in-the-loop LinkedIn instead of LinkedIn automation bots

**Chosen:** the bot drafts and copies a <280-char LinkedIn note; a human clicks "Copy Note & Open LinkedIn" (or uses Telegram's copyable note) and sends it manually.

- **Why it wins:** LinkedIn automation/scraping bots carry account restriction and ban risk, and personalized outreach quality drops when messages are fired automatically. Keeping a person in the loop preserves account safety and lets the operator verify the recruiter/context before sending.
- **Costs:** manual clicks do not scale to thousands of contacts, and there is no delivery/read receipt from LinkedIn (tracking relies on statuses and manual "Mark Replied").
- **Mitigations:** scraper limits and jitter on LinkedIn requests, snippets from raw hiring posts stored in `notes`, and a `LINKEDIN_SENT` status for manual bookkeeping. Email remains the automated channel because Gmail SMTP is authorized and rate-limited by design.

### 4. Single-sender lock preventing laptop/cloud collisions

**Chosen:** one shared `SENDING` row-state lock plus Apps Script `LockService`, not parallel independent senders.

- **Why it wins:** the local batch worker and cloud trigger can be active simultaneously (laptop awake while the 15-minute trigger fires). A row flipped to `SENDING` before SMTP/MailApp handoff is claimed; the other sender filters on `APPROVED` only and skips it. Inside Apps Script, `LockService.getScriptLock()` serializes trigger ticks and manual `Send Now` presses. The live daily cap is derived from the shared `Outreach_Log`, so both senders respect one budget.
- **Costs:** at-most-once semantics: a crash between `SENDING` and `SENT` blocks automatic retry and needs manual intervention/requeue. Apps Script's lock only covers Apps Script executions, so cross-runtime safety relies on the row lease and re-read. Sheets writes are not transactional across rows, so simultaneous edits to different columns of the same row can overwrite each other.
- **Mitigations:** short critical sections, minimal row updates, attempt once per trigger tick, `FAILED` status with sanitized error notes, and operator visibility in the dashboard. This is preferred to duplicate recruiter emails, which are irreversible.

### 5. Security boundary

Secrets never enter source or logs: `.env`, `secrets/`, resume PDFs under `assets/`, and private `profile.json` are git-ignored; Apps Script keeps all keys and identifiers in Script Properties; errors redact token/key values; and the Telegram webhook silently rejects any chat other than `ALLOWED_CHAT_ID`. CI intentionally runs without secrets by falling back to the sanitized profile example and mocked dependencies.
