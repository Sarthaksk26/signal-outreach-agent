import dns from 'node:dns/promises';
import type { Lead } from '../types.js';
import { extractDomain, isValidEmailSyntax } from './emailValidator.js';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface MxRecordLike {
  exchange: string;
  priority: number;
}

export type ResolveMxFn = (domain: string) => Promise<MxRecordLike[]>;

export interface EnrichmentOptions {
  fetchImpl?: typeof fetch;
  resolveMx?: ResolveMxFn;
  sleep?: (ms: number) => Promise<void>;
  /** Per-request HTTP/DNS timeout. Defaults to 5000ms. */
  timeoutMs?: number;
  /** Safety cap for the whole enrichment flow. Defaults to 15000ms. */
  overallTimeoutMs?: number;
  /** Max bytes of HTML read per company page. Defaults to 500000. */
  maxPageBytes?: number;
  /** Minimum delay between DuckDuckGo HTML requests (politeness). Defaults to 700ms. */
  searchSpacingMs?: number;
  serperApiKey?: string;
  hunterApiKey?: string;
}

export interface SuggestedContact {
  name: string;
  url: string;
}

export interface EnrichmentResult {
  recruiter_name: string;
  recruiter_email: string;
  linkedin_url: string;
  suggested_contacts: string[];
  /** Full updated notes string when backup contacts were appended; '' when unchanged. */
  notes: string;
  sources: string[];
  /** Non-fatal diagnostics, e.g. Hunter quota or timeout fallback notes. */
  status_notes: string[];
}

export function emptyEnrichmentResult(): EnrichmentResult {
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

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_OVERALL_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_PAGE_BYTES = 500_000;
const DEFAULT_SEARCH_SPACING_MS = 700;
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+/g;

const JUNK_LOCAL_PARTS = new Set([
  'noreply',
  'no-reply',
  'no_reply',
  'donotreply',
  'do-not-reply',
  'do_not_reply',
  'support',
  'privacy',
  'abuse',
  'postmaster',
  'webmaster',
  'notifications',
  'notification',
  'alerts',
  'alert',
  'newsletter',
  'newsletters',
  'unsubscribe',
  'bounce',
  'bounces',
  'mailer-daemon',
  'mailerdaemon',
]);

const JUNK_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'domain.com',
  'sentry.io',
  'wixpress.com',
  'naukri.com',
  'indeed.com',
  'linkedin.com',
  'glassdoor.com',
  'glassdoor.co.in',
  'ambitionbox.com',
  'foundit.in',
  'monster.com',
  'shine.com',
]);

const BLOCKED_WEBSITE_DOMAINS = new Set([
  'linkedin.com',
  'glassdoor.com',
  'glassdoor.co.in',
  'glassdoor.co.uk',
  'ambitionbox.com',
  'naukri.com',
  'indeed.com',
  'indeed.co.in',
  'foundit.in',
  'monster.com',
  'monsterindia.com',
  'shine.com',
  'timesjobs.com',
  'simplyhired.com',
  'ziprecruiter.com',
  'wellfound.com',
  'angel.co',
  'instahyre.com',
  'cutshort.io',
  'hirist.com',
  'wikipedia.org',
  'crunchbase.com',
  'facebook.com',
  'twitter.com',
  'x.com',
  'instagram.com',
  'youtube.com',
  'tiktok.com',
  'pinterest.com',
  'reddit.com',
  'quora.com',
  'medium.com',
  'github.com',
  'google.com',
  'bing.com',
  'duckduckgo.com',
  'ycombinator.com',
  'bloomberg.com',
  'reuters.com',
  'zaubacorp.com',
  'tofler.in',
  'thecompanycheck.com',
  'builtin.com',
  'greenhouse.io',
  'lever.co',
  'workday.com',
  'myworkdayjobs.com',
  'smartrecruiters.com',
  'ashbyhq.com',
  'icims.com',
  'taleo.net',
  'bamboohr.com',
  'jobvite.com',
  'recruitee.com',
]);

const TWO_LEVEL_TLDS = new Set([
  'co.in',
  'co.uk',
  'co.au',
  'com.au',
  'com.br',
  'co.jp',
  'com.sg',
  'co.nz',
  'co.za',
  'com.mx',
  'com.tr',
  'org.in',
  'net.in',
  'ac.in',
  'gov.in',
  'co.id',
  'com.my',
  'com.ph',
  'com.pk',
  'com.bd',
  'com.lk',
  'com.np',
]);

const HIRING_LOCAL_PARTS_ORDER = [
  'careers',
  'jobs',
  'hr',
  'talent',
  'recruiting',
  'recruitment',
  'hiring',
  'career',
  'job',
  'people',
  'talentacquisition',
  'humanresources',
  'peopleops',
] as const;

const ROLE_KEYWORDS =
  /\b(recruiter|recruiting|recruitment|talent|acquisition|hiring|manager|hr|human\s+resources|lead|head|director|engineer|sourcer|specialist|partner|people|staffing|consultant)\b/i;

export function decodeHtmlEntities(input: string): string {
  return String(input ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&commat;/gi, '@')
    .replace(/&period;/gi, '.')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

export function stripHtmlTags(input: string): string {
  return decodeHtmlEntities(String(input ?? '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function isJunkEmail(email: string): boolean {
  const lower = String(email ?? '').trim().toLowerCase();
  if (!isValidEmailSyntax(lower)) {
    return true;
  }
  const domain = extractDomain(lower);
  if (!domain) {
    return true;
  }
  const local = lower.slice(0, lower.indexOf('@'));
  if (!local || JUNK_LOCAL_PARTS.has(local)) {
    return true;
  }
  if (
    local.startsWith('noreply') ||
    local.startsWith('no-reply') ||
    local.startsWith('no_reply') ||
    local.startsWith('donotreply') ||
    local.startsWith('do-not-reply')
  ) {
    return true;
  }
  for (const junkDomain of JUNK_EMAIL_DOMAINS) {
    if (domain === junkDomain || domain.endsWith(`.${junkDomain}`)) {
      return true;
    }
  }
  if (/\.(?:png|jpe?g|gif|svg|webp|css|js|json)$/i.test(domain)) {
    return true;
  }
  return false;
}

function cleanEmailCandidate(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^[<("'[]+/, '')
    .replace(/[.,;:()[\]<>'"?!]+$/, '')
    .toLowerCase();
}

export function extractEmailsFromText(text: string): string[] {
  const source = String(text ?? '');
  if (!source.trim()) {
    return [];
  }

  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const candidate = cleanEmailCandidate(raw);
    if (!candidate || seen.has(candidate) || isJunkEmail(candidate)) {
      return;
    }
    seen.add(candidate);
    found.push(candidate);
  };

  // Plain emails.
  for (const match of source.match(EMAIL_REGEX) ?? []) {
    add(match);
  }

  // Bracket/brace obfuscation: "name [at] domain [dot] com", "name(at)domain.com".
  const bracketed = source
    .replace(/\s*[\[({]\s*at\s*[\])}]\s*/gi, '@')
    .replace(/\s*[\[({]\s*dot\s*[\])}]\s*/gi, '.');
  if (bracketed !== source) {
    for (const match of bracketed.match(EMAIL_REGEX) ?? []) {
      add(match);
    }
    const spacedDots = /\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\s+dot\s+[a-zA-Z0-9-]+)+)\b/gi;
    for (const match of bracketed.matchAll(spacedDots)) {
      const whole = match[1];
      if (whole) {
        add(whole.replace(/\s+dot\s+/gi, '.'));
      }
    }
  }

  // Plain-word obfuscation: "name at domain dot com".
  const plainObfuscated =
    /\b([a-zA-Z0-9._%+-]+)\s+at\s+([a-zA-Z0-9-]+(?:\s+dot\s+[a-zA-Z0-9-]+)+)\b/gi;
  for (const match of source.matchAll(plainObfuscated)) {
    const local = match[1];
    const domainPart = match[2];
    if (local && domainPart) {
      add(`${local}@${domainPart.replace(/\s+dot\s+/gi, '.')}`);
    }
  }

  return found;
}

export function extractLinkedInProfileUrls(text: string): string[] {
  const source = String(text ?? '');
  const pattern =
    /(?:https?:\/\/)?(?:[a-z]{2,3}\.)?(?:www\.)?linkedin\.com\/in\/([a-zA-Z0-9\-_%]+)/gi;
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const match of source.matchAll(pattern)) {
    const slug = match[1];
    if (!slug) {
      continue;
    }
    const cleanSlug = slug.replace(/[-_]+$/, '');
    if (!cleanSlug) {
      continue;
    }
    const url = `https://www.linkedin.com/in/${cleanSlug}`;
    const key = url.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      urls.push(url);
    }
  }
  return urls;
}

export function cleanPersonNameFromTitle(title: string): string {
  const cleaned = stripHtmlTags(title);
  if (!cleaned) {
    return '';
  }
  const firstSegment = cleaned.split(/\s*[|•·]\s*|\s+[-–—]\s+/)[0]?.trim() ?? '';
  let candidate = firstSegment;
  const commaIndex = candidate.indexOf(',');
  if (commaIndex > 0 && ROLE_KEYWORDS.test(candidate.slice(commaIndex + 1))) {
    candidate = candidate.slice(0, commaIndex);
  }
  candidate = candidate
    .replace(/\b(?:linkedin|profile)\b/gi, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^A-Za-z\u00C0-\u024F]+|[^A-Za-z\u00C0-\u024F.'-]+$/g, '')
    .trim();

  if (!candidate || /\d/.test(candidate) || /@|https?:/i.test(candidate)) {
    return '';
  }
  if (ROLE_KEYWORDS.test(candidate)) {
    return '';
  }
  const words = candidate.split(/\s+/).filter(Boolean);
  if (words.length < 1 || words.length > 4) {
    return '';
  }
  return candidate;
}

function extractLinkedInSlug(url: string): string | null {
  const match = /linkedin\.com\/in\/([a-zA-Z0-9\-_%]+)/i.exec(String(url ?? ''));
  if (!match || !match[1]) {
    return null;
  }
  const slug = match[1].replace(/[-_]+$/, '');
  return slug || null;
}

export function parseLinkedInResults(results: readonly SearchResult[]): SuggestedContact[] {
  const contacts: SuggestedContact[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    const slug = extractLinkedInSlug(result.url);
    if (!slug) {
      continue;
    }
    const url = `https://www.linkedin.com/in/${slug}`;
    const key = url.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    contacts.push({ name: cleanPersonNameFromTitle(result.title), url });
  }
  return contacts;
}

function resolveDuckDuckGoUrl(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (!decoded) {
    return '';
  }
  try {
    const absolute = decoded.startsWith('//')
      ? `https:${decoded}`
      : new URL(decoded, 'https://duckduckgo.com').toString();
    const parsed = new URL(absolute);
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) {
      return uddg;
    }
    if (parsed.hostname.endsWith('duckduckgo.com') && parsed.pathname === '/l/') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

function readAttribute(attrs: string, name: string): string {
  const regex = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = regex.exec(attrs);
  return match?.[1] ?? match?.[2] ?? '';
}

export function parseDuckDuckGoHtml(html: string): SearchResult[] {
  const source = String(html ?? '');
  const results: SearchResult[] = [];
  const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const match of source.matchAll(anchorRegex)) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const className = readAttribute(attrs, 'class');
    const href = readAttribute(attrs, 'href');
    if (/\bresult__a\b/i.test(className)) {
      const url = resolveDuckDuckGoUrl(href);
      if (url) {
        results.push({
          title: stripHtmlTags(inner),
          url,
          snippet: '',
        });
      }
    } else if (/\bresult__snippet\b/i.test(className)) {
      const last = results[results.length - 1];
      if (last && !last.snippet) {
        last.snippet = stripHtmlTags(inner);
      }
    }
  }
  return results;
}

export function appendSuggestedContacts(
  notes: string,
  contacts: readonly SuggestedContact[],
): string {
  const base = String(notes ?? '').trimEnd();
  const lowerBase = base.toLowerCase();
  const seen = new Set<string>();
  const fresh: SuggestedContact[] = [];
  for (const contact of contacts) {
    const url = String(contact.url ?? '').trim();
    if (!url) {
      continue;
    }
    const key = url.toLowerCase();
    if (seen.has(key) || lowerBase.includes(key)) {
      continue;
    }
    seen.add(key);
    fresh.push({ name: String(contact.name ?? '').trim(), url });
  }
  if (fresh.length === 0) {
    return '';
  }
  const lines = fresh.map((contact) =>
    contact.name ? `- ${contact.name} — ${contact.url}` : `- ${contact.url}`,
  );
  if (!base) {
    return `Suggested Contacts:\n${lines.join('\n')}`;
  }
  if (/suggested contacts:/i.test(base)) {
    return `${base}\n${lines.join('\n')}`;
  }
  return `${base}\nSuggested Contacts:\n${lines.join('\n')}`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('Request timeout'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function readResponseTextLimited(response: Response, maxBytes: number): Promise<string> {
  const body = response.body as
    | { getReader?: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel: () => Promise<void> } }
    | null
    | undefined;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let result = '';
  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const remaining = maxBytes - received;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      result += decoder.decode(chunk, { stream: true });
      received += chunk.byteLength;
      if (chunk.byteLength < value.byteLength) {
        break;
      }
    }
    result += decoder.decode();
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore stream cancel errors.
    }
  }
  return result;
}

async function fetchPageText(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<string> {
  try {
    return await runWithTimeout(async (signal) => {
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        signal,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      if (!response || !response.ok) {
        return '';
      }
      const contentType = response.headers?.get?.('content-type') ?? '';
      if (contentType && !/text\/html|text\/plain|application\/xhtml/i.test(contentType)) {
        return '';
      }
      return await readResponseTextLimited(response, maxBytes);
    }, timeoutMs);
  } catch {
    return '';
  }
}

function getRootDomain(hostname: string): string {
  const host = String(hostname ?? '').toLowerCase().replace(/^www\./, '');
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) {
    return labels.join('.');
  }
  const lastTwo = labels.slice(-2).join('.');
  if (TWO_LEVEL_TLDS.has(lastTwo)) {
    return labels.slice(-3).join('.');
  }
  return lastTwo;
}

function isBlockedHost(hostname: string): boolean {
  const host = String(hostname ?? '').toLowerCase().replace(/^www\./, '');
  if (!host) {
    return true;
  }
  if (host.includes('linkedin')) {
    return true;
  }
  for (const blocked of BLOCKED_WEBSITE_DOMAINS) {
    if (host === blocked || host.endsWith(`.${blocked}`)) {
      return true;
    }
  }
  return false;
}

function extractOfficialSite(rawUrl: string): { origin: string; rootDomain: string } | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('.') || isBlockedHost(host)) {
      return null;
    }
    const rootDomain = getRootDomain(host);
    if (!rootDomain.includes('.') || isBlockedHost(rootDomain)) {
      return null;
    }
    return { origin: `${parsed.protocol}//${parsed.host}`, rootDomain };
  } catch {
    return null;
  }
}

function htmlToSearchableText(html: string): string {
  const withoutScripts = String(html ?? '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ');
  const mailtos: string[] = [];
  const mailtoRegex = /mailto:([^"'\s<>?)]+)/gi;
  for (const match of withoutScripts.matchAll(mailtoRegex)) {
    const raw = match[1];
    if (!raw) {
      continue;
    }
    try {
      mailtos.push(decodeURIComponent(raw));
    } catch {
      mailtos.push(raw);
    }
  }
  const text = decodeHtmlEntities(withoutScripts.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ');
  return `${text} ${mailtos.join(' ')}`;
}

function isSameDomainEmail(email: string, rootDomain: string): boolean {
  const domain = extractDomain(email);
  if (!domain) {
    return false;
  }
  const root = rootDomain.toLowerCase();
  return domain === root || domain.endsWith(`.${root}`);
}

function orderHiringEmails(emails: readonly string[]): string[] {
  const score = (email: string): number => {
    const local = email.slice(0, email.indexOf('@'));
    const index = HIRING_LOCAL_PARTS_ORDER.indexOf(local as (typeof HIRING_LOCAL_PARTS_ORDER)[number]);
    return index === -1 ? HIRING_LOCAL_PARTS_ORDER.length : index;
  };
  return [...emails].sort((a, b) => score(a) - score(b));
}

function buildLinkedInQuery(lead: Lead): string {
  const company = String(lead.company ?? '').replace(/"/g, ' ').replace(/\s+/g, ' ').trim();
  const marketTrack = String(lead.market_track ?? '').toLowerCase();
  const includeIndia =
    !/intl|international|global/.test(marketTrack) &&
    !(/remote/.test(marketTrack) && !/india/.test(marketTrack));
  const parts = [
    'site:linkedin.com/in',
    company ? `"${company}"` : '',
    '("Technical Recruiter" OR "Talent Acquisition" OR "Recruiter" OR "QA Manager" OR "HR")',
    includeIndia ? 'India' : '',
  ].filter(Boolean);
  return parts.join(' ');
}

function buildWebsiteQueries(company: string): string[] {
  const clean = String(company ?? '').replace(/"/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return [];
  }
  return [`"${clean}" official website`, `"${clean}" careers`];
}

interface SearchProviderResult {
  results: SearchResult[];
  provider: string;
}

async function searchSerper(
  fetchImpl: typeof fetch,
  query: string,
  apiKey: string,
  timeoutMs: number,
): Promise<SearchResult[] | null> {
  try {
    const data = await runWithTimeout(async (signal) => {
      const response = await fetchImpl('https://google.serper.dev/search', {
        method: 'POST',
        signal,
        headers: {
          'X-API-KEY': apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ q: query, num: 10 }),
      });
      if (!response || !response.ok) {
        return null;
      }
      return (await response.json()) as unknown;
    }, timeoutMs);
    if (!data || typeof data !== 'object') {
      return null;
    }
    const organic = (data as { organic?: unknown }).organic;
    if (!Array.isArray(organic)) {
      return [];
    }
    const results: SearchResult[] = [];
    for (const item of organic) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const record = item as { title?: unknown; link?: unknown; url?: unknown; snippet?: unknown };
      const url = String(record.link ?? record.url ?? '').trim();
      if (!url) {
        continue;
      }
      results.push({
        title: String(record.title ?? '').trim(),
        url,
        snippet: String(record.snippet ?? '').trim(),
      });
    }
    return results;
  } catch {
    return null;
  }
}

async function searchDuckDuckGo(
  fetchImpl: typeof fetch,
  query: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<SearchResult[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const html = await fetchPageText(fetchImpl, url, timeoutMs, Math.min(maxBytes, 500_000));
  if (!html) {
    return [];
  }
  return parseDuckDuckGoHtml(html);
}

function createMxChecker(resolveMx: ResolveMxFn, timeoutMs: number) {
  const cache = new Map<string, boolean>();
  return async function hasMx(domain: string): Promise<boolean> {
    const key = String(domain ?? '').trim().toLowerCase();
    if (!key) {
      return false;
    }
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const records = await runWithTimeout(async () => resolveMx(key), timeoutMs);
      const valid =
        Array.isArray(records) &&
        records.some((record) => String(record?.exchange ?? '').trim() !== '');
      cache.set(key, valid);
      return valid;
    } catch {
      cache.set(key, false);
      return false;
    }
  };
}

export const HUNTER_QUOTA_NOTE = 'Hunter quota reached — using free fallback only';
export const HUNTER_INVALID_KEY_NOTE = 'Hunter API key rejected — using free fallback only';
export const HUNTER_TIMEOUT_NOTE = 'Hunter timed out — using free fallback only';
export const HUNTER_ERROR_NOTE = 'Hunter lookup failed — using free fallback only';
export const HUNTER_MX_NOTE = 'Hunter email failed MX verification — using free fallback only';

export interface HunterLookupResult {
  email: string;
  name: string;
  linkedin_url: string;
  confidence: number;
  source: 'email-finder' | 'domain-search';
}

type HunterFailure = 'quota' | 'invalid_key' | 'timeout' | 'error' | 'mx' | 'miss';

interface HunterCallOutcome {
  contact: HunterLookupResult | null;
  failure: HunterFailure | null;
  note: string;
}

type HunterFetchOutcome =
  | { kind: 'ok'; data: unknown }
  | { kind: 'quota' }
  | { kind: 'invalid_key' }
  | { kind: 'timeout' }
  | { kind: 'error' };

interface HunterCandidate {
  email: string;
  confidence: number;
  firstName: string;
  lastName: string;
  name: string;
  position: string;
  department: string;
  linkedinUrl: string;
}

const hunterEmailFinderCache = new Map<string, HunterCallOutcome>();
const hunterDomainSearchCache = new Map<string, HunterCallOutcome>();
let hunterAccountBlock: { kind: 'quota' | 'invalid_key'; note: string } | null = null;

/** Clears the per-process Hunter caches (used by tests). */
export function resetHunterEnrichmentCache(): void {
  hunterEmailFinderCache.clear();
  hunterDomainSearchCache.clear();
  hunterAccountBlock = null;
}

const FREE_WEBMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.in',
  'ymail.com',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'protonmail.com',
  'proton.me',
  'aol.com',
  'zoho.com',
  'mail.com',
  'gmx.com',
  'yandex.com',
  'rediffmail.com',
]);

const HUNTER_GENERIC_NAME_TOKENS = new Set([
  'hiring',
  'team',
  'recruiter',
  'recruiting',
  'recruitment',
  'talent',
  'acquisition',
  'hr',
  'human',
  'resources',
  'people',
  'unknown',
  'there',
  'manager',
  'lead',
  'head',
  'staffing',
  'careers',
  'jobs',
  'admin',
  'info',
  'support',
  'contact',
  'company',
]);

const HUNTER_RECRUITING_TEXT =
  /\b(recruit|recruiting|recruiter|recruitment|talent|acquisition|hiring|human resources|hr|people|qa manager|engineering manager)\b/i;

const HUNTER_GENERIC_HIRING_LOCALS = new Set(['careers', 'jobs', 'hr', 'talent']);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function readStringField(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function readNumberField(record: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const value = record[key];
    const num = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(num)) {
      return num;
    }
  }
  return 0;
}

function parseHunterCandidate(raw: unknown): HunterCandidate {
  const record = asRecord(raw);
  const email = readStringField(record, 'value', 'email').toLowerCase();
  const firstName = readStringField(record, 'first_name', 'firstName');
  const lastName = readStringField(record, 'last_name', 'lastName');
  const name =
    readStringField(record, 'name') ||
    [firstName, lastName].filter(Boolean).join(' ').trim();
  const linkedinRaw = readStringField(record, 'linkedin_url', 'linkedin');
  return {
    email,
    confidence: readNumberField(record, 'confidence', 'score'),
    firstName,
    lastName,
    name,
    position: readStringField(record, 'position', 'title'),
    department: readStringField(record, 'department'),
    linkedinUrl: extractLinkedInProfileUrls(linkedinRaw)[0] ?? '',
  };
}

function parseHunterEmailFinderContact(data: unknown): HunterCandidate | null {
  const payload = asRecord(asRecord(data).data);
  if (Object.keys(payload).length === 0) {
    return null;
  }
  const candidate = parseHunterCandidate(payload);
  return candidate.email ? candidate : null;
}

function parseHunterDomainSearchContacts(data: unknown): HunterCandidate[] {
  const payload = asRecord(asRecord(data).data);
  const emails = payload.emails;
  if (!Array.isArray(emails)) {
    return [];
  }
  return emails.map((item) => parseHunterCandidate(item));
}

function isHunterRecruitingContact(candidate: HunterCandidate): boolean {
  const department = candidate.department.toLowerCase();
  const position = candidate.position.toLowerCase();
  if (
    department === 'hr' ||
    department === 'human_resources' ||
    department === 'human resources' ||
    department === 'recruiting' ||
    department === 'recruitment' ||
    department === 'talent'
  ) {
    return true;
  }
  if (/recruit|talent|hiring|people/.test(department)) {
    return true;
  }
  return HUNTER_RECRUITING_TEXT.test(`${position} ${department}`);
}

function isHunterGenericHiringAddress(email: string): boolean {
  const at = email.indexOf('@');
  if (at <= 0) {
    return false;
  }
  return HUNTER_GENERIC_HIRING_LOCALS.has(email.slice(0, at).toLowerCase());
}

function selectHunterDomainSearchContact(
  candidates: readonly HunterCandidate[],
  domain: string,
): HunterCandidate | null {
  const valid = candidates.filter((candidate) => {
    if (!candidate.email || isJunkEmail(candidate.email)) {
      return false;
    }
    if (!isSameDomainEmail(candidate.email, domain)) {
      return false;
    }
    return candidate.confidence >= 50;
  });

  const recruiting = valid
    .filter((candidate) => isHunterRecruitingContact(candidate))
    .sort((a, b) => b.confidence - a.confidence);
  if (recruiting[0]) {
    return recruiting[0];
  }

  const generic = valid
    .filter((candidate) => isHunterGenericHiringAddress(candidate.email))
    .sort((a, b) => b.confidence - a.confidence);
  return generic[0] ?? null;
}

export function isHunterEligibleDomain(domain: string): boolean {
  const clean = String(domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  if (!clean || !clean.includes('.') || /\s/.test(clean)) {
    return false;
  }
  if (isBlockedHost(clean)) {
    return false;
  }
  const root = getRootDomain(clean);
  if (!root.includes('.') || isBlockedHost(root)) {
    return false;
  }
  if (FREE_WEBMAIL_DOMAINS.has(clean) || FREE_WEBMAIL_DOMAINS.has(root)) {
    return false;
  }
  for (const junkDomain of JUNK_EMAIL_DOMAINS) {
    if (clean === junkDomain || clean.endsWith(`.${junkDomain}`)) {
      return false;
    }
  }
  return true;
}

function extractHunterFirstLastName(
  rawName: string,
): { firstName: string; lastName: string } | null {
  const cleaned = String(rawName ?? '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\s[-–—|/]\s.*$/, ' ')
    .replace(/\b(?:linkedin|profile)\b/gi, ' ')
    .replace(/[^A-Za-z\u00C0-\u024F' .-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    return null;
  }
  const parts = cleaned.split(' ').filter(Boolean);
  if (parts.length < 2 || parts.length > 4) {
    return null;
  }
  const lowerTokens = parts.map((part) => part.toLowerCase());
  if (lowerTokens.some((token) => HUNTER_GENERIC_NAME_TOKENS.has(token))) {
    return null;
  }
  const firstName = parts[0] ?? '';
  const lastName = parts[parts.length - 1] ?? '';
  if (firstName.length < 2 || lastName.length < 2) {
    return null;
  }
  return { firstName, lastName };
}

async function fetchHunterJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<HunterFetchOutcome> {
  try {
    return await runWithTimeout(async (signal) => {
      const response = await fetchImpl(url, {
        method: 'GET',
        signal,
        headers: { Accept: 'application/json' },
      });
      if (!response) {
        return { kind: 'error' as const };
      }
      if (response.status === 401) {
        return { kind: 'invalid_key' as const };
      }
      if (response.status === 402 || response.status === 429) {
        return { kind: 'quota' as const };
      }
      if (!response.ok) {
        return { kind: 'error' as const };
      }
      try {
        return { kind: 'ok' as const, data: (await response.json()) as unknown };
      } catch {
        return { kind: 'error' as const };
      }
    }, timeoutMs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const name = error instanceof Error ? error.name : '';
    if (name === 'AbortError' || /timeout|aborted/i.test(message)) {
      return { kind: 'timeout' };
    }
    return { kind: 'error' };
  }
}

function mapHunterFailure(kind: 'quota' | 'invalid_key' | 'timeout' | 'error'): HunterCallOutcome {
  if (kind === 'quota') {
    const note = HUNTER_QUOTA_NOTE;
    hunterAccountBlock = { kind: 'quota', note };
    return { contact: null, failure: 'quota', note };
  }
  if (kind === 'invalid_key') {
    const note = HUNTER_INVALID_KEY_NOTE;
    hunterAccountBlock = { kind: 'invalid_key', note };
    return { contact: null, failure: 'invalid_key', note };
  }
  if (kind === 'timeout') {
    return { contact: null, failure: 'timeout', note: HUNTER_TIMEOUT_NOTE };
  }
  return { contact: null, failure: 'error', note: HUNTER_ERROR_NOTE };
}

async function findHunterEmailByPerson(
  domain: string,
  firstName: string,
  lastName: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  mxChecker: (domain: string) => Promise<boolean>,
): Promise<HunterCallOutcome> {
  const cacheKey = `${domain.toLowerCase()}|${firstName.toLowerCase()}|${lastName.toLowerCase()}`;
  const cached = hunterEmailFinderCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  if (hunterAccountBlock) {
    return {
      contact: null,
      failure: hunterAccountBlock.kind,
      note: hunterAccountBlock.note,
    };
  }

  const params = new URLSearchParams({
    domain,
    first_name: firstName,
    last_name: lastName,
    api_key: apiKey,
  });
  const fetched = await fetchHunterJson(
    `https://api.hunter.io/v2/email-finder?${params.toString()}`,
    fetchImpl,
    timeoutMs,
  );

  let outcome: HunterCallOutcome;
  if (fetched.kind === 'ok') {
    const candidate = parseHunterEmailFinderContact(fetched.data);
    if (
      !candidate ||
      !candidate.email ||
      isJunkEmail(candidate.email) ||
      candidate.confidence < 70 ||
      !isSameDomainEmail(candidate.email, domain)
    ) {
      outcome = { contact: null, failure: 'miss', note: '' };
    } else {
      const mxOk = await mxChecker(extractDomain(candidate.email) || domain);
      if (!mxOk) {
        outcome = { contact: null, failure: 'mx', note: HUNTER_MX_NOTE };
      } else {
        const displayName =
          candidate.name ||
          [candidate.firstName, candidate.lastName].filter(Boolean).join(' ').trim() ||
          `${firstName} ${lastName}`;
        outcome = {
          contact: {
            email: candidate.email,
            name: displayName,
            linkedin_url: candidate.linkedinUrl,
            confidence: candidate.confidence,
            source: 'email-finder',
          },
          failure: null,
          note: '',
        };
      }
    }
  } else {
    outcome = mapHunterFailure(fetched.kind);
  }

  hunterEmailFinderCache.set(cacheKey, outcome);
  return outcome;
}

async function findHunterDomainEmail(
  domain: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  mxChecker: (domain: string) => Promise<boolean>,
): Promise<HunterCallOutcome> {
  const cacheKey = domain.toLowerCase();
  const cached = hunterDomainSearchCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  if (hunterAccountBlock) {
    return {
      contact: null,
      failure: hunterAccountBlock.kind,
      note: hunterAccountBlock.note,
    };
  }

  const params = new URLSearchParams({
    domain,
    limit: '10',
    api_key: apiKey,
  });
  const fetched = await fetchHunterJson(
    `https://api.hunter.io/v2/domain-search?${params.toString()}`,
    fetchImpl,
    timeoutMs,
  );

  let outcome: HunterCallOutcome;
  if (fetched.kind === 'ok') {
    const selected = selectHunterDomainSearchContact(
      parseHunterDomainSearchContacts(fetched.data),
      domain,
    );
    if (!selected) {
      outcome = { contact: null, failure: 'miss', note: '' };
    } else {
      const mxOk = await mxChecker(extractDomain(selected.email) || domain);
      if (!mxOk) {
        outcome = { contact: null, failure: 'mx', note: HUNTER_MX_NOTE };
      } else {
        outcome = {
          contact: {
            email: selected.email,
            name: selected.name,
            linkedin_url: selected.linkedinUrl,
            confidence: selected.confidence,
            source: 'domain-search',
          },
          failure: null,
          note: '',
        };
      }
    }
  } else {
    outcome = mapHunterFailure(fetched.kind);
  }

  hunterDomainSearchCache.set(cacheKey, outcome);
  return outcome;
}

async function runEnrichment(
  lead: Lead,
  options: EnrichmentOptions,
  result: EnrichmentResult,
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveMx: ResolveMxFn = options.resolveMx ?? ((domain) => dns.resolveMx(domain));
  const sleep = options.sleep ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const overallTimeoutMs = options.overallTimeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS;
  const maxPageBytes = options.maxPageBytes ?? DEFAULT_MAX_PAGE_BYTES;
  const searchSpacingMs = options.searchSpacingMs ?? DEFAULT_SEARCH_SPACING_MS;
  // When a fetch implementation is injected (tests), ignore ambient env keys
  // unless the caller passes them explicitly so behavior stays hermetic.
  const envSerper = options.fetchImpl ? '' : process.env.SERPER_API_KEY ?? '';
  const envHunter = options.fetchImpl ? '' : process.env.HUNTER_API_KEY ?? '';
  const serperKey = String(options.serperApiKey ?? envSerper).trim();
  const hunterKey = String(options.hunterApiKey ?? envHunter).trim();
  const deadline = Date.now() + overallTimeoutMs;
  const hasTime = () => Date.now() < deadline;
  const mxChecker = createMxChecker(resolveMx, timeoutMs);

  const originalNotes = String(lead.notes ?? '');
  const originalName = String(lead.recruiter_name ?? '').trim();
  const originalEmail = String(lead.recruiter_email ?? '').trim();
  const originalLinkedIn = String(lead.linkedin_url ?? '').trim();
  const hasEmail = () => originalEmail !== '' || result.recruiter_email !== '';
  const hasLinkedIn = () => originalLinkedIn !== '' || result.linkedin_url !== '';
  const hasName = () => originalName !== '' || result.recruiter_name !== '';
  const backups: SuggestedContact[] = [];

  // Step A: deep text extraction from notes / JD snippet.
  if (!hasEmail() || !hasLinkedIn()) {
    if (!hasEmail()) {
      const emails = extractEmailsFromText(originalNotes);
      const firstEmail = emails[0];
      if (firstEmail) {
        result.recruiter_email = firstEmail;
        if (!result.sources.includes('text')) {
          result.sources.push('text');
        }
      }
    }
    if (!hasLinkedIn()) {
      const urls = extractLinkedInProfileUrls(originalNotes);
      const firstUrl = urls[0];
      if (firstUrl) {
        result.linkedin_url = firstUrl;
        if (!result.sources.includes('text')) {
          result.sources.push('text');
        }
        for (const extra of urls.slice(1)) {
          backups.push({ name: '', url: extra });
        }
      }
    }
  }

  let lastDdgRequestAt = 0;
  async function searchWeb(query: string): Promise<SearchProviderResult> {
    if (serperKey) {
      const serperResults = await searchSerper(fetchImpl, query, serperKey, timeoutMs);
      if (serperResults && serperResults.length > 0) {
        return { results: serperResults, provider: 'serper' };
      }
    }
    if (searchSpacingMs > 0 && lastDdgRequestAt > 0) {
      const elapsed = Date.now() - lastDdgRequestAt;
      if (elapsed < searchSpacingMs) {
        await sleep(searchSpacingMs - elapsed);
      }
    }
    lastDdgRequestAt = Date.now();
    const results = await searchDuckDuckGo(fetchImpl, query, timeoutMs, maxPageBytes);
    return { results, provider: 'duckduckgo' };
  }

  // Step B1: LinkedIn X-Ray person search when linkedin_url is empty.
  if (!hasLinkedIn() && hasTime()) {
    const company = String(lead.company ?? '').trim();
    if (company) {
      const query = buildLinkedInQuery(lead);
      const { results, provider } = await searchWeb(query);
      if (results.length > 0) {
        result.sources.push(`linkedin-search:${provider}`);
      }
      const profiles = parseLinkedInResults(results).slice(0, 3);
      const top = profiles[0];
      if (top) {
        result.linkedin_url = top.url;
        if (!hasName() && top.name) {
          result.recruiter_name = top.name;
        }
        result.sources.push('linkedin');
        for (const backup of profiles.slice(1)) {
          if (backup.url !== top.url) {
            backups.push(backup);
          }
        }
      }
    }
  }

  // Step B2: official company website & recruiting email when email is empty.
  let officialDomain = '';
  if (!hasEmail() && hasTime()) {
    const company = String(lead.company ?? '').trim();
    if (company) {
      let site: { origin: string; rootDomain: string; provider: string } | null = null;
      for (const query of buildWebsiteQueries(company)) {
        if (!hasTime()) {
          break;
        }
        const { results, provider } = await searchWeb(query);
        for (const item of results) {
          const candidate = extractOfficialSite(item.url);
          if (candidate) {
            site = { ...candidate, provider };
            break;
          }
        }
        if (site) {
          break;
        }
      }
      if (site) {
        officialDomain = site.rootDomain;
        result.sources.push(`website-search:${site.provider}`);
        const base = site.origin.replace(/\/+$/, '');
        const pages = [base, `${base}/careers`, `${base}/contact`];
        for (const pageUrl of pages) {
          if (!hasTime()) {
            break;
          }
          const html = await fetchPageText(fetchImpl, pageUrl, timeoutMs, maxPageBytes);
          if (!html) {
            continue;
          }
          const text = htmlToSearchableText(html);
          const emails = extractEmailsFromText(text).filter((email) =>
            isSameDomainEmail(email, site.rootDomain),
          );
          const ordered = orderHiringEmails(emails);
          for (const email of ordered) {
            if (!hasTime()) {
              break;
            }
            const domain = extractDomain(email);
            if (!domain) {
              continue;
            }
            if (await mxChecker(domain)) {
              result.recruiter_email = email;
              result.sources.push('website');
              break;
            }
          }
          if (result.recruiter_email) {
            break;
          }
        }
      }
    }
  }

  // Step C: optional credit-safe Hunter.io fallback. Only runs when a key is
  // configured, free text/website scraping found no email, and we resolved a
  // real official company domain (never job portals or free webmail domains).
  if (!hasEmail() && hasTime() && hunterKey && isHunterEligibleDomain(officialDomain)) {
    const pushHunterNote = (note: string) => {
      if (note && !result.status_notes.includes(note)) {
        result.status_notes.push(note);
      }
    };
    const currentName = result.recruiter_name || originalName;
    const nameParts = extractHunterFirstLastName(currentName);
    let hunterContact: HunterLookupResult | null = null;

    // Step C1: Email Finder when a real recruiter name + company domain are known.
    if (nameParts) {
      const finder = await findHunterEmailByPerson(
        officialDomain,
        nameParts.firstName,
        nameParts.lastName,
        hunterKey,
        fetchImpl,
        timeoutMs,
        mxChecker,
      );
      pushHunterNote(finder.note);
      if (finder.contact) {
        hunterContact = finder.contact;
      } else if (
        finder.failure !== 'quota' &&
        finder.failure !== 'invalid_key' &&
        finder.failure !== 'mx' &&
        hasTime()
      ) {
        // Step C2: Domain Search when Email Finder had no confident match.
        const search = await findHunterDomainEmail(
          officialDomain,
          hunterKey,
          fetchImpl,
          timeoutMs,
          mxChecker,
        );
        pushHunterNote(search.note);
        hunterContact = search.contact;
      }
    } else if (hasTime()) {
      // Step C2 directly when no usable recruiter name is known.
      const search = await findHunterDomainEmail(
        officialDomain,
        hunterKey,
        fetchImpl,
        timeoutMs,
        mxChecker,
      );
      pushHunterNote(search.note);
      hunterContact = search.contact;
    }

    if (hunterContact) {
      result.recruiter_email = hunterContact.email;
      if (!hasName() && hunterContact.name) {
        result.recruiter_name = hunterContact.name;
      }
      if (!hasLinkedIn() && hunterContact.linkedin_url) {
        result.linkedin_url = hunterContact.linkedin_url;
      }
      result.sources.push('hunter');
    }
  }

  // Backup contacts -> notes under "Suggested Contacts:".
  if (backups.length > 0) {
    const updatedNotes = appendSuggestedContacts(originalNotes, backups);
    if (updatedNotes) {
      result.notes = updatedNotes;
      result.suggested_contacts = backups.map((contact) =>
        contact.name ? `${contact.name} — ${contact.url}` : contact.url,
      );
    }
  }
}

/**
 * Free, safe contact enrichment for a lead. Never throws and never blocks lead
 * processing: failed lookups / rate limits degrade to whatever was found so far.
 */
export async function enrichLeadContact(
  lead: Lead,
  options: EnrichmentOptions = {},
): Promise<EnrichmentResult> {
  const result = emptyEnrichmentResult();
  const overallTimeoutMs = options.overallTimeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  try {
    const work = runEnrichment(lead, options, result).catch(() => undefined);
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, overallTimeoutMs);
      }),
    ]);
  } catch {
    // Enrichment must never throw or block lead processing.
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
  return {
    ...result,
    suggested_contacts: [...result.suggested_contacts],
    sources: [...result.sources],
    status_notes: [...result.status_notes],
  };
}

export type EnrichLeadContactFn = (
  lead: Lead,
) => Promise<EnrichmentResult>;
