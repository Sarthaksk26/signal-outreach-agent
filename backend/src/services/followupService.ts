import { z } from 'zod';
import { loadCandidateProfile } from '../config/profileLoader.js';
import type { CandidateProfile, Lead } from '../types.js';
import { isValidEmailSyntax } from './emailValidator.js';
import { generateStructuredJson, type ChatMessage, type LlmJsonResult } from './llmRouter.js';
import { getMailerService, type MailerService, type SendOneResult } from './mailerService.js';
import { calculateDaysLeftToLwd } from './outreachService.js';
import { countWords, findClichesAndPlaceholders } from './qualityGate.js';
import { getSheetsService, type SheetsService } from './sheetsService.js';

const defaultProfile: CandidateProfile = loadCandidateProfile();

export const FOLLOWUP_MIN_DAYS = 4;
export const FOLLOWUP_MAX_COUNT = 2;
const MS_PER_DAY = 86_400_000;

export const FollowupDraftSchema = z.object({
  body: z.string().trim().min(1),
});

export type FollowupDraft = z.infer<typeof FollowupDraftSchema>;

export function isLeadDueForFollowup(lead: Lead, now: Date = new Date()): boolean {
  if (lead.status.trim().toUpperCase() !== 'SENT') {
    return false;
  }
  if (lead.replied.trim().toUpperCase() === 'TRUE') {
    return false;
  }
  if (!isValidEmailSyntax(lead.recruiter_email)) {
    return false;
  }
  const followupCount = Number(lead.followup_count || 0);
  if (!Number.isFinite(followupCount) || followupCount >= FOLLOWUP_MAX_COUNT) {
    return false;
  }
  if (!lead.sent_at.trim()) {
    return false;
  }
  const sentAt = new Date(lead.sent_at);
  if (Number.isNaN(sentAt.getTime())) {
    return false;
  }
  return now.getTime() - sentAt.getTime() >= FOLLOWUP_MIN_DAYS * MS_PER_DAY;
}

export function evaluateFollowupBody(body: string): { passed: boolean; issues: string[] } {
  const issues = findClichesAndPlaceholders(body);
  const words = countWords(body);
  if (words < 20) {
    issues.push(`Follow-up body is too short (${words} words; minimum 20)`);
  } else if (words > 55) {
    issues.push(`Follow-up body is too long (${words} words; maximum 55)`);
  }
  return {
    passed: issues.length === 0,
    issues,
  };
}

export function formatFollowupSubject(originalSubject: string): string {
  const trimmed = originalSubject.trim();
  if (!trimmed) {
    return 'Re: QA / SDET Application — Sarthak Kumbhar';
  }
  if (/^re:/i.test(trimmed)) {
    return trimmed;
  }
  return `Re: ${trimmed}`;
}

export interface FollowupServiceDeps {
  sheetsService?: Pick<SheetsService, 'getConfig' | 'getAllLeads'>;
  mailerService?: Pick<MailerService, 'sendFollowupEmail'>;
  callLlm?: <T>(
    messages: ChatMessage[],
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  ) => Promise<LlmJsonResult<T>>;
  profile?: CandidateProfile;
  now?: () => Date;
}

export async function getFollowupsDue(deps: FollowupServiceDeps = {}): Promise<Lead[]> {
  const sheets = deps.sheetsService ?? getSheetsService();
  const now = deps.now ? deps.now() : new Date();
  const allLeads = await sheets.getAllLeads();
  return allLeads.filter((lead) => isLeadDueForFollowup(lead, now));
}

export interface DraftAndSendFollowupResult {
  lead_id: string;
  rowIndex: number;
  subject: string;
  body: string;
  providerUsed: string;
  modelUsed: string;
  sendResult: SendOneResult;
}

export async function draftAndSendFollowup(
  rowIndex: number,
  deps: FollowupServiceDeps = {},
): Promise<DraftAndSendFollowupResult> {
  const sheets = deps.sheetsService ?? getSheetsService();
  const mailer = deps.mailerService ?? getMailerService();
  const callLlm = deps.callLlm ?? ((messages, schema) => generateStructuredJson(messages, schema));
  const profile = deps.profile ?? defaultProfile;
  const now = deps.now ? deps.now() : new Date();

  const [config, allLeads] = await Promise.all([sheets.getConfig(), sheets.getAllLeads()]);
  const lead = allLeads.find((item) => item.rowIndex === rowIndex);
  if (!lead) {
    throw new Error(`Lead at rowIndex ${rowIndex} not found.`);
  }
  if (!isValidEmailSyntax(lead.recruiter_email)) {
    throw new Error(`Lead ${lead.lead_id} has no valid recruiter_email.`);
  }
  if (lead.replied.trim().toUpperCase() === 'TRUE') {
    throw new Error(`Lead ${lead.lead_id} is already marked replied.`);
  }
  const followupCount = Number(lead.followup_count || 0) || 0;
  if (followupCount >= FOLLOWUP_MAX_COUNT) {
    throw new Error(`Lead ${lead.lead_id} has already received ${FOLLOWUP_MAX_COUNT} follow-ups.`);
  }
  if (!isLeadDueForFollowup(lead, now)) {
    throw new Error(`Lead ${lead.lead_id} is not eligible for a follow-up yet.`);
  }

  const lwdDate = config['lwd_date'] || profile.lwd_date;
  const daysLeft = calculateDaysLeftToLwd(lwdDate, now);
  const availabilityHint =
    daysLeft !== null
      ? `${daysLeft} days left to LWD (${lwdDate})`
      : `LWD: ${lwdDate}`;

  const baseMessages: ChatMessage[] = [
    {
      role: 'system',
      content: [
        'Write a crisp, polite 2-line follow-up email bump in plain text on behalf of Sarthak Kumbhar.',
        'STRICT RULES:',
        '- Return ONLY valid JSON: {"body": "..."}',
        '- Length: strictly 20 to 55 words.',
        '- Reference the original role, one concrete proof point from the original context, and mention notice-period availability naturally.',
        '- NEVER invent product stories, fake familiarity, or tech stacks absent from the original role.',
        '- NEVER use clichés: delve, thrilled, thrilled to share, synergy, leverage, testament, I hope this email finds you well, passionate, rockstar, ninja, cutting-edge, game-changer, journey of a thousand miles, ever since I was, humbled, esteemed, robust.',
        '- NEVER use placeholders like [name], [company], {{...}}, undefined, null, or TBD.',
        '- Plain text only, no emojis, signed briefly as "Sarthak".',
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        `Recruiter name: ${lead.recruiter_name || 'Hiring Team'}`,
        `Company: ${lead.company}`,
        `Role: ${lead.role}`,
        `Follow-up number: ${followupCount + 1}`,
        `Availability: ${availabilityHint}`,
        `Original subject: ${lead.email_subject}`,
      ].join('\n'),
    },
  ];

  let llmResult = await callLlm(baseMessages, FollowupDraftSchema);
  let body = llmResult.data.body;
  let evalResult = evaluateFollowupBody(body);

  if (!evalResult.passed) {
    const retryMessages: ChatMessage[] = [
      ...baseMessages,
      { role: 'assistant', content: JSON.stringify({ body }) },
      {
        role: 'user',
        content: [
          'Fix these issues in the follow-up body and return ONLY {"body": "..."}:',
          ...evalResult.issues.map((i) => `- ${i}`),
        ].join('\n'),
      },
    ];
    llmResult = await callLlm(retryMessages, FollowupDraftSchema);
    body = llmResult.data.body;
    evalResult = evaluateFollowupBody(body);
  }

  if (!evalResult.passed) {
    throw new Error(`Follow-up draft failed quality gate: ${evalResult.issues.join('; ')}`);
  }

  const subject = formatFollowupSubject(lead.email_subject);
  const sendResult = await mailer.sendFollowupEmail(lead, subject, body);

  return {
    lead_id: lead.lead_id,
    rowIndex: lead.rowIndex,
    subject,
    body,
    providerUsed: llmResult.providerUsed,
    modelUsed: llmResult.modelUsed,
    sendResult,
  };
}
