export const MARKET_TRACKS = [
  'India-Local',
  'India-Remote',
  'Global-Remote',
  'Intl-Relocation',
] as const;

export type MarketTrack = (typeof MARKET_TRACKS)[number];

export interface CandidateProfile {
  name: string;
  location: string;
  preferred_locations: string[];
  lwd_date: string;
  summary: string;
  allowed_skills: string[];
}

export interface LeadFields {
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

export interface Lead extends LeadFields {
  /** 1-based row index inside the Google Sheet `Leads` tab (data starts at row 2). */
  rowIndex: number;
}

export type NewLeadInput = Partial<LeadFields> & {
  source: string;
  market_track: string;
  company: string;
  role: string;
};

export type LeadUpdate = Partial<Omit<LeadFields, 'lead_id'>> & {
  lead_id?: string;
};

export interface OutreachLogEntry {
  timestamp?: string;
  lead_id: string;
  channel: string;
  recipient: string;
  action: string;
  provider_used: string;
  error_message: string;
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

export type SheetConfig = Record<string, string>;

export interface AppendLeadsResult {
  insertedCount: number;
  skippedDuplicates: number;
  insertedLeads: LeadFields[];
}

export interface ScrapedJob {
  source: string;
  market_track: MarketTrack;
  company: string;
  role: string;
  location: string;
  job_url: string;
  description: string;
  extracted_email: string;
}
