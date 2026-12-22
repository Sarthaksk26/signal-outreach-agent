/**
 * Signal Outreach Agent — 24/7 Serverless Mobile Bot (Google Apps Script)
 *
 * Paste this file into Extensions -> Apps Script inside the Job_Outreach_CRM
 * Google Sheet. All secrets live in Script Properties:
 *   TELEGRAM_BOT_TOKEN, ALLOWED_CHAT_ID, GEMINI_API_KEY, GROQ_API_KEY,
 *   RESUME_DRIVE_FILE_ID, TEST_RECIPIENT_EMAIL
 *
 * Optional Script Properties:
 *   WEBAPP_URL (used by setWebhook() with no argument)
 *   GEMINI_MODEL, GROQ_MODEL (override the default model names)
 *
 * Entry points (also see mobile-bot/SETUP.md):
 *   doPost(e)                     Telegram webhook (chat-ID locked)
 *   processOneApprovedEmail()     15-minute time trigger, sends at most one email
 *   sendEmailForRow(rowIndex)     immediate send used by the "Send Now" button
 *   setWebhook(webAppUrl)         registers the Apps Script /exec URL with Telegram
 *   checkSetup()                  logs a non-secret setup checklist
 */

// ---------------------------------------------------------------------------
// Configuration constants (no secrets here)
// ---------------------------------------------------------------------------

var TIMEZONE = 'Asia/Kolkata';
var SEND_WINDOW_START_HOUR = 9;
var SEND_WINDOW_START_MINUTE = 0;
var SEND_WINDOW_END_HOUR = 18;
var SEND_WINDOW_END_MINUTE = 30;

var DEFAULT_DAILY_EMAIL_CAP = 20;
var DEFAULT_LWD_DATE = '2027-01-25';

var GEMINI_MODEL = 'gemini-3.5-flash-lite';
var GROQ_MODEL = 'openai/gpt-oss-20b';
var GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
var GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';

var TELEGRAM_API_BASE = 'https://api.telegram.org/bot';
var RESUME_ATTACHMENT_FILENAME = 'Sarthak_Kumbhar_QA_Automation_Resume.pdf';
var MAIL_PROVIDER = 'google-apps-script-mail';

var LEADS_TAB = 'Leads';
var OUTREACH_LOG_TAB = 'Outreach_Log';
var CONFIG_TAB = 'Config';
var DAILY_METRICS_TAB = 'Daily_Metrics';

// Must stay in sync with backend/src/services/sheetsService.ts (Leads!A2:U).
var LEADS_COLUMNS = [
  'lead_id',
  'source',
  'market_track',
  'company',
  'role',
  'location',
  'job_url',
  'recruiter_name',
  'recruiter_email',
  'linkedin_url',
  'fit_score',
  'resume_track',
  'email_subject',
  'email_body',
  'linkedin_note',
  'eval_status',
  'status',
  'sent_at',
  'followup_count',
  'replied',
  'notes',
];

var OUTREACH_LOG_COLUMNS = [
  'timestamp',
  'lead_id',
  'channel',
  'recipient',
  'action',
  'provider_used',
  'error_message',
];

var DAILY_METRICS_COLUMNS = [
  'date',
  'scraped',
  'emails_sent',
  'linkedin_sent',
  'followups_sent',
  'replies',
  'interviews',
];

var REQUIRED_SCRIPT_PROPERTIES = [
  'TELEGRAM_BOT_TOKEN',
  'ALLOWED_CHAT_ID',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'RESUME_DRIVE_FILE_ID',
  'TEST_RECIPIENT_EMAIL',
];

var MARKET_TRACKS = ['India-Local', 'India-Remote', 'Global-Remote', 'Intl-Relocation'];
var RESUME_TRACKS = ['SDET_PLAYWRIGHT', 'AI_QA'];

// Public portfolio facts only. No contact details or compensation expectations.
var CANDIDATE_PROFILE = {
  name: 'Sarthak Kumbhar',
  location: 'Navi Mumbai, Maharashtra, India',
  preferredLocations: ['Mumbai', 'Pune', 'Bangalore', 'Remote', 'International Relocation'],
  summary:
    'QA Engineer with 2+ years of manual and release QA testing Instagram across Android, iOS, web, and VR-Oculus; hands-on Playwright + TypeScript E2E/API automation (Page Object Model, storage-state auth, custom fixtures, GitHub Actions CI); ISTQB Foundation certified; built and deployed vivahvedh.com (React, Node/Express, PostgreSQL, Docker on a VPS).',
  allowedSkills: [
    'Playwright',
    'TypeScript',
    'JavaScript',
    'Manual Testing',
    'Regression Testing',
    'Mobile QA (Android/iOS)',
    'Web QA',
    'VR-Oculus QA',
    'Page Object Model',
    'API Testing',
    'Postman',
    'Charles Proxy',
    'GitHub Actions',
    'Jira',
    'TestRail',
    'React',
    'Node.js',
    'Express',
    'PostgreSQL',
    'Docker',
    'ISTQB Foundation',
  ],
};

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function stringifyCell_(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function cleanString_(value) {
  return stringifyCell_(value).trim();
}

function truncate_(text, maxLength) {
  var value = String(text === null || text === undefined ? '' : text);
  if (value.length <= maxLength) return value;
  return value.slice(0, Math.max(0, maxLength - 3)) + '...';
}

function sanitizeError_(err) {
  var text = err && err.message ? String(err.message) : String(err || 'Unknown error');
  try {
    var props = PropertiesService.getScriptProperties();
    ['TELEGRAM_BOT_TOKEN', 'GEMINI_API_KEY', 'GROQ_API_KEY'].forEach(function (key) {
      var value = props.getProperty(key);
      if (value) text = text.split(String(value)).join('[REDACTED]');
    });
  } catch (ignored) {
    // Properties unavailable: continue with generic redaction below.
  }
  text = text.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]');
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  return text.replace(/\s+/g, ' ').trim();
}

function getScriptProperties_() {
  return PropertiesService.getScriptProperties();
}

function getRequiredScriptProperty_(key) {
  var value = getScriptProperties_().getProperty(key);
  if (!value || !String(value).trim()) {
    throw new Error('Missing required Script Property: ' + key);
  }
  return String(value).trim();
}

function parseBooleanConfig_(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  return String(value).trim().toUpperCase() === 'TRUE';
}

function parsePositiveInt_(value, fallback) {
  var num = Number(value);
  if (!isFinite(num) || num <= 0) return fallback;
  return Math.floor(num);
}

// Store text literally even if it starts with a formula trigger character.
function safeSheetValue_(value) {
  var text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@]/.test(text)) return "'" + text;
  return text;
}

function appendNote_(existing, addition) {
  var first = String(existing || '').trim();
  var second = String(addition || '').trim();
  if (!first) return second;
  if (!second) return first;
  return first + ' | ' + second;
}

// ---------------------------------------------------------------------------
// Spreadsheet access (bound to the Job_Outreach_CRM workbook)
// ---------------------------------------------------------------------------

function getSpreadsheet_() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  if (!spreadsheet) {
    throw new Error('This script must be bound to the Job_Outreach_CRM spreadsheet.');
  }
  return spreadsheet;
}

function getSheet_(name) {
  var sheet = getSpreadsheet_().getSheetByName(name);
  if (!sheet) {
    throw new Error('Missing sheet tab: ' + name + '. Run checkSetup() for details.');
  }
  return sheet;
}

function isValidRowIndex_(rowIndex) {
  return typeof rowIndex === 'number' && isFinite(rowIndex) &&
    Math.floor(rowIndex) === rowIndex && rowIndex >= 2;
}

function toLead_(rowIndex, row) {
  var lead = { rowIndex: rowIndex };
  for (var i = 0; i < LEADS_COLUMNS.length; i += 1) {
    lead[LEADS_COLUMNS[i]] = stringifyCell_(row[i]);
  }
  return lead;
}

function getAllLeads_() {
  var sheet = getSheet_(LEADS_TAB);
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet
    .getRange(2, 1, lastRow - 1, LEADS_COLUMNS.length)
    .getValues();
  var leads = [];
  for (var i = 0; i < values.length; i += 1) {
    var row = values[i];
    var hasValue = false;
    for (var c = 0; c < row.length; c += 1) {
      if (stringifyCell_(row[c]).trim() !== '') {
        hasValue = true;
        break;
      }
    }
    if (hasValue) leads.push(toLead_(i + 2, row));
  }
  return leads;
}

function findLeadByRowIndex_(rowIndex) {
  if (!isValidRowIndex_(rowIndex)) return null;
  var sheet = getSheet_(LEADS_TAB);
  if (rowIndex > sheet.getLastRow()) return null;
  var row = sheet.getRange(rowIndex, 1, 1, LEADS_COLUMNS.length).getValues()[0];
  var hasValue = false;
  for (var c = 0; c < row.length; c += 1) {
    if (stringifyCell_(row[c]).trim() !== '') {
      hasValue = true;
      break;
    }
  }
  return hasValue ? toLead_(rowIndex, row) : null;
}

function appendLeadRow_(fields) {
  var sheet = getSheet_(LEADS_TAB);
  var row = LEADS_COLUMNS.map(function (column) {
    return safeSheetValue_(fields[column] === undefined ? '' : fields[column]);
  });
  sheet.appendRow(row);
  return sheet.getLastRow();
}

function updateLeadRow_(rowIndex, updates) {
  if (!isValidRowIndex_(rowIndex)) {
    throw new Error('Invalid rowIndex: ' + rowIndex + '. Must be an integer >= 2.');
  }
  var sheet = getSheet_(LEADS_TAB);
  if (rowIndex > sheet.getLastRow()) {
    throw new Error('Lead row #' + rowIndex + ' does not exist.');
  }
  var currentValues = sheet
    .getRange(rowIndex, 1, 1, LEADS_COLUMNS.length)
    .getValues()[0];
  var merged = {};
  for (var c = 0; c < LEADS_COLUMNS.length; c += 1) {
    merged[LEADS_COLUMNS[c]] = stringifyCell_(currentValues[c]);
  }
  for (var key in updates) {
    if (Object.prototype.hasOwnProperty.call(updates, key) &&
        LEADS_COLUMNS.indexOf(key) !== -1 && updates[key] !== undefined) {
      merged[key] = stringifyCell_(updates[key]);
    }
  }
  var nextRow = LEADS_COLUMNS.map(function (column) {
    return safeSheetValue_(merged[column]);
  });
  sheet.getRange(rowIndex, 1, 1, LEADS_COLUMNS.length).setValues([nextRow]);
  return toLead_(rowIndex, nextRow);
}

function getConfigMap_() {
  var sheet = getSheet_(CONFIG_TAB);
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return {};
  var rows = sheet.getRange(2, 1, lastRow - 1, 2).getDisplayValues();
  var config = {};
  for (var i = 0; i < rows.length; i += 1) {
    var key = stringifyCell_(rows[i][0]).trim();
    if (!key) continue;
    config[key] = stringifyCell_(rows[i][1]).trim();
  }
  return config;
}

function getRuntimeConfig_() {
  var raw = getConfigMap_();
  return {
    dryRun: parseBooleanConfig_(raw['dry_run'], true),
    dailyCap: parsePositiveInt_(raw['daily_email_cap'], DEFAULT_DAILY_EMAIL_CAP),
    lwdDate:
      normalizeLwdDate_(raw['lwd_date']) ||
      normalizeLwdDate_(DEFAULT_LWD_DATE) ||
      DEFAULT_LWD_DATE,
  };
}

function getOutreachLog_() {
  var sheet = getSheet_(OUTREACH_LOG_TAB);
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var rows = sheet
    .getRange(2, 1, lastRow - 1, OUTREACH_LOG_COLUMNS.length)
    .getValues();
  var entries = [];
  for (var i = 0; i < rows.length; i += 1) {
    var row = rows[i];
    var hasValue = false;
    for (var c = 0; c < row.length; c += 1) {
      if (stringifyCell_(row[c]).trim() !== '') {
        hasValue = true;
        break;
      }
    }
    if (!hasValue) continue;
    entries.push({
      timestamp: row[0],
      lead_id: stringifyCell_(row[1]),
      channel: stringifyCell_(row[2]),
      recipient: stringifyCell_(row[3]),
      action: stringifyCell_(row[4]),
      provider_used: stringifyCell_(row[5]),
      error_message: stringifyCell_(row[6]),
    });
  }
  return entries;
}

function appendOutreachLog_(entry) {
  var normalized = {
    timestamp: entry.timestamp || new Date().toISOString(),
    lead_id: stringifyCell_(entry.lead_id),
    channel: stringifyCell_(entry.channel),
    recipient: stringifyCell_(entry.recipient),
    action: stringifyCell_(entry.action),
    provider_used: stringifyCell_(entry.provider_used),
    error_message: truncate_(stringifyCell_(entry.error_message), 500),
  };
  var row = OUTREACH_LOG_COLUMNS.map(function (column) {
    return safeSheetValue_(normalized[column]);
  });
  getSheet_(OUTREACH_LOG_TAB).appendRow(row);
}

function parseScrapedCount_(action) {
  var scraped = /\bscraped=(\d+)\b/i.exec(String(action || ''));
  if (scraped && scraped[1]) {
    var scrapedNum = Number(scraped[1]);
    return isFinite(scrapedNum) ? scrapedNum : 0;
  }
  var inserted = /\binserted=(\d+)\b/i.exec(String(action || ''));
  if (inserted && inserted[1]) {
    var insertedNum = Number(inserted[1]);
    return isFinite(insertedNum) ? insertedNum : 0;
  }
  return 1;
}

function normalizeMetricsDate_(value) {
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? '' : getIstDateKey_(value);
  }
  var text = cleanString_(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  if (!text) return '';
  var parsed = parseTimestamp_(text);
  return parsed ? getIstDateKey_(parsed) : text;
}

function computeDailyMetrics_(logs, leads, now) {
  var todayKey = getIstDateKey_(now || new Date());
  var metrics = {
    date: todayKey,
    scraped: 0,
    emails_sent: 0,
    linkedin_sent: 0,
    followups_sent: 0,
    replies: 0,
    interviews: 0,
  };
  for (var i = 0; i < logs.length; i += 1) {
    var entry = logs[i];
    var parsed = parseTimestamp_(entry.timestamp);
    if (!parsed || getIstDateKey_(parsed) !== todayKey) continue;
    var action = String(entry.action || '').trim().toUpperCase();
    if (action === 'EMAIL_SENT') {
      metrics.emails_sent += 1;
    } else if (action === 'LINKEDIN_SENT') {
      metrics.linkedin_sent += 1;
    } else if (action === 'FOLLOWUP_SENT') {
      metrics.followups_sent += 1;
    }
    if (action.indexOf('SCRAPE_RUN') === 0) {
      metrics.scraped += parseScrapedCount_(entry.action);
    } else if (action.indexOf('TELEGRAM_INGEST') === 0 || action.indexOf('SNIPER_INGEST') === 0) {
      metrics.scraped += 1;
    }
  }
  for (var j = 0; j < leads.length; j += 1) {
    var lead = leads[j];
    if (String(lead.replied || '').trim().toUpperCase() === 'TRUE') metrics.replies += 1;
    if (String(lead.status || '').trim().toUpperCase() === 'INTERVIEW') metrics.interviews += 1;
  }
  return metrics;
}

function getOrCreateDailyMetricsSheet_() {
  var spreadsheet = getSpreadsheet_();
  var sheet = spreadsheet.getSheetByName(DAILY_METRICS_TAB);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(DAILY_METRICS_TAB);
    sheet.getRange(1, 1, 1, DAILY_METRICS_COLUMNS.length).setValues([DAILY_METRICS_COLUMNS]);
  }
  return sheet;
}

function syncDailyMetrics(now) {
  var syncDate = now instanceof Date ? now : new Date();
  var sheet = getOrCreateDailyMetricsSheet_();
  var metrics = computeDailyMetrics_(getOutreachLog_(), getAllLeads_(), syncDate);
  var lastRow = sheet.getLastRow();
  var existingRow = -1;
  if (lastRow >= 2) {
    var dateValues = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < dateValues.length; i += 1) {
      if (normalizeMetricsDate_(dateValues[i][0]) === metrics.date) {
        existingRow = i + 2;
        break;
      }
    }
  }
  var values = DAILY_METRICS_COLUMNS.map(function (column) {
    return column === 'date' ? safeSheetValue_(metrics[column]) : metrics[column];
  });
  if (existingRow !== -1) {
    sheet.getRange(existingRow, 1, 1, values.length).setValues([values]);
  } else {
    sheet.appendRow(values);
  }
  return metrics;
}

function syncDailyMetricsSafely_(now) {
  try {
    return syncDailyMetrics(now);
  } catch (err) {
    Logger.log('[metrics] Daily_Metrics sync failed: ' + sanitizeError_(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// Dates, daily cap counting, email extraction, deduplication
// ---------------------------------------------------------------------------

function normalizeLwdDate_(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    if (isNaN(value.getTime())) return '';
    return Utilities.formatDate(value, 'Asia/Kolkata', 'yyyy-MM-dd');
  }
  var text = String(value).trim();
  if (!text) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  var parsed = new Date(text);
  if (isNaN(parsed.getTime())) return '';
  return Utilities.formatDate(parsed, 'Asia/Kolkata', 'yyyy-MM-dd');
}

function calculateDaysLeftToLwd_(lwdDateInput, now) {
  var lwdDateIso = normalizeLwdDate_(lwdDateInput);
  var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(lwdDateIso);
  if (!match) return null;
  var targetUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  var todayParts = getIstDateKey_(now).split('-');
  var todayUtc = Date.UTC(Number(todayParts[0]), Number(todayParts[1]) - 1, Number(todayParts[2]));
  return Math.max(0, Math.ceil((targetUtc - todayUtc) / 86400000));
}

var MONTH_SHORT_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

function formatLwdParts_(lwdDateInput) {
  var lwdDateIso = normalizeLwdDate_(lwdDateInput);
  var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(lwdDateIso);
  if (!match) {
    var fallback = lwdDateInput instanceof Date ? '' : String(lwdDateInput || '').trim();
    return { short: fallback, long: fallback };
  }
  var monthIndex = Number(match[2]) - 1;
  var month = MONTH_SHORT_NAMES[monthIndex] || match[2];
  return {
    short: month + ' ' + Number(match[3]),
    long: month + ' ' + Number(match[3]) + ', ' + match[1],
  };
}

function getNoticePeriodLine_(daysLeft, lwdDateIso) {
  var parts = formatLwdParts_(lwdDateIso);
  if (daysLeft !== null && daysLeft <= 30) {
    return 'Serving notice — joining in under 30 days (LWD: ' + parts.short + ')';
  }
  return 'Serving notice period (LWD: ' + parts.long + ')';
}

function getIstDateKey_(date) {
  return Utilities.formatDate(date, TIMEZONE, 'yyyy-MM-dd');
}

function parseTimestamp_(value) {
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? null : value;
  }
  var text = String(value || '').trim();
  if (!text) return null;
  var parsed = new Date(text);
  return isNaN(parsed.getTime()) ? null : parsed;
}

function countEmailsSentToday_(now) {
  var todayKey = getIstDateKey_(now);
  var entries = getOutreachLog_();
  var count = 0;
  for (var i = 0; i < entries.length; i += 1) {
    var action = entries[i].action.trim().toUpperCase();
    if (action !== 'EMAIL_SENT' && action !== 'FOLLOWUP_SENT') continue;
    var parsed = parseTimestamp_(entries[i].timestamp);
    if (parsed && getIstDateKey_(parsed) === todayKey) count += 1;
  }
  return count;
}

var IGNORED_EMAIL_DOMAINS = {
  'example.com': true,
  'example.org': true,
  'example.net': true,
  'domain.com': true,
  'sentry.io': true,
};

function extractEmailFromText_(text) {
  var matches = String(text || '').match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g);
  if (!matches) return '';
  for (var i = 0; i < matches.length; i += 1) {
    var candidate = matches[i].replace(/[.,;:()[\]<>'"]+$/, '').toLowerCase();
    var parts = candidate.split('@');
    if (parts.length !== 2) continue;
    var local = parts[0];
    var domain = parts[1];
    if (!local || !domain || IGNORED_EMAIL_DOMAINS[domain]) continue;
    if (local === 'noreply' || local === 'no-reply') continue;
    return candidate;
  }
  return '';
}

function isValidEmailFormat_(email) {
  return /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(String(email || '').trim());
}

function normalizeTextKey_(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeCompanyRole_(company, role) {
  var c = normalizeTextKey_(company);
  var r = normalizeTextKey_(role);
  if (!c && !r) return '';
  return c + '|' + r;
}

function normalizeEmail_(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeUrl_(value) {
  var text = String(value || '').trim();
  return text ? text.replace(/\/+$/, '').toLowerCase() : '';
}

function findDuplicateLead_(candidate, existingLeads) {
  var email = normalizeEmail_(candidate.recruiter_email);
  var companyRole = normalizeCompanyRole_(candidate.company, candidate.role);
  var url = normalizeUrl_(candidate.job_url);
  for (var i = 0; i < existingLeads.length; i += 1) {
    var lead = existingLeads[i];
    if (email && normalizeEmail_(lead.recruiter_email) === email) return lead;
    if (companyRole && normalizeCompanyRole_(lead.company, lead.role) === companyRole) return lead;
    if (url && normalizeUrl_(lead.job_url) === url) return lead;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Deterministic SDET quality gate (mirrors backend/src/services/qualityGate.ts)
// ---------------------------------------------------------------------------

var CLICHE_PATTERNS = [
  { label: 'delve', pattern: /\bdelve\b/i },
  { label: 'thrilled', pattern: /\bthrilled\b/i },
  { label: 'thrilled to share', pattern: /\bthrilled to share\b/i },
  { label: 'synergy', pattern: /\bsynergy\b/i },
  { label: 'leverage', pattern: /\bleverage\b/i },
  { label: 'testament', pattern: /\btestament\b/i },
  { label: 'i hope this email finds you well', pattern: /\bi hope this email finds you well\b/i },
  { label: 'passionate', pattern: /\bpassionate\b/i },
  { label: 'rockstar', pattern: /\brockstar\b/i },
  { label: 'ninja', pattern: /\bninja\b/i },
  { label: 'cutting-edge', pattern: /\bcutting-edge\b/i },
  { label: 'game-changer', pattern: /\bgame-changer\b/i },
  { label: 'journey of a thousand miles', pattern: /\bjourney of a thousand miles\b/i },
  { label: 'ever since i was', pattern: /\bever since i was\b/i },
  { label: 'humbled', pattern: /\bhumbled\b/i },
  { label: 'esteemed', pattern: /\besteemed\b/i },
  { label: 'robust', pattern: /\brobust\b/i },
];

var PLACEHOLDER_PATTERNS = [
  { label: '[name]', pattern: /\[name\]/i },
  { label: '[company]', pattern: /\[company\]/i },
  { label: '[role]', pattern: /\[role\]/i },
  { label: '{{', pattern: /\{\{/ },
  { label: '}}', pattern: /\}\}/ },
  { label: 'undefined', pattern: /\bundefined\b/i },
  { label: 'null', pattern: /\bnull\b/i },
  { label: 'tbd', pattern: /\btbd\b/i },
];

var UNOWNED_SKILL_PATTERNS = [
  { label: 'Selenium', skillKey: 'selenium', pattern: /\bselenium\b/i },
  { label: 'Cypress', skillKey: 'cypress', pattern: /\bcypress\b/i },
  { label: 'Katalon', skillKey: 'katalon', pattern: /\bkatalon\b/i },
  { label: 'Appium', skillKey: 'appium', pattern: /\bappium\b/i },
  { label: 'PyTorch', skillKey: 'pytorch', pattern: /\bpytorch\b/i },
  { label: 'TensorFlow', skillKey: 'tensorflow', pattern: /\btensorflow\b/i },
  { label: 'Kubernetes', skillKey: 'kubernetes', pattern: /\bkubernetes\b/i },
  { label: 'Terraform', skillKey: 'terraform', pattern: /\bterraform\b/i },
  { label: 'Java', skillKey: 'java', pattern: /\bjava\b(?!script)/i },
  { label: 'C#', skillKey: 'c#', pattern: /(?:^|[^a-z0-9])c#(?![a-z0-9])/i },
  { label: 'Ruby', skillKey: 'ruby', pattern: /\bruby\b/i },
  { label: 'Golang', skillKey: 'golang', pattern: /\bgolang\b/i },
  { label: 'Rust', skillKey: 'rust', pattern: /\brust\b/i },
];

var PROOF_POINTS = ['playwright', 'instagram', 'vivahvedh', 'typescript', 'docker', 'istqb'];

function countWords_(text) {
  var trimmed = String(text || '').trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function isSkillAllowed_(skillKey, allowedSkills) {
  var lowerAllowed = (allowedSkills || []).map(function (skill) {
    return String(skill).toLowerCase();
  });
  return lowerAllowed.some(function (allowed) {
    if (skillKey === 'java') return /\bjava\b(?!script)/i.test(allowed);
    return allowed.indexOf(skillKey) !== -1;
  });
}

function findClichesAndPlaceholders_(text) {
  var issues = [];
  CLICHE_PATTERNS.forEach(function (item) {
    if (item.pattern.test(text)) issues.push('Contains banned cliché: "' + item.label + '"');
  });
  PLACEHOLDER_PATTERNS.forEach(function (item) {
    if (item.pattern.test(text)) issues.push('Contains unresolved placeholder: "' + item.label + '"');
  });
  return issues;
}

function detectMinimumYearsRequirement_(text) {
  var value = String(text || '');
  var range = /(\d+)\s*(?:-to-|[-–—]|to)\s*(\d+)[\s-]*(?:years?|yrs?)\b/i.exec(value);
  if (range && range[1]) return Number(range[1]);
  var explicit =
    /(?:requires?|requiring|minimum|min\.?|at least)\s+(?:of\s+)?(\d+)\s*\+?[\s-]*(?:years?|yrs?)\b/i.exec(
      value
    );
  if (explicit && explicit[1]) return Number(explicit[1]);
  var plus = /\b(\d+)\s*\+\s*(?:years?|yrs?)\b/i.exec(value);
  if (plus && plus[1]) return Number(plus[1]);
  var trailing =
    /(\d+)\s*\+?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:experience\s+)?(?:required|minimum|mandatory)\b/i.exec(
      value
    );
  if (trailing && trailing[1]) return Number(trailing[1]);
  return null;
}

function formatEmailBody_(body, recruiterName, candidateName) {
  var candidate = candidateName || CANDIDATE_PROFILE.name;
  var escapedCandidate = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  var signoffPattern = new RegExp(
    '\\n*\\s*(?:best(?:\\s+regards)?|thanks|thank you|regards|warm regards|sincerely)[,!.]?\\s*\\n*\\s*(?:sarthak(?:\\s+kumbhar)?|' +
      escapedCandidate +
      ')?\\s*$',
    'i'
  );
  var text = String(body || '').replace(/\r\n?/g, '\n').trim();
  var firstRecruiterName = String(recruiterName || '').trim().split(/\s+/)[0] || '';
  var greetingName =
    !firstRecruiterName || /^(hiring|unknown|there)$/i.test(firstRecruiterName)
      ? 'there'
      : firstRecruiterName;
  text = text
    .replace(/^(hi|hello|dear)\s+[^,\n]+[,\n]\s*/i, '')
    .replace(signoffPattern, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) {
    return 'Hi ' + greetingName + ',\n\nBest,\n' + candidate;
  }
  return 'Hi ' + greetingName + ',\n\n' + text + '\n\nBest,\n' + candidate;
}

function normalizeDraftForSource_(draft, sourceText, recruiterName) {
  var minimumYears = detectMinimumYearsRequirement_(sourceText);
  var next = {};
  for (var key in draft) {
    if (Object.prototype.hasOwnProperty.call(draft, key)) next[key] = draft[key];
  }
  if (minimumYears !== null && minimumYears >= 5 && next.fit_score > 2) {
    next.fit_score = 2;
  }
  next.email_body = formatEmailBody_(next.email_body, recruiterName, CANDIDATE_PROFILE.name);
  return next;
}

function evaluateDraft_(draft, profile) {
  var issues = [];
  var subject = String(draft.email_subject || '').trim();
  var body = String(draft.email_body || '').trim();
  var linkedinNote = String(draft.linkedin_note || '').trim();
  var allText = subject + '\n' + body + '\n' + linkedinNote;
  var bodyAndNote = body + '\n' + linkedinNote;

  issues = issues.concat(findClichesAndPlaceholders_(allText));

  if (subject.length === 0) {
    issues.push('email_subject is empty');
  } else if (subject.length > 85) {
    issues.push('email_subject exceeds 85 chars (' + subject.length + ')');
  }

  var bodyWords = countWords_(body);
  if (bodyWords < 60) {
    issues.push('email_body is too short (' + bodyWords + ' words; minimum 60)');
  } else if (bodyWords > 130) {
    issues.push('email_body exceeds 130 words (' + bodyWords + ' words)');
  }

  if (linkedinNote.length < 30) {
    issues.push('linkedin_note is too short (' + linkedinNote.length + ' chars; minimum 30)');
  } else if (linkedinNote.length > 280) {
    issues.push('linkedin_note exceeds 280 chars (' + linkedinNote.length + ' chars)');
  }

  var normalizedBody = body.replace(/\r\n?/g, '\n');
  if (!/^(hi|hello|dear)\s+[^,\n]+,\n\s*\n/i.test(normalizedBody)) {
    issues.push('email_body must start with "Hi <Name>,\\n\\n"');
  }
  if (!/\n\s*\n/.test(normalizedBody)) {
    issues.push('email_body must use blank lines between paragraphs');
  }
  var paragraphBlocks = normalizedBody.split(/\n\s*\n/).filter(function (block) {
    return String(block || '').trim().length > 0;
  });
  if (paragraphBlocks.length < 5) {
    issues.push(
      'email_body must use 3 short body paragraphs (hook, micro-story, close) separated by blank lines'
    );
  }
  var expectedSignoff = 'Best,\n' + profile.name;
  if (normalizedBody.slice(-expectedSignoff.length) !== expectedSignoff) {
    issues.push('email_body must end with "Best,\\n' + profile.name + '"');
  }

  UNOWNED_SKILL_PATTERNS.forEach(function (item) {
    if (isSkillAllowed_(item.skillKey, profile.allowedSkills)) return;
    if (item.pattern.test(bodyAndNote)) {
      issues.push('Claims unowned skill not in profile.allowed_skills: "' + item.label + '"');
    }
  });

  var lowerBodyAndNote = bodyAndNote.toLowerCase();
  var hasProofPoint = PROOF_POINTS.some(function (anchor) {
    return lowerBodyAndNote.indexOf(anchor) !== -1;
  });
  if (!hasProofPoint) {
    issues.push('Missing genuine proof-point anchor (need one of: ' + PROOF_POINTS.join(', ') + ')');
  }

  return { passed: issues.length === 0, issues: issues };
}

// ---------------------------------------------------------------------------
// LLM drafting: Gemini primary -> Groq failover via UrlFetchApp
// ---------------------------------------------------------------------------

function buildSystemPrompt_(noticeLine, lwdDateIso) {
  var lwdParts = formatLwdParts_(lwdDateIso);
  var lwdShort = lwdParts.short || 'LWD';
  return [
    'You are writing concise, human micro-storytelling job outreach on behalf of the candidate below.',
    'Every email must read like a real person sharing one specific story, never a buzzword dump.',
    'STRICT RULES:',
    '- Return ONLY a valid JSON object with exact keys: recruiter_name, recruiter_email, company, role, location, market_track, fit_score, resume_track, email_subject, email_body, linkedin_note. No markdown fences or prose.',
    '- NEVER claim skills not in allowed_skills: ' + CANDIDATE_PROFILE.allowedSkills.join(', ') + '.',
    '- Do NOT mention Selenium, Cypress, Katalon, Appium, PyTorch, TensorFlow, Kubernetes, Terraform, Java, C#, Ruby, Golang, or Rust.',
    '- NEVER use clichés: delve, thrilled, thrilled to share, synergy, leverage, testament, I hope this email finds you well, passionate, rockstar, ninja, cutting-edge, game-changer, journey of a thousand miles, ever since I was, humbled, esteemed, robust.',
    '- NEVER leave placeholders like [name], [company], [role], {{...}}, undefined, null, or TBD.',
    '- Plain text only (no HTML, no bullet spam, no emojis).',
    '- STRICT ANTI-HALLUCINATION: NEVER invent fake product stories ("I have used your app for years"), fake familiarity, or guessed tech stacks that are absent from the job post. If the post is sparse, anchor Beat 1 cleanly on the exact role, company, and location.',
    '- NEVER claim "2 years of Playwright automation experience" or inflate durations.',
    '- Frame experience truthfully: 2+ years of manual/release QA testing Instagram across Android, iOS, web, and VR-Oculus is SEPARATE from hands-on Playwright + TypeScript E2E/API automation (Page Object Model, storage-state auth, custom fixtures, GitHub Actions CI) and live Dockerized full-stack experience (vivahvedh.com).',
    '- email_subject: recruiter-scannable, under 85 chars, pattern: "<Role> — Serving Notice (LWD ' + lwdShort + ') | ' + CANDIDATE_PROFILE.name + '".',
    '- If the job description or post clearly requires 5+ years of minimum experience, set fit_score to 2 or lower (candidate has ~2.5 years).',
    '- email_body: target 75-120 words, hard max 130 words. Use exactly 3 short body paragraphs separated by blank lines (a 3-beat micro-story arc):',
    '  BEAT 1 — Grounded personalization hook (1-2 sentences): anchor on a real detail from the job title, company, location, or post text (release speed, mobile/web scope, Playwright/API automation needs). No invented product stories or guessed stacks.',
    '  BEAT 2 — One real builder micro-story (2-3 sentences): tell one concise, authentic story from the candidate profile that matches the role instead of listing buzzwords. QA / Automation angle: 2+ years validating weekly releases across Android, iOS, foldables, web, and VR hardware, spotting manual regression bottlenecks, and building a Playwright + TypeScript UI/API framework (storageState, POM, GitHub Actions CI) to automate those flows cleanly. AI QA / Tooling angle (only when the post mentions AI/modern QA tooling): pair 2+ years of release QA with building an open-source Playwright-tested AI outreach tool with a deterministic quality gate so drafts cannot hallucinate skills.',
    '  BEAT 3 — Dynamic notice context & soft close (1-2 sentences): weave availability in naturally and end with a low-friction question.',
    '- Format email_body exactly as: "Hi <Name>,\\n\\n<Beat 1>\\n\\n<Beat 2>\\n\\n<Beat 3>\\n\\nBest,\\n' + CANDIDATE_PROFILE.name + '". Use blank lines between paragraphs; never return a single wall of text.',
    '- linkedin_note: target 200-265 characters (strictly <= 280 chars). Structure: "Hi <Name>," (or "Hi!") + specific role/company tie-in + one tight micro-story proof line + notice/availability + warm sign-off.',
    '- Include at least one concrete proof point from the profile (Playwright, Instagram, vivahvedh, TypeScript, Docker, or ISTQB).',
    '- Include availability naturally: "' + noticeLine + '".',
    '',
    'CANDIDATE PROFILE:',
    'Name: ' + CANDIDATE_PROFILE.name,
    'Location: ' + CANDIDATE_PROFILE.location,
    'Preferred locations: ' + CANDIDATE_PROFILE.preferredLocations.join(', '),
    'Summary: ' + CANDIDATE_PROFILE.summary,
  ].join('\n');
}

function buildSniperUserPrompt_(rawPost, regexEmail) {
  return [
    'Extract structured hiring lead details from this raw LinkedIn hiring post AND draft micro-storytelling outreach.',
    'Return ONLY a valid JSON object with exact keys:',
    'recruiter_name, recruiter_email, company, role, location, market_track, fit_score, resume_track, email_subject, email_body, linkedin_note.',
    'Beat 1 must anchor only on facts from the post (role, company, location, scope); never invent product usage or tech stack details.',
    'market_track MUST be one of: "India-Local", "India-Remote", "Global-Remote", "Intl-Relocation".',
    'resume_track MUST be one of: "SDET_PLAYWRIGHT", "AI_QA".',
    'fit_score MUST be an integer from 1 to 5.',
    regexEmail
      ? 'Regex-detected email in post: ' + regexEmail
      : 'No email detected by regex; leave recruiter_email as "" if absent.',
    '',
    'RAW LINKEDIN POST:',
    String(rawPost || '').trim(),
  ].join('\n');
}

function stripReasoningAndFences_(rawText) {
  var cleaned = String(rawText || '').replace(/[\s\S]*?<\/think>/gi, '').trim();
  var fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
  if (fenceMatch && fenceMatch[1]) cleaned = fenceMatch[1].trim();
  return cleaned;
}

function extractFirstJsonObject_(text) {
  var start = text.indexOf('{');
  if (start === -1) return null;
  var depth = 0;
  var inString = false;
  var escapeNext = false;
  for (var i = start; i < text.length; i += 1) {
    var ch = text.charAt(i);
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function extractJsonFromText_(rawText) {
  var cleaned = stripReasoningAndFences_(rawText);
  if (!cleaned) throw new Error('LLM returned empty content.');
  try {
    return JSON.parse(cleaned);
  } catch (firstError) {
    var candidate = extractFirstJsonObject_(cleaned);
    if (!candidate) throw new Error('No valid JSON object found in LLM response.');
    return JSON.parse(candidate);
  }
}

function readMessageContent_(payload) {
  var content = payload && payload.choices && payload.choices[0] &&
    payload.choices[0].message ? payload.choices[0].message.content : '';
  if (typeof content === 'string') return content;
  if (Object.prototype.toString.call(content) === '[object Array]') {
    return content.map(function (part) {
      return part && typeof part.text === 'string' ? part.text : '';
    }).join('').trim();
  }
  return '';
}

function callChatCompletion_(endpoint, apiKey, model, messages) {
  var response;
  try {
    response = UrlFetchApp.fetch(endpoint, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + apiKey },
      payload: JSON.stringify({ model: model, messages: messages, temperature: 0.3 }),
      muteHttpExceptions: true,
    });
  } catch (fetchErr) {
    throw new Error('Request failed for ' + model + ': ' + sanitizeError_(fetchErr));
  }
  var code = response.getResponseCode();
  var bodyText = response.getContentText();
  if (code < 200 || code >= 300) {
    var snippet = truncate_(String(bodyText || '').replace(/\s+/g, ' '), 200);
    throw new Error('HTTP ' + code + ' from ' + model + (snippet ? ': ' + snippet : ''));
  }
  var payload;
  try {
    payload = JSON.parse(bodyText);
  } catch (parseErr) {
    throw new Error('Invalid JSON response from ' + model);
  }
  var content = readMessageContent_(payload);
  if (!content) throw new Error('Empty message content from ' + model + '.');
  return content;
}

function normalizeDraft_(raw) {
  if (!raw || typeof raw !== 'object' || Object.prototype.toString.call(raw) === '[object Array]') {
    throw new Error('LLM output is not a JSON object.');
  }
  var fitScore = Number(raw.fit_score);
  if (!isFinite(fitScore) || Math.floor(fitScore) !== fitScore || fitScore < 1 || fitScore > 5) {
    throw new Error('fit_score must be an integer 1-5.');
  }
  var marketTrack = cleanString_(raw.market_track);
  if (MARKET_TRACKS.indexOf(marketTrack) === -1) {
    throw new Error('Invalid market_track: ' + marketTrack);
  }
  var resumeTrack = cleanString_(raw.resume_track);
  if (RESUME_TRACKS.indexOf(resumeTrack) === -1) {
    throw new Error('Invalid resume_track: ' + resumeTrack);
  }
  return {
    recruiter_name: cleanString_(raw.recruiter_name),
    recruiter_email: cleanString_(raw.recruiter_email).toLowerCase(),
    company: cleanString_(raw.company),
    role: cleanString_(raw.role),
    location: cleanString_(raw.location),
    market_track: marketTrack,
    fit_score: fitScore,
    resume_track: resumeTrack,
    email_subject: cleanString_(raw.email_subject),
    email_body: cleanString_(raw.email_body),
    linkedin_note: cleanString_(raw.linkedin_note),
  };
}

function draftHiringPost_(rawPost, runtimeConfig) {
  var props = getScriptProperties_();
  var now = new Date();
  var daysLeft = calculateDaysLeftToLwd_(runtimeConfig.lwdDate, now);
  var noticeLine = getNoticePeriodLine_(daysLeft, runtimeConfig.lwdDate);
  var regexEmail = extractEmailFromText_(rawPost);
  var messages = [
    { role: 'system', content: buildSystemPrompt_(noticeLine, runtimeConfig.lwdDate) },
    { role: 'user', content: buildSniperUserPrompt_(rawPost, regexEmail) },
  ];
  var tiers = [
    {
      providerUsed: 'gemini',
      modelUsed: cleanString_(props.getProperty('GEMINI_MODEL')) || GEMINI_MODEL,
      endpoint: GEMINI_ENDPOINT,
      apiKey: cleanString_(props.getProperty('GEMINI_API_KEY')),
    },
    {
      providerUsed: 'groq',
      modelUsed: cleanString_(props.getProperty('GROQ_MODEL')) || GROQ_MODEL,
      endpoint: GROQ_ENDPOINT,
      apiKey: cleanString_(props.getProperty('GROQ_API_KEY')),
    },
  ];

  var tierErrors = [];
  var bestParsed = null;

  for (var i = 0; i < tiers.length; i += 1) {
    var tier = tiers[i];
    if (!tier.apiKey) {
      tierErrors.push(tier.providerUsed + ': skipped (missing API key)');
      continue;
    }
    try {
      var content = callChatCompletion_(tier.endpoint, tier.apiKey, tier.modelUsed, messages);
      var rawDraft = normalizeDraft_(extractJsonFromText_(content));
      var draft = normalizeDraftForSource_(rawDraft, rawPost, rawDraft.recruiter_name);
      var gate = evaluateDraft_(draft, CANDIDATE_PROFILE);
      var candidate = {
        data: draft,
        gate: gate,
        providerUsed: tier.providerUsed,
        modelUsed: tier.modelUsed,
        regexEmail: regexEmail,
      };
      if (gate.passed) return candidate;
      if (!bestParsed) bestParsed = candidate;
      tierErrors.push(tier.providerUsed + ': quality gate failed (' + gate.issues.join('; ') + ')');
    } catch (tierErr) {
      tierErrors.push(tier.providerUsed + ': ' + sanitizeError_(tierErr));
    }
  }

  if (bestParsed) return bestParsed;
  throw new Error('All LLM tiers failed. Details: ' + tierErrors.join(' | '));
}

// ---------------------------------------------------------------------------
// Telegram API helpers and message formatting
// ---------------------------------------------------------------------------

function telegramApi_(method, payload) {
  var token = getRequiredScriptProperty_('TELEGRAM_BOT_TOKEN');
  var response;
  try {
    response = UrlFetchApp.fetch(TELEGRAM_API_BASE + token + '/' + method, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload || {}),
      muteHttpExceptions: true,
    });
  } catch (fetchErr) {
    throw new Error('Telegram ' + method + ' request failed: ' + sanitizeError_(fetchErr));
  }
  var code = response.getResponseCode();
  var parsed = {};
  try {
    parsed = JSON.parse(response.getContentText());
  } catch (parseErr) {
    parsed = {};
  }
  if (code < 200 || code >= 300 || parsed.ok !== true) {
    var description = parsed && parsed.description ? String(parsed.description) : 'HTTP ' + code;
    throw new Error('Telegram ' + method + ' failed: ' + description);
  }
  return parsed.result;
}

function sendTelegramMessage_(chatId, text, replyMarkup) {
  var payload = {
    chat_id: chatId,
    text: truncate_(String(text || ''), 4000) || ' ',
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegramApi_('sendMessage', payload);
}

function answerCallbackQuery_(callbackQueryId, text, showAlert) {
  if (!callbackQueryId) return;
  try {
    telegramApi_('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      text: truncate_(text || '', 180),
      show_alert: !!showAlert,
    });
  } catch (err) {
    Logger.log('[answerCallbackQuery] ' + sanitizeError_(err));
  }
}

function editMessageText_(chatId, messageId, text) {
  if (!chatId || !messageId) return;
  try {
    telegramApi_('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: truncate_(String(text || ''), 3900),
      reply_markup: { inline_keyboard: [] },
    });
  } catch (err) {
    var message = sanitizeError_(err);
    if (message.indexOf('message is not modified') === -1) {
      Logger.log('[editMessageText] ' + message);
    }
  }
}

function formatClock_(hour, minute) {
  var suffix = hour >= 12 ? 'PM' : 'AM';
  var displayHour = hour % 12 === 0 ? 12 : hour % 12;
  var displayMinute = minute < 10 ? '0' + minute : String(minute);
  return displayHour + ':' + displayMinute + ' ' + suffix;
}

function getHelpText_() {
  return [
    'Signal Outreach Agent mobile bot',
    '',
    'Paste a raw LinkedIn hiring post to extract the lead, run the quality gate, and draft email + LinkedIn note.',
    '/next - show the next READY_FOR_REVIEW lead with Approve / Send Now / Skip buttons',
    "/status - today's sent count vs cap, dry-run state, days left to LWD, and queue counts",
    '/help - this message',
    '',
    'Approved leads are sent one at a time by the 15-minute cloud sender between ' +
      formatClock_(SEND_WINDOW_START_HOUR, SEND_WINDOW_START_MINUTE) + ' and ' +
      formatClock_(SEND_WINDOW_END_HOUR, SEND_WINDOW_END_MINUTE) + ' IST.',
  ].join('\n');
}

function buildInlineKeyboard_(rowIndex) {
  return {
    inline_keyboard: [[
      { text: 'Approve', callback_data: 'approve:' + rowIndex },
      { text: 'Send Now', callback_data: 'send:' + rowIndex },
      { text: 'Skip', callback_data: 'skip:' + rowIndex },
    ]],
  };
}

function formatLeadMessage_(lead, heading) {
  var note = String(lead.linkedin_note || '');
  return [
    heading,
    'Row #' + lead.rowIndex + ' | ' + (lead.lead_id || '-') + ' | ' + (lead.status || 'NEW'),
    'Company: ' + (lead.company || 'Unknown Company'),
    'Role: ' + (lead.role || 'QA / SDET'),
    'Location: ' + (lead.location || '-'),
    'Recruiter: ' + (lead.recruiter_name || '-') + ' <' + (lead.recruiter_email || 'no email') + '>',
    'Fit: ' + (lead.fit_score || '-') + '/5 | Resume: ' + (lead.resume_track || '-') +
      ' | Eval: ' + (lead.eval_status || '-'),
    'Market: ' + (lead.market_track || '-'),
    '',
    'Subject: ' + (lead.email_subject || '(empty)'),
    '',
    'Email body:',
    lead.email_body || '(empty)',
    '',
    'LinkedIn note (copy) [' + note.length + '/280 chars]:',
    note || '(empty)',
  ].join('\n');
}

var APPROVE_ALLOWED_STATUSES_ = {
  READY_FOR_REVIEW: true,
  NEEDS_MANUAL_EDIT: true,
  FAILED: true,
  DRY_RUN_SENT: true,
};

var SEND_ALLOWED_STATUSES_ = {
  READY_FOR_REVIEW: true,
  APPROVED: true,
  NEEDS_MANUAL_EDIT: true,
  FAILED: true,
  DRY_RUN_SENT: true,
  LINKEDIN_SENT: true,
};

var SKIP_BLOCKED_STATUSES_ = {
  SENT: true,
  SENDING: true,
  SKIPPED: true,
  INTERVIEW: true,
};

var NO_EMAIL_EXTRACTED_MESSAGE_ =
  'No recruiter email was extracted for this lead. Add a valid email in the Leads sheet before approving or sending.';

// ---------------------------------------------------------------------------
// Telegram command handlers
// ---------------------------------------------------------------------------

function handleStatusCommand_(chatId) {
  var now = new Date();
  var runtimeConfig = getRuntimeConfig_();
  var daysLeft = calculateDaysLeftToLwd_(runtimeConfig.lwdDate, now);
  var sentToday = countEmailsSentToday_(now);
  var leads = getAllLeads_();
  var readyCount = 0;
  var approvedCount = 0;
  for (var i = 0; i < leads.length; i += 1) {
    var status = String(leads[i].status || '').trim().toUpperCase();
    if (status === 'READY_FOR_REVIEW') readyCount += 1;
    if (status === 'APPROVED' && isValidEmailFormat_(leads[i].recruiter_email)) approvedCount += 1;
  }
  var lines = [
    'Signal Outreach status',
    'Sent today: ' + sentToday + ' / ' + runtimeConfig.dailyCap,
    'DRY RUN: ' + (runtimeConfig.dryRun ? 'ON' : 'OFF (LIVE)'),
    'Days left to LWD: ' + (daysLeft !== null ? daysLeft : 'unknown') +
      ' (' + runtimeConfig.lwdDate + ')',
    'READY_FOR_REVIEW: ' + readyCount,
    'APPROVED: ' + approvedCount,
  ];
  sendTelegramMessage_(chatId, lines.join('\n'));
}

function handleNextCommand_(chatId) {
  var leads = getAllLeads_();
  var nextLead = null;
  for (var i = 0; i < leads.length; i += 1) {
    if (String(leads[i].status || '').trim().toUpperCase() === 'READY_FOR_REVIEW') {
      nextLead = leads[i];
      break;
    }
  }
  if (!nextLead) {
    sendTelegramMessage_(
      chatId,
      'No READY_FOR_REVIEW leads right now. Run "Process 5 New Leads" on the dashboard or paste a hiring post here.'
    );
    return;
  }
  sendTelegramMessage_(
    chatId,
    formatLeadMessage_(nextLead, 'Next lead for review'),
    buildInlineKeyboard_(nextLead.rowIndex)
  );
}

// ---------------------------------------------------------------------------
// Hiring-post ingestion (Telegram message -> LLM -> quality gate -> Sheets)
// ---------------------------------------------------------------------------

var SNIPER_POST_TEXT_REQUIRED_MESSAGE =
  "Please paste the actual job post text (not just the LinkedIn link) so the AI doesn't guess company/role details.";

var URL_IN_TEXT = /\b(?:https?:\/\/|www\.)[^\s]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s]*/gi;

function extractNonUrlPostText_(rawPost) {
  return String(rawPost || '')
    .replace(URL_IN_TEXT, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s|:;,.!?()<>-]+|[\s|:;,.!?()<>-]+$/g, '')
    .trim();
}

function validateHiringPostText_(rawPost) {
  return extractNonUrlPostText_(rawPost).length < 15 ? SNIPER_POST_TEXT_REQUIRED_MESSAGE : null;
}

function handleHiringPost_(chatId, rawPost) {
  var postTextError = validateHiringPostText_(rawPost);
  if (postTextError) {
    sendTelegramMessage_(chatId, postTextError);
    return;
  }
  var runtimeConfig = getRuntimeConfig_();
  var drafted = draftHiringPost_(rawPost, runtimeConfig);
  var draft = drafted.data;
  var gate = drafted.gate;

  var recruiterEmail = String(draft.recruiter_email || drafted.regexEmail || '')
    .trim()
    .toLowerCase();
  var emailInvalid = false;
  var emailInvalidNote = '';
  if (recruiterEmail && !isValidEmailFormat_(recruiterEmail)) {
    emailInvalid = true;
    emailInvalidNote = 'Invalid email format: ' + recruiterEmail;
  }

  var status;
  if (emailInvalid) {
    status = 'INVALID_EMAIL';
  } else if (draft.fit_score < 3) {
    status = 'SKIPPED_LOW_FIT';
  } else if (gate.passed) {
    status = 'READY_FOR_REVIEW';
  } else {
    status = 'NEEDS_MANUAL_EDIT';
  }

  var company = draft.company || 'Unknown Company';
  var role = draft.role || 'QA / SDET';
  var evalStatus = gate.passed ? 'PASS' : 'FAIL: ' + gate.issues.join('; ');
  var compactPost = String(rawPost || '').replace(/\s+/g, ' ').trim();
  var postSnippet = compactPost.length > 300 ? compactPost.slice(0, 297) + '...' : compactPost;
  var notes = [emailInvalidNote, postSnippet].filter(function (part) {
    return !!part;
  }).join(' | ');

  var leadFields = {
    lead_id: '',
    source: 'linkedin_post_sniper',
    market_track: draft.market_track,
    company: company,
    role: role,
    location: draft.location,
    job_url: '',
    recruiter_name: draft.recruiter_name,
    recruiter_email: recruiterEmail,
    linkedin_url: '',
    fit_score: String(draft.fit_score),
    resume_track: draft.resume_track,
    email_subject: draft.email_subject,
    email_body: draft.email_body,
    linkedin_note: draft.linkedin_note,
    eval_status: evalStatus,
    status: status,
    sent_at: '',
    followup_count: '0',
    replied: '',
    notes: notes,
  };

  var existingLeads = getAllLeads_();
  var duplicate = findDuplicateLead_(leadFields, existingLeads);
  if (duplicate) {
    appendOutreachLog_({
      lead_id: duplicate.lead_id || 'DUPLICATE',
      channel: 'sniper',
      recipient: recruiterEmail,
      action: 'TELEGRAM_SNIPER_DUPLICATE_SKIPPED',
      provider_used: drafted.providerUsed + ':' + drafted.modelUsed,
      error_message: '',
    });
    sendTelegramMessage_(
      chatId,
      'Duplicate skipped - already in Leads at row #' + duplicate.rowIndex + ': ' +
        (duplicate.company || 'Unknown Company') + ' - ' + (duplicate.role || 'QA / SDET') +
        ' (status: ' + (duplicate.status || 'NEW') + ').'
    );
    return;
  }

  leadFields.lead_id = 'LEAD-' + Utilities.getUuid().slice(0, 8).toUpperCase();
  var rowIndex = appendLeadRow_(leadFields);

  appendOutreachLog_({
    lead_id: leadFields.lead_id,
    channel: 'sniper',
    recipient: recruiterEmail,
    action: 'TELEGRAM_INGEST status=' + status + ' score=' + draft.fit_score,
    provider_used: drafted.providerUsed + ':' + drafted.modelUsed,
    error_message: emailInvalidNote || (gate.passed ? '' : gate.issues.join('; ')),
  });
  syncDailyMetricsSafely_(new Date());

  var savedLead = { rowIndex: rowIndex };
  for (var i = 0; i < LEADS_COLUMNS.length; i += 1) {
    savedLead[LEADS_COLUMNS[i]] = leadFields[LEADS_COLUMNS[i]] || '';
  }

  sendTelegramMessage_(
    chatId,
    formatLeadMessage_(savedLead, 'Drafted lead from hiring post'),
    buildInlineKeyboard_(rowIndex)
  );
}

// ---------------------------------------------------------------------------
// Inline keyboard callback handler
// ---------------------------------------------------------------------------

function handleCallbackQuery_(callbackQuery) {
  var callbackId = callbackQuery && callbackQuery.id;
  var message = callbackQuery && callbackQuery.message ? callbackQuery.message : {};
  var chatId = message.chat && message.chat.id;
  var messageId = message.message_id;
  var data = cleanString_(callbackQuery && callbackQuery.data);
  var match = /^(approve|send|skip):(\d+)$/.exec(data);
  if (!match) {
    answerCallbackQuery_(callbackId, 'Unknown action.');
    return;
  }

  var action = match[1];
  var rowIndex = parseInt(match[2], 10);
  if (!isValidRowIndex_(rowIndex)) {
    answerCallbackQuery_(callbackId, 'Invalid row index.');
    return;
  }

  try {
    var lead = findLeadByRowIndex_(rowIndex);
    if (!lead) {
      answerCallbackQuery_(callbackId, 'Lead row not found.');
      editMessageText_(chatId, messageId, 'Lead row #' + rowIndex + ' no longer exists in Leads.');
      return;
    }
    var label = (lead.company || 'Unknown Company') + ' - ' + (lead.role || 'QA / SDET');
    var currentStatus = String(lead.status || '').trim().toUpperCase();

    if (action === 'approve') {
      if (currentStatus === 'SENT' || currentStatus === 'SENDING' || currentStatus === 'LINKEDIN_SENT') {
        answerCallbackQuery_(callbackId, 'Lead is already ' + currentStatus + '.');
        editMessageText_(chatId, messageId, 'Row #' + rowIndex + ' is already ' + currentStatus + ': ' + label);
        return;
      }
      if (!isValidEmailFormat_(lead.recruiter_email)) {
        answerCallbackQuery_(callbackId, NO_EMAIL_EXTRACTED_MESSAGE_, true);
        editMessageText_(
          chatId,
          messageId,
          'Cannot approve row #' + rowIndex + ': ' + NO_EMAIL_EXTRACTED_MESSAGE_ +
            '\nStatus kept as ' + (currentStatus || 'READY_FOR_REVIEW') + ': ' + label
        );
        return;
      }
      if (!APPROVE_ALLOWED_STATUSES_[currentStatus]) {
        answerCallbackQuery_(callbackId, 'Lead cannot be approved from status ' + (currentStatus || 'EMPTY') + '.');
        editMessageText_(
          chatId,
          messageId,
          'Row #' + rowIndex + ' cannot be approved from status ' + (currentStatus || 'EMPTY') + ': ' + label
        );
        return;
      }
      updateLeadRow_(rowIndex, { status: 'APPROVED' });
      answerCallbackQuery_(callbackId, 'Approved');
      editMessageText_(
        chatId,
        messageId,
        'Approved row #' + rowIndex + ': ' + label + '\nQueued for the spaced cloud sender.'
      );
      return;
    }

    if (action === 'skip') {
      if (SKIP_BLOCKED_STATUSES_[currentStatus]) {
        answerCallbackQuery_(callbackId, 'Lead is already ' + currentStatus + '.');
        editMessageText_(chatId, messageId, 'Row #' + rowIndex + ' is already ' + currentStatus + ': ' + label);
        return;
      }
      updateLeadRow_(rowIndex, { status: 'SKIPPED' });
      answerCallbackQuery_(callbackId, 'Skipped');
      editMessageText_(chatId, messageId, 'Skipped row #' + rowIndex + ': ' + label);
      return;
    }

    // action === 'send'
    if (currentStatus === 'SENT' || currentStatus === 'SENDING') {
      answerCallbackQuery_(callbackId, 'Lead is already ' + currentStatus + '.');
      editMessageText_(chatId, messageId, 'Row #' + rowIndex + ' is already ' + currentStatus + ': ' + label);
      return;
    }
    if (!SEND_ALLOWED_STATUSES_[currentStatus]) {
      answerCallbackQuery_(callbackId, 'Lead cannot be sent from status ' + (currentStatus || 'EMPTY') + '.');
      editMessageText_(
        chatId,
        messageId,
        'Row #' + rowIndex + ' cannot be sent from status ' + (currentStatus || 'EMPTY') + ': ' + label
      );
      return;
    }
    if (!isValidEmailFormat_(lead.recruiter_email)) {
      answerCallbackQuery_(callbackId, NO_EMAIL_EXTRACTED_MESSAGE_, true);
      editMessageText_(
        chatId,
        messageId,
        'Cannot send row #' + rowIndex + ': ' + NO_EMAIL_EXTRACTED_MESSAGE_ +
          '\nStatus kept as ' + (currentStatus || 'READY_FOR_REVIEW') + ': ' + label
      );
      return;
    }
    try {
      var result = sendEmailForRow(rowIndex);
      answerCallbackQuery_(callbackId, result.dryRun ? 'Dry-run sent' : 'Sent');
      editMessageText_(
        chatId,
        messageId,
        (result.dryRun ? 'Dry-run sent' : 'Sent') + ' row #' + rowIndex + ': ' + label +
          '\nDelivered to: ' + result.deliveredTo
      );
    } catch (sendErr) {
      var sendMessage = sanitizeError_(sendErr);
      Logger.log('[callback send] ' + sendMessage);
      answerCallbackQuery_(callbackId, 'Send failed: ' + truncate_(sendMessage, 150), true);
      editMessageText_(
        chatId,
        messageId,
        'Send failed for row #' + rowIndex + ': ' + label + '\n' + truncate_(sendMessage, 300)
      );
    }
  } catch (err) {
    var errorMessage = sanitizeError_(err);
    Logger.log('[callback] ' + errorMessage);
    answerCallbackQuery_(callbackId, 'Error: ' + truncate_(errorMessage, 150), true);
    editMessageText_(chatId, messageId, 'Action failed for row #' + rowIndex + ': ' + truncate_(errorMessage, 300));
  }
}

// ---------------------------------------------------------------------------
// Webhook entry point
// ---------------------------------------------------------------------------

function handleMessage_(message) {
  var chatId = message && message.chat ? message.chat.id : null;
  var rawText = cleanString_(message && message.text);
  if (!chatId || !rawText) return;

  if (rawText.charAt(0) === '/') {
    var command = rawText.split(/\s+/)[0].toLowerCase().split('@')[0];
    try {
      if (command === '/status') {
        handleStatusCommand_(chatId);
      } else if (command === '/next') {
        handleNextCommand_(chatId);
      } else if (command === '/start' || command === '/help') {
        sendTelegramMessage_(chatId, getHelpText_());
      } else {
        sendTelegramMessage_(chatId, 'Unknown command. Use /next, /status, or /help. Paste a LinkedIn hiring post to draft a lead.');
      }
    } catch (err) {
      var commandError = sanitizeError_(err);
      Logger.log('[command ' + command + '] ' + commandError);
      try {
        sendTelegramMessage_(chatId, 'Command failed: ' + truncate_(commandError, 300));
      } catch (notifyErr) {
        Logger.log('[notify] ' + sanitizeError_(notifyErr));
      }
    }
    return;
  }

  if (rawText.length < 15) {
    sendTelegramMessage_(chatId, SNIPER_POST_TEXT_REQUIRED_MESSAGE);
    return;
  }

  try {
    handleHiringPost_(chatId, rawText);
  } catch (err) {
    var postError = sanitizeError_(err);
    Logger.log('[hiring-post] ' + postError);
    try {
      sendTelegramMessage_(chatId, 'Could not draft that post: ' + truncate_(postError, 300));
    } catch (notifyErr) {
      Logger.log('[notify] ' + sanitizeError_(notifyErr));
    }
  }
}

function extractChatIdFromUpdate_(update) {
  if (!update || typeof update !== 'object') return null;
  if (update.message && update.message.chat && update.message.chat.id !== undefined) {
    return update.message.chat.id;
  }
  if (update.callback_query && update.callback_query.message &&
      update.callback_query.message.chat &&
      update.callback_query.message.chat.id !== undefined) {
    return update.callback_query.message.chat.id;
  }
  return null;
}

function doPost(e) {
  try {
    var rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '';
    var update = rawBody ? JSON.parse(rawBody) : {};

    // Deduplicate Telegram retries before doing any work. Cache for 6 hours.
    if (update && update.update_id !== undefined && update.update_id !== null) {
      var updateCacheKey = 'tg_upd_' + update.update_id;
      try {
        var cache = CacheService.getScriptCache();
        if (cache.get(updateCacheKey)) {
          return HtmlService.createHtmlOutput('OK');
        }
        cache.put(updateCacheKey, '1', 21600);
      } catch (cacheErr) {
        Logger.log('[doPost] Update dedupe cache unavailable: ' + sanitizeError_(cacheErr));
      }
    }

    var chatId = extractChatIdFromUpdate_(update);

    var allowedChatId = '';
    try {
      allowedChatId = getRequiredScriptProperty_('ALLOWED_CHAT_ID');
    } catch (configErr) {
      allowedChatId = '';
    }

    // Security lock: silently return HTTP 200 for any other chat or malformed update.
    if (chatId === null || chatId === undefined || !allowedChatId ||
        String(chatId) !== String(allowedChatId)) {
      return HtmlService.createHtmlOutput('OK');
    }

    if (update.callback_query) {
      handleCallbackQuery_(update.callback_query);
    } else if (update.message && typeof update.message.text === 'string') {
      handleMessage_(update.message);
    }
    return HtmlService.createHtmlOutput('OK');
  } catch (err) {
    Logger.log('[doPost] ' + sanitizeError_(err));
    return HtmlService.createHtmlOutput('OK');
  }
}

function doGet() {
  return ContentService.createTextOutput('Signal Outreach mobile bot webhook is running.');
}

// ---------------------------------------------------------------------------
// Gmail sender (shared by immediate "Send Now" and the 15-minute trigger)
// ---------------------------------------------------------------------------

function isWithinSendWindow_(now) {
  var startMinutes = SEND_WINDOW_START_HOUR * 60 + SEND_WINDOW_START_MINUTE;
  var endMinutes = SEND_WINDOW_END_HOUR * 60 + SEND_WINDOW_END_MINUTE;
  var formatted = Utilities.formatDate(now, TIMEZONE, 'HH:mm');
  var parts = formatted.split(':');
  var currentMinutes = parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
  return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
}

function findNextApprovedLead_() {
  var leads = getAllLeads_();
  for (var i = 0; i < leads.length; i += 1) {
    var lead = leads[i];
    if (String(lead.status || '').trim().toUpperCase() === 'APPROVED' &&
        isValidEmailFormat_(lead.recruiter_email)) {
      return lead;
    }
  }
  return null;
}

function sendEmailForRowInternal_(rowIndex, now, runtimeConfigOverride) {
  if (!isValidRowIndex_(rowIndex)) {
    throw new Error('Invalid rowIndex: ' + rowIndex + '. Must be an integer >= 2.');
  }
  var lead = findLeadByRowIndex_(rowIndex);
  if (!lead) throw new Error('Lead at row #' + rowIndex + ' not found.');

  var runtimeConfig = runtimeConfigOverride || getRuntimeConfig_();
  var originalRecipient = String(lead.recruiter_email || '').trim();
  if (!originalRecipient) {
    throw new Error(
      'Lead ' + (lead.lead_id || rowIndex) + ' has no recruiter_email. ' + NO_EMAIL_EXTRACTED_MESSAGE_
    );
  }
  if (!isValidEmailFormat_(originalRecipient)) {
    throw new Error(
      'Lead ' + (lead.lead_id || rowIndex) + ' has an invalid recruiter_email: ' + originalRecipient
    );
  }
  var subject = String(lead.email_subject || '').trim();
  var body = String(lead.email_body || '').trim();
  if (!subject || !body) {
    throw new Error('Lead ' + (lead.lead_id || rowIndex) + ' is missing email subject or body.');
  }
  var currentStatus = String(lead.status || '').trim().toUpperCase();
  if (currentStatus === 'SENDING') {
    throw new Error('Lead ' + (lead.lead_id || rowIndex) + ' is already SENDING.');
  }
  if (!SEND_ALLOWED_STATUSES_[currentStatus]) {
    throw new Error(
      'Lead ' + (lead.lead_id || rowIndex) + ' cannot be sent from status ' + (currentStatus || 'EMPTY') + '.'
    );
  }

  var sentToday = countEmailsSentToday_(now);
  if (!runtimeConfig.dryRun && sentToday >= runtimeConfig.dailyCap) {
    throw new Error('Daily email cap reached (' + sentToday + '/' + runtimeConfig.dailyCap + ').');
  }

  var props = getScriptProperties_();
  var deliveredTo = originalRecipient;
  var finalSubject = subject;
  if (runtimeConfig.dryRun) {
    var testRecipient = cleanString_(props.getProperty('TEST_RECIPIENT_EMAIL'));
    if (!testRecipient) {
      throw new Error('dry_run is ON, but TEST_RECIPIENT_EMAIL is missing from Script Properties.');
    }
    deliveredTo = testRecipient;
    finalSubject = '[DRY RUN -> ' + originalRecipient + '] ' + subject;
  }

  var resumeDriveFileId = cleanString_(props.getProperty('RESUME_DRIVE_FILE_ID'));
  if (!resumeDriveFileId) {
    throw new Error('RESUME_DRIVE_FILE_ID is missing from Script Properties.');
  }
  var resumeFile;
  try {
    resumeFile = DriveApp.getFileById(resumeDriveFileId);
  } catch (driveErr) {
    throw new Error('Could not open RESUME_DRIVE_FILE_ID in Google Drive.');
  }
  var attachmentBlob = resumeFile.getBlob().setName(RESUME_ATTACHMENT_FILENAME);

  // Idempotency lock: flip to SENDING before handing off to MailApp.
  updateLeadRow_(rowIndex, { status: 'SENDING' });

  try {
    MailApp.sendEmail({
      to: deliveredTo,
      subject: finalSubject,
      body: body,
      attachments: [attachmentBlob],
    });
  } catch (sendErr) {
    var message = sanitizeError_(sendErr);
    try {
      updateLeadRow_(rowIndex, {
        status: 'FAILED',
        notes: appendNote_(lead.notes, 'Send error: ' + truncate_(message, 200)),
      });
    } catch (updateErr) {
      Logger.log('[sender] Failed to mark row FAILED: ' + sanitizeError_(updateErr));
    }
    try {
      appendOutreachLog_({
        lead_id: lead.lead_id,
        channel: 'email',
        recipient: deliveredTo,
        action: 'EMAIL_FAILED',
        provider_used: MAIL_PROVIDER,
        error_message: truncate_(message, 400),
      });
    } catch (logErr) {
      Logger.log('[sender] Failed to log EMAIL_FAILED: ' + sanitizeError_(logErr));
    }
    throw new Error('Send failed: ' + message);
  }

  // MailApp accepted the message. Never mark the row FAILED from post-send bookkeeping.
  var sentAt = now.toISOString();
  var finalStatus = runtimeConfig.dryRun ? 'DRY_RUN_SENT' : 'SENT';
  try {
    if (runtimeConfig.dryRun) {
      updateLeadRow_(rowIndex, { status: 'DRY_RUN_SENT' });
      appendOutreachLog_({
        lead_id: lead.lead_id,
        channel: 'email',
        recipient: deliveredTo,
        action: 'EMAIL_DRY_RUN',
        provider_used: MAIL_PROVIDER,
        error_message: 'original_recipient=' + originalRecipient,
      });
    } else {
      updateLeadRow_(rowIndex, { status: 'SENT', sent_at: sentAt });
      appendOutreachLog_({
        lead_id: lead.lead_id,
        channel: 'email',
        recipient: deliveredTo,
        action: 'EMAIL_SENT',
        provider_used: MAIL_PROVIDER,
        error_message: '',
      });
    }
  } catch (bookkeepingErr) {
    Logger.log('[sender] Post-send bookkeeping failed: ' + sanitizeError_(bookkeepingErr));
    try {
      updateLeadRow_(
        rowIndex,
        runtimeConfig.dryRun ? { status: 'DRY_RUN_SENT' } : { status: 'SENT', sent_at: sentAt }
      );
    } catch (retryErr) {
      Logger.log('[sender] Failed to finalize status ' + finalStatus + ': ' + sanitizeError_(retryErr));
    }
  }
  syncDailyMetricsSafely_(now || new Date());

  return {
    ok: true,
    rowIndex: rowIndex,
    leadId: lead.lead_id || '',
    company: lead.company || 'Unknown Company',
    role: lead.role || 'QA / SDET',
    dryRun: runtimeConfig.dryRun,
    status: finalStatus,
    deliveredTo: deliveredTo,
    originalRecipient: originalRecipient,
    subject: finalSubject,
  };
}

/**
 * Immediate send used by the Telegram "Send Now" button. Respects dry_run,
 * the daily cap, and the row-level SENDING idempotency lock.
 */
function sendEmailForRow(rowIndex) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    throw new Error('Another sender is busy. Try again shortly.');
  }
  try {
    return sendEmailForRowInternal_(rowIndex, new Date(), null);
  } finally {
    lock.releaseLock();
  }
}

/**
 * 15-minute installable time trigger. Sends at most one APPROVED lead per run
 * during the IST send window, respecting daily_email_cap and dry_run.
 */
function processOneApprovedEmail() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('[sender] Lock busy - skipped this trigger tick.');
    return { status: 'locked' };
  }

  try {
    var now = new Date();
    if (!isWithinSendWindow_(now)) {
      return { status: 'outside_window' };
    }

    var runtimeConfig = getRuntimeConfig_();
    var sentToday = countEmailsSentToday_(now);
    if (!runtimeConfig.dryRun && sentToday >= runtimeConfig.dailyCap) {
      Logger.log('[sender] Daily email cap reached (' + sentToday + '/' + runtimeConfig.dailyCap + ').');
      return { status: 'cap_reached', sentToday: sentToday, dailyCap: runtimeConfig.dailyCap };
    }

    var lead = findNextApprovedLead_();
    if (!lead) {
      return { status: 'no_approved' };
    }

    var result = sendEmailForRowInternal_(lead.rowIndex, now, runtimeConfig);
    var sentAfter = countEmailsSentToday_(new Date());
    var confirmation =
      'Sent ' + sentAfter + '/' + runtimeConfig.dailyCap + ': ' +
      (lead.company || 'Unknown Company') + ' - ' + (lead.role || 'QA / SDET') +
      (result.dryRun ? ' (DRY RUN)' : '');

    try {
      sendTelegramMessage_(getRequiredScriptProperty_('ALLOWED_CHAT_ID'), confirmation);
    } catch (notifyErr) {
      Logger.log('[sender] Telegram confirmation failed: ' + sanitizeError_(notifyErr));
    }

    return {
      status: 'sent',
      rowIndex: lead.rowIndex,
      leadId: lead.lead_id || '',
      dryRun: result.dryRun,
      sentToday: sentAfter,
      dailyCap: runtimeConfig.dailyCap,
    };
  } catch (err) {
    var errorMessage = sanitizeError_(err);
    Logger.log('[sender] ' + errorMessage);
    return { status: 'error', error: errorMessage };
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// One-click setup helpers (run from the Apps Script editor)
// ---------------------------------------------------------------------------

/**
 * Registers the deployed Web App /exec URL with Telegram. Pass the URL directly:
 *   setWebhook('https://script.google.com/macros/s/.../exec')
 * or store it in the optional Script Property WEBAPP_URL and call setWebhook().
 */
function setWebhook(webAppUrl) {
  var props = getScriptProperties_();
  var url = cleanString_(webAppUrl) || cleanString_(props.getProperty('WEBAPP_URL'));
  if (!/^https:\/\//i.test(url)) {
    throw new Error(
      'Provide the deployed Web App /exec URL: setWebhook("https://script.google.com/macros/s/.../exec") or set the optional Script Property WEBAPP_URL.'
    );
  }
  var result = telegramApi_('setWebhook', {
    url: url,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  });
  Logger.log('Telegram webhook set successfully.');
  return result;
}

/**
 * Logs a checklist of required Script Properties, sheet tabs/headers, Drive
 * access, and Telegram connectivity. Never logs secret values.
 */
function checkSetup() {
  var lines = [];
  var failures = 0;

  function record(ok, label) {
    lines.push((ok ? 'OK   ' : 'FAIL ') + label);
    if (!ok) failures += 1;
  }

  var props = getScriptProperties_();
  REQUIRED_SCRIPT_PROPERTIES.forEach(function (key) {
    record(!!cleanString_(props.getProperty(key)), 'Script Property ' + key + ' is set');
  });

  var spreadsheet = null;
  try {
    spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  } catch (sheetErr) {
    spreadsheet = null;
  }
  record(!!spreadsheet, 'Script is bound to a spreadsheet');

  if (spreadsheet) {
    [LEADS_TAB, OUTREACH_LOG_TAB, CONFIG_TAB].forEach(function (tab) {
      record(!!spreadsheet.getSheetByName(tab), 'Sheet tab "' + tab + '" exists');
    });

    var metricsSheet = spreadsheet.getSheetByName(DAILY_METRICS_TAB);
    if (!metricsSheet) {
      lines.push('INFO Sheet tab "' + DAILY_METRICS_TAB + '" will be created automatically on first sync');
    } else {
      record(true, 'Sheet tab "' + DAILY_METRICS_TAB + '" exists');
      var metricsHeader = metricsSheet
        .getRange(1, 1, 1, DAILY_METRICS_COLUMNS.length)
        .getValues()[0]
        .map(stringifyCell_);
      record(
        metricsHeader.every(function (value, index) {
          return value.trim() === DAILY_METRICS_COLUMNS[index];
        }),
        'Daily_Metrics header row matches the expected 7 columns (A:G)'
      );
    }

    var leadsSheet = spreadsheet.getSheetByName(LEADS_TAB);
    if (leadsSheet) {
      var leadHeader = leadsSheet
        .getRange(1, 1, 1, LEADS_COLUMNS.length)
        .getValues()[0]
        .map(stringifyCell_);
      record(
        leadHeader.every(function (value, index) {
          return value.trim() === LEADS_COLUMNS[index];
        }),
        'Leads header row matches the expected 21 columns (A:U)'
      );
    }

    var logSheet = spreadsheet.getSheetByName(OUTREACH_LOG_TAB);
    if (logSheet) {
      var logHeader = logSheet
        .getRange(1, 1, 1, OUTREACH_LOG_COLUMNS.length)
        .getValues()[0]
        .map(stringifyCell_);
      record(
        logHeader.every(function (value, index) {
          return value.trim() === OUTREACH_LOG_COLUMNS[index];
        }),
        'Outreach_Log header row matches the expected 7 columns (A:G)'
      );
    }

    var configSheet = spreadsheet.getSheetByName(CONFIG_TAB);
    if (configSheet) {
      var config = getConfigMap_();
      record(!!config['lwd_date'], 'Config has lwd_date');
      record(!!config['daily_email_cap'], 'Config has daily_email_cap');
      var dryRunValue = cleanString_(config['dry_run']);
      lines.push(
        'INFO Config dry_run: ' +
          (dryRunValue ? 'set to "' + dryRunValue + '"' : 'missing (defaults to TRUE dry-run)')
      );
    }
  }

  var resumeDriveFileId = cleanString_(props.getProperty('RESUME_DRIVE_FILE_ID'));
  if (resumeDriveFileId) {
    try {
      var resumeFile = DriveApp.getFileById(resumeDriveFileId);
      record(!!resumeFile, 'RESUME_DRIVE_FILE_ID resolves to an accessible Drive file');
    } catch (driveErr) {
      record(false, 'RESUME_DRIVE_FILE_ID resolves to an accessible Drive file');
    }
  }

  var allowedChatId = cleanString_(props.getProperty('ALLOWED_CHAT_ID'));
  if (allowedChatId) {
    lines.push(
      'INFO ALLOWED_CHAT_ID format: ' +
        (/^-?\d+$/.test(allowedChatId) ? 'looks valid' : 'unexpected (expected a numeric chat id)')
    );
  }

  var telegramToken = cleanString_(props.getProperty('TELEGRAM_BOT_TOKEN'));
  if (telegramToken) {
    try {
      var me = telegramApi_('getMe', {});
      lines.push('INFO Telegram bot verified' + (me && me.username ? ' (@' + me.username + ')' : ''));
    } catch (telegramErr) {
      record(false, 'Telegram getMe failed: ' + sanitizeError_(telegramErr));
    }
    try {
      var webhookInfo = telegramApi_('getWebhookInfo', {});
      lines.push('INFO Webhook configured: ' + (webhookInfo && webhookInfo.url ? 'yes' : 'no'));
    } catch (hookErr) {
      lines.push('INFO Webhook check failed: ' + sanitizeError_(hookErr));
    }
  }

  lines.push(
    failures === 0
      ? 'Setup check complete: all required checks passed.'
      : 'Setup check complete: ' + failures + ' required check(s) failed.'
  );
  var report = lines.join('\n');
  Logger.log(report);
  return report;
}
