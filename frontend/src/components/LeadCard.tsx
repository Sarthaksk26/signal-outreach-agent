import { useEffect, useState } from 'react';
import type { Lead, PatchLeadPayload } from '../types';

interface LeadCardProps {
  lead: Lead;
  isFollowupTab?: boolean;
  dryRun: boolean;
  sentToday: number;
  dailyCap: number;
  busyAction: string | null;
  onRunAction: (
    rowIndex: number,
    label: string,
    action: () => Promise<void>,
  ) => Promise<void>;
  hasSavedEdits: boolean;
  onMarkSaved: (rowIndex: number) => void;
  onSave: (rowIndex: number, payload: PatchLeadPayload) => Promise<void>;
  onFindContact: (rowIndex: number) => Promise<void>;
  onSendOne: (rowIndex: number) => Promise<void>;
  onSendFollowup: (rowIndex: number) => Promise<void>;
  onCopyToast: (message: string) => void;
}

const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;
const APPROVE_VISIBLE = new Set(['READY_FOR_REVIEW', 'NEEDS_MANUAL_EDIT', 'FAILED', 'DRY_RUN_SENT']);
const SEND_VISIBLE = new Set([
  'READY_FOR_REVIEW',
  'APPROVED',
  'NEEDS_MANUAL_EDIT',
  'FAILED',
  'DRY_RUN_SENT',
  'LINKEDIN_SENT',
]);
const MOVE_TO_REVIEW_VISIBLE = new Set(['APPROVED', 'SKIPPED', 'FAILED']);
const REPLIED_VISIBLE = new Set(['SENT', 'LINKEDIN_SENT', 'INTERVIEW']);
const SKIP_HIDDEN = new Set(['SENT', 'SENDING', 'SKIPPED', 'INTERVIEW']);
const FIND_CONTACT_HIDDEN = new Set(['SENT', 'SENDING', 'SKIPPED', 'NEW']);

function isValidEmail(value: string): boolean {
  return EMAIL_REGEX.test(value.trim());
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
  if (upper === 'APPROVED' || upper === 'READY_FOR_REVIEW' || upper === 'INTERVIEW') {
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

function buildLinkedInPeopleSearchUrl(company: string): string {
  const query = `"${company.trim()}" Recruiter OR "Talent Acquisition" OR QA Manager`;
  return `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(query)}`;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

export function LeadCard({
  lead,
  isFollowupTab = false,
  dryRun,
  sentToday,
  dailyCap,
  busyAction,
  onRunAction,
  hasSavedEdits,
  onMarkSaved,
  onSave,
  onFindContact,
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
  const [justSaved, setJustSaved] = useState(false);

  useEffect(() => {
    setRecruiterName(lead.recruiter_name);
    setRecruiterEmail(lead.recruiter_email);
    setLinkedinUrl(lead.linkedin_url);
    setEmailSubject(lead.email_subject);
    setEmailBody(lead.email_body);
    setLinkedinNote(lead.linkedin_note);
  }, [
    lead.rowIndex,
    lead.recruiter_name,
    lead.recruiter_email,
    lead.linkedin_url,
    lead.email_subject,
    lead.email_body,
    lead.linkedin_note,
  ]);

  useEffect(() => {
    if (!justSaved) {
      return;
    }
    const timer = window.setTimeout(() => setJustSaved(false), 1800);
    return () => window.clearTimeout(timer);
  }, [justSaved]);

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

  const statusUpper = lead.status.trim().toUpperCase();
  const isReplied = lead.replied.trim().toUpperCase() === 'TRUE';
  const noteLength = linkedinNote.length;
  const bodyWords = countWords(emailBody);
  const hasEmailValue = recruiterEmail.trim().length > 0;
  const hasValidEmail = isValidEmail(recruiterEmail);
  const hasContent = emailSubject.trim().length > 0 && emailBody.trim().length > 0;
  const evalPassed = lead.eval_status.trim().toUpperCase() === 'PASS';
  const canBypassEval = isDirty || hasSavedEdits;
  const capReached = dailyCap > 0 && sentToday >= dailyCap;

  const approveVisible = APPROVE_VISIBLE.has(statusUpper);
  const approveDisabledReason = !hasValidEmail
    ? hasEmailValue
      ? 'Enter a valid recruiter email before approving.'
      : 'Add a recruiter email before approving.'
    : null;

  const sendVisible = SEND_VISIBLE.has(statusUpper);
  const sendDisabledReason = !hasValidEmail
    ? hasEmailValue
      ? 'Enter a valid recruiter email before sending.'
      : 'Add a recruiter email before sending.'
    : !hasContent
      ? 'Add an email subject and body before sending.'
      : !(evalPassed || canBypassEval)
        ? 'Fix the quality-gate issues (edit and save the draft) before sending.'
        : capReached
          ? 'Daily email cap reached.'
          : null;

  const moveToReviewVisible = MOVE_TO_REVIEW_VISIBLE.has(statusUpper);
  const resetSendingVisible = statusUpper === 'SENDING';
  const copyNoteVisible = linkedinNote.trim().length > 0 && statusUpper !== 'NEW';
  const markLinkedInVisible =
    statusUpper !== 'NEW' && statusUpper !== 'SENT' && statusUpper !== 'LINKEDIN_SENT';
  const repliedVisible = REPLIED_VISIBLE.has(statusUpper);
  const interviewVisible =
    repliedVisible && isReplied && statusUpper !== 'INTERVIEW';
  const skipVisible = !SKIP_HIDDEN.has(statusUpper);
  const findContactVisible =
    !FIND_CONTACT_HIDDEN.has(statusUpper) &&
    (lead.recruiter_email.trim() === '' || lead.linkedin_url.trim() === '');
  const linkedInFallbackVisible = lead.linkedin_url.trim() === '';
  const followupCount = Number(lead.followup_count || 0) || 0;
  const followupVisible =
    isFollowupTab && statusUpper === 'SENT' && !isReplied && followupCount < 2;

  const helperHint =
    (approveVisible && approveDisabledReason) ||
    (sendVisible && sendDisabledReason) ||
    null;

  async function runAction(label: string, fn: () => Promise<void>) {
    try {
      await onRunAction(lead.rowIndex, label, fn);
    } catch {
      // The parent already surfaces a toast for failed actions.
    }
  }

  async function handleSave() {
    await runAction('save', async () => {
      await onSave(lead.rowIndex, draftFields);
      onMarkSaved(lead.rowIndex);
      setJustSaved(true);
    });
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
          {linkedInFallbackVisible && (
            <a
              className="lead-link"
              href={buildLinkedInPeopleSearchUrl(lead.company)}
              target="_blank"
              rel="noopener noreferrer"
              style={{ marginTop: 4, display: 'inline-block' }}
            >
              Find on LinkedIn ↗
            </a>
          )}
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
          <span className={`counter ${bodyWords > 130 ? 'over' : ''}`}>
            {bodyWords} / 130 words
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

      {(lead.notes || lead.sent_at) && (
        <div className="lead-notes">
          {lead.notes && (
            <>
              <strong>Notes:</strong> {lead.notes}
            </>
          )}
          {lead.sent_at && (
            <span style={lead.notes ? { marginLeft: 10 } : undefined}>
              {lead.notes ? '· ' : ''}
              <strong>Sent:</strong> {lead.sent_at.slice(0, 10)} (Follow-ups:{' '}
              {lead.followup_count || '0'})
            </span>
          )}
        </div>
      )}

      <div className="lead-actions">
        {findContactVisible && (
          <button
            className="btn btn-subtle btn-sm"
            type="button"
            disabled={busyAction !== null}
            onClick={() => runAction('find-contact', () => onFindContact(lead.rowIndex))}
          >
            {busyAction === 'find-contact' ? 'Finding...' : 'Find Contact'}
          </button>
        )}

        <button
          className="btn btn-sm"
          disabled={busyAction !== null || !isDirty}
          onClick={handleSave}
        >
          {justSaved ? 'Saved' : busyAction === 'save' ? 'Saving...' : 'Save Edits'}
        </button>

        {approveVisible && (
          <button
            className="btn btn-primary btn-sm"
            disabled={busyAction !== null || !hasValidEmail}
            title={approveDisabledReason ?? undefined}
            onClick={() =>
              runAction('approve', () =>
                onSave(lead.rowIndex, { ...draftFields, status: 'APPROVED' }),
              )
            }
          >
            {busyAction === 'approve' ? 'Approving...' : 'Approve for Batch'}
          </button>
        )}

        {moveToReviewVisible && (
          <button
            className="btn btn-sm"
            disabled={busyAction !== null}
            onClick={() =>
              runAction('review', () =>
                onSave(lead.rowIndex, { status: 'READY_FOR_REVIEW' }),
              )
            }
          >
            {busyAction === 'review' ? 'Moving...' : 'Move to Review'}
          </button>
        )}

        {resetSendingVisible && (
          <button
            className="btn btn-sm"
            disabled={busyAction !== null}
            onClick={() =>
              runAction('reset-sending', () =>
                onSave(lead.rowIndex, { status: 'READY_FOR_REVIEW' }),
              )
            }
          >
            {busyAction === 'reset-sending' ? 'Resetting...' : 'Reset Stuck Sending'}
          </button>
        )}

        {sendVisible && (
          <button
            className="btn btn-sm"
            disabled={busyAction !== null || sendDisabledReason !== null}
            title={sendDisabledReason ?? undefined}
            onClick={() =>
              runAction('send', async () => {
                if (isDirty) {
                  await onSave(lead.rowIndex, draftFields);
                  onMarkSaved(lead.rowIndex);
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
        )}

        {followupVisible && (
          <button
            className="btn btn-primary btn-sm"
            disabled={busyAction !== null || !hasValidEmail || capReached}
            title={
              capReached
                ? 'Daily email cap reached.'
                : !hasValidEmail
                  ? 'Add a valid recruiter email first.'
                  : undefined
            }
            onClick={() => runAction('followup', () => onSendFollowup(lead.rowIndex))}
          >
            {busyAction === 'followup' ? 'Drafting & Sending...' : 'Send Follow-up'}
          </button>
        )}

        {copyNoteVisible && (
          <button
            className="btn btn-subtle btn-sm"
            type="button"
            onClick={handleCopyAndOpenLinkedIn}
          >
            Copy Note & Open LinkedIn
          </button>
        )}

        {markLinkedInVisible && (
          <button
            className="btn btn-subtle btn-sm"
            disabled={busyAction !== null}
            onClick={() =>
              runAction('linkedin-sent', () =>
                onSave(lead.rowIndex, { ...draftFields, status: 'LINKEDIN_SENT' }),
              )
            }
          >
            {busyAction === 'linkedin-sent' ? 'Marking...' : 'Mark LinkedIn Sent'}
          </button>
        )}

        <div className="spacer" />

        {repliedVisible && (
          <button
            className="btn btn-subtle btn-sm"
            disabled={busyAction !== null}
            onClick={() =>
              runAction('replied', () =>
                onSave(lead.rowIndex, { replied: isReplied ? 'FALSE' : 'TRUE' }),
              )
            }
          >
            {busyAction === 'replied'
              ? 'Updating...'
              : isReplied
                ? 'Unmark Replied'
                : 'Mark Replied'}
          </button>
        )}

        {interviewVisible && (
          <button
            className="btn btn-subtle btn-sm"
            disabled={busyAction !== null}
            onClick={() =>
              runAction('interview', () =>
                onSave(lead.rowIndex, { status: 'INTERVIEW' }),
              )
            }
          >
            {busyAction === 'interview' ? 'Updating...' : 'Mark Interview'}
          </button>
        )}

        {skipVisible && (
          <button
            className="btn btn-danger btn-sm"
            disabled={busyAction !== null}
            onClick={() =>
              runAction('skip', () => onSave(lead.rowIndex, { status: 'SKIPPED' }))
            }
          >
            {busyAction === 'skip' ? 'Skipping...' : 'Skip'}
          </button>
        )}
      </div>

      {helperHint && <div className="action-hint">{helperHint}</div>}
    </article>
  );
}
