import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { loadCandidateProfile } from '../config/profileLoader.js';
import { createApp } from '../server.js';
import {
  emptyEnrichmentResult,
  enrichLeadContact,
  extractEmailsFromText,
  extractLinkedInProfileUrls,
  parseDuckDuckGoHtml,
  parseLinkedInResults,
  type EnrichmentResult,
} from '../services/enrichmentService.js';
import type { ChatMessage, LlmJsonResult } from '../services/llmRouter.js';
import { processNewLeads } from '../services/outreachService.js';
import { emptyLeadFields } from '../services/sheetsService.js';
import type { CandidateProfile, Lead } from '../types.js';

const profile: CandidateProfile = loadCandidateProfile();

function makeLead(overrides: Partial<Lead> = {}): Lead {
  return {
    ...emptyLeadFields(),
    rowIndex: 2,
    lead_id: 'LEAD-ENRICH-1',
    source: 'linkedin',
    market_track: 'India-Local',
    company: 'Acme QA Labs',
    role: 'SDET - Playwright',
    location: 'Remote',
    job_url: 'https://jobs.example/role/123',
    recruiter_name: '',
    recruiter_email: '',
    linkedin_url: '',
    fit_score: '5',
    status: 'READY_FOR_REVIEW',
    ...overrides,
  };
}

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function mockFetch(handler: FetchHandler): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as unknown as typeof fetch;
}

function htmlResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function ddgHtml(results: Array<{ title: string; url: string; snippet?: string }>): string {
  return results
    .map(
      (result) =>
        `<div class="result"><h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(
          result.url,
        )}">${result.title}</a></h2><a class="result__snippet" href="#">${
          result.snippet ?? ''
        }</a></div>`,
    )
    .join('\n');
}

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

const genericDraft = {
  fit_score: 5,
  resume_track: 'SDET_PLAYWRIGHT' as const,
  email_subject: 'SDET - Playwright — Serving Notice (LWD Jan 25) | Sarthak Kumbhar',
  email_body:
    'I saw your SDET opening at Acme QA Labs. I bring 2+ years of manual and release QA testing Instagram across Android, iOS, web, and VR, plus hands-on Playwright and TypeScript automation with Page Object Model and GitHub Actions CI, and I built and deployed vivahvedh.com with Docker. I am serving notice with a last working day of Jan 25, 2027. Would you be open to a short chat this week?',
  linkedin_note:
    'Hi there, I saw your SDET opening and would love to connect about the Playwright role and my QA experience.',
};

const validEmailBodyWithGenericGreeting = `Hi there,\n\nI saw your SDET opening at Acme QA Labs. I bring 2+ years of manual and release QA testing Instagram across Android, iOS, web, and VR, plus hands-on Playwright and TypeScript automation with Page Object Model and GitHub Actions CI, and I built and deployed vivahvedh.com with Docker. I am serving notice with a last working day of Jan 25, 2027. Would you be open to a short chat this week?\n\nBest,\nSarthak Kumbhar`;

describe('enrichment text extraction', () => {
  it('extracts plain and obfuscated emails and LinkedIn URLs while filtering junk', () => {
    const text = `Apply to priya [at] acme [dot] com or hr(at)acme.com or recruiter at acme dot com.
      Ignore noreply@acme.com, support@acme.com, privacy@acme.com, alerts@sentry.io,
      test@example.com, jobs@naukri.com and logo@2x.png.
      Profile: https://www.linkedin.com/in/priya-sharma?trk=abc and linkedin.com/in/rahul-verma`;

    const emails = extractEmailsFromText(text);
    expect(emails).toContain('priya@acme.com');
    expect(emails).toContain('hr@acme.com');
    expect(emails).toContain('recruiter@acme.com');
    for (const junk of [
      'noreply@acme.com',
      'support@acme.com',
      'privacy@acme.com',
      'alerts@sentry.io',
      'test@example.com',
      'jobs@naukri.com',
      'logo@2x.png',
    ]) {
      expect(emails).not.toContain(junk);
    }

    expect(extractLinkedInProfileUrls(text)).toEqual([
      'https://www.linkedin.com/in/priya-sharma',
      'https://www.linkedin.com/in/rahul-verma',
    ]);
  });

  it('parses DuckDuckGo HTML safely and cleans person names from LinkedIn titles', () => {
    const results = parseDuckDuckGoHtml(
      ddgHtml([
        {
          title: 'Priya Sharma - Technical Recruiter - Acme | LinkedIn',
          url: 'https://www.linkedin.com/in/priya-sharma',
          snippet: 'Technical Recruiter at Acme',
        },
        {
          title: 'Rahul Verma | LinkedIn',
          url: 'https://in.linkedin.com/in/rahul-verma',
        },
      ]),
    );
    expect(results).toHaveLength(2);
    expect(results[0]?.url).toBe('https://www.linkedin.com/in/priya-sharma');
    expect(results[0]?.title).toBe('Priya Sharma - Technical Recruiter - Acme | LinkedIn');

    const contacts = parseLinkedInResults([
      { title: 'Priya Sharma - Technical Recruiter - Acme | LinkedIn', url: results[0]!.url, snippet: '' },
      { title: 'Rahul Verma | LinkedIn', url: results[1]!.url, snippet: '' },
      { title: 'Technical Recruiter - Acme | LinkedIn', url: 'https://www.linkedin.com/in/role-only', snippet: '' },
    ]);
    expect(contacts[0]).toEqual({
      name: 'Priya Sharma',
      url: 'https://www.linkedin.com/in/priya-sharma',
    });
    expect(contacts[1]?.name).toBe('Rahul Verma');
    expect(contacts[2]?.name).toBe('');
  });

  it('fills missing email and LinkedIn from notes without any network call', async () => {
    const lead = makeLead({
      notes: 'Contact priya [at] acme [dot] com, profile https://linkedin.com/in/priya-sharma',
    });
    const fetchImpl = vi.fn(async () => {
      throw new Error('network should not be called');
    }) as unknown as typeof fetch;
    const resolveMx = vi.fn(async () => []);

    const result = await enrichLeadContact(lead, {
      fetchImpl,
      resolveMx,
      sleep: async () => undefined,
      searchSpacingMs: 0,
    });

    expect(result.recruiter_email).toBe('priya@acme.com');
    expect(result.linkedin_url).toBe('https://www.linkedin.com/in/priya-sharma');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('enrichment website email discovery', () => {
  function siteFetch(options: { homepage: string; careers?: string; contact?: string }) {
    const requested: string[] = [];
    const fetchImpl = mockFetch((url) => {
      requested.push(url);
      if (url.startsWith('https://html.duckduckgo.com/html/')) {
        return htmlResponse(
          ddgHtml([{ title: 'Acme QA Labs', url: 'https://www.acme.com/' }]),
        );
      }
      if (url === 'https://www.acme.com') {
        return htmlResponse(options.homepage);
      }
      if (url === 'https://www.acme.com/careers') {
        return options.careers ? htmlResponse(options.careers) : new Response('', { status: 404 });
      }
      if (url === 'https://www.acme.com/contact') {
        return options.contact ? htmlResponse(options.contact) : new Response('', { status: 404 });
      }
      return new Response('', { status: 404 });
    });
    return { fetchImpl, requested };
  }

  it('finds a hiring email on /contact after junk filtering and MX verification', async () => {
    const { fetchImpl, requested } = siteFetch({
      homepage:
        '<html><body>Contact noreply@acme.com, support@acme.com, privacy@acme.com or info@other.com</body></html>',
      careers: '<html><body>Careers page with no email.</body></html>',
      contact:
        '<html><body>Write to <a href="mailto:hr@acme.com">hr@acme.com</a> or noreply@acme.com</body></html>',
    });
    const resolveMx = vi.fn(async () => [{ exchange: 'mx.acme.com', priority: 10 }]);

    const result = await enrichLeadContact(
      makeLead({ linkedin_url: 'https://www.linkedin.com/in/priya-sharma' }),
      {
        fetchImpl,
        resolveMx,
        sleep: async () => undefined,
        searchSpacingMs: 0,
      },
    );

    expect(result.recruiter_email).toBe('hr@acme.com');
    expect(result.sources).toContain('website');
    expect(resolveMx).toHaveBeenCalledWith('acme.com');
    expect(requested).toContain('https://www.acme.com/careers');
    expect(requested).toContain('https://www.acme.com/contact');
  });

  it('rejects candidates whose domain fails MX verification and never accepts junk emails', async () => {
    const { fetchImpl } = siteFetch({
      homepage: '<html><body>noreply@acme.com support@acme.com privacy@acme.com jobs@acme.com</body></html>',
      careers: '<html><body>careers@acme.com</body></html>',
      contact: '<html><body>hr@acme.com</body></html>',
    });
    const resolveMx = vi.fn(async () => []);

    const result = await enrichLeadContact(
      makeLead({ linkedin_url: 'https://www.linkedin.com/in/priya-sharma' }),
      {
        fetchImpl,
        resolveMx,
        sleep: async () => undefined,
        searchSpacingMs: 0,
      },
    );

    expect(result.recruiter_email).toBe('');
    expect(result.sources).not.toContain('website');
    expect(resolveMx).toHaveBeenCalledWith('acme.com');
  });

  it('degrades gracefully when every request fails', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;

    const result = await enrichLeadContact(
      makeLead({ linkedin_url: 'https://www.linkedin.com/in/priya-sharma' }),
      {
        fetchImpl,
        resolveMx: vi.fn(async () => []),
        sleep: async () => undefined,
        searchSpacingMs: 0,
      },
    );

    expect(result.recruiter_email).toBe('');
    expect(result.linkedin_url).toBe('');
  });
});

describe('enrichment LinkedIn X-Ray search', () => {
  it('parses top LinkedIn result into name/url and appends 2nd/3rd as Suggested Contacts', async () => {
    const requested: string[] = [];
    const fetchImpl = mockFetch((url) => {
      requested.push(url);
      if (url.startsWith('https://html.duckduckgo.com/html/')) {
        return htmlResponse(
          ddgHtml([
            {
              title: 'Priya Sharma - Technical Recruiter - Acme QA Labs | LinkedIn',
              url: 'https://www.linkedin.com/in/priya-sharma',
            },
            {
              title: 'Rahul Verma - Talent Acquisition - Acme QA Labs | LinkedIn',
              url: 'https://in.linkedin.com/in/rahul-verma',
            },
            {
              title: 'Neha Gupta - QA Manager - Acme QA Labs | LinkedIn',
              url: 'https://www.linkedin.com/in/neha-gupta',
            },
          ]),
        );
      }
      return new Response('', { status: 404 });
    });

    const result = await enrichLeadContact(
      makeLead({
        recruiter_email: 'existing@acme.com',
        linkedin_url: '',
        market_track: 'India-Local',
      }),
      {
        fetchImpl,
        resolveMx: vi.fn(async () => []),
        sleep: async () => undefined,
        searchSpacingMs: 0,
      },
    );

    expect(result.recruiter_name).toBe('Priya Sharma');
    expect(result.linkedin_url).toBe('https://www.linkedin.com/in/priya-sharma');
    expect(result.suggested_contacts).toEqual([
      'Rahul Verma — https://www.linkedin.com/in/rahul-verma',
      'Neha Gupta — https://www.linkedin.com/in/neha-gupta',
    ]);
    expect(result.notes).toContain('Suggested Contacts:');
    expect(result.notes).toContain('https://www.linkedin.com/in/rahul-verma');
    expect(result.notes).toContain('https://www.linkedin.com/in/neha-gupta');

    const searchUrl = requested.find((url) => url.includes('duckduckgo.com'));
    const decoded = decodeURIComponent(searchUrl ?? '');
    expect(decoded).toContain(
      'site:linkedin.com/in "Acme QA Labs" ("Technical Recruiter" OR "Talent Acquisition" OR "Recruiter" OR "QA Manager" OR "HR") India',
    );
  });

  it('drops India for international/remote market tracks', async () => {
    const requested: string[] = [];
    const fetchImpl = mockFetch((url) => {
      requested.push(url);
      if (url.startsWith('https://html.duckduckgo.com/html/')) {
        return htmlResponse(ddgHtml([]));
      }
      return new Response('', { status: 404 });
    });

    await enrichLeadContact(
      makeLead({
        recruiter_email: 'existing@acme.com',
        linkedin_url: '',
        market_track: 'Global-Remote',
      }),
      {
        fetchImpl,
        resolveMx: vi.fn(async () => []),
        sleep: async () => undefined,
        searchSpacingMs: 0,
      },
    );

    const decoded = decodeURIComponent(requested[0] ?? '');
    expect(decoded).toContain('site:linkedin.com/in');
    expect(decoded).not.toContain(' India');
  });

  it('uses Serper when a key is provided and falls back to DuckDuckGo on failure', async () => {
    const lead = makeLead({
      recruiter_email: 'existing@acme.com',
      linkedin_url: '',
      market_track: 'Global-Remote',
    });

    const serperCalls: Array<{ url: string; init?: RequestInit }> = [];
    const serperFetch = mockFetch((url, init) => {
      serperCalls.push({ url, init });
      if (url === 'https://google.serper.dev/search') {
        return jsonResponse({
          organic: [
            {
              title: 'Priya Sharma - Recruiter - Acme | LinkedIn',
              link: 'https://www.linkedin.com/in/priya-sharma',
              snippet: '',
            },
          ],
        });
      }
      return new Response('', { status: 500 });
    });

    const serperResult = await enrichLeadContact(lead, {
      fetchImpl: serperFetch,
      serperApiKey: 'serper-test-key',
      resolveMx: vi.fn(async () => []),
      sleep: async () => undefined,
      searchSpacingMs: 0,
    });

    expect(serperResult.recruiter_name).toBe('Priya Sharma');
    expect(serperResult.linkedin_url).toBe('https://www.linkedin.com/in/priya-sharma');
    const serperCall = serperCalls.find((call) => call.url === 'https://google.serper.dev/search');
    expect(serperCall?.init?.headers).toMatchObject({ 'X-API-KEY': 'serper-test-key' });
    expect(JSON.parse(String(serperCall?.init?.body))).toMatchObject({
      q: expect.stringContaining('site:linkedin.com/in'),
    });
    expect(serperCalls.some((call) => call.url.includes('duckduckgo.com'))).toBe(false);

    const fallbackCalls: string[] = [];
    const fallbackFetch = mockFetch((url) => {
      fallbackCalls.push(url);
      if (url === 'https://google.serper.dev/search') {
        return new Response('rate limited', { status: 429 });
      }
      if (url.startsWith('https://html.duckduckgo.com/html/')) {
        return htmlResponse(
          ddgHtml([
            {
              title: 'Priya Sharma - Recruiter - Acme | LinkedIn',
              url: 'https://www.linkedin.com/in/priya-sharma',
            },
          ]),
        );
      }
      return new Response('', { status: 404 });
    });

    const fallbackResult = await enrichLeadContact(lead, {
      fetchImpl: fallbackFetch,
      serperApiKey: 'serper-test-key',
      resolveMx: vi.fn(async () => []),
      sleep: async () => undefined,
      searchSpacingMs: 0,
    });

    expect(fallbackResult.linkedin_url).toBe('https://www.linkedin.com/in/priya-sharma');
    expect(fallbackCalls).toContain('https://google.serper.dev/search');
    expect(fallbackCalls.some((url) => url.includes('duckduckgo.com'))).toBe(true);
  });
});

describe('enrichment optional Hunter.io fallback', () => {
  it('prefers HR/recruiting emails from Hunter only when HUNTER_API_KEY is provided', async () => {
    const buildFetch = (calls: string[]) =>
      mockFetch((url) => {
        calls.push(url);
        if (url.startsWith('https://html.duckduckgo.com/html/')) {
          return htmlResponse(
            ddgHtml([{ title: 'Acme QA Labs', url: 'https://www.acme.com/' }]),
          );
        }
        if (url.startsWith('https://www.acme.com')) {
          return htmlResponse('<html><body>Welcome to Acme QA Labs.</body></html>');
        }
        if (url.startsWith('https://api.hunter.io/v2/domain-search')) {
          return jsonResponse({
            data: {
              emails: [
                {
                  value: 'sales@acme.com',
                  confidence: 90,
                  department: 'sales',
                  position: 'Sales Lead',
                  first_name: 'Sam',
                  last_name: 'Lee',
                },
                {
                  value: 'priya@acme.com',
                  confidence: 82,
                  department: 'hr',
                  position: 'Technical Recruiter',
                  first_name: 'Priya',
                  last_name: 'Sharma',
                },
              ],
            },
          });
        }
        return new Response('', { status: 404 });
      });

    const callsWithKey: string[] = [];
    const result = await enrichLeadContact(
      makeLead({ linkedin_url: 'https://www.linkedin.com/in/priya-sharma' }),
      {
        fetchImpl: buildFetch(callsWithKey),
        hunterApiKey: 'hunter-test-key',
        resolveMx: vi.fn(async () => []),
        sleep: async () => undefined,
        searchSpacingMs: 0,
      },
    );

    expect(result.recruiter_email).toBe('priya@acme.com');
    expect(result.recruiter_name).toBe('Priya Sharma');
    expect(result.sources).toContain('hunter');
    const hunterUrl = callsWithKey.find((url) => url.startsWith('https://api.hunter.io/v2/domain-search'));
    expect(hunterUrl).toContain('domain=acme.com');
    expect(hunterUrl).toContain('api_key=hunter-test-key');

    const callsWithoutKey: string[] = [];
    const resultWithoutKey = await enrichLeadContact(
      makeLead({ linkedin_url: 'https://www.linkedin.com/in/priya-sharma' }),
      {
        fetchImpl: buildFetch(callsWithoutKey),
        resolveMx: vi.fn(async () => []),
        sleep: async () => undefined,
        searchSpacingMs: 0,
      },
    );

    expect(resultWithoutKey.recruiter_email).toBe('');
    expect(callsWithoutKey.some((url) => url.includes('api.hunter.io'))).toBe(false);
  });
});

describe('processNewLeads enrichment integration', () => {
  it('enriches high-fit leads missing contact and updates the draft greeting with the real name', async () => {
    const lead = makeLead({
      status: 'NEW',
      fit_score: '',
      recruiter_name: '',
      recruiter_email: '',
      linkedin_url: '',
      notes: '',
    });
    const updateLeadRow = vi.fn(async (_rowIndex: number, updates: Partial<Lead>) => ({
      ...lead,
      ...updates,
    }));
    const enrichLeadContactFn = vi.fn(async (): Promise<EnrichmentResult> => ({
      recruiter_name: 'Priya Sharma',
      recruiter_email: 'priya@acme.com',
      linkedin_url: 'https://www.linkedin.com/in/priya-sharma',
      suggested_contacts: [],
      notes: '',
      sources: ['website'],
    }));
    const callLlm = vi.fn(
      async (): Promise<LlmJsonResult<unknown>> => ({
        data: { ...genericDraft },
        providerUsed: 'fake',
        modelUsed: 'fake-model',
      }),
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
      enrichLeadContact: enrichLeadContactFn,
      profile,
      now: () => new Date('2026-12-20T05:00:00.000Z'),
    });

    expect(enrichLeadContactFn).toHaveBeenCalledTimes(1);
    expect(result.readyCount).toBe(1);
    const savedUpdates = updateLeadRow.mock.calls[0]?.[1] as Partial<Lead>;
    expect(savedUpdates.recruiter_name).toBe('Priya Sharma');
    expect(savedUpdates.recruiter_email).toBe('priya@acme.com');
    expect(savedUpdates.linkedin_url).toBe('https://www.linkedin.com/in/priya-sharma');
    expect(savedUpdates.email_body?.startsWith('Hi Priya,\n\n')).toBe(true);
  });

  it('does not enrich low-fit leads', async () => {
    const lead = makeLead({
      status: 'NEW',
      fit_score: '',
      recruiter_name: '',
      recruiter_email: '',
      linkedin_url: '',
    });
    const updateLeadRow = vi.fn(async (_rowIndex: number, updates: Partial<Lead>) => ({
      ...lead,
      ...updates,
    }));
    const enrichLeadContactFn = vi.fn(async (): Promise<EnrichmentResult> => emptyEnrichmentResult());
    const callLlm = vi.fn(
      async (): Promise<LlmJsonResult<unknown>> => ({
        data: { ...genericDraft, fit_score: 2 },
        providerUsed: 'fake',
        modelUsed: 'fake-model',
      }),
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
      enrichLeadContact: enrichLeadContactFn,
      profile,
      now: () => new Date('2026-12-20T05:00:00.000Z'),
    });

    expect(enrichLeadContactFn).not.toHaveBeenCalled();
    expect(result.lowFitCount).toBe(1);
  });
});

describe('POST /api/leads/:rowIndex/enrich', () => {
  it('never overwrites user-entered email/name and only fills empty fields', async () => {
    const lead = makeLead({
      rowIndex: 2,
      recruiter_name: 'User Entered',
      recruiter_email: 'user@acme.com',
      linkedin_url: '',
      notes: 'Original notes',
    });
    const updateLeadRow = vi.fn(async (_rowIndex: number, updates: Partial<Lead>) => ({
      ...lead,
      ...updates,
    }));
    const enrichLeadContactFn = vi.fn(async (): Promise<EnrichmentResult> => ({
      recruiter_name: 'Priya Sharma',
      recruiter_email: 'found@acme.com',
      linkedin_url: 'https://www.linkedin.com/in/priya-sharma',
      suggested_contacts: ['Rahul Verma — https://www.linkedin.com/in/rahul-verma'],
      notes: 'Original notes\nSuggested Contacts:\n- Rahul Verma — https://www.linkedin.com/in/rahul-verma',
      sources: ['linkedin'],
    }));
    const app = createApp({
      sheetsService: {
        getConfig: vi.fn(),
        getAllLeads: vi.fn().mockResolvedValue([lead]),
        appendLeads: vi.fn(),
        updateLeadRow,
        logAction: vi.fn().mockResolvedValue(undefined),
        getOutreachLog: vi.fn(),
      },
      enrichLeadContactFn,
    });

    await withTestServer(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/leads/${lead.rowIndex}/enrich`, {
        method: 'POST',
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        ok: boolean;
        lead: Lead;
        updatedFields: string[];
        foundEmail: boolean;
        foundLinkedIn: boolean;
        message: string;
      };
      expect(body.ok).toBe(true);
      expect(body.lead.recruiter_email).toBe('user@acme.com');
      expect(body.lead.recruiter_name).toBe('User Entered');
      expect(body.lead.linkedin_url).toBe('https://www.linkedin.com/in/priya-sharma');
      expect(body.updatedFields).toEqual(['linkedin_url', 'notes']);
      expect(body.foundEmail).toBe(false);
      expect(body.foundLinkedIn).toBe(true);
      expect(body.message).toBe('Found LinkedIn profile');
    });

    expect(updateLeadRow).toHaveBeenCalledWith(2, {
      linkedin_url: 'https://www.linkedin.com/in/priya-sharma',
      notes: 'Original notes\nSuggested Contacts:\n- Rahul Verma — https://www.linkedin.com/in/rahul-verma',
    });
  });

  it('updates a generic greeting cleanly when a recruiter name is found', async () => {
    const lead = makeLead({
      rowIndex: 3,
      lead_id: 'LEAD-GREETING',
      recruiter_name: '',
      recruiter_email: '',
      linkedin_url: '',
      email_subject: genericDraft.email_subject,
      email_body: validEmailBodyWithGenericGreeting,
      linkedin_note: genericDraft.linkedin_note,
    });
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
        logAction: vi.fn().mockResolvedValue(undefined),
        getOutreachLog: vi.fn(),
      },
      enrichLeadContactFn: vi.fn(async (): Promise<EnrichmentResult> => ({
        recruiter_name: 'Priya Sharma',
        recruiter_email: 'priya@acme.com',
        linkedin_url: 'https://www.linkedin.com/in/priya-sharma',
        suggested_contacts: [],
        notes: '',
        sources: ['website'],
      })),
    });

    await withTestServer(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/leads/${lead.rowIndex}/enrich`, {
        method: 'POST',
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        lead: Lead;
        updatedFields: string[];
        foundEmail: boolean;
        foundLinkedIn: boolean;
        message: string;
      };
      expect(body.lead.recruiter_name).toBe('Priya Sharma');
      expect(body.lead.recruiter_email).toBe('priya@acme.com');
      expect(body.lead.linkedin_url).toBe('https://www.linkedin.com/in/priya-sharma');
      expect(body.lead.email_body.startsWith('Hi Priya,\n\n')).toBe(true);
      expect(body.updatedFields).toEqual([
        'recruiter_name',
        'recruiter_email',
        'linkedin_url',
        'email_body',
      ]);
      expect(body.foundEmail).toBe(true);
      expect(body.foundLinkedIn).toBe(true);
      expect(body.message).toBe('Found recruiter email & LinkedIn profile');
    });
  });

  it('handles zero-result lookups gracefully without writing to the sheet', async () => {
    const lead = makeLead({
      rowIndex: 4,
      lead_id: 'LEAD-EMPTY',
      recruiter_name: '',
      recruiter_email: '',
      linkedin_url: '',
      notes: '',
    });
    const updateLeadRow = vi.fn();
    const app = createApp({
      sheetsService: {
        getConfig: vi.fn(),
        getAllLeads: vi.fn().mockResolvedValue([lead]),
        appendLeads: vi.fn(),
        updateLeadRow,
        logAction: vi.fn(),
        getOutreachLog: vi.fn(),
      },
      enrichLeadContactFn: vi.fn(async () => emptyEnrichmentResult()),
    });

    await withTestServer(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/leads/${lead.rowIndex}/enrich`, {
        method: 'POST',
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        ok: boolean;
        lead: Lead;
        updatedFields: string[];
        foundEmail: boolean;
        foundLinkedIn: boolean;
        message: string;
      };
      expect(body.ok).toBe(true);
      expect(body.lead).toEqual(lead);
      expect(body.updatedFields).toEqual([]);
      expect(body.foundEmail).toBe(false);
      expect(body.foundLinkedIn).toBe(false);
      expect(body.message).toBe('No public email found — use Search on LinkedIn');
    });

    expect(updateLeadRow).not.toHaveBeenCalled();

    await withTestServer(app, async (baseUrl) => {
      const invalid = await fetch(`${baseUrl}/api/leads/1/enrich`, { method: 'POST' });
      expect(invalid.status).toBe(400);
      const missing = await fetch(`${baseUrl}/api/leads/99/enrich`, { method: 'POST' });
      expect(missing.status).toBe(404);
    });
  });

  it('returns a graceful summary when the enrichment function throws', async () => {
    const lead = makeLead({ rowIndex: 5, recruiter_email: '', linkedin_url: '' });
    const updateLeadRow = vi.fn();
    const app = createApp({
      sheetsService: {
        getConfig: vi.fn(),
        getAllLeads: vi.fn().mockResolvedValue([lead]),
        appendLeads: vi.fn(),
        updateLeadRow,
        logAction: vi.fn(),
        getOutreachLog: vi.fn(),
      },
      enrichLeadContactFn: vi.fn(async () => {
        throw new Error('lookup failed');
      }),
    });

    await withTestServer(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/leads/${lead.rowIndex}/enrich`, {
        method: 'POST',
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        ok: boolean;
        updatedFields: string[];
        message: string;
      };
      expect(body.ok).toBe(true);
      expect(body.updatedFields).toEqual([]);
      expect(body.message).toBe('No public email found — use Search on LinkedIn');
    });
    expect(updateLeadRow).not.toHaveBeenCalled();
  });
});
