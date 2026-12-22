import { z } from 'zod';
import { loadCandidateProfile } from '../config/profileLoader.js';
import {
  MARKET_TRACKS,
  type CandidateProfile,
  type Lead,
  type LeadFields,
  type LeadUpdate,
  type NewLeadInput,
} from '../types.js';
import { createEmailDomainValidator } from './emailValidator.js';
import {
  enrichLeadContact as defaultEnrichLeadContact,
  type EnrichmentResult,
} from './enrichmentService.js';
import {
  generateStructuredJson,
  type ChatMessage,
  type LlmJsonResult,
} from './llmRouter.js';
import {
  EMAIL_BODY_MAX_WORDS,
  EMAIL_BODY_TARGET_MAX_WORDS,
  EMAIL_BODY_TARGET_MIN_WORDS,
  EMAIL_SUBJECT_MAX_CHARS,
  LINKEDIN_NOTE_MAX_CHARS,
  LINKEDIN_NOTE_TARGET_MAX_CHARS,
  LINKEDIN_NOTE_TARGET_MIN_CHARS,
  detectMinimumYearsRequirement,
  evaluateDraft,
  formatEmailBody,
  type QualityGateResult,
} from './qualityGate.js';
import {
  buildLeadFields,
  getSheetsService,
  toIstDateKey,
  type SheetsService,
} from './sheetsService.js';

const defaultProfile: CandidateProfile = loadCandidateProfile();

export const RESUME_TRACKS = ['SDET_PLAYWRIGHT', 'AI_QA'] as const;

export const LeadDraftResponseSchema = z.object({
  fit_score: z.coerce.number().int().min(1).max(5),
  resume_track: z.enum(RESUME_TRACKS),
  email_subject: z.string().trim(),
  email_body: z.string().trim(),
  linkedin_note: z.string().trim(),
});

export type LeadDraftResponse = z.infer<typeof LeadDraftResponseSchema>;

export const HiringPostParseResponseSchema = z.object({
  recruiter_name: z.string().trim().default(''),
  recruiter_email: z.string().trim().default(''),
  company: z.string().trim().default(''),
  role: z.string().trim().default(''),
  location: z.string().trim().default(''),
  market_track: z.enum(MARKET_TRACKS).default('India-Local'),
  fit_score: z.coerce.number().int().min(1).max(5),
  resume_track: z.enum(RESUME_TRACKS),
  email_subject: z.string().trim(),
  email_body: z.string().trim(),
  linkedin_note: z.string().trim(),
});

export type HiringPostParseResponse = z.infer<typeof HiringPostParseResponseSchema>;

const EMAIL_REGEX = /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g;

const IGNORED_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'domain.com',
  'sentry.io',
]);

export function extractEmailFromText(text: string): string {
  const matches = text.match(EMAIL_REGEX);
  if (!matches) {
    return '';
  }
  for (const raw of matches) {
    const candidate = raw.trim().replace(/[.,;:()[\]<>'"]+$/, '').toLowerCase();
    const parts = candidate.split('@');
    const local = parts[0] ?? '';
    const domain = parts[1] ?? '';
    if (!local || !domain || IGNORED_EMAIL_DOMAINS.has(domain)) {
      continue;
    }
    if (local === 'noreply' || local === 'no-reply') {
      continue;
    }
    return candidate;
  }
  return '';
}

export const SNIPER_POST_TEXT_REQUIRED_MESSAGE =
  "Please paste the actual job post text (not just the LinkedIn link) so the AI doesn't guess company/role details.";

const URL_IN_TEXT = /\b(?:https?:\/\/|www\.)[^\s]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s]*/gi;

export function extractNonUrlPostText(rawPost: string): string {
  return String(rawPost || '')
    .replace(URL_IN_TEXT, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s|:;,.!?()<>-]+|[\s|:;,.!?()<>-]+$/g, '')
    .trim();
}

export function validateHiringPostText(rawPost: string): string | null {
  return extractNonUrlPostText(rawPost).length < 15 ? SNIPER_POST_TEXT_REQUIRED_MESSAGE : null;
}

export function normalizeDraftForLead<
  T extends { fit_score: number; email_body: string },
>(
  draft: T,
  sourceText: string,
  recruiterName: string,
  candidateName: string,
): T {
  const minimumYears = detectMinimumYearsRequirement(sourceText);
  const cappedFit =
    minimumYears !== null && minimumYears >= 5 && draft.fit_score > 2 ? 2 : draft.fit_score;
  return {
    ...draft,
    fit_score: cappedFit,
    email_body: formatEmailBody(draft.email_body, recruiterName, candidateName),
  };
}

export function calculateDaysLeftToLwd(lwdDateIso: string, now: Date = new Date()): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(lwdDateIso.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const targetUtc = Date.UTC(year, month - 1, day);
  const [todayYear, todayMonth, todayDay] = toIstDateKey(now).split('-').map(Number);
  const todayUtc = Date.UTC(todayYear ?? 1970, (todayMonth ?? 1) - 1, todayDay ?? 1);
  const diffMs = targetUtc - todayUtc;
  return Math.max(0, Math.ceil(diffMs / 86_400_000));
}

const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

export function formatLwdParts(lwdDateIso: string): { short: string; long: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(lwdDateIso ?? '').trim());
  if (!match) {
    return { short: '', long: '' };
  }
  const month = MONTH_SHORT_NAMES[Number(match[2]) - 1] ?? match[2] ?? '';
  const day = Number(match[3]);
  return {
    short: `${month} ${day}`,
    long: `${month} ${day}, ${match[1]}`,
  };
}

export function getNoticePeriodLine(daysLeft: number | null, lwdDateIso = ''): string {
  const parts = formatLwdParts(lwdDateIso);
  if (daysLeft !== null && daysLeft <= 30) {
    return parts.short
      ? `Serving notice — joining in under 30 days (LWD: ${parts.short})`
      : 'Serving notice — joining in under 30 days';
  }
  return parts.long
    ? `Serving notice period (LWD: ${parts.long})`
    : 'Serving notice period';
}

export function buildSystemPrompt(
  profile: CandidateProfile,
  noticeLine: string,
  lwdDateIso = '',
): string {
  const lwdParts = formatLwdParts(lwdDateIso);
  const lwdShort = lwdParts.short || 'LWD';
  return [
    'You are writing concise, human micro-storytelling job outreach on behalf of the candidate below.',
    'Every email must read like a real person sharing one specific story, never a buzzword dump.',
    'STRICT RULES:',
    '- Return ONLY a valid JSON object matching the requested schema. No markdown fences or prose.',
    `- NEVER claim skills not in allowed_skills: ${profile.allowed_skills.join(', ')}.`,
    '- Do NOT mention Selenium, Cypress, Katalon, Appium, PyTorch, TensorFlow, Kubernetes, Terraform, Java, C#, Ruby, Golang, or Rust.',
    '- NEVER use clichés: delve, thrilled, thrilled to share, synergy, leverage, testament, I hope this email finds you well, passionate, rockstar, ninja, cutting-edge, game-changer, journey of a thousand miles, ever since I was, humbled, esteemed, robust.',
    '- NEVER leave placeholders like [name], [company], [role], {{...}}, undefined, null, or TBD.',
    '- Plain text only (no HTML, no bullet spam, no emojis).',
    '- STRICT ANTI-HALLUCINATION: NEVER invent fake product stories ("I have used your app for years"), fake familiarity, or guessed tech stacks that are absent from the job description or notes. If JD notes are sparse, anchor Beat 1 cleanly on the exact role, company, and location.',
    '- NEVER claim "2 years of Playwright automation experience" or similar duration inflation.',
    '- Frame experience accurately and truthfully: 2+ years of manual/release QA testing Instagram across Android, iOS, web, and VR-Oculus, plus a hands-on Playwright + TypeScript E2E/API automation framework (POM, storage-state auth, custom fixtures, GitHub Actions CI) and live Dockerized full-stack experience (vivahvedh.com).',
    '- If the job description or job URL clearly requires 5+ years of minimum experience, set fit_score to 2 or lower (candidate has ~2.5 years).',
    `- email_subject: recruiter-scannable, under ${EMAIL_SUBJECT_MAX_CHARS} chars, following the pattern: "<Role> — Serving Notice (LWD ${lwdShort}) | ${profile.name}". Shorten <Role> if needed to stay under ${EMAIL_SUBJECT_MAX_CHARS} chars.`,
    `- email_body: target ${EMAIL_BODY_TARGET_MIN_WORDS}-${EMAIL_BODY_TARGET_MAX_WORDS} words, hard max ${EMAIL_BODY_MAX_WORDS} words. Use exactly 3 short body paragraphs separated by blank lines (a 3-beat micro-story arc):`,
    '  BEAT 1 — Grounded personalization hook (1-2 sentences): anchor on a real detail from the job title, company, location, or JD/post notes (release speed, mobile/web scope, Playwright/API automation needs). No invented product stories or guessed stacks.',
    '  BEAT 2 — One real builder micro-story (2-3 sentences): tell one concise, authentic story from the candidate profile that matches the role instead of listing buzzwords. QA / Automation angle: 2+ years validating weekly releases across Android, iOS, foldables, web, and VR hardware, spotting manual regression bottlenecks, and building a Playwright + TypeScript UI/API framework (storageState, POM, GitHub Actions CI) to automate those flows cleanly. AI QA / Tooling angle (only when the JD mentions AI/modern QA tooling): pair 2+ years of release QA with building an open-source Playwright-tested AI outreach tool with a deterministic quality gate so drafts cannot hallucinate skills.',
    '  BEAT 3 — Dynamic notice context & soft close (1-2 sentences): weave availability in naturally and end with a low-friction question.',
    `- Format email_body exactly as: "Hi <Name>,\\n\\n<Beat 1>\\n\\n<Beat 2>\\n\\n<Beat 3>\\n\\nBest,\\n${profile.name}". Use blank lines between paragraphs; never return a single wall of text.`,
    `- linkedin_note: target ${LINKEDIN_NOTE_TARGET_MIN_CHARS}-${LINKEDIN_NOTE_TARGET_MAX_CHARS} characters (strictly <= ${LINKEDIN_NOTE_MAX_CHARS} chars). Structure: "Hi <Name>," (or "Hi!") + specific role/company tie-in + one tight micro-story proof line + notice/availability + warm sign-off.`,
    '- Include at least one concrete proof point from the profile (Playwright, Instagram, vivahvedh, TypeScript, Docker, or ISTQB).',
    `- Include availability naturally: "${noticeLine}".`,
    '',
    'CANDIDATE PROFILE:',
    `Name: ${profile.name}`,
    `Location: ${profile.location}`,
    `Preferred locations: ${profile.preferred_locations.join(', ')}`,
    `Summary: ${profile.summary}`,
  ].join('\n');
}

export function buildLeadDraftUserPrompt(lead: Lead): string {
  return [
    'Score this job lead (fit_score integer 1-5) and draft micro-storytelling outreach.',
    'Choose resume_track as "SDET_PLAYWRIGHT" (default for Playwright/QA/SDET) or "AI_QA" (only if AI/LLM evaluation focus).',
    'Return JSON with exact keys: fit_score, resume_track, email_subject, email_body, linkedin_note.',
    'Beat 1 must anchor only on the real facts below; do not invent product stories or tech stacks when JD notes are sparse.',
    '',
    `Company: ${lead.company}`,
    `Role: ${lead.role}`,
    `Location: ${lead.location}`,
    `Market track: ${lead.market_track}`,
    `Source: ${lead.source}`,
    `Recruiter name: ${lead.recruiter_name || 'Unknown'}`,
    `Job URL: ${lead.job_url}`,
    `Notes / JD snippet: ${lead.notes}`,
  ].join('\n');
}

function buildCorrectionMessages(
  baseMessages: ChatMessage[],
  previousDraft: { email_subject: string; email_body: string; linkedin_note: string },
  issues: string[],
): ChatMessage[] {
  return [
    ...baseMessages,
    {
      role: 'assistant',
      content: JSON.stringify(previousDraft),
    },
    {
      role: 'user',
      content: [
        'Your previous JSON draft failed the deterministic SDET quality gate for these issues:',
        ...issues.map((issue) => `- ${issue}`),
        'Fix every single issue and return ONLY the corrected valid JSON object with the exact same keys.',
      ].join('\n'),
    },
  ];
}

type OutreachSheets = Pick<
  SheetsService,
  'getConfig' | 'getAllLeads' | 'appendLeads' | 'updateLeadRow' | 'logAction'
> & {
  syncDailyMetrics?: (now?: Date) => Promise<unknown>;
};

async function syncMetricsSafely(
  sheets: OutreachSheets,
  now: Date,
  context: string,
): Promise<void> {
  if (typeof sheets.syncDailyMetrics !== 'function') {
    return;
  }
  try {
    await sheets.syncDailyMetrics(now);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[metrics] Daily_Metrics sync failed after ${context}:`, message);
  }
}

export interface OutreachDependencies {
  sheetsService?: OutreachSheets;
  callLlm?: <T>(
    messages: ChatMessage[],
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  ) => Promise<LlmJsonResult<T>>;
  validateEmailDomain?: (email: string) => Promise<boolean>;
  enrichLeadContact?: (lead: Lead) => Promise<EnrichmentResult>;
  profile?: CandidateProfile;
  now?: () => Date;
}

function needsContactEnrichment(lead: Lead): boolean {
  return (
    String(lead.recruiter_email ?? '').trim() === '' ||
    String(lead.linkedin_url ?? '').trim() === ''
  );
}

function emptyEnrichment(): EnrichmentResult {
  return {
    recruiter_name: '',
    recruiter_email: '',
    linkedin_url: '',
    suggested_contacts: [],
    notes: '',
    sources: [],
    status_notes: [],
  };
}

async function safeEnrichLead(
  enrich: (lead: Lead) => Promise<EnrichmentResult>,
  lead: Lead,
): Promise<EnrichmentResult> {
  try {
    const result = await enrich(lead);
    return result ?? emptyEnrichment();
  } catch {
    return emptyEnrichment();
  }
}

/** Fill only previously-empty contact fields on the working lead. */
function replaceGenericGreeting(text: string, recruiterName: string): string {
  const firstName = String(recruiterName ?? '').trim().split(/\s+/)[0] ?? '';
  if (!firstName) {
    return text;
  }
  return String(text ?? '').replace(
    /^(\s*)Hi\s+(?:there|Hiring\s+Team)\s*,/i,
    `$1Hi ${firstName},`,
  );
}

function applyEnrichmentToLead(
  lead: Lead,
  enrichment: EnrichmentResult,
  updates: LeadUpdate,
): boolean {
  let foundName = false;
  const newName = String(enrichment.recruiter_name ?? '').trim();
  const newEmail = String(enrichment.recruiter_email ?? '').trim().toLowerCase();
  const newLinkedIn = String(enrichment.linkedin_url ?? '').trim();
  const newNotes = String(enrichment.notes ?? '');
  if (!lead.recruiter_name.trim() && newName) {
    lead.recruiter_name = newName;
    updates.recruiter_name = newName;
    foundName = true;
  }
  if (!lead.recruiter_email.trim() && newEmail) {
    lead.recruiter_email = newEmail;
    updates.recruiter_email = newEmail;
  }
  if (!lead.linkedin_url.trim() && newLinkedIn) {
    lead.linkedin_url = newLinkedIn;
    updates.linkedin_url = newLinkedIn;
  }
  if (newNotes.trim() && newNotes !== lead.notes) {
    lead.notes = newNotes;
    updates.notes = newNotes;
  }
  return foundName;
}

export interface ProcessedLeadSummary {
  lead_id: string;
  rowIndex: number;
  company: string;
  role: string;
  fit_score: number | null;
  status: string;
  eval_status: string;
  providerUsed: string;
  retried: boolean;
}

export interface ProcessNewLeadsResult {
  processedCount: number;
  readyCount: number;
  lowFitCount: number;
  needsEditCount: number;
  results: ProcessedLeadSummary[];
}

export async function processNewLeads(
  limit: number = 5,
  deps: OutreachDependencies = {},
): Promise<ProcessNewLeadsResult> {
  const sheets = deps.sheetsService ?? getSheetsService();
  const callLlm = deps.callLlm ?? ((messages, schema) => generateStructuredJson(messages, schema));
  const enrichLead = deps.enrichLeadContact ?? ((lead: Lead) => defaultEnrichLeadContact(lead));
  const profile = deps.profile ?? defaultProfile;
  const now = deps.now ? deps.now() : new Date();

  const [config, allLeads] = await Promise.all([sheets.getConfig(), sheets.getAllLeads()]);
  const lwdDate = config['lwd_date'] || profile.lwd_date;
  const daysLeft = calculateDaysLeftToLwd(lwdDate, now);
  const noticeLine = getNoticePeriodLine(daysLeft, lwdDate);
  const systemPrompt = buildSystemPrompt(profile, noticeLine, lwdDate);

  const pendingLeads = allLeads
    .filter((lead) => lead.status.trim().toUpperCase() === 'NEW')
    .slice(0, Math.max(1, limit));

  let readyCount = 0;
  let lowFitCount = 0;
  let needsEditCount = 0;
  const results: ProcessedLeadSummary[] = [];

  for (const lead of pendingLeads) {
    const workingLead: Lead = { ...lead };
    const enrichmentUpdates: LeadUpdate = {};
    let enrichedOnce = false;
    const existingFitScore = Number(lead.fit_score);
    if (
      needsContactEnrichment(workingLead) &&
      Number.isFinite(existingFitScore) &&
      existingFitScore >= 4
    ) {
      enrichedOnce = true;
      const enrichment = await safeEnrichLead(enrichLead, workingLead);
      applyEnrichmentToLead(workingLead, enrichment, enrichmentUpdates);
    }

    const userPrompt = buildLeadDraftUserPrompt(workingLead);

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];

    try {
      let llmResult = await callLlm(messages, LeadDraftResponseSchema);
      let draft = normalizeDraftForLead(
        llmResult.data,
        `${workingLead.job_url}\n${workingLead.notes}`,
        workingLead.recruiter_name,
        profile.name,
      );
      let retried = false;

      let evalResult = evaluateDraft(draft, profile);
      if (draft.fit_score >= 3 && !evalResult.passed) {
        retried = true;
        const retryMessages = buildCorrectionMessages(messages, draft, evalResult.issues);
        llmResult = await callLlm(retryMessages, LeadDraftResponseSchema);
        draft = normalizeDraftForLead(
          llmResult.data,
          `${workingLead.job_url}\n${workingLead.notes}`,
          workingLead.recruiter_name,
          profile.name,
        );
        evalResult = evaluateDraft(draft, profile);
      }

      // High-fit leads missing contact info: enrich before finalizing the draft
      // so the saved greeting uses the real recruiter name when one is found.
      if (!enrichedOnce && draft.fit_score >= 4 && needsContactEnrichment(workingLead)) {
        enrichedOnce = true;
        const enrichment = await safeEnrichLead(enrichLead, workingLead);
        const newlyFoundName = applyEnrichmentToLead(workingLead, enrichment, enrichmentUpdates);
        if (newlyFoundName) {
          const updatedBody = formatEmailBody(
            draft.email_body,
            workingLead.recruiter_name,
            profile.name,
          );
          const updatedNote = replaceGenericGreeting(
            draft.linkedin_note,
            workingLead.recruiter_name,
          );
          if (updatedBody !== draft.email_body || updatedNote !== draft.linkedin_note) {
            const candidateDraft = {
              ...draft,
              email_body: updatedBody,
              linkedin_note: updatedNote,
            };
            const candidateEval = evaluateDraft(candidateDraft, profile);
            if (candidateEval.passed) {
              draft = candidateDraft;
              evalResult = candidateEval;
            }
          }
        }
      }

      if (draft.fit_score < 3) {
        const evalStatus = 'SKIPPED_LOW_FIT';
        const status = 'SKIPPED_LOW_FIT';
        await sheets.updateLeadRow(lead.rowIndex, {
          ...enrichmentUpdates,
          fit_score: String(draft.fit_score),
          resume_track: draft.resume_track,
          email_subject: draft.email_subject,
          email_body: draft.email_body,
          linkedin_note: draft.linkedin_note,
          eval_status: evalStatus,
          status,
        });
        await sheets.logAction({
          lead_id: lead.lead_id,
          channel: 'llm',
          recipient: workingLead.recruiter_email,
          action: `SCORE_LOW_FIT score=${draft.fit_score}`,
          provider_used: `${llmResult.providerUsed}:${llmResult.modelUsed}`,
          error_message: '',
        });

        lowFitCount += 1;
        results.push({
          lead_id: lead.lead_id,
          rowIndex: lead.rowIndex,
          company: lead.company,
          role: lead.role,
          fit_score: draft.fit_score,
          status,
          eval_status: evalStatus,
          providerUsed: `${llmResult.providerUsed}:${llmResult.modelUsed}`,
          retried,
        });
        continue;
      }

      const evalStatus = evalResult.passed
        ? 'PASS'
        : `FAIL: ${evalResult.issues.join('; ')}`;
      const status = evalResult.passed ? 'READY_FOR_REVIEW' : 'NEEDS_MANUAL_EDIT';

      await sheets.updateLeadRow(lead.rowIndex, {
        ...enrichmentUpdates,
        fit_score: String(draft.fit_score),
        resume_track: draft.resume_track,
        email_subject: draft.email_subject,
        email_body: draft.email_body,
        linkedin_note: draft.linkedin_note,
        eval_status: evalStatus,
        status,
      });

      await sheets.logAction({
        lead_id: lead.lead_id,
        channel: 'llm',
        recipient: workingLead.recruiter_email,
        action: `DRAFT_${status} score=${draft.fit_score} retried=${retried}`,
        provider_used: `${llmResult.providerUsed}:${llmResult.modelUsed}`,
        error_message: evalResult.passed ? '' : evalResult.issues.join('; '),
      });

      if (evalResult.passed) {
        readyCount += 1;
      } else {
        needsEditCount += 1;
      }

      results.push({
        lead_id: lead.lead_id,
        rowIndex: lead.rowIndex,
        company: lead.company,
        role: lead.role,
        fit_score: draft.fit_score,
        status,
        eval_status: evalStatus,
        providerUsed: `${llmResult.providerUsed}:${llmResult.modelUsed}`,
        retried,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const evalStatus = `FAIL: ${message.slice(0, 180)}`;
      const status = 'NEEDS_MANUAL_EDIT';

      await sheets.updateLeadRow(lead.rowIndex, {
        ...enrichmentUpdates,
        eval_status: evalStatus,
        status,
      });
      await sheets.logAction({
        lead_id: lead.lead_id,
        channel: 'llm',
        recipient: workingLead.recruiter_email,
        action: 'DRAFT_ERROR',
        provider_used: 'none',
        error_message: message.slice(0, 400),
      });

      needsEditCount += 1;
      results.push({
        lead_id: lead.lead_id,
        rowIndex: lead.rowIndex,
        company: lead.company,
        role: lead.role,
        fit_score: null,
        status,
        eval_status: evalStatus,
        providerUsed: 'none',
        retried: false,
      });
    }
  }

  return {
    processedCount: results.length,
    readyCount,
    lowFitCount,
    needsEditCount,
    results,
  };
}

export interface IngestHiringPostInput {
  rawPost: string;
  linkedinUrl?: string;
}

export interface IngestHiringPostResult {
  lead: LeadFields | Lead;
  inserted: boolean;
  skippedDuplicate: boolean;
  evalResult: QualityGateResult;
  providerUsed: string;
  modelUsed: string;
  retried: boolean;
}

export async function ingestHiringPost(
  input: IngestHiringPostInput,
  deps: OutreachDependencies = {},
): Promise<IngestHiringPostResult> {
  const postTextError = validateHiringPostText(input.rawPost);
  if (postTextError) {
    throw new Error(postTextError);
  }
  const sheets = deps.sheetsService ?? getSheetsService();
  const callLlm = deps.callLlm ?? ((messages, schema) => generateStructuredJson(messages, schema));
  const validateEmail = deps.validateEmailDomain ?? createEmailDomainValidator();
  const profile = deps.profile ?? defaultProfile;
  const now = deps.now ? deps.now() : new Date();

  const config = await sheets.getConfig();
  const lwdDate = config['lwd_date'] || profile.lwd_date;
  const daysLeft = calculateDaysLeftToLwd(lwdDate, now);
  const noticeLine = getNoticePeriodLine(daysLeft, lwdDate);
  const systemPrompt = buildSystemPrompt(profile, noticeLine, lwdDate);

  const regexEmail = extractEmailFromText(input.rawPost);

  const userPrompt = [
    'Extract structured hiring lead details from this raw LinkedIn hiring post AND draft micro-storytelling outreach.',
    'Return ONLY a valid JSON object with exact keys:',
    'recruiter_name, recruiter_email, company, role, location, market_track, fit_score, resume_track, email_subject, email_body, linkedin_note.',
    'Beat 1 must anchor only on facts from the post (role, company, location, scope); never invent product usage or tech stack details.',
    'market_track MUST be one of: "India-Local", "India-Remote", "Global-Remote", "Intl-Relocation".',
    'resume_track MUST be one of: "SDET_PLAYWRIGHT", "AI_QA".',
    'fit_score MUST be an integer from 1 to 5.',
    regexEmail
      ? `Regex-detected email in post: ${regexEmail}`
      : 'No email detected by regex; leave recruiter_email as "" if absent.',
    input.linkedinUrl ? `LinkedIn URL: ${input.linkedinUrl}` : '',
    '',
    'RAW LINKEDIN POST:',
    input.rawPost.trim(),
  ]
    .filter(Boolean)
    .join('\n');

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];

  let llmResult = await callLlm(messages, HiringPostParseResponseSchema);
  let parsed = normalizeDraftForLead(
    llmResult.data,
    `${input.rawPost}\n${input.linkedinUrl || ''}`,
    llmResult.data.recruiter_name,
    profile.name,
  );
  let retried = false;

  let evalResult = evaluateDraft(parsed, profile);
  if (!evalResult.passed) {
    retried = true;
    const retryMessages = buildCorrectionMessages(messages, parsed, evalResult.issues);
    const retryResult = await callLlm(retryMessages, HiringPostParseResponseSchema);
    llmResult = retryResult;
    parsed = normalizeDraftForLead(
      retryResult.data,
      `${input.rawPost}\n${input.linkedinUrl || ''}`,
      retryResult.data.recruiter_name,
      profile.name,
    );
    evalResult = evaluateDraft(parsed, profile);
  }

  const recruiterEmail = (parsed.recruiter_email || regexEmail).trim().toLowerCase();
  let emailInvalidNote = '';
  let emailInvalid = false;

  if (recruiterEmail) {
    const validDomain = await validateEmail(recruiterEmail);
    if (!validDomain) {
      emailInvalid = true;
      emailInvalidNote = `Invalid email domain (MX check failed): ${recruiterEmail}`;
    }
  }

  const evalStatus = evalResult.passed ? 'PASS' : `FAIL: ${evalResult.issues.join('; ')}`;
  let status: string;
  if (emailInvalid) {
    status = 'INVALID_EMAIL';
  } else if (parsed.fit_score < 3) {
    status = 'SKIPPED_LOW_FIT';
  } else if (evalResult.passed) {
    status = 'READY_FOR_REVIEW';
  } else {
    status = 'NEEDS_MANUAL_EDIT';
  }

  const compactPost = input.rawPost.replace(/\s+/g, ' ').trim();
  const postSnippet = compactPost.length > 300 ? `${compactPost.slice(0, 297)}...` : compactPost;
  const notes = [emailInvalidNote, postSnippet].filter(Boolean).join(' | ');

  const leadInput: NewLeadInput = {
    source: 'linkedin_post_sniper',
    market_track: parsed.market_track,
    company: parsed.company || 'Unknown Company',
    role: parsed.role || 'QA / SDET',
    location: parsed.location,
    job_url: input.linkedinUrl?.trim() ?? '',
    recruiter_name: parsed.recruiter_name,
    recruiter_email: recruiterEmail,
    linkedin_url: input.linkedinUrl?.trim() ?? '',
    fit_score: String(parsed.fit_score),
    resume_track: parsed.resume_track,
    email_subject: parsed.email_subject,
    email_body: parsed.email_body,
    linkedin_note: parsed.linkedin_note,
    eval_status: evalStatus,
    status,
    followup_count: '0',
    notes,
  };

  const appendResult = await sheets.appendLeads([leadInput]);
  const createdLead = appendResult.insertedLeads[0] ?? buildLeadFields({ ...leadInput, lead_id: 'DUPLICATE' });
  if (!appendResult.insertedLeads[0]) {
    createdLead.lead_id = '';
  }

  await sheets.logAction({
    lead_id: createdLead.lead_id || 'DUPLICATE',
    channel: 'sniper',
    recipient: recruiterEmail,
    action:
      appendResult.insertedCount > 0
        ? `SNIPER_INGEST status=${status} score=${parsed.fit_score} retried=${retried}`
        : 'SNIPER_DUPLICATE_SKIPPED',
    provider_used: `${llmResult.providerUsed}:${llmResult.modelUsed}`,
    error_message: emailInvalidNote || (evalResult.passed ? '' : evalResult.issues.join('; ')),
  });
  await syncMetricsSafely(sheets, now, 'sniper ingest');

  return {
    lead: createdLead,
    inserted: appendResult.insertedCount > 0,
    skippedDuplicate: appendResult.skippedDuplicates > 0,
    evalResult,
    providerUsed: llmResult.providerUsed,
    modelUsed: llmResult.modelUsed,
    retried,
  };
}
