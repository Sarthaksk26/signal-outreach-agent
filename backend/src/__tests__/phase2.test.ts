import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadCandidateProfile } from '../config/profileLoader.js';
import {
  extractJsonFromText,
  generateStructuredJson,
  stripReasoningAndFences,
  type ChatMessage,
  type LlmJsonResult,
  type LlmTierConfig,
} from '../services/llmRouter.js';
import {
  detectMinimumYearsRequirement,
  evaluateDraft,
  formatEmailBody,
} from '../services/qualityGate.js';
import {
  SNIPER_POST_TEXT_REQUIRED_MESSAGE,
  ingestHiringPost,
  normalizeDraftForLead,
  processNewLeads,
  validateHiringPostText,
} from '../services/outreachService.js';
import type { CandidateProfile, Lead } from '../types.js';

const profile: CandidateProfile = loadCandidateProfile();

const validDraft = {
  email_subject: 'Playwright QA Engineer — Sarthak Kumbhar',
  email_body: `Hi Priya,\n\nI spent 2+ years testing Instagram across Android, iOS, web, and VR-Oculus, and build Playwright + TypeScript frameworks with POM and GitHub Actions CI. I am ISTQB Foundation certified and serving notice period (LWD: Jan 25, 2027). Happy to share a quick Playwright sample if relevant.\n\nBest,\n${profile.name}`,
  linkedin_note:
    'Hi Priya, I saw the Playwright SDET role at Acme. I test Instagram across mobile/web/VR and automate with Playwright + TypeScript. Serving notice (LWD: Jan 25, 2027) — open to connecting?',
};

describe('qualityGate', () => {
  it('passes a clean, grounded draft with a proof point', () => {
    const result = evaluateDraft(validDraft, profile);
    expect(result.passed).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it('rejects banned clichés', () => {
    const result = evaluateDraft(
      {
        ...validDraft,
        email_body: `I hope this email finds you well. I am thrilled to leverage synergy for your role. ${validDraft.email_body}`,
      },
      profile,
    );
    expect(result.passed).toBe(false);
    expect(result.issues.some((i) => i.includes('thrilled'))).toBe(true);
    expect(result.issues.some((i) => i.includes('synergy'))).toBe(true);
    expect(result.issues.some((i) => i.includes('leverage'))).toBe(true);
    expect(result.issues.some((i) => i.includes('i hope this email finds you well'))).toBe(true);
  });

  it('rejects hallucinated unowned skills like Selenium and PyTorch without false-matching JavaScript', () => {
    const withUnowned = evaluateDraft(
      {
        ...validDraft,
        email_body:
          'Hi Priya, I built Selenium and PyTorch test suites at scale with Java services alongside Playwright and TypeScript automation. Serving notice period (LWD: Jan 25, 2027) and happy to discuss your QA roadmap.',
      },
      profile,
    );
    expect(withUnowned.passed).toBe(false);
    expect(withUnowned.issues.some((i) => i.includes('Selenium'))).toBe(true);
    expect(withUnowned.issues.some((i) => i.includes('PyTorch'))).toBe(true);
    expect(withUnowned.issues.some((i) => i.includes('Java'))).toBe(true);

    const withJavaScript = evaluateDraft(
      {
        ...validDraft,
        email_body: `Hi Priya,\n\nI automate end-to-end tests in Playwright, TypeScript, and JavaScript, plus API checks in Postman and Docker setups. Serving notice period (LWD: Jan 25, 2027) and happy to share my GitHub repo if useful.\n\nBest,\n${profile.name}`,
      },
      profile,
    );
    expect(withJavaScript.passed).toBe(true);
  });

  it('rejects email bodies without the required greeting, blank-line paragraphs, or signoff', () => {
    const result = evaluateDraft(
      {
        ...validDraft,
        email_body:
          'Hi Priya, I test Instagram with Playwright and TypeScript and am serving notice (LWD: Jan 25, 2027). Happy to chat.',
      },
      profile,
    );
    expect(result.passed).toBe(false);
    expect(result.issues.some((i) => i.includes('must start with'))).toBe(true);
    expect(result.issues.some((i) => i.includes('blank lines between paragraphs'))).toBe(true);
    expect(result.issues.some((i) => i.includes('must end with'))).toBe(true);
  });

  it('formats email bodies with Hi <Name>, blank lines, and Best signoff', () => {
    const formatted = formatEmailBody(
      'Saw your SDET opening at Acme. I test Instagram and build Playwright + TypeScript frameworks. Serving notice (LWD: Jan 25, 2027).',
      'Priya Sharma',
      profile.name,
    );
    expect(formatted.startsWith('Hi Priya,\n\n')).toBe(true);
    expect(formatted.endsWith(`\n\nBest,\n${profile.name}`)).toBe(true);
  });

  it('detects 5+ year requirements and caps fit_score at 2', () => {
    expect(detectMinimumYearsRequirement('Requires 5+ years of QA experience')).toBe(5);
    expect(detectMinimumYearsRequirement('3-5 years of automation experience')).toBe(3);
    expect(detectMinimumYearsRequirement('2+ years of manual testing')).toBe(2);

    const normalized = normalizeDraftForLead(
      {
        fit_score: 5,
        email_body: 'Saw your SDET opening at Acme. I test Instagram with Playwright and TypeScript. Serving notice (LWD: Jan 25, 2027).',
      },
      'Job URL: https://jobs.example/123\nRequires 6+ years of QA experience',
      'Priya Sharma',
      profile.name,
    );
    expect(normalized.fit_score).toBe(2);
    expect(normalized.email_body.startsWith('Hi Priya,\n\n')).toBe(true);
  });

  it('rejects unresolved placeholders', () => {
    const result = evaluateDraft(
      {
        ...validDraft,
        email_subject: 'Role at [Company] for {{role}}',
        email_body: `${validDraft.email_body} Hiring contact: undefined.`,
      },
      profile,
    );
    expect(result.passed).toBe(false);
    expect(result.issues.some((i) => i.includes('[company]'))).toBe(true);
    expect(result.issues.some((i) => i.includes('{{'))).toBe(true);
    expect(result.issues.some((i) => i.includes('undefined'))).toBe(true);
  });

  it('rejects linkedin_note over 280 characters', () => {
    const result = evaluateDraft(
      {
        ...validDraft,
        linkedin_note: 'Hi Priya, Playwright + TypeScript QA here. '.repeat(8),
      },
      profile,
    );
    expect(result.passed).toBe(false);
    expect(result.issues.some((i) => i.includes('exceeds 280 chars'))).toBe(true);
  });
});

describe('outreachService guards', () => {
  it('rejects URL-only hiring posts before calling the LLM', async () => {
    const urlOnly = 'https://www.linkedin.com/jobs/view/1234567890';
    expect(validateHiringPostText(urlOnly)).toBe(SNIPER_POST_TEXT_REQUIRED_MESSAGE);
    expect(validateHiringPostText('We are hiring a QA Engineer in Mumbai. Apply now!')).toBeNull();

    const callLlm = vi.fn();
    await expect(ingestHiringPost({ rawPost: urlOnly }, { callLlm })).rejects.toThrow(
      SNIPER_POST_TEXT_REQUIRED_MESSAGE,
    );
    expect(callLlm).not.toHaveBeenCalled();
  });

  it('passes job_url into the scoring prompt and skips 5+ year roles with fit_score <= 2', async () => {
    const lead: Lead = {
      rowIndex: 2,
      lead_id: 'LEAD-1',
      source: 'linkedin',
      market_track: 'India-Remote',
      company: 'Acme QA',
      role: 'Senior SDET',
      location: 'Remote',
      job_url: 'https://jobs.acme.example/role/123',
      recruiter_name: 'Priya',
      recruiter_email: 'priya@acme.example',
      linkedin_url: '',
      fit_score: '',
      resume_track: '',
      email_subject: '',
      email_body: '',
      linkedin_note: '',
      eval_status: '',
      status: 'NEW',
      sent_at: '',
      followup_count: '0',
      replied: '',
      notes: 'Requires 6+ years of QA automation experience.',
    };
    const updateLeadRow = vi.fn(async (_rowIndex: number, updates: Partial<Lead>) => ({
      ...lead,
      ...updates,
    }));
    const messagesSeen: string[] = [];
    const callLlm = vi.fn(
      async (messages: ChatMessage[]): Promise<LlmJsonResult<unknown>> => {
        messagesSeen.push(messages.map((m) => m.content).join('\n'));
        return {
          data: {
            fit_score: 5,
            resume_track: 'SDET_PLAYWRIGHT',
            email_subject: 'Senior SDET — Serving Notice (LWD Jan 25) | Sarthak Kumbhar',
            email_body:
              'Saw your SDET opening at Acme. I test Instagram with Playwright and TypeScript. Serving notice (LWD: Jan 25, 2027).',
            linkedin_note:
              'Hi Priya, I saw the Senior SDET role at Acme and would love to connect about the opening.',
          },
          providerUsed: 'fake',
          modelUsed: 'fake-model',
        };
      },
    );

    const result = await processNewLeads(1, {
      sheetsService: {
        getConfig: vi.fn().mockResolvedValue({ lwd_date: '2027-01-25' }),
        getAllLeads: vi.fn().mockResolvedValue([lead]),
        appendLeads: vi.fn(),
        updateLeadRow,
        logAction: vi.fn().mockResolvedValue(undefined),
      },
      callLlm: callLlm as unknown as <T>(
        messages: ChatMessage[],
        schema: z.ZodType<T, z.ZodTypeDef, unknown>,
      ) => Promise<LlmJsonResult<T>>,
      profile,
      now: () => new Date('2026-12-20T05:00:00.000Z'),
    });

    expect(messagesSeen.join('\n')).toContain('https://jobs.acme.example/role/123');
    expect(result.lowFitCount).toBe(1);
    expect(result.results[0]?.fit_score).toBe(2);
    expect(result.results[0]?.status).toBe('SKIPPED_LOW_FIT');
    expect(updateLeadRow).toHaveBeenCalledWith(
      2,
      expect.objectContaining({ fit_score: '2', status: 'SKIPPED_LOW_FIT' }),
    );
  });
});

describe('llmRouter', () => {
  it('strips <think>...</think> blocks and markdown code fences before JSON.parse', () => {
    const raw = `<think>
Let me check the candidate profile and pick Playwright.
Maybe fit_score should be 4.
</think>
\`\`\`json
{
  "fit_score": 4,
  "resume_track": "SDET_PLAYWRIGHT"
}
\`\`\``;

    expect(stripReasoningAndFences(raw)).toContain('"fit_score": 4');
    expect(extractJsonFromText(raw)).toEqual({
      fit_score: 4,
      resume_track: 'SDET_PLAYWRIGHT',
    });
  });

  it('fails over automatically from Tier 1 HTTP 429 to Tier 2', async () => {
    const tiers: LlmTierConfig[] = [
      {
        providerUsed: 'gemini',
        modelUsed: 'gemini-3.5-flash-lite',
        endpoint: 'https://tier1.example/chat/completions',
        apiKey: 'fake-key-1',
        requiresApiKey: true,
      },
      {
        providerUsed: 'groq',
        modelUsed: 'openai/gpt-oss-20b',
        endpoint: 'https://tier2.example/chat/completions',
        apiKey: 'fake-key-2',
        requiresApiKey: true,
      },
    ];

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('rate limited', { status: 429, statusText: 'Too Many Requests' }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '<think>reasoning</think>\n```json\n{"fit_score": 5, "ok": true}\n```',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const schema = z.object({ fit_score: z.number(), ok: z.boolean() });
    const res = await generateStructuredJson([{ role: 'user', content: 'test' }], schema, {
      tiers,
      fetchImpl: mockFetch,
      timeoutMs: 5000,
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(res).toEqual({
      data: { fit_score: 5, ok: true },
      providerUsed: 'groq',
      modelUsed: 'openai/gpt-oss-20b',
    });
  });
});
