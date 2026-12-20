import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { loadCandidateProfile } from './config/profileLoader.js';
import { getEnv } from './env.js';
import { createEmailDomainValidator } from './services/emailValidator.js';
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
  rawPost: z.string().trim().min(15, 'rawPost must be at least 15 characters'),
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

export interface CreateAppDependencies {
  sheetsService?: Pick<
    SheetsService,
    'getConfig' | 'getAllLeads' | 'appendLeads' | 'updateLeadRow' | 'logAction' | 'getOutreachLog'
  >;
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
}

export function createApp(deps: CreateAppDependencies = {}) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  const resolveSheets = () => deps.sheetsService ?? getSheetsService();
  const resolveMailer = () => deps.mailerService ?? getMailerService();
  const resolveScraper = () => deps.runScraper ?? ((opts) => runJobScraper(opts));
  const resolveEmailValidator = () => deps.validateEmailDomain ?? createEmailDomainValidator();
  const resolveProcessNewLeads = () =>
    deps.processNewLeadsFn ??
    ((limit) =>
      processNewLeads(limit, {
        sheetsService: deps.sheetsService,
        validateEmailDomain: deps.validateEmailDomain,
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

    try {
      const runSniper = resolveIngestHiringPost();
      const result = await runSniper(parsedBody.data);
      res.json(result);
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
      const updates = parsedBody.data;

      let mxValid: boolean | null = null;
      if (updates.recruiter_email !== undefined && updates.recruiter_email.trim() !== '') {
        mxValid = await validateEmail(updates.recruiter_email);
      }

      const lead = await sheets.updateLeadRow(rowIndex, updates);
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
