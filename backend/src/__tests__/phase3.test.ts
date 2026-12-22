import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../server.js';
import { getFollowupsDue, isLeadDueForFollowup } from '../services/followupService.js';
import {
  MailerService,
  RESUME_ATTACHMENT_FILENAME,
  selectApprovedLeadsForBatch,
  type MailTransporterLike,
} from '../services/mailerService.js';
import { evaluateDraft } from '../services/qualityGate.js';
import { emptyLeadFields } from '../services/sheetsService.js';
import { loadCandidateProfile } from '../config/profileLoader.js';
import type { CandidateProfile, Lead, OutreachLogEntry } from '../types.js';

const profile: CandidateProfile = loadCandidateProfile();

function makeLead(overrides: Partial<Lead> = {}): Lead {
  return {
    ...emptyLeadFields(),
    rowIndex: 2,
    lead_id: 'LEAD-101',
    source: 'linkedin_post_sniper',
    market_track: 'India-Local',
    company: 'Acme FinTech',
    role: 'Playwright QA Engineer',
    location: 'Mumbai',
    recruiter_name: 'Priya',
    recruiter_email: 'priya@acme.example',
    fit_score: '5',
    email_subject: 'Playwright QA Engineer — Serving Notice (LWD Jan 25) | Sarthak Kumbhar',
    email_body: `Hi Priya,\n\nSaw the Playwright QA Engineer role at Acme FinTech in Mumbai and the focus on release speed across mobile and web.\n\nIn my 2+ years of release QA at Instagram, I validated weekly builds across Android, iOS, web, and VR hardware, spotted manual regression bottlenecks, and built a Playwright + TypeScript UI/API framework with POM and GitHub Actions CI to automate those flows cleanly.\n\nI am serving notice with a last working day of Jan 25, 2027, and would be glad to share a sample—would a short call this week work?\n\nBest,\n${profile.name}`,
    linkedin_note:
      'Hi Priya, I saw the Playwright QA Engineer role at Acme FinTech and its mobile/web release focus. In 2+ years of release QA at Instagram I built a Playwright + TypeScript UI/API framework with CI. Serving notice (LWD Jan 25, 2027) — open to connect?',
    status: 'APPROVED',
    ...overrides,
  };
}

describe('qualityGate Phase 3 update', () => {
  it('blocks the newly added cliché "robust"', () => {
    const lead = makeLead();
    const res = evaluateDraft(
      {
        email_subject: lead.email_subject,
        email_body: `${lead.email_body} I write robust checks.`,
        linkedin_note: lead.linkedin_note,
      },
      profile,
    );
    expect(res.passed).toBe(false);
    expect(res.issues.some((i) => i.includes('robust'))).toBe(true);
  });
});

describe('MailerService', () => {
  it('overrides recipient, prefixes subject, attaches resume, and tracks idempotency in dry_run mode', async () => {
    const lead = makeLead();
    const statusHistory: string[] = [];
    const loggedActions: OutreachLogEntry[] = [];
    const sendMail = vi.fn<MailTransporterLike['sendMail']>().mockResolvedValue({
      messageId: '<msg-dry-1>',
    });

    const sheets = {
      getConfig: vi.fn().mockResolvedValue({
        dry_run: 'TRUE',
        daily_email_cap: '20',
        min_delay_sec: '45',
        max_delay_sec: '90',
      }),
      getAllLeads: vi.fn().mockResolvedValue([lead]),
      getOutreachLog: vi.fn().mockResolvedValue([]),
      updateLeadRow: vi.fn(async (_rowIndex: number, updates: Partial<Lead>) => {
        if (updates.status) {
          statusHistory.push(updates.status);
        }
        return { ...lead, ...updates };
      }),
      logAction: vi.fn(async (entry: OutreachLogEntry) => {
        loggedActions.push(entry);
      }),
    };

    const mailer = new MailerService({
      sheetsService: sheets,
      transporter: { sendMail },
      env: {
        gmailUser: 'sender@example.test',
        gmailAppPassword: 'app-password',
        testRecipientEmail: 'test@me.example',
        resumePath: 'C:/fake/resume.pdf',
      },
      now: () => new Date('2026-12-20T05:00:00.000Z'),
      checkResumeExists: () => true,
    });

    const result = await mailer.sendOne(2);

    expect(sendMail).toHaveBeenCalledTimes(1);
    const sentMsg = sendMail.mock.calls[0]?.[0];
    expect(sentMsg?.to).toBe('test@me.example');
    expect(sentMsg?.subject).toBe(
      '[DRY RUN -> priya@acme.example] Playwright QA Engineer — Serving Notice (LWD Jan 25) | Sarthak Kumbhar',
    );
    expect(sentMsg?.attachments).toEqual([
      { filename: RESUME_ATTACHMENT_FILENAME, path: 'C:/fake/resume.pdf' },
    ]);
    expect(statusHistory).toEqual(['SENDING', 'DRY_RUN_SENT']);
    expect(loggedActions[0]?.action).toBe('EMAIL_DRY_RUN');
    expect(result.dryRun).toBe(true);
    expect(result.status).toBe('DRY_RUN_SENT');
  });

  it('enforces daily_email_cap when dry_run is FALSE', async () => {
    const lead = makeLead();
    const sendMail = vi.fn<MailTransporterLike['sendMail']>();

    const sheets = {
      getConfig: vi.fn().mockResolvedValue({
        dry_run: 'FALSE',
        daily_email_cap: '2',
      }),
      getAllLeads: vi.fn().mockResolvedValue([lead]),
      getOutreachLog: vi.fn().mockResolvedValue([
        {
          timestamp: '2026-12-20T01:00:00.000Z',
          lead_id: 'L1',
          channel: 'email',
          recipient: 'a@b.example',
          action: 'EMAIL_SENT',
          provider_used: 'gmail-smtp',
          error_message: '',
        },
        {
          timestamp: '2026-12-20T02:00:00.000Z',
          lead_id: 'L2',
          channel: 'email',
          recipient: 'c@d.example',
          action: 'FOLLOWUP_SENT',
          provider_used: 'gmail-smtp',
          error_message: '',
        },
        {
          timestamp: '2026-12-20T03:00:00.000Z',
          lead_id: 'L3',
          channel: 'email',
          recipient: 'test@me.example',
          action: 'EMAIL_DRY_RUN',
          provider_used: 'gmail-smtp',
          error_message: '',
        },
      ]),
      updateLeadRow: vi.fn(),
      logAction: vi.fn(),
    };

    const mailer = new MailerService({
      sheetsService: sheets,
      transporter: { sendMail },
      env: {
        gmailUser: 'sender@example.test',
        gmailAppPassword: 'app-password',
        testRecipientEmail: 'test@me.example',
        resumePath: 'C:/fake/resume.pdf',
      },
      now: () => new Date('2026-12-20T05:00:00.000Z'),
      checkResumeExists: () => true,
    });

    await expect(mailer.sendOne(2)).rejects.toThrow(/Daily email cap reached \(2\/2\)/);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('skips APPROVED rows with empty or invalid email in batch selection and sending', async () => {
    const valid = makeLead({
      rowIndex: 2,
      lead_id: 'VALID',
      status: 'APPROVED',
      recruiter_email: 'priya@acme.example',
    });
    const emptyEmail = makeLead({
      rowIndex: 3,
      lead_id: 'EMPTY',
      status: 'APPROVED',
      recruiter_email: '',
    });
    const invalidEmail = makeLead({
      rowIndex: 4,
      lead_id: 'INVALID',
      status: 'APPROVED',
      recruiter_email: 'not-an-email',
    });
    const review = makeLead({
      rowIndex: 5,
      lead_id: 'REVIEW',
      status: 'READY_FOR_REVIEW',
    });

    expect(
      selectApprovedLeadsForBatch([valid, emptyEmail, invalidEmail, review]).map((l) => l.lead_id),
    ).toEqual(['VALID']);

    const updateLeadRow = vi.fn(async (rowIndex: number, updates: Partial<Lead>) => {
      const base = [valid, emptyEmail, invalidEmail, review].find((l) => l.rowIndex === rowIndex);
      return { ...(base ?? valid), ...updates };
    });
    const sendMail = vi.fn<MailTransporterLike['sendMail']>().mockResolvedValue({
      messageId: '<batch-1>',
    });
    const sheets = {
      getConfig: vi.fn().mockResolvedValue({
        dry_run: 'TRUE',
        daily_email_cap: '20',
        min_delay_sec: '1',
        max_delay_sec: '1',
      }),
      getAllLeads: vi.fn().mockResolvedValue([valid, emptyEmail, invalidEmail, review]),
      getOutreachLog: vi.fn().mockResolvedValue([]),
      updateLeadRow,
      logAction: vi.fn().mockResolvedValue(undefined),
    };

    const mailer = new MailerService({
      sheetsService: sheets,
      transporter: { sendMail },
      env: {
        gmailUser: 'sender@example.test',
        gmailAppPassword: 'pw',
        testRecipientEmail: 'test@me.example',
        resumePath: 'C:/fake/resume.pdf',
      },
      now: () => new Date('2026-12-20T05:00:00.000Z'),
      sleep: async () => undefined,
      checkResumeExists: () => true,
    });

    const started = await mailer.startBatchSend();
    expect(started.queued).toBe(1);
    for (let i = 0; i < 50; i += 1) {
      const status = await mailer.getStatus();
      if (!status.running) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(updateLeadRow).toHaveBeenCalledWith(2, { status: 'SENDING' });
    expect(updateLeadRow).not.toHaveBeenCalledWith(3, expect.anything());
    expect(updateLeadRow).not.toHaveBeenCalledWith(4, expect.anything());

    const singleMailer = new MailerService({
      sheetsService: sheets,
      transporter: { sendMail },
      env: {
        gmailUser: 'sender@example.test',
        gmailAppPassword: 'pw',
        testRecipientEmail: 'test@me.example',
        resumePath: 'C:/fake/resume.pdf',
      },
      now: () => new Date('2026-12-20T05:00:00.000Z'),
      checkResumeExists: () => true,
    });
    updateLeadRow.mockClear();
    await expect(singleMailer.sendOne(3)).rejects.toThrow(/no recruiter_email/i);
    expect(updateLeadRow).not.toHaveBeenCalled();
  });

  it('transitions SENDING -> SENT on live success and SENDING -> FAILED on SMTP error', async () => {
    const lead = makeLead();
    const okStatuses: string[] = [];
    const failStatuses: string[] = [];
    const failNotes: string[] = [];

    const makeSheets = (statuses: string[], notes: string[]) => ({
      getConfig: vi.fn().mockResolvedValue({ dry_run: 'FALSE', daily_email_cap: '20' }),
      getAllLeads: vi.fn().mockResolvedValue([lead]),
      getOutreachLog: vi.fn().mockResolvedValue([]),
      updateLeadRow: vi.fn(async (_rowIndex: number, updates: Partial<Lead>) => {
        if (updates.status) statuses.push(updates.status);
        if (updates.notes) notes.push(updates.notes);
        return { ...lead, ...updates };
      }),
      logAction: vi.fn(),
    });

    const okMailer = new MailerService({
      sheetsService: makeSheets(okStatuses, []),
      transporter: { sendMail: vi.fn().mockResolvedValue({ messageId: '<ok>' }) },
      env: {
        gmailUser: 'sender@example.test',
        gmailAppPassword: 'pw',
        resumePath: 'C:/fake/resume.pdf',
      },
      now: () => new Date('2026-12-20T05:00:00.000Z'),
      checkResumeExists: () => true,
    });
    const okRes = await okMailer.sendOne(2);
    expect(okRes.status).toBe('SENT');
    expect(okStatuses).toEqual(['SENDING', 'SENT']);

    const failMailer = new MailerService({
      sheetsService: makeSheets(failStatuses, failNotes),
      transporter: { sendMail: vi.fn().mockRejectedValue(new Error('SMTP 535 Auth failed')) },
      env: {
        gmailUser: 'sender@example.test',
        gmailAppPassword: 'pw',
        resumePath: 'C:/fake/resume.pdf',
      },
      now: () => new Date('2026-12-20T05:00:00.000Z'),
      checkResumeExists: () => true,
    });
    await expect(failMailer.sendOne(2)).rejects.toThrow(/SMTP 535/);
    expect(failStatuses).toEqual(['SENDING', 'FAILED']);
    expect(failNotes[0]).toContain('SMTP 535 Auth failed');
  });

  it('keeps SENT when post-send logging fails after SMTP accepted the message', async () => {
    const lead = makeLead();
    const statuses: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const sheets = {
        getConfig: vi.fn().mockResolvedValue({ dry_run: 'FALSE', daily_email_cap: '20' }),
        getAllLeads: vi.fn().mockResolvedValue([lead]),
        getOutreachLog: vi.fn().mockResolvedValue([]),
        updateLeadRow: vi.fn(async (_rowIndex: number, updates: Partial<Lead>) => {
          if (updates.status) statuses.push(updates.status);
          return { ...lead, ...updates };
        }),
        logAction: vi.fn().mockRejectedValue(new Error('Sheets quota exceeded')),
      };
      const mailer = new MailerService({
        sheetsService: sheets,
        transporter: { sendMail: vi.fn().mockResolvedValue({ messageId: '<sent>' }) },
        env: {
          gmailUser: 'sender@example.test',
          gmailAppPassword: 'pw',
          resumePath: 'C:/fake/resume.pdf',
        },
        now: () => new Date('2026-12-20T05:00:00.000Z'),
        checkResumeExists: () => true,
      });

      const result = await mailer.sendOne(2);
      expect(result.status).toBe('SENT');
      expect(statuses).toEqual(['SENDING', 'SENT']);
      expect(statuses).not.toContain('FAILED');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('prevents two concurrent sendOne calls from sending the same row twice', async () => {
    const lead = makeLead();
    let resolveSend!: (value: { messageId: string }) => void;
    const sendMail = vi.fn<MailTransporterLike['sendMail']>().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );
    const sheets = {
      getConfig: vi.fn().mockResolvedValue({
        dry_run: 'TRUE',
        daily_email_cap: '20',
        min_delay_sec: '1',
        max_delay_sec: '1',
      }),
      getAllLeads: vi.fn().mockResolvedValue([lead]),
      getOutreachLog: vi.fn().mockResolvedValue([]),
      updateLeadRow: vi.fn(async (_rowIndex: number, updates: Partial<Lead>) => ({
        ...lead,
        ...updates,
      })),
      logAction: vi.fn().mockResolvedValue(undefined),
    };
    const mailer = new MailerService({
      sheetsService: sheets,
      transporter: { sendMail },
      env: {
        gmailUser: 'sender@example.test',
        gmailAppPassword: 'pw',
        testRecipientEmail: 'test@me.example',
        resumePath: 'C:/fake/resume.pdf',
      },
      now: () => new Date('2026-12-20T05:00:00.000Z'),
      checkResumeExists: () => true,
    });

    const first = mailer.sendOne(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(mailer.sendOne(2)).rejects.toThrow(/already being sent/i);
    resolveSend({ messageId: '<ok>' });
    await expect(first).resolves.toMatchObject({ status: 'DRY_RUN_SENT' });
    expect(sendMail).toHaveBeenCalledTimes(1);
  });
});

describe('followupService', () => {
  it('selects only SENT, unreplied leads with followup_count < 2 sent >= 4 days ago', async () => {
    const now = new Date('2026-12-20T12:00:00.000Z');

    const dueLead = makeLead({
      rowIndex: 2,
      lead_id: 'DUE',
      status: 'SENT',
      replied: 'FALSE',
      followup_count: '0',
      sent_at: '2026-12-16T11:59:59.000Z', // > 4 days ago
    });
    const tooRecent = makeLead({
      rowIndex: 3,
      lead_id: 'RECENT',
      status: 'SENT',
      replied: 'FALSE',
      followup_count: '0',
      sent_at: '2026-12-18T12:00:00.000Z', // 2 days ago
    });
    const alreadyReplied = makeLead({
      rowIndex: 4,
      lead_id: 'REPLIED',
      status: 'SENT',
      replied: 'TRUE',
      followup_count: '0',
      sent_at: '2026-12-10T12:00:00.000Z',
    });
    const maxedOut = makeLead({
      rowIndex: 5,
      lead_id: 'MAXED',
      status: 'SENT',
      replied: 'FALSE',
      followup_count: '2',
      sent_at: '2026-12-10T12:00:00.000Z',
    });
    const noEmail = makeLead({
      rowIndex: 6,
      lead_id: 'NOEMAIL',
      status: 'SENT',
      replied: 'FALSE',
      followup_count: '1',
      recruiter_email: '',
      sent_at: '2026-12-10T12:00:00.000Z',
    });

    expect(isLeadDueForFollowup(dueLead, now)).toBe(true);
    expect(isLeadDueForFollowup(tooRecent, now)).toBe(false);
    expect(isLeadDueForFollowup(alreadyReplied, now)).toBe(false);
    expect(isLeadDueForFollowup(maxedOut, now)).toBe(false);
    expect(isLeadDueForFollowup(noEmail, now)).toBe(false);

    const due = await getFollowupsDue({
      sheetsService: {
        getConfig: vi.fn().mockResolvedValue({}),
        getAllLeads: vi.fn().mockResolvedValue([dueLead, tooRecent, alreadyReplied, maxedOut, noEmail]),
      },
      now: () => now,
    });
    expect(due.map((l) => l.lead_id)).toEqual(['DUE']);
  });
});

async function withTestServer<T>(
  app: ReturnType<typeof createApp>,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

describe('API guards', () => {
  it('rejects PATCH APPROVED without a valid recruiter email with HTTP 400', async () => {
    const lead = makeLead({ status: 'READY_FOR_REVIEW', recruiter_email: '' });
    const updateLeadRow = vi.fn(async (_rowIndex: number, updates: Partial<Lead>) => ({
      ...lead,
      ...updates,
    }));
    const app = createApp({
      sheetsService: {
        getConfig: vi.fn(),
        getAllLeads: vi.fn().mockResolvedValue([lead]),
        appendLeads: vi.fn(),
        updateLeadRow,
        logAction: vi.fn(),
        getOutreachLog: vi.fn(),
      },
      validateEmailDomain: vi.fn().mockResolvedValue(true),
    });

    await withTestServer(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/leads/${lead.rowIndex}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'APPROVED' }),
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/valid recruiter email/i);
    });
    expect(updateLeadRow).not.toHaveBeenCalled();
  });

  it('rejects URL-only sniper posts with HTTP 400 before invoking the LLM path', async () => {
    const ingestHiringPostFn = vi.fn();
    const app = createApp({ ingestHiringPostFn });
    const message =
      "Please paste the actual job post text (not just the LinkedIn link) so the AI doesn't guess company/role details.";

    await withTestServer(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/sniper/parse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rawPost: 'https://www.linkedin.com/jobs/view/1234567890' }),
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe(message);
    });
    expect(ingestHiringPostFn).not.toHaveBeenCalled();
  });

  it('never downgrades SENT to LINKEDIN_SENT and exposes POST /api/metrics/sync', async () => {
    const lead = makeLead({ status: 'SENT', recruiter_email: 'priya@acme.example' });
    const updateLeadRow = vi.fn(async (_rowIndex: number, updates: Partial<Lead>) => ({
      ...lead,
      ...updates,
    }));
    const logAction = vi.fn();
    const metrics = {
      date: '2026-12-20',
      scraped: 2,
      emails_sent: 1,
      linkedin_sent: 1,
      followups_sent: 0,
      replies: 1,
      interviews: 0,
    };
    const syncDailyMetrics = vi.fn().mockResolvedValue(metrics);
    const app = createApp({
      sheetsService: {
        getConfig: vi.fn(),
        getAllLeads: vi.fn().mockResolvedValue([lead]),
        appendLeads: vi.fn(),
        updateLeadRow,
        logAction,
        getOutreachLog: vi.fn(),
        syncDailyMetrics,
      },
      validateEmailDomain: vi.fn().mockResolvedValue(true),
    });

    await withTestServer(app, async (baseUrl) => {
      const patchResponse = await fetch(`${baseUrl}/api/leads/${lead.rowIndex}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'LINKEDIN_SENT' }),
      });
      expect(patchResponse.status).toBe(200);
      const patchBody = (await patchResponse.json()) as { lead: Lead };
      expect(patchBody.lead.status).toBe('SENT');
      expect(logAction).not.toHaveBeenCalled();

      const metricsResponse = await fetch(`${baseUrl}/api/metrics/sync`, { method: 'POST' });
      expect(metricsResponse.status).toBe(200);
      expect(await metricsResponse.json()).toEqual({ ok: true, metrics });
    });
    expect(updateLeadRow).toHaveBeenCalledWith(2, {});
    expect(syncDailyMetrics).toHaveBeenCalledTimes(1);
  });
});
