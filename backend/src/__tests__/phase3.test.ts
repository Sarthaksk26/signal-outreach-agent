import { describe, expect, it, vi } from 'vitest';
import { getFollowupsDue, isLeadDueForFollowup } from '../services/followupService.js';
import {
  MailerService,
  RESUME_ATTACHMENT_FILENAME,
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
    email_body:
      'Hi Priya, saw the Playwright QA role at Acme. I have 2+ years of manual/release QA testing Instagram across Android, iOS, web, and VR-Oculus, plus hands-on Playwright + TypeScript automation on GitHub Actions CI. Serving notice period (LWD: Jan 25, 2027). Happy to share a sample.',
    linkedin_note:
      'Hi Priya, saw the Playwright QA role at Acme. 2+ years testing Instagram plus hands-on Playwright + TypeScript automation. Serving notice (LWD Jan 25). Open to connect?',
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
