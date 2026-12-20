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
}

export function emptyEnrichmentResult(): EnrichmentResult {
  return {
    recruiter_name: '',
    recruiter_email: '',
    linkedin_url: '',
    suggested_contacts: [],
    notes: '',
    sources: [],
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

interface HunterEmailResult {
  email: string;
  name: string;
}

async function findHunterEmail(
  domain: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<HunterEmailResult | null> {
  try {
    const url = `https://api.hunter.io/v2/domain-search?domain=${encodeURIComponent(
      domain,
    )}&api_key=${encodeURIComponent(apiKey)}&limit=10`;
    const data = await runWithTimeout(async (signal) => {
      const response = await fetchImpl(url, {
        method: 'GET',
        signal,
        headers: { Accept: 'application/json' },
      });
      if (!response || !response.ok) {
        return null;
      }
      return (await response.json()) as unknown;
    }, timeoutMs);
    if (!data || typeof data !== 'object') {
      return null;
    }
    const emails = (data as { data?: { emails?: unknown } }).data?.emails;
    if (!Array.isArray(emails)) {
      return null;
    }
    const candidates = emails
      .map((item) => {
        const record = (item ?? {}) as {
          value?: unknown;
          confidence?: unknown;
          position?: unknown;
          department?: unknown;
          first_name?: unknown;
          last_name?: unknown;
          type?: unknown;
        };
        return {
          value: String(record.value ?? '').trim().toLowerCase(),
          confidence: Number(record.confidence ?? 0) || 0,
          position: String(record.position ?? ''),
          department: String(record.department ?? ''),
          firstName: String(record.first_name ?? '').trim(),
          lastName: String(record.last_name ?? '').trim(),
          type: String(record.type ?? ''),
        };
      })
      .filter(
        (candidate) =>
          candidate.value !== '' &&
          !isJunkEmail(candidate.value) &&
          candidate.confidence >= 70,
      );
    if (candidates.length === 0) {
      return null;
    }
    const isRecruiting = (candidate: (typeof candidates)[number]): boolean => {
      const department = candidate.department.toLowerCase();
      const position = candidate.position.toLowerCase();
      if (department === 'hr' || department === 'human_resources' || department === 'human resources') {
        return true;
      }
      return /recruit|talent|hiring|human resources|\bhr\b|people/i.test(`${department} ${position}`);
    };
    candidates.sort((a, b) => {
      const recruitDiff = Number(isRecruiting(b)) - Number(isRecruiting(a));
      if (recruitDiff !== 0) {
        return recruitDiff;
      }
      return b.confidence - a.confidence;
    });
    const best = candidates[0];
    if (!best) {
      return null;
    }
    if (!isRecruiting(best) && best.confidence < 85) {
      return null;
    }
    return {
      email: best.value,
      name: [best.firstName, best.lastName].filter(Boolean).join(' '),
    };
  } catch {
    return null;
  }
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
        const mxChecker = createMxChecker(resolveMx, timeoutMs);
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

  // Step C: optional Hunter.io fallback when a key is configured and email is still empty.
  if (!hasEmail() && hasTime() && hunterKey && officialDomain) {
    const hunter = await findHunterEmail(officialDomain, hunterKey, fetchImpl, timeoutMs);
    if (hunter) {
      result.recruiter_email = hunter.email;
      if (!hasName() && hunter.name) {
        result.recruiter_name = hunter.name;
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
  };
}

export type EnrichLeadContactFn = (
  lead: Lead,
) => Promise<EnrichmentResult>;
