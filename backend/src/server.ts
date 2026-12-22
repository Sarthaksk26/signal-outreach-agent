import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { loadCandidateProfile } from './config/profileLoader.js';
import { getEnv } from './env.js';
import { createEmailDomainValidator, isValidEmailSyntax } from './services/emailValidator.js';
import {
  enrichLeadContact,
  type EnrichLeadContactFn,
} from './services/enrichmentService.js';
import { createLeadsRouter } from './routes/leads.js';
import {
  draftAndSendFollowup,
  getFollowupsDue,
  type DraftAndSendFollowupResult,
} from './services/followupService.js';
import { getMailerService, type MailerService } from './services/mailerService.js';
import {
  calculateDaysLeftToLwd,
  ingestHiringPost,
  processNewLeads,
  validateHiringPostText,
  type IngestHiringPostInput,
  type IngestHiringPostResult,
  type ProcessNewLeadsResult,
} from './services/outreachService.js';
import { runJobScraper, type RunScraperResult } from './services/scraperService.js';
import { getSheetsService, type SheetsService } from './services/sheetsService.js';
import type { CandidateProfile, Lead, NewLeadInput, ScrapedJob } from './types.js';

export { calculateDaysLeftToLwd };

const profile: CandidateProfile = loadCandidateProfile();

const ScrapeRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(50).default(5),
    hours: z.number().int().min(1).max(720).default(72),
  })
  .default({});

const ProcessLeadsRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(50).default(5),
  })
  .default({});

const SniperParseRequestSchema = z.object({
  rawPost: z.string().trim().min(1, 'rawPost is required'),
  linkedinUrl: z
    .string()
    .trim()
    .url('linkedinUrl must be a valid URL')
    .optional()
    .or(z.literal('').transform(() => undefined)),
});

export function buildScrapeNotes(job: ScrapedJob, emailDroppedWarning: boolean): string {
  const parts: string[] = [];
  if (emailDroppedWarning) {
    parts.push('Dropped extracted email (failed MX check)');
  }
  if (job.description) {
    const compact = job.description.replace(/\s+/g, ' ').trim();
    const snippet = compact.length > 350 ? `${compact.slice(0, 347)}...` : compact;
    parts.push(snippet);
  }
  return parts.join(' | ');
}

const LeadPatchSchema = z
  .object({
    recruiter_name: z.string().optional(),
    recruiter_email: z.string().trim().optional(),
    linkedin_url: z.string().trim().optional(),
    email_subject: z.string().optional(),
    email_body: z.string().optional(),
    linkedin_note: z.string().optional(),
    status: z.string().trim().optional(),
    replied: z.string().trim().optional(),
    notes: z.string().optional(),
  })
  .strict();

function parseRowIndexParam(raw: string | string[] | undefined): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || !/^\d+$/.test(value)) {
    return null;
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num < 2) {
    return null;
  }
  return num;
}

type AppSheetsService = Pick<
  SheetsService,
  'getConfig' | 'getAllLeads' | 'appendLeads' | 'updateLeadRow' | 'logAction' | 'getOutreachLog'
> & {
  syncDailyMetrics?: (now?: Date) => Promise<unknown>;
};

async function syncMetricsSafely(
  sheets: AppSheetsService,
  context: string,
): Promise<void> {
  if (typeof sheets.syncDailyMetrics !== 'function') {
    return;
  }
  try {
    await sheets.syncDailyMetrics(new Date());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[metrics] Daily_Metrics sync failed after ${context}:`, message);
  }
}

export interface CreateAppDependencies {
  sheetsService?: AppSheetsService;
  mailerService?: Pick<
    MailerService,
    'sendOne' | 'sendFollowupEmail' | 'startBatchSend' | 'stopBatchSend' | 'getStatus'
  >;
  runScraper?: (options: { limit: number; hours: number }) => Promise<RunScraperResult>;
  validateEmailDomain?: (email: string) => Promise<boolean>;
  processNewLeadsFn?: (limit: number) => Promise<ProcessNewLeadsResult>;
  ingestHiringPostFn?: (input: IngestHiringPostInput) => Promise<IngestHiringPostResult>;
  getFollowupsDueFn?: () => Promise<Lead[]>;
  draftAndSendFollowupFn?: (rowIndex: number) => Promise<DraftAndSendFollowupResult>;
  enrichLeadContactFn?: EnrichLeadContactFn;
  enrichLeadContact?: EnrichLeadContactFn;
}

export function createApp(deps: CreateAppDependencies = {}) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  const resolveSheets = () => deps.sheetsService ?? getSheetsService();
  const resolveMailer = () => deps.mailerService ?? getMailerService();
  const resolveScraper = () => deps.runScraper ?? ((opts) => runJobScraper(opts));
  const resolveEmailValidator = () => deps.validateEmailDomain ?? createEmailDomainValidator();
  const resolveEnrichLeadContact = (): EnrichLeadContactFn =>
    deps.enrichLeadContactFn ??
    deps.enrichLeadContact ??
    ((lead) => enrichLeadContact(lead));
  const resolveProcessNewLeads = () =>
    deps.processNewLeadsFn ??
    ((limit) =>
      processNewLeads(limit, {
        sheetsService: deps.sheetsService,
        validateEmailDomain: deps.validateEmailDomain,
        enrichLeadContact: resolveEnrichLeadContact(),
      }));
  const resolveIngestHiringPost = () =>
    deps.ingestHiringPostFn ??
    ((input) =>
      ingestHiringPost(input, {
        sheetsService: deps.sheetsService,
        validateEmailDomain: deps.validateEmailDomain,
      }));
  const resolveFollowupsDue = () =>
    deps.getFollowupsDueFn ?? (() => getFollowupsDue({ sheetsService: deps.sheetsService }));
  const resolveSendFollowup = () =>
    deps.draftAndSendFollowupFn ??
    ((rowIndex) =>
      draftAndSendFollowup(rowIndex, {
        sheetsService: deps.sheetsService,
        mailerService: deps.mailerService,
      }));

  app.use(
    '/api/leads',
    createLeadsRouter({
      resolveSheets,
      enrichLeadContactFn: resolveEnrichLeadContact(),
    }),
  );

  app.get('/api/health', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const sheets = resolveSheets();
      const config = await sheets.getConfig();
      const lwdDate = config['lwd_date'] || profile.lwd_date;
      const daysLeftToLwd = calculateDaysLeftToLwd(lwdDate);
      res.json({
        ok: true,
        config,
        daysLeftToLwd,
        hunterConfigured: Boolean(String(process.env.HUNTER_API_KEY ?? '').trim()),
        serperConfigured: Boolean(String(process.env.SERPER_API_KEY ?? '').trim()),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/leads', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const sheets = resolveSheets();
      const leads = await sheets.getAllLeads();
      res.json({
        count: leads.length,
        leads,
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/scrape', async (req: Request, res: Response, next: NextFunction) => {
    const sheets = resolveSheets();
    const parsedBody = ScrapeRequestSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      res.status(400).json({
        ok: false,
        error: 'Invalid scrape request parameters.',
        details: parsedBody.error.flatten().fieldErrors,
      });
      return;
    }

    const { limit, hours } = parsedBody.data;

    try {
      const scraper = resolveScraper();
      const validateEmail = resolveEmailValidator();
      const { jobs, warnings } = await scraper({ limit, hours });

      const allWarnings = [...warnings];
      const leadsToInsert: NewLeadInput[] = [];

      for (const job of jobs) {
        let verifiedEmail = '';
        let emailDropped = false;

        if (job.extracted_email.trim()) {
          const isValidDomain = await validateEmail(job.extracted_email);
          if (isValidDomain) {
            verifiedEmail = job.extracted_email.trim().toLowerCase();
          } else {
            emailDropped = true;
            allWarnings.push(
              `[mx-skip] Dropped unverified email domain for ${job.company || 'unknown'} / ${job.role || 'unknown'}`,
            );
          }
        }

        leadsToInsert.push({
          source: job.source,
          market_track: job.market_track,
          company: job.company,
          role: job.role,
          location: job.location,
          job_url: job.job_url,
          recruiter_email: verifiedEmail,
          status: 'NEW',
          eval_status: '',
          followup_count: '0',
          notes: buildScrapeNotes(job, emailDropped),
        });
      }

      const { insertedCount, skippedDuplicates } = await sheets.appendLeads(leadsToInsert);

      await sheets.logAction({
        lead_id: 'SYSTEM',
        channel: 'scraper',
        recipient: '',
        action: `SCRAPE_RUN limit=${limit} hours=${hours} scraped=${jobs.length} inserted=${insertedCount} skipped=${skippedDuplicates}`,
        provider_used: 'python-jobspy',
        error_message: allWarnings.slice(0, 5).join(' | '),
      });
      await syncMetricsSafely(sheets, 'scrape');

      res.json({
        scrapedCount: jobs.length,
        insertedCount,
        skippedDuplicates,
        warnings: allWarnings,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown scraper error';
      try {
        await sheets.logAction({
          lead_id: 'SYSTEM',
          channel: 'scraper',
          recipient: '',
          action: `SCRAPE_FAILED limit=${limit} hours=${hours}`,
          provider_used: 'python-jobspy',
          error_message: message,
        });
      } catch {
        // Do not mask the primary scrape error if logging also fails.
      }
      next(error);
    }
  });

  app.post('/api/leads/process', async (req: Request, res: Response, next: NextFunction) => {
    const parsedBody = ProcessLeadsRequestSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      res.status(400).json({
        ok: false,
        error: 'Invalid process request parameters.',
        details: parsedBody.error.flatten().fieldErrors,
      });
      return;
    }

    try {
      const runProcess = resolveProcessNewLeads();
      const result = await runProcess(parsedBody.data.limit);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/sniper/parse', async (req: Request, res: Response, next: NextFunction) => {
    const parsedBody = SniperParseRequestSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      res.status(400).json({
        ok: false,
        error: 'Invalid hiring post payload.',
        details: parsedBody.error.flatten().fieldErrors,
      });
      return;
    }

    const postTextError = validateHiringPostText(parsedBody.data.rawPost);
    if (postTextError) {
      res.status(400).json({ ok: false, error: postTextError });
      return;
    }

    try {
      const runSniper = resolveIngestHiringPost();
      const result = await runSniper(parsedBody.data);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/metrics/sync', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const sheets = resolveSheets();
      if (typeof sheets.syncDailyMetrics !== 'function') {
        res.status(501).json({ ok: false, error: 'Daily_Metrics sync is not available.' });
        return;
      }
      const metrics = await sheets.syncDailyMetrics(new Date());
      res.json({ ok: true, metrics });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/leads/:rowIndex', async (req: Request, res: Response, next: NextFunction) => {
    const rowIndex = parseRowIndexParam(req.params['rowIndex']);
    if (rowIndex === null) {
      res.status(400).json({ ok: false, error: 'Invalid rowIndex. Must be an integer >= 2.' });
      return;
    }

    const parsedBody = LeadPatchSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      res.status(400).json({
        ok: false,
        error: 'Invalid lead update fields.',
        details: parsedBody.error.flatten().fieldErrors,
      });
      return;
    }

    try {
      const sheets = resolveSheets();
      const validateEmail = resolveEmailValidator();
      const updates = { ...parsedBody.data };
      const allLeads = await sheets.getAllLeads();
      const currentLead = allLeads.find((lead) => lead.rowIndex === rowIndex);
      if (!currentLead) {
        res.status(404).json({ ok: false, error: `Lead at rowIndex ${rowIndex} not found.` });
        return;
      }

      const currentStatus = currentLead.status.trim().toUpperCase();
      const requestedStatus = (updates.status ?? '').trim().toUpperCase();
      if (updates.status !== undefined) {
        updates.status = requestedStatus;
      }

      const nextEmail =
        updates.recruiter_email !== undefined
          ? updates.recruiter_email.trim()
          : currentLead.recruiter_email.trim();
      if (
        requestedStatus === 'APPROVED' &&
        (nextEmail === '' || !isValidEmailSyntax(nextEmail))
      ) {
        res.status(400).json({
          ok: false,
          error: 'Cannot approve a lead without a valid recruiter email.',
        });
        return;
      }

      let linkedInTransition = false;
      if (requestedStatus === 'LINKEDIN_SENT') {
        if (currentStatus === 'SENT') {
          // Never downgrade a sent email lead to LinkedIn-only status.
          delete updates.status;
        } else if (currentStatus !== 'LINKEDIN_SENT') {
          linkedInTransition = true;
        }
      }

      let mxValid: boolean | null = null;
      if (updates.recruiter_email !== undefined && updates.recruiter_email.trim() !== '') {
        mxValid = await validateEmail(updates.recruiter_email);
      }

      const lead = await sheets.updateLeadRow(rowIndex, updates);

      if (linkedInTransition) {
        await sheets.logAction({
          lead_id: lead.lead_id,
          channel: 'linkedin',
          recipient: lead.recruiter_email,
          action: 'LINKEDIN_SENT',
          provider_used: 'manual',
          error_message: '',
        });
      }

      const repliedChanged =
        updates.replied !== undefined &&
        updates.replied.trim().toUpperCase() !== currentLead.replied.trim().toUpperCase();
      if (linkedInTransition || repliedChanged || requestedStatus === 'INTERVIEW') {
        await syncMetricsSafely(sheets, 'lead update');
      }

      res.json({ ok: true, lead, mxValid });
    } catch (error) {
      next(error);
    }
  });

  app.post(
    '/api/mailer/send-one/:rowIndex',
    async (req: Request, res: Response, next: NextFunction) => {
      const rowIndex = parseRowIndexParam(req.params['rowIndex']);
      if (rowIndex === null) {
        res.status(400).json({ ok: false, error: 'Invalid rowIndex. Must be an integer >= 2.' });
        return;
      }

      try {
        const mailer = resolveMailer();
        const result = await mailer.sendOne(rowIndex);
        res.json({ ok: true, result });
      } catch (error) {
        next(error);
      }
    },
  );

  app.post('/api/mailer/run-batch', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const mailer = resolveMailer();
      const state = await mailer.startBatchSend();
      res.json({ ok: true, state });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('already running')) {
        res.status(409).json({ ok: false, error: message });
        return;
      }
      next(error);
    }
  });

  app.post('/api/mailer/stop-batch', (_req: Request, res: Response) => {
    const mailer = resolveMailer();
    const state = mailer.stopBatchSend();
    res.json({ ok: true, state });
  });

  app.get('/api/mailer/status', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const mailer = resolveMailer();
      const status = await mailer.getStatus();
      res.json({ ok: true, ...status });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/followups/due', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const getDue = resolveFollowupsDue();
      const leads = await getDue();
      res.json({ count: leads.length, leads });
    } catch (error) {
      next(error);
    }
  });

  app.post(
    '/api/followups/send/:rowIndex',
    async (req: Request, res: Response, next: NextFunction) => {
      const rowIndex = parseRowIndexParam(req.params['rowIndex']);
      if (rowIndex === null) {
        res.status(400).json({ ok: false, error: 'Invalid rowIndex. Must be an integer >= 2.' });
        return;
      }

      try {
        const sendFollowup = resolveSendFollowup();
        const result = await sendFollowup(rowIndex);
        res.json({ ok: true, result });
      } catch (error) {
        next(error);
      }
    },
  );

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    console.error('[api-error]', message);
    res.status(500).json({ ok: false, error: message });
  });

  return app;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const env = getEnv();
  const app = createApp();
  app.listen(env.PORT, () => {
    console.log(`signal-outreach-agent API listening on http://localhost:${env.PORT}`);
  });
}
