import crypto from 'node:crypto';
import { google, type sheets_v4 } from 'googleapis';
import { getEnv } from '../env.js';
import type {
  AppendLeadsResult,
  Lead,
  LeadFields,
  LeadUpdate,
  NewLeadInput,
  OutreachLogEntry,
  SheetConfig,
} from '../types.js';

export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

export const LEADS_TAB = 'Leads';
export const OUTREACH_LOG_TAB = 'Outreach_Log';
export const CONFIG_TAB = 'Config';

export const LEADS_COLUMNS: readonly (keyof LeadFields)[] = [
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
] as const;

export const OUTREACH_LOG_COLUMNS: readonly (keyof OutreachLogEntry)[] = [
  'timestamp',
  'lead_id',
  'channel',
  'recipient',
  'action',
  'provider_used',
  'error_message',
] as const;

const RETRY_BASE_DELAYS_MS = [1000, 2000, 4000] as const;
const MAX_JITTER_MS = 500;

interface RetryableErrorShape {
  code?: number | string;
  status?: number;
  response?: {
    status?: number;
  };
}

export function getHttpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const err = error as RetryableErrorShape;
  if (typeof err.response?.status === 'number') {
    return err.response.status;
  }
  if (typeof err.status === 'number') {
    return err.status;
  }
  if (typeof err.code === 'number') {
    return err.code;
  }
  if (typeof err.code === 'string' && /^\d{3}$/.test(err.code)) {
    return Number(err.code);
  }
  return undefined;
}

export function isRetryableSheetsError(error: unknown): boolean {
  const status = getHttpStatus(error);
  if (status === undefined) {
    return false;
  }
  return status === 429 || (status >= 500 && status <= 599);
}

export interface RetryOptions {
  delaysMs?: readonly number[];
  maxJitterMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const delays = options.delaysMs ?? RETRY_BASE_DELAYS_MS;
  const maxJitterMs = options.maxJitterMs ?? MAX_JITTER_MS;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      const baseDelay = delays[attempt];
      if (baseDelay === undefined || !isRetryableSheetsError(error)) {
        throw error;
      }
      const jitter = Math.floor(random() * maxJitterMs);
      await sleep(baseDelay + jitter);
      attempt += 1;
    }
  }
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function normalizeTextKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function normalizeCompanyRole(company: string, role: string): string {
  const c = normalizeTextKey(company);
  const r = normalizeTextKey(role);
  if (!c && !r) {
    return '';
  }
  return `${c}|${r}`;
}

export function normalizeUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  return trimmed.replace(/\/+$/, '').toLowerCase();
}

function toCellString(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value);
}

export function emptyLeadFields(): LeadFields {
  return {
    lead_id: '',
    source: '',
    market_track: '',
    company: '',
    role: '',
    location: '',
    job_url: '',
    recruiter_name: '',
    recruiter_email: '',
    linkedin_url: '',
    fit_score: '',
    resume_track: '',
    email_subject: '',
    email_body: '',
    linkedin_note: '',
    eval_status: '',
    status: '',
    sent_at: '',
    followup_count: '',
    replied: '',
    notes: '',
  };
}

export function rowToLead(row: unknown[], rowIndex: number): Lead {
  const fields = emptyLeadFields();
  for (let i = 0; i < LEADS_COLUMNS.length; i += 1) {
    const col = LEADS_COLUMNS[i];
    if (col) {
      fields[col] = toCellString(row[i]);
    }
  }
  return { rowIndex, ...fields };
}

export function leadToRow(lead: LeadFields): string[] {
  return LEADS_COLUMNS.map((col) => toCellString(lead[col]));
}

export function buildLeadFields(input: NewLeadInput): LeadFields {
  const base = emptyLeadFields();
  for (const col of LEADS_COLUMNS) {
    const value = input[col];
    if (value !== undefined) {
      base[col] = toCellString(value);
    }
  }
  if (!base.lead_id.trim()) {
    base.lead_id = `LEAD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  }
  if (!base.status.trim()) {
    base.status = 'NEW';
  }
  if (!base.followup_count.trim()) {
    base.followup_count = '0';
  }
  return base;
}

export interface DeduplicationResult {
  newLeads: LeadFields[];
  skippedDuplicates: number;
}

export function deduplicateLeads(
  existingLeads: readonly LeadFields[],
  incomingLeads: readonly NewLeadInput[],
): DeduplicationResult {
  const seenEmails = new Set<string>();
  const seenCompanyRoles = new Set<string>();
  const seenUrls = new Set<string>();

  const register = (lead: LeadFields): void => {
    const email = normalizeEmail(lead.recruiter_email);
    if (email) {
      seenEmails.add(email);
    }
    const companyRole = normalizeCompanyRole(lead.company, lead.role);
    if (companyRole) {
      seenCompanyRoles.add(companyRole);
    }
    const url = normalizeUrl(lead.job_url);
    if (url) {
      seenUrls.add(url);
    }
  };

  for (const existing of existingLeads) {
    register(existing);
  }

  const newLeads: LeadFields[] = [];
  let skippedDuplicates = 0;

  for (const incoming of incomingLeads) {
    const candidate = buildLeadFields(incoming);
    const email = normalizeEmail(candidate.recruiter_email);
    const companyRole = normalizeCompanyRole(candidate.company, candidate.role);
    const url = normalizeUrl(candidate.job_url);

    const isDuplicate =
      (email !== '' && seenEmails.has(email)) ||
      (companyRole !== '' && seenCompanyRoles.has(companyRole)) ||
      (url !== '' && seenUrls.has(url));

    if (isDuplicate) {
      skippedDuplicates += 1;
      continue;
    }

    register(candidate);
    newLeads.push(candidate);
  }

  return { newLeads, skippedDuplicates };
}

export interface SheetsServiceOptions {
  spreadsheetId?: string;
  keyFile?: string;
  sheetsClient?: sheets_v4.Sheets;
}

export class SheetsService {
  private readonly spreadsheetId: string;
  private readonly keyFile: string | undefined;
  private sheetsClient: sheets_v4.Sheets | null;

  constructor(options: SheetsServiceOptions = {}) {
    if (options.sheetsClient && options.spreadsheetId) {
      this.sheetsClient = options.sheetsClient;
      this.spreadsheetId = options.spreadsheetId;
      this.keyFile = options.keyFile;
      return;
    }

    const env = getEnv();
    this.spreadsheetId = options.spreadsheetId ?? env.SPREADSHEET_ID;
    this.keyFile = options.keyFile ?? env.GOOGLE_SERVICE_ACCOUNT_PATH;
    this.sheetsClient = options.sheetsClient ?? null;
  }

  private getClient(): sheets_v4.Sheets {
    if (this.sheetsClient) {
      return this.sheetsClient;
    }

    if (!this.keyFile) {
      throw new Error('GOOGLE_SERVICE_ACCOUNT_PATH is required to initialize Google Sheets auth.');
    }

    const auth = new google.auth.GoogleAuth({
      keyFile: this.keyFile,
      scopes: [SHEETS_SCOPE],
    });

    this.sheetsClient = google.sheets({ version: 'v4', auth });
    return this.sheetsClient;
  }

  async getConfig(): Promise<SheetConfig> {
    const sheets = this.getClient();
    const response = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: `${CONFIG_TAB}!A2:B`,
      }),
    );

    const rows = response.data.values ?? [];
    const config: SheetConfig = {};
    for (const row of rows) {
      const key = toCellString(row[0]).trim();
      if (!key) {
        continue;
      }
      config[key] = toCellString(row[1]).trim();
    }
    return config;
  }

  async getAllLeads(): Promise<Lead[]> {
    const sheets = this.getClient();
    const response = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: `${LEADS_TAB}!A2:U`,
      }),
    );

    const rows = response.data.values ?? [];
    const leads: Lead[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || row.every((cell) => toCellString(cell).trim() === '')) {
        continue;
      }
      leads.push(rowToLead(row, i + 2));
    }
    return leads;
  }

  async appendLeads(leads: readonly NewLeadInput[]): Promise<AppendLeadsResult> {
    if (leads.length === 0) {
      return { insertedCount: 0, skippedDuplicates: 0, insertedLeads: [] };
    }

    const existing = await this.getAllLeads();
    const { newLeads, skippedDuplicates } = deduplicateLeads(existing, leads);

    if (newLeads.length === 0) {
      return { insertedCount: 0, skippedDuplicates, insertedLeads: [] };
    }

    const sheets = this.getClient();
    const values = newLeads.map(leadToRow);

    await withRetry(() =>
      sheets.spreadsheets.values.append({
        spreadsheetId: this.spreadsheetId,
        range: `${LEADS_TAB}!A2:U`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: { values },
      }),
    );

    return {
      insertedCount: newLeads.length,
      skippedDuplicates,
      insertedLeads: newLeads,
    };
  }

  async updateLeadRow(rowIndex: number, updates: LeadUpdate): Promise<Lead> {
    if (!Number.isInteger(rowIndex) || rowIndex < 2) {
      throw new Error(`Invalid rowIndex: ${rowIndex}. Must be an integer >= 2.`);
    }

    const sheets = this.getClient();
    const range = `${LEADS_TAB}!A${rowIndex}:U${rowIndex}`;

    const currentResp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range,
      }),
    );

    const currentRow = currentResp.data.values?.[0] ?? [];
    const merged = rowToLead(currentRow, rowIndex);

    for (const col of LEADS_COLUMNS) {
      const nextValue = updates[col];
      if (nextValue !== undefined) {
        merged[col] = toCellString(nextValue);
      }
    }

    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: this.spreadsheetId,
        range,
        valueInputOption: 'RAW',
        requestBody: {
          values: [leadToRow(merged)],
        },
      }),
    );

    return merged;
  }

  async getOutreachLog(): Promise<Required<OutreachLogEntry>[]> {
    const sheets = this.getClient();
    const response = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: `${OUTREACH_LOG_TAB}!A2:G`,
      }),
    );

    const rows = response.data.values ?? [];
    const entries: Required<OutreachLogEntry>[] = [];
    for (const row of rows) {
      if (row.every((cell) => toCellString(cell).trim() === '')) {
        continue;
      }
      entries.push({
        timestamp: toCellString(row[0]),
        lead_id: toCellString(row[1]),
        channel: toCellString(row[2]),
        recipient: toCellString(row[3]),
        action: toCellString(row[4]),
        provider_used: toCellString(row[5]),
        error_message: toCellString(row[6]),
      });
    }
    return entries;
  }

  async logAction(entry: OutreachLogEntry): Promise<void> {
    const sheets = this.getClient();
    const normalized: Required<OutreachLogEntry> = {
      timestamp: entry.timestamp ?? new Date().toISOString(),
      lead_id: toCellString(entry.lead_id),
      channel: toCellString(entry.channel),
      recipient: toCellString(entry.recipient),
      action: toCellString(entry.action),
      provider_used: toCellString(entry.provider_used),
      error_message: toCellString(entry.error_message),
    };

    const row = OUTREACH_LOG_COLUMNS.map((col) => normalized[col]);

    await withRetry(() =>
      sheets.spreadsheets.values.append({
        spreadsheetId: this.spreadsheetId,
        range: `${OUTREACH_LOG_TAB}!A2:G`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: { values: [row] },
      }),
    );
  }
}

let defaultService: SheetsService | null = null;

export function getSheetsService(): SheetsService {
  if (!defaultService) {
    defaultService = new SheetsService();
  }
  return defaultService;
}
