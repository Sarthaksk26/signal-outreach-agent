# Mobile Bot Setup — 24/7 Serverless Telegram Interface

The mobile bot lives entirely inside a Google Sheet tab's Apps Script project. It needs no server, no ngrok, and no local laptop: Telegram calls a Google Web App, and a 15-minute Apps Script time trigger sends approved emails from Gmail while your laptop is off.

The bot uses the same Google Sheet CRM as the local dashboard:

- `Leads` (columns `A:U`, 21 columns)
- `Outreach_Log` (columns `A:G`, 7 columns)
- `Config` (`key` / `value` rows with `lwd_date`, `daily_email_cap`, `dry_run`)

All secrets live in **Script Properties**, never in the code. Do not paste tokens, API keys, or file IDs into `Code.gs`, `.env`, or any tracked file.

---

## 1. Open Apps Script from the Google Sheet

1. Open your `Job_Outreach_CRM` Google Sheet.
2. Click **Extensions → Apps Script**.
3. Delete the default `Code.gs` contents, paste everything from `mobile-bot/Code.gs`, and click **Save** (disk icon).

The script must stay bound to this spreadsheet. `checkSetup()` verifies the tabs and header rows.

---

## 2. Upload the resume to Google Drive

1. Upload your QA resume PDF to Google Drive (keeping it private is fine; the script runs as you).
2. Open the file and copy the **file ID** from its URL, which looks like `https://drive.google.com/file/d/<FILE_ID>/view`.
3. Keep the file ID handy for Step 4. The sender attaches this file and renames the attachment to a fixed resume filename before emailing.

---

## 3. Create the Telegram bot and find your chat ID

1. In Telegram, open **@BotFather**, send `/newbot`, pick a name and username, and copy the bot token it gives you. Store it only in Script Properties (Step 4).
2. Send any message (for example `/start`) to your new bot from your own Telegram account.
3. Find your numeric Telegram chat ID. Two easy options:
   - Message **@userinfobot** and copy the numeric `Id` it replies with, or
   - Open Telegram's `getUpdates` endpoint for your bot in a browser and read `message.chat.id` (do not share that URL — it contains your bot token).
4. Store that numeric chat ID in Script Properties as `ALLOWED_CHAT_ID`.

The bot only accepts updates from that exact chat ID. Every other chat receives a silent HTTP 200 and is ignored. For groups, use the group's numeric chat ID (a negative number) and make sure the bot is in that group.

---

## 4. Add Script Properties (the only place secrets live)

1. In the Apps Script editor, open **Project Settings** (gear icon) → **Script Properties** → **Add script property**.
2. Add these six required properties:

| Property | Value |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Token from **@BotFather** |
| `ALLOWED_CHAT_ID` | Your numeric Telegram chat ID |
| `GEMINI_API_KEY` | Google AI Studio API key for the primary drafter |
| `GROQ_API_KEY` | Groq API key for the failover drafter |
| `RESUME_DRIVE_FILE_ID` | File ID copied in Step 2 |
| `TEST_RECIPIENT_EMAIL` | An inbox you control, used when dry-run is ON |

3. Optional properties:

| Property | Value |
| --- | --- |
| `WEBAPP_URL` | Your deployed Web App URL ending in `/exec` (used by `setWebhook()` with no argument, Step 8) |
| `GEMINI_MODEL` | Override the default `gemini-3.5-flash-lite` |
| `GROQ_MODEL` | Override the default `openai/gpt-oss-20b` |

Never put these values in `Code.gs`, `.env`, screenshots, or git commits.

---

## 5. Confirm the Sheet `Config` tab

The bot reads these keys from the `Config` tab (`key` in column A, `value` in column B):

| Key | Meaning |
| --- | --- |
| `lwd_date` | Last working day, `YYYY-MM-DD` (used for countdown and draft wording) |
| `daily_email_cap` | Maximum live emails per IST day (defaults to 20 if missing/invalid) |
| `dry_run` | `TRUE` (or missing/blank) sends only to `TEST_RECIPIENT_EMAIL`; set exactly `FALSE` for live sends |

Safety rule: any value other than `TRUE` (for example `FALSE` or a typo) is treated as live. Keep the value exactly `TRUE` until you are ready to send real emails.

Also make sure the `Leads` and `Outreach_Log` header rows match the column orders used by the dashboard/backend. `checkSetup()` checks this for you.

---

## 6. Run `checkSetup()` (one-click verification)

1. At the top of the Apps Script editor, choose the function **`checkSetup`** from the function dropdown and click **Run**.
2. The first run asks you to authorize the script. Review the permissions (Google Sheets, Drive file access, Gmail send, external requests) and allow them for your own account.
3. Open **Execution log**. You should see `OK` lines for:
   - all six required Script Properties are set
   - the script is bound to a spreadsheet
   - `Leads`, `Outreach_Log`, and `Config` tabs exist
   - `Leads` header row has the expected 21 columns in order
   - `Outreach_Log` header row has the expected 7 columns in order
   - `Config` has `lwd_date` and `daily_email_cap`
   - `RESUME_DRIVE_FILE_ID` opens an accessible Drive file
   - Telegram responds to `getMe` (bot username shown) and webhook status
4. Fix any `FAIL` lines and run `checkSetup` again.

`checkSetup()` never logs secret values or the webhook URL.

---

## 7. Deploy the Web App

1. Click **Deploy → New deployment**.
2. Select type **Web app**.
3. Set **Execute as: Me** and **Who has access: Anyone**.
   - "Anyone" is required so Telegram's servers can reach the endpoint. Security comes from the `ALLOWED_CHAT_ID` check: every request from any other chat returns HTTP 200 silently without taking action.
4. Click **Deploy**, authorize if prompted, and copy the **Web app URL** ending in `/exec`. If you change the code later, create a new deployment version and repeat Step 8 if the URL changes.

Quick browser test: open the `/exec` URL in a browser. It should say `Signal Outreach mobile bot webhook is running.` (that is the `doGet` health text).

---

## 8. Register the Telegram webhook

In the Apps Script editor, either:

- Add the optional Script Property `WEBAPP_URL` with your `/exec` URL, then select **`setWebhook`** from the function dropdown and click **Run**; or
- Create a temporary function, run it once, then delete it:

```javascript
function connectTelegram() {
  setWebhook('https://script.google.com/macros/s/PASTE_YOUR_DEPLOYMENT_ID/exec');
}
```

`setWebhook` validates that the URL starts with `https://`, registers `message` and `callback_query` updates with Telegram, and logs `Telegram webhook set successfully.` If you redeploy to a new URL, run `setWebhook` again with the new `/exec` URL.

---

## 9. Create the 15-minute cloud sender trigger

1. In the Apps Script editor, open **Triggers** (alarm-clock icon in the left sidebar).
2. Click **Add Trigger** and configure:
   - Function to run: `processOneApprovedEmail`
   - Event source: `Time-driven`
   - Type of time based trigger: `Minutes timer`
   - Minute interval: `Every 15 minutes`
   - Failure notification settings: your preference (for example, notify me daily)
3. Click **Save** and authorize if prompted.

What `processOneApprovedEmail()` does on each tick:

- Acquires `LockService.getScriptLock()` so two ticks (or a manual `Send Now`) cannot overlap.
- Stops outside the IST send window. Edit `SEND_WINDOW_START_HOUR`, `SEND_WINDOW_START_MINUTE`, `SEND_WINDOW_END_HOUR`, and `SEND_WINDOW_END_MINUTE` at the top of `Code.gs` to change it (default **9:00 AM–6:30 PM IST**).
- Sends at most **one** `APPROVED` lead per trigger tick.
- Counts today's `EMAIL_SENT` rows in `Outreach_Log` (IST day) against `daily_email_cap`. Dry-run sends are logged separately as `EMAIL_DRY_RUN` and do not increase the live cap.
- In dry-run, sends to `TEST_RECIPIENT_EMAIL` with subject prefix `[DRY RUN -> original_recipient]` and marks the lead `DRY_RUN_SENT`.
- In live mode, marks the row `SENDING` before handing off to `MailApp.sendEmail()`, then sets `SENT` and `sent_at`, logs `EMAIL_SENT`, and attaches the Drive resume.
- Sends one Telegram confirmation line: `Sent X/cap: Company - Role` (with `(DRY RUN)` in dry-run mode).

If a send fails after `SENDING`, the row is marked `FAILED` and the error is logged without exposing secrets.

---

## 10. Using the bot in Telegram

- **Paste any raw LinkedIn hiring post** (at least 15 characters): the bot drafts a warm, truthful email and a LinkedIn note using Gemini with Groq failover, runs the same deterministic quality gate as the local backend (cliché, placeholder, hallucinated-skill, length, and proof-point checks), skips duplicates, appends a new `Leads` row, and replies with the draft plus buttons:
  - **Approve** (`approve:<rowIndex>`) → status `APPROVED`; the next trigger tick may send it inside the window.
  - **Send Now** (`send:<rowIndex>`) → sends immediately (still respects dry-run, the daily cap, and the script lock).
  - **Skip** (`skip:<rowIndex>`) → status `SKIPPED`.
- **`/next`** → shows the next `READY_FOR_REVIEW` lead with the same three inline buttons.
- **`/status`** → shows today's sent count vs `daily_email_cap`, `dry_run` state, days left to LWD, and counts of `READY_FOR_REVIEW` and `APPROVED`.
- **`/help`** (or `/start`) → short command reminder.

After you press a button, the bot answers the callback and edits the original message to confirm the new state.

---

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Bot never replies | `TELEGRAM_BOT_TOKEN` and `ALLOWED_CHAT_ID` in Script Properties; run `checkSetup()`; send `/start` to the bot; check Apps Script Executions logs |
| Bot replies in one chat but not another | By design only `ALLOWED_CHAT_ID` is accepted; all other chats get silent HTTP 200 |
| Webhook not receiving updates | Run `setWebhook` again with the current `/exec` URL; confirm deployment access is "Anyone" |
| `checkSetup()` shows header mismatch | Align the `Leads` / `Outreach_Log` header row with the exact column order from the backend or paste the header row from the repo docs |
| Trigger runs but sends nothing | Outside 9:00–18:30 IST; no `APPROVED` lead with a recruiter email; live daily cap reached; check Executions logs for lock/no-approved status |
| Draft fails | Missing/invalid `GEMINI_API_KEY` or `GROQ_API_KEY`, LLM quota, or all drafts failed the quality gate; the bot replies with a safe error summary |
| Send fails | Missing `RESUME_DRIVE_FILE_ID` access, missing `TEST_RECIPIENT_EMAIL` while dry-run is ON, missing recruiter email/subject/body, or Gmail quota; lead is marked `FAILED` |
| Redeployed and bot went quiet | Copy the new `/exec` URL, update `WEBAPP_URL` (or call `setWebhook` with it), rerun `setWebhook` |

---

## Security checklist

- All six required credentials/identifiers live only in **Script Properties**.
- `doPost(e)` rejects every chat except `ALLOWED_CHAT_ID` and returns HTTP 200 silently.
- Error messages are sanitized before logging or replying, with token/key values redacted.
- Keep your resume Drive file private to your account; the script runs as you.
- Never commit `.env`, the `secrets/` folder, private `profile.json`, or the resume PDF to git.
- Keep `dry_run` set to `TRUE` while testing, and set `daily_email_cap` conservatively before going live.
