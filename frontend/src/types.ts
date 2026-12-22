export interface Lead {
  rowIndex: number;
  lead_id: string;
  source: string;
  market_track: string;
  company: string;
  role: string;
  location: string;
  job_url: string;
  recruiter_name: string;
  recruiter_email: string;
  linkedin_url: string;
  fit_score: string;
  resume_track: string;
  email_subject: string;
  email_body: string;
  linkedin_note: string;
  eval_status: string;
  status: string;
  sent_at: string;
  followup_count: string;
  replied: string;
  notes: string;
}

export interface HealthResponse {
  ok: boolean;
  config: Record<string, string>;
  daysLeftToLwd: number | null;
  hunterConfigured?: boolean;
  serperConfigured?: boolean;
}

export interface DailyMetrics {
  date: string;
  scraped: number;
  emails_sent: number;
  linkedin_sent: number;
  followups_sent: number;
  replies: number;
  interviews: number;
}

export interface MetricsSyncResponse {
  ok: boolean;
  metrics: DailyMetrics;
}

export interface MailerStatusResponse {
  ok: boolean;
  running: boolean;
  queued: number;
  sentInBatch: number;
  failedInBatch: number;
  currentLeadId: string | null;
  dryRun: boolean;
  nextSendAt: string | null;
  lastError: string | null;
  sentToday: number;
  dailyCap: number;
}

export interface ScrapeResponse {
  scrapedCount: number;
  insertedCount: number;
  skippedDuplicates: number;
  warnings: string[];
}

export interface ProcessLeadsResponse {
  processedCount: number;
  readyCount: number;
  lowFitCount: number;
  needsEditCount: number;
}

export interface SniperParseResponse {
  lead: Lead;
  inserted: boolean;
  skippedDuplicate: boolean;
  evalResult: {
    passed: boolean;
    issues: string[];
  };
  providerUsed: string;
  modelUsed: string;
  retried: boolean;
}

export interface PatchLeadPayload {
  recruiter_name?: string;
  recruiter_email?: string;
  linkedin_url?: string;
  email_subject?: string;
  email_body?: string;
  linkedin_note?: string;
  status?: string;
  replied?: string;
  notes?: string;
}

export interface PatchLeadResponse {
  ok: boolean;
  lead: Lead;
  mxValid: boolean | null;
}

export interface EnrichLeadSummary {
  updatedFields: string[];
  foundEmail: boolean;
  foundLinkedIn: boolean;
  message: string;
}

export interface EnrichLeadResponse extends EnrichLeadSummary {
  ok: boolean;
  lead: Lead;
  summary?: EnrichLeadSummary;
}

export interface SendOneResponse {
  ok: boolean;
  result: {
    lead_id: string;
    rowIndex: number;
    status: string;
    dryRun: boolean;
    deliveredTo: string;
    originalRecipient: string;
    subject: string;
  };
}

export type PipelineTab =
  | 'review'
  | 'approved'
  | 'sent'
  | 'followups'
  | 'new'
  | 'all';
