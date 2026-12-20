import fs from 'node:fs';
import nodemailer from 'nodemailer';
import { getEnv } from '../env.js';
import type { Lead, OutreachLogEntry, SheetConfig } from '../types.js';
import { isValidEmailSyntax } from './emailValidator.js';
import { getSheetsService, type SheetsService } from './sheetsService.js';

export const RESUME_ATTACHMENT_FILENAME = 'Sarthak_Kumbhar_QA_Automation_Resume.pdf';
export const DEFAULT_DAILY_EMAIL_CAP = 20;
export const DEFAULT_MIN_DELAY_SEC = 45;
export const DEFAULT_MAX_DELAY_SEC = 120;
export const DRY_RUN_DELAY_SEC = 2;

export interface MailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  attachments?: Array<{
    filename: string;
    path: string;
  }>;
}

export interface MailTransporterLike {
  sendMail(message: MailMessage): Promise<{ messageId?: string }>;
}

export interface RuntimeMailConfig {
  dryRun: boolean;
  dailyCap: number;
  minDelaySec: number;
  maxDelaySec: number;
}

export interface BatchWorkerState {
  running: boolean;
  queued: number;
  sentInBatch: number;
  failedInBatch: number;
  currentLeadId: string | null;
  dryRun: boolean;
  nextSendAt: string | null;
  lastError: string | null;
}

export interface MailerStatus extends BatchWorkerState {
  sentToday: number;
  dailyCap: number;
}

export interface SendOneResult {
  lead_id: string;
  rowIndex: number;
  status: string;
  dryRun: boolean;
  deliveredTo: string;
  originalRecipient: string;
  subject: string;
  messageId: string;
}

export interface MailerEnvConfig {
  gmailUser?: string;
  gmailAppPassword?: string;
  testRecipientEmail?: string;
  resumePath?: string;
}

type MailerSheets = Pick<
  SheetsService,
  'getConfig' | 'getAllLeads' | 'updateLeadRow' | 'logAction' | 'getOutreachLog'
> & {
  syncDailyMetrics?: (now?: Date) => Promise<unknown>;
};

export interface MailerServiceOptions {
  sheetsService?: MailerSheets;
  transporter?: MailTransporterLike;
  env?: MailerEnvConfig;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  checkResumeExists?: (filePath: string) => boolean;
}

function parseBooleanConfig(value: string | undefined, fallback: boolean): boolean {
  if (!value) {
    return fallback;
  }
  return value.trim().toUpperCase() === 'TRUE';
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return fallback;
  }
  return Math.floor(num);
}

export function parseRuntimeMailConfig(config: SheetConfig): RuntimeMailConfig {
  const minDelaySec = parsePositiveInt(config['min_delay_sec'], DEFAULT_MIN_DELAY_SEC);
  const rawMaxDelaySec = parsePositiveInt(config['max_delay_sec'], DEFAULT_MAX_DELAY_SEC);
  const maxDelaySec = Math.max(minDelaySec, rawMaxDelaySec);

  return {
    dryRun: parseBooleanConfig(config['dry_run'], true),
    dailyCap: parsePositiveInt(config['daily_email_cap'], DEFAULT_DAILY_EMAIL_CAP),
    minDelaySec,
    maxDelaySec,
  };
}

export function toIstDateKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function selectApprovedLeadsForBatch(leads: readonly Lead[]): Lead[] {
  return leads.filter(
    (lead) =>
      lead.status.trim().toUpperCase() === 'APPROVED' &&
      isValidEmailSyntax(lead.recruiter_email),
  );
}

export function countSentToday(
  logs: readonly Required<OutreachLogEntry>[],
  now: Date = new Date(),
): number {
  const todayKey = toIstDateKey(now);
  let count = 0;

  for (const entry of logs) {
    const action = entry.action.trim().toUpperCase();
    if (action !== 'EMAIL_SENT' && action !== 'FOLLOWUP_SENT') {
      continue;
    }
    const parsedDate = new Date(entry.timestamp);
    if (Number.isNaN(parsedDate.getTime())) {
      continue;
    }
    if (toIstDateKey(parsedDate) === todayKey) {
      count += 1;
    }
  }

  return count;
}

function appendNote(existing: string, addition: string): string {
  const trimmedExisting = existing.trim();
  const trimmedAddition = addition.trim();
  if (!trimmedExisting) {
    return trimmedAddition;
  }
  if (!trimmedAddition) {
    return trimmedExisting;
  }
  return `${trimmedExisting} | ${trimmedAddition}`;
}

export class MailerService {
  private readonly sheetsOverride: MailerServiceOptions['sheetsService'];
  private transporterOverride: MailTransporterLike | null;
  private readonly envOverride: MailerEnvConfig | undefined;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly checkResumeExists: (filePath: string) => boolean;

  private batchState: BatchWorkerState = {
    running: false,
    queued: 0,
    sentInBatch: 0,
    failedInBatch: 0,
    currentLeadId: null,
    dryRun: true,
    nextSendAt: null,
    lastError: null,
  };
  private stopRequested = false;
  private batchStarting = false;
  private readonly sendingRowIndexes = new Set<number>();

  constructor(options: MailerServiceOptions = {}) {
    this.sheetsOverride = options.sheetsService;
    this.transporterOverride = options.transporter ?? null;
    this.envOverride = options.env;
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.checkResumeExists = options.checkResumeExists ?? ((filePath) => fs.existsSync(filePath));
  }

  private getSheets(): MailerSheets {
    return this.sheetsOverride ?? getSheetsService();
  }

  private async syncMetricsSafely(): Promise<void> {
    const sheets = this.getSheets();
    if (typeof sheets.syncDailyMetrics !== 'function') {
      return;
    }
    try {
      await sheets.syncDailyMetrics(this.now());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[metrics] Daily_Metrics sync failed after email send:', message);
    }
  }

  private getMailEnv(): MailerEnvConfig {
    if (this.envOverride) {
      return this.envOverride;
    }
    const env = getEnv();
    return {
      gmailUser: env.GMAIL_USER,
      gmailAppPassword: env.GMAIL_APP_PASSWORD,
      testRecipientEmail: env.TEST_RECIPIENT_EMAIL,
      resumePath: env.RESUME_SDET_PATH,
    };
  }

  private getTransporter(mailEnv: MailerEnvConfig): MailTransporterLike {
    if (this.transporterOverride) {
      return this.transporterOverride;
    }

    if (!mailEnv.gmailUser || !mailEnv.gmailAppPassword) {
      throw new Error(
        'Missing GMAIL_USER or GMAIL_APP_PASSWORD in root .env. Configure Gmail App Password before sending.',
      );
    }

    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false, // STARTTLS
      auth: {
        user: mailEnv.gmailUser,
        pass: mailEnv.gmailAppPassword,
      },
    });
    this.transporterOverride = transporter;
    return transporter;
  }

  private buildAttachment(mailEnv: MailerEnvConfig): MailMessage['attachments'] {
    if (!mailEnv.resumePath) {
      throw new Error('RESUME_SDET_PATH is not configured in root .env.');
    }
    if (!this.checkResumeExists(mailEnv.resumePath)) {
      throw new Error(`Resume PDF not found at ${mailEnv.resumePath}.`);
    }
    return [
      {
        filename: RESUME_ATTACHMENT_FILENAME,
        path: mailEnv.resumePath,
      },
    ];
  }

  async getStatus(): Promise<MailerStatus> {
    const sheets = this.getSheets();
    const [rawConfig, logs] = await Promise.all([sheets.getConfig(), sheets.getOutreachLog()]);
    const runtime = parseRuntimeMailConfig(rawConfig);
    const sentToday = countSentToday(logs, this.now());

    return {
      ...this.batchState,
      dryRun: this.batchState.running ? this.batchState.dryRun : runtime.dryRun,
      sentToday,
      dailyCap: runtime.dailyCap,
    };
  }

  private async dispatchLeadEmail(
    lead: Lead,
    params: {
      subject: string;
      body: string;
      isFollowup: boolean;
      runtimeConfig?: RuntimeMailConfig;
    },
  ): Promise<SendOneResult> {
    const sheets = this.getSheets();
    const mailEnv = this.getMailEnv();
    const originalRecipient = lead.recruiter_email.trim();

    if (!originalRecipient) {
      throw new Error(`Lead ${lead.lead_id || lead.rowIndex} has no recruiter_email.`);
    }
    if (!isValidEmailSyntax(originalRecipient)) {
      throw new Error(
        `Lead ${lead.lead_id || lead.rowIndex} has an invalid recruiter_email: ${originalRecipient}`,
      );
    }
    if (!params.subject.trim() || !params.body.trim()) {
      throw new Error(`Lead ${lead.lead_id || lead.rowIndex} is missing email subject or body.`);
    }
    if (lead.status.trim().toUpperCase() === 'SENDING') {
      throw new Error(`Lead ${lead.lead_id || lead.rowIndex} is already in SENDING state.`);
    }

    const [rawConfig, logs] = await Promise.all([
      params.runtimeConfig ? Promise.resolve(null) : sheets.getConfig(),
      sheets.getOutreachLog(),
    ]);
    const runtime = params.runtimeConfig ?? parseRuntimeMailConfig(rawConfig ?? {});
    const sentToday = countSentToday(logs, this.now());

    if (!runtime.dryRun && sentToday >= runtime.dailyCap) {
      throw new Error(
        `Daily email cap reached (${sentToday}/${runtime.dailyCap}). Try again tomorrow or raise daily_email_cap.`,
      );
    }

    let deliveredTo = originalRecipient;
    let finalSubject = params.subject.trim();
    if (runtime.dryRun) {
      if (!mailEnv.testRecipientEmail) {
        throw new Error(
          'dry_run is TRUE, but TEST_RECIPIENT_EMAIL is not configured in root .env.',
        );
      }
      deliveredTo = mailEnv.testRecipientEmail;
      finalSubject = `[DRY RUN -> ${originalRecipient}] ${finalSubject}`;
    }

    if (!mailEnv.gmailUser) {
      throw new Error('GMAIL_USER is not configured in root .env.');
    }

    const attachments = this.buildAttachment(mailEnv);
    const transporter = this.getTransporter(mailEnv);

    if (this.sendingRowIndexes.has(lead.rowIndex)) {
      throw new Error(`Lead ${lead.lead_id || lead.rowIndex} is already being sent.`);
    }
    this.sendingRowIndexes.add(lead.rowIndex);

    try {
      // Idempotency lock: mark SENDING before SMTP handoff.
      const previousFollowupCount = Number(lead.followup_count || 0) || 0;
      await sheets.updateLeadRow(lead.rowIndex, { status: 'SENDING' });

      let info: { messageId?: string };
      try {
        info = await transporter.sendMail({
          from: mailEnv.gmailUser,
          to: deliveredTo,
          subject: finalSubject,
          text: params.body.trim(),
          attachments,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await sheets.updateLeadRow(lead.rowIndex, {
          status: params.isFollowup ? lead.status : 'FAILED',
          notes: appendNote(lead.notes, `SMTP error: ${message.slice(0, 200)}`),
        });
        await sheets.logAction({
          lead_id: lead.lead_id,
          channel: 'email',
          recipient: deliveredTo,
          action: 'EMAIL_FAILED',
          provider_used: 'gmail-smtp',
          error_message: message.slice(0, 400),
        });
        throw error;
      }

      // SMTP accepted the message. Never flip the lead back to FAILED from here on.
      const sentAt = this.now().toISOString();
      if (runtime.dryRun) {
        await sheets.updateLeadRow(lead.rowIndex, {
          status: params.isFollowup ? lead.status : 'DRY_RUN_SENT',
          notes: params.isFollowup
            ? appendNote(lead.notes, `Follow-up dry run sent to ${deliveredTo} at ${sentAt}`)
            : lead.notes,
        });
        try {
          await sheets.logAction({
            lead_id: lead.lead_id,
            channel: 'email',
            recipient: deliveredTo,
            action: 'EMAIL_DRY_RUN',
            provider_used: 'gmail-smtp',
            error_message: `original_recipient=${originalRecipient}${params.isFollowup ? ' followup=true' : ''}`,
          });
        } catch (logError) {
          const message = logError instanceof Error ? logError.message : String(logError);
          console.error('[mailer] Failed to log EMAIL_DRY_RUN after send:', message);
        }
        await this.syncMetricsSafely();

        return {
          lead_id: lead.lead_id,
          rowIndex: lead.rowIndex,
          status: params.isFollowup ? lead.status : 'DRY_RUN_SENT',
          dryRun: true,
          deliveredTo,
          originalRecipient,
          subject: finalSubject,
          messageId: info.messageId ?? '',
        };
      }

      const nextStatus = 'SENT';
      await sheets.updateLeadRow(lead.rowIndex, {
        status: nextStatus,
        sent_at: sentAt,
        followup_count: params.isFollowup
          ? String(previousFollowupCount + 1)
          : lead.followup_count || '0',
      });
      try {
        await sheets.logAction({
          lead_id: lead.lead_id,
          channel: 'email',
          recipient: deliveredTo,
          action: params.isFollowup ? 'FOLLOWUP_SENT' : 'EMAIL_SENT',
          provider_used: 'gmail-smtp',
          error_message: '',
        });
      } catch (logError) {
        const message = logError instanceof Error ? logError.message : String(logError);
        console.error('[mailer] Failed to log post-send action after send:', message);
      }
      await this.syncMetricsSafely();

      return {
        lead_id: lead.lead_id,
        rowIndex: lead.rowIndex,
        status: nextStatus,
        dryRun: false,
        deliveredTo,
        originalRecipient,
        subject: finalSubject,
        messageId: info.messageId ?? '',
      };
    } finally {
      this.sendingRowIndexes.delete(lead.rowIndex);
    }
  }

  async sendOne(rowIndex: number): Promise<SendOneResult> {
    if (!Number.isInteger(rowIndex) || rowIndex < 2) {
      throw new Error(`Invalid rowIndex: ${rowIndex}.`);
    }
    const sheets = this.getSheets();
    const leads = await sheets.getAllLeads();
    const lead = leads.find((item) => item.rowIndex === rowIndex);
    if (!lead) {
      throw new Error(`Lead at rowIndex ${rowIndex} not found.`);
    }
    const status = lead.status.trim().toUpperCase();
    if (!['READY_FOR_REVIEW', 'APPROVED', 'NEEDS_MANUAL_EDIT', 'FAILED', 'DRY_RUN_SENT', 'LINKEDIN_SENT'].includes(status)) {
      throw new Error(`Lead ${lead.lead_id || rowIndex} cannot be sent from status ${status || 'EMPTY'}.`);
    }

    return this.dispatchLeadEmail(lead, {
      subject: lead.email_subject,
      body: lead.email_body,
      isFollowup: false,
    });
  }

  async sendFollowupEmail(lead: Lead, subject: string, body: string): Promise<SendOneResult> {
    return this.dispatchLeadEmail(lead, {
      subject,
      body,
      isFollowup: true,
    });
  }

  private computeDelayMs(runtime: RuntimeMailConfig): number {
    if (runtime.dryRun) {
      return DRY_RUN_DELAY_SEC * 1000;
    }
    const span = Math.max(0, runtime.maxDelaySec - runtime.minDelaySec);
    const delaySec = runtime.minDelaySec + Math.floor(this.random() * (span + 1));
    return delaySec * 1000;
  }

  async startBatchSend(): Promise<BatchWorkerState> {
    if (this.batchState.running || this.batchStarting) {
      throw new Error('A batch send is already running.');
    }
    this.batchStarting = true;

    try {
      const sheets = this.getSheets();
      const [rawConfig, allLeads] = await Promise.all([sheets.getConfig(), sheets.getAllLeads()]);
      const runtime = parseRuntimeMailConfig(rawConfig);

      const queue = selectApprovedLeadsForBatch(allLeads);

      if (queue.length === 0) {
        this.batchState = {
          running: false,
          queued: 0,
          sentInBatch: 0,
          failedInBatch: 0,
          currentLeadId: null,
          dryRun: runtime.dryRun,
          nextSendAt: null,
          lastError: null,
        };
        return { ...this.batchState };
      }

      this.stopRequested = false;
      this.batchState = {
        running: true,
        queued: queue.length,
        sentInBatch: 0,
        failedInBatch: 0,
        currentLeadId: null,
        dryRun: runtime.dryRun,
        nextSendAt: null,
        lastError: null,
      };

      void this.runBatchLoop(queue, runtime).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.batchState.lastError = message;
        console.error('[mailer] Batch loop crashed:', message);
      });
      return { ...this.batchState };
    } finally {
      this.batchStarting = false;
    }
  }

  private async runBatchLoop(queue: Lead[], runtime: RuntimeMailConfig): Promise<void> {
    const sheets = this.getSheets();

    try {
      for (let i = 0; i < queue.length; i += 1) {
        if (this.stopRequested) {
          break;
        }

        const lead = queue[i];
        if (!lead) {
          continue;
        }

        // Re-read the row before sending so edits/skips made after queueing are respected.
        const latestLeads = await sheets.getAllLeads();
        const latest = latestLeads.find((item) => item.rowIndex === lead.rowIndex);
        if (
          !latest ||
          latest.status.trim().toUpperCase() !== 'APPROVED' ||
          !isValidEmailSyntax(latest.recruiter_email)
        ) {
          this.batchState.queued = Math.max(0, queue.length - (i + 1));
          continue;
        }

        // Re-check live daily cap before every send when live.
        if (!runtime.dryRun) {
          const logs = await sheets.getOutreachLog();
          const sentToday = countSentToday(logs, this.now());
          if (sentToday >= runtime.dailyCap) {
            this.batchState.lastError = `Stopped: daily email cap reached (${sentToday}/${runtime.dailyCap}).`;
            break;
          }
        }

        this.batchState.currentLeadId = latest.lead_id;
        this.batchState.nextSendAt = null;

        try {
          await this.dispatchLeadEmail(latest, {
            subject: latest.email_subject,
            body: latest.email_body,
            isFollowup: false,
            runtimeConfig: runtime,
          });
          this.batchState.sentInBatch += 1;
        } catch (error) {
          this.batchState.failedInBatch += 1;
          this.batchState.lastError = error instanceof Error ? error.message : String(error);
        }

        this.batchState.queued = Math.max(0, queue.length - (i + 1));

        if (i < queue.length - 1 && !this.stopRequested) {
          const delayMs = this.computeDelayMs(runtime);
          this.batchState.nextSendAt = new Date(this.now().getTime() + delayMs).toISOString();
          await this.sleep(delayMs);
        }
      }
    } catch (error) {
      this.batchState.lastError = error instanceof Error ? error.message : String(error);
      console.error('[mailer] Batch loop error:', this.batchState.lastError);
    } finally {
      this.batchState.running = false;
      this.batchState.currentLeadId = null;
      this.batchState.nextSendAt = null;
      this.stopRequested = false;
    }
  }

  stopBatchSend(): BatchWorkerState {
    if (this.batchState.running) {
      this.stopRequested = true;
    }
    return { ...this.batchState };
  }
}

let defaultMailer: MailerService | null = null;

export function getMailerService(): MailerService {
  if (!defaultMailer) {
    defaultMailer = new MailerService();
  }
  return defaultMailer;
}
