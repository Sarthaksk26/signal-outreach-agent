import dns from 'node:dns/promises';

export interface MxRecordLike {
  exchange: string;
  priority: number;
}

export type MxResolver = (domain: string) => Promise<MxRecordLike[]>;

export interface ValidateMxOptions {
  resolveMx?: MxResolver;
  timeoutMs?: number;
  cache?: Map<string, boolean>;
}

const EMAIL_SYNTAX = /^[a-zA-Z0-9._%+-]+@([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)$/;
const DEFAULT_TIMEOUT_MS = 4000;

export function isValidEmailSyntax(email: string): boolean {
  return EMAIL_SYNTAX.test(email.trim());
}

export function extractDomain(email: string): string | null {
  const trimmed = email.trim().toLowerCase();
  const match = EMAIL_SYNTAX.exec(trimmed);
  if (!match || !match[1]) {
    return null;
  }
  return match[1];
}

async function resolveWithTimeout(
  resolver: MxResolver,
  domain: string,
  timeoutMs: number,
): Promise<MxRecordLike[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      resolver(domain),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('MX lookup timeout')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export function createEmailDomainValidator(options: ValidateMxOptions = {}) {
  const resolveMx: MxResolver = options.resolveMx ?? ((domain) => dns.resolveMx(domain));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cache = options.cache ?? new Map<string, boolean>();

  return async function hasValidEmailDomain(email: string): Promise<boolean> {
    const domain = extractDomain(email);
    if (!domain) {
      return false;
    }

    const cached = cache.get(domain);
    if (cached !== undefined) {
      return cached;
    }

    try {
      const records = await resolveWithTimeout(resolveMx, domain, timeoutMs);
      const valid = records.some((record) => record.exchange.trim() !== '');
      cache.set(domain, valid);
      return valid;
    } catch {
      cache.set(domain, false);
      return false;
    }
  };
}
