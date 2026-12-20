import { useEffect, useState } from 'react';
import type { Lead, PatchLeadPayload } from '../types';

interface LeadCardProps {
  lead: Lead;
  isFollowupTab?: boolean;
  dryRun: boolean;
  onSave: (rowIndex: number, payload: PatchLeadPayload) => Promise<void>;
  onSendOne: (rowIndex: number) => Promise<void>;
  onSendFollowup: (rowIndex: number) => Promise<void>;
  onCopyToast: (message: string) => void;
}

function getEvalPillClass(evalStatus: string): string {
  const upper = evalStatus.trim().toUpperCase();
  if (upper === 'PASS') return 'pill pill-green';
  if (upper.startsWith('FAIL')) return 'pill pill-red';
  return 'pill';
}

function getStatusPillClass(status: string): string {
  const upper = status.trim().toUpperCase();
  if (upper === 'SENT' || upper === 'LINKEDIN_SENT' || upper === 'DRY_RUN_SENT') {
    return 'pill pill-green';
  }
  if (upper === 'APPROVED' || upper === 'READY_FOR_REVIEW') {
    return 'pill pill-blue';
  }
  if (upper === 'FAILED' || upper === 'INVALID_EMAIL' || upper === 'NEEDS_MANUAL_EDIT') {
    return 'pill pill-red';
  }
  if (upper === 'SENDING') {
    return 'pill pill-amber';
  }
  return 'pill';
}

function buildLinkedInSearchUrl(company: string): string {
  const query = `site:linkedin.com/in "${company}" (recruiter OR "talent acquisition")`;
  return `https://www.google.com/search?q=${encodeURIComponent(query)}`;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

export function LeadCard({
  lead,
  isFollowupTab = false,
  dryRun,
  onSave,
  onSendOne,
  onSendFollowup,
  onCopyToast,
}: LeadCardProps) {
  const [recruiterName, setRecruiterName] = useState(lead.recruiter_name);
  const [recruiterEmail, setRecruiterEmail] = useState(lead.recruiter_email);
  const [linkedinUrl, setLinkedinUrl] = useState(lead.linkedin_url);
  const [emailSubject, setEmailSubject] = useState(lead.email_subject);
  const [emailBody, setEmailBody] = useState(lead.email_body);
  const [linkedinNote, setLinkedinNote] = useState(lead.linkedin_note);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  useEffect(() => {
    setRecruiterName(lead.recruiter_name);
    setRecruiterEmail(lead.recruiter_email);
    setLinkedinUrl(lead.linkedin_url);
    setEmailSubject(lead.email_subject);
    setEmailBody(lead.email_body);
    setLinkedinNote(lead.linkedin_note);
  }, [lead]);

  const draftFields: PatchLeadPayload = {
    recruiter_name: recruiterName,
    recruiter_email: recruiterEmail,
    linkedin_url: linkedinUrl,
    email_subject: emailSubject,
    email_body: emailBody,
    linkedin_note: linkedinNote,
  };

  const isDirty =
    recruiterName !== lead.recruiter_name ||
    recruiterEmail !== lead.recruiter_email ||
    linkedinUrl !== lead.linkedin_url ||
    emailSubject !== lead.email_subject ||
    emailBody !== lead.email_body ||
    linkedinNote !== lead.linkedin_note;

  const isReplied = lead.replied.trim().toUpperCase() === 'TRUE';
  const noteLength = linkedinNote.length;
  const bodyWords = countWords(emailBody);
  const hasEmail = recruiterEmail.trim().length > 0;

  async function runAction(label: string, fn: () => Promise<void>) {
    setBusyAction(label);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCopyAndOpenLinkedIn() {
    try {
      await navigator.clipboard.writeText(linkedinNote);
      onCopyToast(
        linkedinUrl.trim()
          ? 'LinkedIn note copied. Opening LinkedIn URL.'
          : 'LinkedIn note copied. Opening recruiter search.',
      );
    } catch {
      onCopyToast('Could not access clipboard — copy the note manually.');
    }
    const targetUrl = linkedinUrl.trim() || buildLinkedInSearchUrl(lead.company);
    window.open(targetUrl, '_blank', 'noopener,noreferrer');
  }

  return (
    <article className="lead-card">
      <div className="lead-header">
        <div className="lead-title-group">
          <h3 className="lead-company">
            {lead.company || 'Unknown Company'}
            <span style={{ fontWeight: 400, color: 'var(--text-muted)', marginLeft: 8, fontSize: '0.8rem' }}>
              #{lead.rowIndex} · {lead.lead_id}
            </span>
          </h3>
          <div className="lead-role">
            {lead.role || 'QA / SDET'}
            {lead.location ? ` · ${lead.location}` : ''}
          </div>
          {lead.job_url && (
            <a
              className="lead-link"
              href={lead.job_url}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open job listing ↗
            </a>
          )}
        </div>

        <div className="pill-row">
          {lead.fit_score && <span className="pill mono">{lead.fit_score}/5</span>}
          {lead.market_track && <span className="pill">{lead.market_track}</span>}
          {lead.eval_status && (
            <span className={getEvalPillClass(lead.eval_status)}>
              {lead.eval_status.length > 48
                ? `${lead.eval_status.slice(0, 45)}...`
                : lead.eval_status}
            </span>
          )}
          <span className={getStatusPillClass(lead.status)}>{lead.status || 'NEW'}</span>
          {isReplied && <span className="pill pill-green">REPLIED</span>}
        </div>
      </div>

      <div className="grid-3">
        <label className="field">
          <span className="field-label">Recruiter Name</span>
          <input
            className="input"
            value={recruiterName}
            onChange={(e) => setRecruiterName(e.target.value)}
            placeholder="e.g. Priya Sharma"
          />
        </label>

        <label className="field">
          <span className="field-label">Recruiter Email</span>
          <input
            className="input"
            type="email"
            value={recruiterEmail}
            onChange={(e) => setRecruiterEmail(e.target.value)}
            placeholder="Paste email for scraped roles"
          />
        </label>

        <label className="field">
          <span className="field-label">LinkedIn URL</span>
          <input
            className="input"
            value={linkedinUrl}
            onChange={(e) => setLinkedinUrl(e.target.value)}
            placeholder="https://linkedin.com/in/..."
          />
        </label>
      </div>

      <label className="field">
        <span className="field-label">
          <span>Email Subject</span>
          <span className={`counter ${emailSubject.length > 85 ? 'over' : ''}`}>
            {emailSubject.length} / 85 chars
          </span>
        </span>
        <input
          className="input"
          value={emailSubject}
          onChange={(e) => setEmailSubject(e.target.value)}
          placeholder="Role — Serving Notice (LWD Jan 25) | Sarthak Kumbhar"
        />
      </label>

      <label className="field">
        <span className="field-label">
          <span>Email Body (plain text)</span>
          <span className={`counter ${bodyWords > 100 ? 'over' : ''}`}>
            {bodyWords} / 100 words
          </span>
        </span>
        <textarea
          className="textarea"
          rows={4}
          value={emailBody}
          onChange={(e) => setEmailBody(e.target.value)}
        />
      </label>

      <label className="field">
        <span className="field-label">
          <span>LinkedIn Note</span>
          <span className={`counter ${noteLength > 280 ? 'over' : ''}`}>
            {noteLength} / 280 chars
          </span>
        </span>
        <textarea
          className="textarea"
          style={{ minHeight: 58 }}
          rows={2}
          value={linkedinNote}
          onChange={(e) => setLinkedinNote(e.target.value)}
        />
      </label>

      {lead.notes && (
        <div className="lead-notes">
          <strong>Notes:</strong> {lead.notes}
          {lead.sent_at && (
            <span style={{ marginLeft: 10 }}>
              · <strong>Sent:</strong> {lead.sent_at.slice(0, 10)} (Follow-ups:{' '}
              {lead.followup_count || '0'})
            </span>
          )}
        </div>
      )}

      <div className="lead-actions">
        <button
          className="btn btn-sm"
          disabled={busyAction !== null || !isDirty}
          onClick={() => runAction('save', () => onSave(lead.rowIndex, draftFields))}
        >
          {busyAction === 'save' ? 'Saving...' : 'Save Edits'}
        </button>

        <button
          className="btn btn-primary btn-sm"
          disabled={busyAction !== null}
          onClick={() =>
            runAction('approve', () =>
              onSave(lead.rowIndex, { ...draftFields, status: 'APPROVED' }),
            )
          }
        >
          {busyAction === 'approve' ? 'Approving...' : 'Approve for Batch'}
        </button>

        <button
          className="btn btn-sm"
          disabled={busyAction !== null || !hasEmail}
          title={hasEmail ? undefined : 'Add a recruiter email first'}
          onClick={() =>
            runAction('send', async () => {
              if (isDirty) {
                await onSave(lead.rowIndex, draftFields);
              }
              await onSendOne(lead.rowIndex);
            })
          }
        >
          {busyAction === 'send'
            ? 'Sending...'
            : dryRun
              ? 'Send Email Now (Dry Run)'
              : 'Send Email Now'}
        </button>

        {isFollowupTab && (
          <button
            className="btn btn-primary btn-sm"
            disabled={busyAction !== null || !hasEmail}
            onClick={() => runAction('followup', () => onSendFollowup(lead.rowIndex))}
          >
            {busyAction === 'followup' ? 'Drafting & Sending...' : 'Send Follow-up'}
          </button>
        )}

        <button
          className="btn btn-subtle btn-sm"
          type="button"
          onClick={handleCopyAndOpenLinkedIn}
        >
          Copy Note & Open LinkedIn
        </button>

        <button
          className="btn btn-subtle btn-sm"
          disabled={busyAction !== null}
          onClick={() =>
            runAction('linkedin-sent', () =>
              onSave(lead.rowIndex, { ...draftFields, status: 'LINKEDIN_SENT' }),
            )
          }
        >
          Mark LinkedIn Sent
        </button>

        <div className="spacer" />

        <button
          className="btn btn-subtle btn-sm"
          disabled={busyAction !== null}
          onClick={() =>
            runAction('replied', () =>
              onSave(lead.rowIndex, { replied: isReplied ? 'FALSE' : 'TRUE' }),
            )
          }
        >
          {isReplied ? 'Unmark Replied' : 'Mark Replied'}
        </button>

        <button
          className="btn btn-danger btn-sm"
          disabled={busyAction !== null}
          onClick={() =>
            runAction('skip', () => onSave(lead.rowIndex, { status: 'SKIPPED' }))
          }
        >
          Skip
        </button>
      </div>
    </article>
  );
}
