import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { sheets_v4 } from 'googleapis';
import { createEmailDomainValidator, extractDomain } from '../services/emailValidator.js';
import { loadProfileFromPaths } from '../config/profileLoader.js';
import {
  LEADS_COLUMNS,
  SheetsService,
  deduplicateLeads,
  emptyLeadFields,
  isRetryableSheetsError,
  rowToLead,
  withRetry,
} from '../services/sheetsService.js';
import { calculateDaysLeftToLwd } from '../server.js';

describe('withRetry', () => {
  it('retries 429 and 5xx errors with 1s, 2s, 4s + jitter', async () => {
    const delays: number[] = [];
    let attempts = 0;

    const result = await withRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw { response: { status: 429 } };
        }
        if (attempts === 2) {
          throw { code: 503 };
        }
        if (attempts === 3) {
          throw { status: 500 };
        }
        return 'ok';
      },
      {
        sleep: async (ms) => {
          delays.push(ms);
        },
        random: () => 0.5,
        maxJitterMs: 200,
      },
    );

    expect(result).toBe('ok');
    expect(attempts).toBe(4);
    expect(delays).toEqual([1100, 2100, 4100]);
  });

  it('does not retry non-retryable 4xx errors', async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts += 1;
          throw { response: { status: 400 } };
        },
        { sleep: async () => undefined },
      ),
    ).rejects.toEqual({ response: { status: 400 } });

    expect(attempts).toBe(1);
    expect(isRetryableSheetsError({ response: { status: 400 } })).toBe(false);
    expect(isRetryableSheetsError({ response: { status: 429 } })).toBe(true);
    expect(isRetryableSheetsError({ code: 502 })).toBe(true);
  });
});

describe('deduplicateLeads', () => {
  it('deduplicates by email, normalized company|role, job_url, and within batch', () => {
    const existing = [
      {
        ...emptyLeadFields(),
        lead_id: 'LEAD-1',
        company: 'Acme Corp',
        role: 'Senior SDET',
        job_url: 'https://jobs.acme.com/1/',
        recruiter_email: 'HR@Acme.Example',
      },
    ];

    const incoming = [
      {
        source: 'indeed',
        market_track: 'India-Local',
        company: 'Other Co',
        role: 'QA Engineer',
        recruiter_email: 'hr@acme.example',
      },
      {
        source: 'linkedin',
        market_track: 'India-Local',
        company: '  acme   corp ',
        role: 'senior sdet',
      },
      {
        source: 'naukri',
        market_track: 'India-Local',
        company: 'Brand New',
        role: 'Playwright QA',
        job_url: 'HTTPS://JOBS.ACME.COM/1',
      },
      {
        source: 'naukri',
        market_track: 'India-Remote',
        company: 'Fresh Co',
        role: 'Playwright Automation',
        job_url: 'https://fresh.co/jobs/42',
      },
      {
        source: 'indeed',
        market_track: 'India-Remote',
        company: 'Fresh Co',
        role: 'Playwright Automation',
        job_url: 'https://indeed.com/view/99',
      },
    ];

    const result = deduplicateLeads(existing, incoming);
    expect(result.newLeads).toHaveLength(1);
    expect(result.newLeads[0]?.company).toBe('Fresh Co');
    expect(result.newLeads[0]?.status).toBe('NEW');
    expect(result.skippedDuplicates).toBe(4);
  });
});

describe('SheetsService', () => {
  it('maps Config, Leads rowIndex, single-batch append, safe updateLeadRow, and logAction', async () => {
    const get = vi.fn();
    const append = vi.fn().mockResolvedValue({});
    const update = vi.fn().mockResolvedValue({});

    const fakeClient = {
      spreadsheets: {
        values: { get, append, update },
      },
    } as unknown as sheets_v4.Sheets;

    const service = new SheetsService({
      spreadsheetId: 'sheet-123',
      sheetsClient: fakeClient,
    });

    // getConfig
    get.mockResolvedValueOnce({
      data: {
        values: [
          ['lwd_date', '2027-01-25'],
          ['daily_limit', '20'],
          ['', 'ignore-me'],
        ],
      },
    });
    const config = await service.getConfig();
    expect(config).toEqual({ lwd_date: '2027-01-25', daily_limit: '20' });
    expect(get).toHaveBeenCalledWith({ spreadsheetId: 'sheet-123', range: 'Config!A2:B' });

    // getAllLeads (preserves 1-based rowIndex across blank rows)
    const row2 = LEADS_COLUMNS.map((c) => (c === 'lead_id' ? 'LEAD-A' : c === 'company' ? 'Alpha' : c === 'role' ? 'SDET' : ''));
    const row4 = LEADS_COLUMNS.map((c) => (c === 'lead_id' ? 'LEAD-B' : c === 'company' ? 'Beta' : c === 'role' ? 'QA' : ''));
    get.mockResolvedValueOnce({
      data: {
        values: [row2, [], row4],
      },
    });
    const leads = await service.getAllLeads();
    expect(leads).toHaveLength(2);
    expect(leads[0]?.rowIndex).toBe(2);
    expect(leads[1]?.rowIndex).toBe(4);

    // appendLeads calls getAllLeads + single values.append
    get.mockResolvedValueOnce({ data: { values: [row2] } });
    const appendRes = await service.appendLeads([
      { source: 'linkedin', market_track: 'India-Local', company: 'Alpha', role: 'SDET' },
      { source: 'naukri', market_track: 'India-Remote', company: 'Gamma', role: 'Playwright QA' },
      { source: 'seek', market_track: 'Global-Remote', company: 'Delta', role: 'Automation QA' },
    ]);
    expect(appendRes.insertedCount).toBe(2);
    expect(appendRes.skippedDuplicates).toBe(1);
    expect(append).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        spreadsheetId: 'sheet-123',
        range: 'Leads!A2:U',
        valueInputOption: 'RAW',
      }),
    );

    // updateLeadRow merges without clobbering existing fields
    get.mockResolvedValueOnce({ data: { values: [row2] } });
    const updated = await service.updateLeadRow(2, { status: 'CONTACTED', notes: 'Sent email' });
    expect(updated.company).toBe('Alpha');
    expect(updated.status).toBe('CONTACTED');
    expect(updated.notes).toBe('Sent email');
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        spreadsheetId: 'sheet-123',
        range: 'Leads!A2:U2',
      }),
    );

    // Rejects header/invalid rowIndex
    await expect(service.updateLeadRow(1, { status: 'BAD' })).rejects.toThrow(/Invalid rowIndex/);

    // logAction
    await service.logAction({
      lead_id: 'LEAD-A',
      channel: 'email',
      recipient: 'hr@alpha.example',
      action: 'SENT',
      provider_used: 'gmail',
      error_message: '',
    });
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        spreadsheetId: 'sheet-123',
        range: 'Outreach_Log!A2:G',
      }),
    );

    // Sanity check rowToLead length
    expect(LEADS_COLUMNS).toHaveLength(21);
    expect(rowToLead(row2, 2).lead_id).toBe('LEAD-A');
  });
});

describe('emailValidator', () => {
  it('validates MX records and caches results per domain', async () => {
    const resolveMx = vi.fn(async (domain: string) => {
      if (domain === 'good.example') {
        return [{ exchange: 'mail.good.example', priority: 10 }];
      }
      throw new Error('ENOTFOUND');
    });

    const validate = createEmailDomainValidator({ resolveMx, timeoutMs: 500 });

    expect(extractDomain('HR@Good.Example')).toBe('good.example');
    expect(await validate('hr@good.example')).toBe(true);
    expect(await validate('talent@good.example')).toBe(true);
    expect(resolveMx).toHaveBeenCalledTimes(1);

    expect(await validate('nobody@bad.example')).toBe(false);
    expect(await validate('not-an-email')).toBe(false);
  });
});

describe('calculateDaysLeftToLwd', () => {
  it('computes days left cleanly relative to UTC date', () => {
    expect(calculateDaysLeftToLwd('2027-01-25', new Date('2026-12-19T17:00:00Z'))).toBe(37);
    expect(calculateDaysLeftToLwd('2026-12-01', new Date('2026-12-19T17:00:00Z'))).toBe(0);
    expect(calculateDaysLeftToLwd('invalid-date')).toBeNull();
  });
});

describe('profileLoader', () => {
  it('falls back to profile.example.json when profile.json is absent', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-loader-'));
    try {
      const examplePath = path.join(tempDir, 'profile.example.json');
      fs.writeFileSync(
        examplePath,
        JSON.stringify({
          name: 'Template Candidate',
          location: 'Template City',
          preferred_locations: ['Remote'],
          lwd_date: '2027-01-25',
          summary: 'Sanitized template profile summary.',
          allowed_skills: ['Playwright', 'TypeScript'],
        }),
        'utf8',
      );

      const loaded = loadProfileFromPaths(path.join(tempDir, 'profile.json'), examplePath);
      expect(loaded.usedFallback).toBe(true);
      expect(loaded.profile.name).toBe('Template Candidate');
      expect(loaded.profile.allowed_skills).toEqual(['Playwright', 'TypeScript']);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
