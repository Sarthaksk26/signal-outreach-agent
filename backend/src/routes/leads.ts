import { Router, type NextFunction, type Request, type Response } from 'express';
import { loadCandidateProfile } from '../config/profileLoader.js';
import {
  emptyEnrichmentResult,
  enrichLeadContact,
  type EnrichLeadContactFn,
  type EnrichmentResult,
} from '../services/enrichmentService.js';
import { evaluateDraft } from '../services/qualityGate.js';
import type { SheetsService } from '../services/sheetsService.js';
import type { CandidateProfile, Lead, LeadUpdate } from '../types.js';

export type LeadsSheetsService = Pick<
  SheetsService,
  'getAllLeads' | 'updateLeadRow' | 'logAction'
>;

export interface LeadsRouterDependencies {
  resolveSheets: () => LeadsSheetsService;
  enrichLeadContactFn?: EnrichLeadContactFn;
  profile?: CandidateProfile;
}

export interface EnrichmentSummary {
  updatedFields: string[];
  foundEmail: boolean;
  foundLinkedIn: boolean;
  message: string;
  statusNotes: string[];
}

export interface BuiltEnrichmentUpdates extends EnrichmentSummary {
  updates: LeadUpdate;
  foundName: boolean;
}

export function parseRowIndexParam(raw: string | string[] | undefined): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || !/^\d+$/.test(value)) {
    return null;
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num < 2) {
    return null;
  }
  return num;
}

const GENERIC_GREETING = /^(\s*)Hi\s+(?:there|Hiring\s+Team)\s*,/i;

/**
 * Replace a generic "Hi there," / "Hi Hiring Team," greeting with the found
 * recruiter's first name only when the change does not break the quality gate.
 */
export function updateGenericGreeting(
  emailBody: string,
  recruiterName: string,
  draftContext: { email_subject: string; linkedin_note: string },
  profile: CandidateProfile,
): string | null {
  const body = String(emailBody ?? '');
  if (!GENERIC_GREETING.test(body)) {
    return null;
  }
  const firstName = String(recruiterName ?? '').trim().split(/\s+/)[0] ?? '';
  if (!firstName || /^(there|hiring|team)$/i.test(firstName)) {
    return null;
  }
  const replaced = body.replace(GENERIC_GREETING, `$1Hi ${firstName},`);
  if (replaced === body) {
    return null;
  }
  const candidateDraft = {
    email_subject: draftContext.email_subject,
    email_body: replaced,
    linkedin_note: draftContext.linkedin_note,
  };
  const candidateEval = evaluateDraft(candidateDraft, profile);
  if (candidateEval.passed) {
    return replaced;
  }
  const originalEval = evaluateDraft(
    {
      email_subject: draftContext.email_subject,
      email_body: body,
      linkedin_note: draftContext.linkedin_note,
    },
    profile,
  );
  if (originalEval.passed) {
    return null;
  }
  const newIssues = candidateEval.issues.filter((issue) => !originalEval.issues.includes(issue));
  return newIssues.length === 0 ? replaced : null;
}

/**
 * Compute only the fields that are currently empty on the lead (never overwrite
 * user-entered values), plus a clean greeting update when a name was found.
 */
export function buildEnrichmentUpdates(
  lead: Lead,
  enrichment: EnrichmentResult,
  profile: CandidateProfile = loadCandidateProfile(),
): BuiltEnrichmentUpdates {
  const updates: LeadUpdate = {};
  const updatedFields: string[] = [];
  let foundName = false;

  const newName = String(enrichment.recruiter_name ?? '').trim();
  const newEmail = String(enrichment.recruiter_email ?? '').trim().toLowerCase();
  const newLinkedIn = String(enrichment.linkedin_url ?? '').trim();
  const newNotes = String(enrichment.notes ?? '');

  if (!String(lead.recruiter_name ?? '').trim() && newName) {
    updates.recruiter_name = newName;
    updatedFields.push('recruiter_name');
    foundName = true;
  }
  if (!String(lead.recruiter_email ?? '').trim() && newEmail) {
    updates.recruiter_email = newEmail;
    updatedFields.push('recruiter_email');
  }
  if (!String(lead.linkedin_url ?? '').trim() && newLinkedIn) {
    updates.linkedin_url = newLinkedIn;
    updatedFields.push('linkedin_url');
  }
  if (newNotes.trim() && newNotes !== String(lead.notes ?? '')) {
    updates.notes = newNotes;
    updatedFields.push('notes');
  }

  if (foundName && String(lead.email_body ?? '').trim()) {
    const updatedBody = updateGenericGreeting(
      String(lead.email_body ?? ''),
      newName,
      {
        email_subject: String(lead.email_subject ?? ''),
        linkedin_note: String(lead.linkedin_note ?? ''),
      },
      profile,
    );
    if (updatedBody) {
      updates.email_body = updatedBody;
      updatedFields.push('email_body');
    }
  }

  const foundEmail = updatedFields.includes('recruiter_email');
  const foundLinkedIn = updatedFields.includes('linkedin_url');
  let message = 'No public email found — use Search on LinkedIn';
  if (foundEmail && foundLinkedIn) {
    message = 'Found recruiter email & LinkedIn profile';
  } else if (foundEmail) {
    message = 'Found recruiter email';
  } else if (foundLinkedIn) {
    message = 'Found LinkedIn profile';
  } else if (updatedFields.includes('recruiter_name')) {
    message = 'Found recruiter name';
  }

  const statusNotes = Array.isArray(enrichment.status_notes)
    ? enrichment.status_notes.map((note) => String(note)).filter(Boolean)
    : [];

  return { updates, updatedFields, foundEmail, foundLinkedIn, foundName, message, statusNotes };
}

function normalizeEnrichmentResult(value: EnrichmentResult | null | undefined): EnrichmentResult {
  const base = emptyEnrichmentResult();
  if (!value || typeof value !== 'object') {
    return base;
  }
  return {
    recruiter_name: String(value.recruiter_name ?? ''),
    recruiter_email: String(value.recruiter_email ?? ''),
    linkedin_url: String(value.linkedin_url ?? ''),
    suggested_contacts: Array.isArray(value.suggested_contacts)
      ? value.suggested_contacts.map((item) => String(item))
      : [],
    notes: String(value.notes ?? ''),
    sources: Array.isArray(value.sources) ? value.sources.map((item) => String(item)) : [],
    status_notes: Array.isArray(value.status_notes)
      ? value.status_notes.map((item) => String(item))
      : [],
  };
}

export function createLeadsRouter(deps: LeadsRouterDependencies): Router {
  const router = Router();
  const profile = deps.profile ?? loadCandidateProfile();
  const resolveEnrich = (): EnrichLeadContactFn =>
    deps.enrichLeadContactFn ?? ((lead) => enrichLeadContact(lead));

  router.post(
    '/:rowIndex/enrich',
    async (req: Request, res: Response, next: NextFunction) => {
      const rowIndex = parseRowIndexParam(req.params['rowIndex']);
      if (rowIndex === null) {
        res.status(400).json({ ok: false, error: 'Invalid rowIndex. Must be an integer >= 2.' });
        return;
      }

      try {
        const sheets = deps.resolveSheets();
        const allLeads = await sheets.getAllLeads();
        const currentLead = allLeads.find((lead) => lead.rowIndex === rowIndex);
        if (!currentLead) {
          res.status(404).json({ ok: false, error: `Lead at rowIndex ${rowIndex} not found.` });
          return;
        }

        let enrichment: EnrichmentResult;
        try {
          enrichment = normalizeEnrichmentResult(await resolveEnrich()(currentLead));
        } catch {
          enrichment = emptyEnrichmentResult();
        }

        const built = buildEnrichmentUpdates(currentLead, enrichment, profile);
        let lead = currentLead;
        if (built.updatedFields.length > 0) {
          lead = await sheets.updateLeadRow(rowIndex, built.updates);
          try {
            await sheets.logAction({
              lead_id: lead.lead_id || currentLead.lead_id,
              channel: 'enrichment',
              recipient: lead.recruiter_email || currentLead.recruiter_email || '',
              action: `ENRICH_CONTACT updated=${built.updatedFields.join(',')}`,
              provider_used:
                enrichment.sources.length > 0 ? enrichment.sources.join(',') : 'public-web',
              error_message: '',
            });
          } catch {
            // Enrichment already persisted; logging failure must not fail the response.
          }
        }

        const summary: EnrichmentSummary = {
          updatedFields: built.updatedFields,
          foundEmail: built.foundEmail,
          foundLinkedIn: built.foundLinkedIn,
          message: built.message,
          statusNotes: built.statusNotes,
        };
        res.json({ ok: true, lead, ...summary, summary });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
