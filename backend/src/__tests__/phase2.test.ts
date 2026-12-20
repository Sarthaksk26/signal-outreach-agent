import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadCandidateProfile } from '../config/profileLoader.js';
import {
  extractJsonFromText,
  generateStructuredJson,
  stripReasoningAndFences,
  type LlmTierConfig,
} from '../services/llmRouter.js';
import { evaluateDraft } from '../services/qualityGate.js';
import type { CandidateProfile } from '../types.js';

const profile: CandidateProfile = loadCandidateProfile();

const validDraft = {
  email_subject: 'Playwright QA Engineer — Sarthak Kumbhar',
  email_body:
    'Hi Priya, saw your SDET opening at Acme. I spent 2+ years testing Instagram across Android, iOS, web, and VR-Oculus, and build Playwright + TypeScript frameworks with POM and GitHub Actions CI. I am ISTQB Foundation certified and serving notice period (LWD: Jan 25, 2027). Happy to share a quick Playwright sample if relevant.',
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
        email_body:
          'Hi Priya, I automate end-to-end tests in Playwright, TypeScript, and JavaScript, plus API checks in Postman and Docker setups. Serving notice period (LWD: Jan 25, 2027) and happy to share my GitHub repo if useful.',
      },
      profile,
    );
    expect(withJavaScript.passed).toBe(true);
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
