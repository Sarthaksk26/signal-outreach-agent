import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { LeadCard } from './components/LeadCard';
import type {
  HealthResponse,
  Lead,
  MailerStatusResponse,
  PatchLeadPayload,
  PipelineTab,
  SniperParseResponse,
} from './types';

interface ToastState {
  kind: 'info' | 'success' | 'error';
  message: string;
}

const REVIEW_STATUSES = new Set(['READY_FOR_REVIEW', 'NEEDS_MANUAL_EDIT', 'INVALID_EMAIL', 'FAILED']);
const APPROVED_STATUSES = new Set(['APPROVED', 'SENDING']);
const SENT_STATUSES = new Set(['SENT', 'DRY_RUN_SENT', 'LINKEDIN_SENT']);
const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;
const URL_IN_TEXT = /\b(?:https?:\/\/|www\.)[^\s]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s]*/gi;
const SNIPER_POST_TEXT_REQUIRED_MESSAGE =
  "Please paste the actual job post text (not just the LinkedIn link) so the AI doesn't guess company/role details.";

function isValidEmail(value: string): boolean {
  return EMAIL_REGEX.test(value.trim());
}

function nonUrlPostTextLength(rawPost: string): number {
  return rawPost
    .replace(URL_IN_TEXT, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s|:;,.!?()<>-]+|[\s|:;,.!?()<>-]+$/g, '')
    .trim().length;
}

export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [followupsDue, setFollowupsDue] = useState<Lead[]>([]);
  const [mailerStatus, setMailerStatus] = useState<MailerStatusResponse | null>(null);
  const [activeTab, setActiveTab] = useState<PipelineTab>('review');
  const [loading, setLoading] = useState(true);
  const [headerBusy, setHeaderBusy] = useState<'scrape' | 'process' | null>(null);
  const [busyRows, setBusyRows] = useState<Record<number, string>>({});
  const busyRowsRef = useRef<Record<number, string>>({});
  const [savedRows, setSavedRows] = useState<Record<number, true>>({});
  const [toast, setToast] = useState<ToastState | null>(null);

  // Hiring-Post Sniper
  const [sniperOpen, setSniperOpen] = useState(false);
  const [rawPost, setRawPost] = useState('');
  const [linkedinPostUrl, setLinkedinPostUrl] = useState('');
  const [sniperBusy, setSniperBusy] = useState(false);
  const [sniperResult, setSniperResult] = useState<SniperParseResponse | null>(null);

  const showToast = useCallback((message: string, kind: ToastState['kind'] = 'info') => {
    setToast({ message, kind });
  }, []);

  // Per-row action lock. Keyed by the 1-based sheet rowIndex so one card's
  // in-flight request can never disable (or double-submit) a sibling card.
  // The ref is the synchronous source of truth; the state mirror drives render.
  const runRowAction = useCallback(
    async (rowIndex: number, label: string, action: () => Promise<void>) => {
      if (busyRowsRef.current[rowIndex]) {
        return;
      }
      busyRowsRef.current = { ...busyRowsRef.current, [rowIndex]: label };
      setBusyRows(busyRowsRef.current);
      try {
        await action();
      } finally {
        const next = { ...busyRowsRef.current };
        delete next[rowIndex];
        busyRowsRef.current = next;
        setBusyRows(next);
      }
    },
    [],
  );

  const refreshAll = useCallback(async () => {
    try {
      const [h, l, f, m] = await Promise.all([
        api.getHealth(),
        api.getLeads(),
        api.getFollowupsDue(),
        api.getMailerStatus(),
      ]);
      setHealth(h);
      setLeads(l.leads);
      setFollowupsDue(f.leads);
      setMailerStatus(m);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to load data.', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Poll batch worker status while active
  useEffect(() => {
    if (!mailerStatus?.running) {
      return;
    }
    const timer = window.setInterval(async () => {
      try {
        const status = await api.getMailerStatus();
        setMailerStatus(status);
        if (!status.running) {
          void refreshAll();
          showToast(
            `Batch finished: ${status.sentInBatch} sent, ${status.failedInBatch} failed.`,
            status.failedInBatch > 0 ? 'info' : 'success',
          );
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [mailerStatus?.running, refreshAll, showToast]);

  const counts = useMemo(() => {
    const statusOf = (lead: Lead) => lead.status.trim().toUpperCase();
    return {
      review: leads.filter((l) => REVIEW_STATUSES.has(statusOf(l))).length,
      approved: leads.filter((l) => APPROVED_STATUSES.has(statusOf(l))).length,
      sent: leads.filter((l) => SENT_STATUSES.has(statusOf(l))).length,
      followups: followupsDue.length,
      new: leads.filter((l) => statusOf(l) === 'NEW').length,
      all: leads.length,
    };
  }, [leads, followupsDue]);

  const approvedWithEmailCount = useMemo(() => {
    return leads.filter(
      (l) => l.status.trim().toUpperCase() === 'APPROVED' && isValidEmail(l.recruiter_email),
    ).length;
  }, [leads]);

  const visibleLeads = useMemo(() => {
    const statusOf = (lead: Lead) => lead.status.trim().toUpperCase();
    switch (activeTab) {
      case 'review':
        return leads.filter((l) => REVIEW_STATUSES.has(statusOf(l)));
      case 'approved':
        return leads.filter((l) => APPROVED_STATUSES.has(statusOf(l)));
      case 'sent':
        return leads.filter((l) => SENT_STATUSES.has(statusOf(l)));
      case 'followups':
        return followupsDue;
      case 'new':
        return leads.filter((l) => statusOf(l) === 'NEW');
      case 'all':
        return leads;
    }
  }, [activeTab, leads, followupsDue]);

  const dryRun =
    mailerStatus?.dryRun ??
    ((health?.config['dry_run'] ?? '').trim().toUpperCase() !== 'FALSE');
  const lwdDate = health?.config['lwd_date'] || '2027-01-25';
  const daysLeft = health?.daysLeftToLwd;
  const sentToday = mailerStatus?.sentToday ?? 0;
  const parsedCap = Number(health?.config['daily_email_cap'] || 20);
  const dailyCap = mailerStatus?.dailyCap ?? (Number.isFinite(parsedCap) ? parsedCap : 20);
  const capReached = dailyCap > 0 && sentToday >= dailyCap;

  const markRowSaved = useCallback((rowIndex: number) => {
    setSavedRows((prev) => (prev[rowIndex] ? prev : { ...prev, [rowIndex]: true }));
  }, []);

  async function handleScrape() {
    setHeaderBusy('scrape');
    try {
      const res = await api.scrapeJobs(3, 72);
      showToast(
        `Scraped ${res.scrapedCount} jobs: inserted ${res.insertedCount}, skipped ${res.skippedDuplicates} duplicates.`,
        'success',
      );
      await refreshAll();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Scrape failed.', 'error');
    } finally {
      setHeaderBusy(null);
    }
  }

  async function handleProcessNew() {
    setHeaderBusy('process');
    try {
      const res = await api.processNewLeads(5);
      showToast(
        `Processed ${res.processedCount} leads: ${res.readyCount} ready, ${res.lowFitCount} low-fit, ${res.needsEditCount} need edit.`,
        'success',
      );
      await refreshAll();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Processing failed.', 'error');
    } finally {
      setHeaderBusy(null);
    }
  }

  async function handleParsePost() {
    if (nonUrlPostTextLength(rawPost) < 15) {
      showToast(SNIPER_POST_TEXT_REQUIRED_MESSAGE, 'error');
      return;
    }
    setSniperBusy(true);
    try {
      const res = await api.parseHiringPost(rawPost, linkedinPostUrl);
      setSniperResult(res);
      setRawPost('');
      setLinkedinPostUrl('');
      showToast(
        res.inserted
          ? `Parsed & added ${res.lead.company} — ${res.lead.role} (${res.lead.status}).`
          : `Parsed ${res.lead.company} — duplicate already exists in sheet.`,
        res.inserted ? 'success' : 'info',
      );
      await refreshAll();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to parse post.', 'error');
    } finally {
      setSniperBusy(false);
    }
  }

  async function handleSaveLead(rowIndex: number, payload: PatchLeadPayload) {
    try {
      const res = await api.patchLead(rowIndex, payload);
      setLeads((prev) => prev.map((l) => (l.rowIndex === rowIndex ? res.lead : l)));
      if (res.mxValid === false) {
        showToast('Saved, but warning: email domain failed MX validation.', 'error');
      } else {
        showToast(`Updated row #${rowIndex}${payload.status ? ` → ${payload.status}` : ''}.`, 'success');
      }
      try {
        const [f, m] = await Promise.all([api.getFollowupsDue(), api.getMailerStatus()]);
        setFollowupsDue(f.leads);
        setMailerStatus(m);
      } catch {
        // The save succeeded; do not surface a secondary refresh failure as a save error.
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to update lead.', 'error');
      throw error;
    }
  }

  async function handleFindContact(rowIndex: number) {
    try {
      const res = await api.enrichLead(rowIndex);
      setLeads((prev) => prev.map((l) => (l.rowIndex === rowIndex ? res.lead : l)));
      const updatedFields = res.updatedFields ?? res.summary?.updatedFields ?? [];
      const foundEmail = res.foundEmail ?? res.summary?.foundEmail ?? false;
      const foundLinkedIn = res.foundLinkedIn ?? res.summary?.foundLinkedIn ?? false;
      const message =
        res.message ||
        res.summary?.message ||
        (foundEmail && foundLinkedIn
          ? 'Found recruiter email & LinkedIn profile'
          : foundEmail
            ? 'Found recruiter email'
            : foundLinkedIn
              ? 'Found LinkedIn profile'
              : 'No public email found — use Search on LinkedIn');
      showToast(
        message,
        updatedFields.length > 0 || foundEmail || foundLinkedIn ? 'success' : 'info',
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Contact lookup failed.', 'error');
      throw error;
    }
  }

  async function handleSendOne(rowIndex: number) {
    try {
      const res = await api.sendOneEmail(rowIndex);
      showToast(
        res.result.dryRun
          ? `Dry run sent to ${res.result.deliveredTo} (intended: ${res.result.originalRecipient}).`
          : `Email sent to ${res.result.deliveredTo}.`,
        'success',
      );
      await refreshAll();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Send failed.', 'error');
      throw error;
    }
  }

  async function handleSendFollowup(rowIndex: number) {
    try {
      const res = await api.sendFollowup(rowIndex);
      showToast(
        res.result.sendResult.dryRun
          ? `Follow-up dry run sent to ${res.result.sendResult.deliveredTo}.`
          : `Follow-up sent to ${res.result.sendResult.deliveredTo}.`,
        'success',
      );
      await refreshAll();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Follow-up send failed.', 'error');
      throw error;
    }
  }

  async function handleStartBatch() {
    try {
      await api.runBatch();
      const status = await api.getMailerStatus();
      setMailerStatus(status);
      showToast(
        status.running
          ? `Started batch send for ${status.queued} approved leads (${status.dryRun ? 'DRY RUN' : 'LIVE'}).`
          : 'No approved leads with emails to send.',
        'info',
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to start batch.', 'error');
    }
  }

  async function handleStopBatch() {
    try {
      await api.stopBatch();
      const status = await api.getMailerStatus();
      setMailerStatus(status);
      showToast('Stop requested — batch will halt after the current email.', 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to stop batch.', 'error');
    }
  }

  const tabs: Array<{ id: PipelineTab; label: string; count: number }> = [
    { id: 'review', label: 'Ready for Review', count: counts.review },
    { id: 'approved', label: 'Approved Queue', count: counts.approved },
    { id: 'sent', label: 'Sent', count: counts.sent },
    { id: 'followups', label: 'Follow-ups Due', count: counts.followups },
    { id: 'new', label: 'New (Unscored)', count: counts.new },
    { id: 'all', label: 'All', count: counts.all },
  ];

  return (
    <div className="app-shell">
      <header className="top-header">
        <div className="brand-group">
          <h1 className="brand-title">Signal Outreach Agent</h1>
          <div className="pill-row">
            <span className="pill mono">
              {daysLeft !== null ? `${daysLeft} days to ${lwdDate}` : `LWD: ${lwdDate}`}
            </span>
            <span className={dryRun ? 'pill pill-amber' : 'pill pill-green'}>
              {dryRun ? 'DRY RUN: ON' : 'DRY RUN: OFF (LIVE)'}
            </span>
            <span className="pill mono">
              Sent today: {sentToday} / {dailyCap}
            </span>
          </div>
        </div>

        <div className="header-actions">
          <button
            className="btn"
            disabled={headerBusy !== null}
            onClick={handleScrape}
          >
            {headerBusy === 'scrape' ? 'Scraping...' : 'Scrape Fresh Jobs'}
          </button>
          <button
            className="btn btn-primary"
            disabled={headerBusy !== null || counts.new === 0}
            title={counts.new === 0 ? 'No NEW leads to process.' : undefined}
            onClick={handleProcessNew}
          >
            {headerBusy === 'process' ? 'Processing...' : 'Process 5 New Leads'}
          </button>
        </div>
      </header>

      {toast && (
        <div className={`toast-bar ${toast.kind === 'error' ? 'error' : toast.kind === 'success' ? 'success' : ''}`}>
          <span>{toast.message}</span>
          <button className="btn btn-sm" onClick={() => setToast(null)}>
            Dismiss
          </button>
        </div>
      )}

      <section className="sniper-card">
        <button
          className="sniper-toggle"
          type="button"
          onClick={() => setSniperOpen((open) => !open)}
        >
          <span>
            Hiring-Post Sniper
            <span className="sniper-toggle-sub">
              Paste a LinkedIn hiring post to extract recruiter info & draft outreach
            </span>
          </span>
          <span style={{ color: 'var(--text-muted)', fontSize: '0.82rem' }}>
            {sniperOpen ? 'Hide ▲' : 'Open ▼'}
          </span>
        </button>

        {sniperOpen && (
          <div className="sniper-body">
            <textarea
              className="textarea"
              rows={4}
              placeholder="Paste the full LinkedIn recruiter post here..."
              value={rawPost}
              onChange={(e) => setRawPost(e.target.value)}
            />
            <div className="sniper-row">
              <input
                className="input"
                style={{ flex: 1, minWidth: 220 }}
                placeholder="Optional LinkedIn post or recruiter profile URL"
                value={linkedinPostUrl}
                onChange={(e) => setLinkedinPostUrl(e.target.value)}
              />
              <button
                className="btn btn-primary"
                disabled={sniperBusy}
                onClick={handleParsePost}
              >
                {sniperBusy ? 'Parsing & Drafting...' : 'Parse & Draft'}
              </button>
            </div>

            {sniperResult && (
              <div className="sniper-result">
                <strong>
                  {sniperResult.lead.company} — {sniperResult.lead.role}
                </strong>
                <span className="pill mono">{sniperResult.lead.fit_score}/5</span>
                <span className={sniperResult.evalResult.passed ? 'pill pill-green' : 'pill pill-red'}>
                  {sniperResult.evalResult.passed ? 'EVAL: PASS' : 'EVAL: FAIL'}
                </span>
                <span className="pill">{sniperResult.lead.status}</span>
                <span className="pill">
                  {sniperResult.providerUsed}:{sniperResult.modelUsed}
                </span>
              </div>
            )}
          </div>
        )}
      </section>

      <nav className="tabs-bar" aria-label="Pipeline views">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            className={`tab-btn ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
            <span className="tab-count">{tab.count}</span>
          </button>
        ))}
      </nav>

      {activeTab === 'approved' && (
        <div className="batch-bar">
          <div className="batch-meta">
            <span>
              <strong>{approvedWithEmailCount}</strong> approved{' '}
              {approvedWithEmailCount === 1 ? 'lead' : 'leads'} ready with recruiter email
              {mailerStatus?.running && ' · Sending in background...'}
            </span>
            <span className="batch-sub">
              {mailerStatus?.running
                ? `Queued: ${mailerStatus.queued} · Sent: ${mailerStatus.sentInBatch} · Failed: ${mailerStatus.failedInBatch}${
                    mailerStatus.currentLeadId ? ` · Current: ${mailerStatus.currentLeadId}` : ''
                  }${mailerStatus.nextSendAt ? ` · Next at ${new Date(mailerStatus.nextSendAt).toLocaleTimeString()}` : ''}`
                : dryRun
                  ? 'Dry run is ON — sends go to TEST_RECIPIENT_EMAIL with a 2s delay.'
                  : 'LIVE mode — spaced randomized delay between sends.'}
            </span>
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              className="btn btn-primary"
              disabled={mailerStatus?.running || approvedWithEmailCount === 0 || capReached}
              title={
                capReached
                  ? 'Daily email cap reached.'
                  : approvedWithEmailCount === 0
                    ? 'No APPROVED leads with a valid recruiter email.'
                    : undefined
              }
              onClick={handleStartBatch}
            >
              Start Spaced Batch Send
            </button>
            <button
              className="btn btn-danger"
              disabled={!mailerStatus?.running}
              onClick={handleStopBatch}
            >
              Stop
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="empty-state">Loading CRM data from Google Sheets...</div>
      ) : visibleLeads.length === 0 ? (
        <div className="empty-state">
          No leads in this view yet. Try scraping fresh jobs or switching tabs.
        </div>
      ) : (
        <div className="leads-list">
          {visibleLeads.map((lead) => (
            <LeadCard
              key={lead.lead_id || `row-${lead.rowIndex}`}
              lead={lead}
              isFollowupTab={activeTab === 'followups'}
              dryRun={dryRun}
              sentToday={sentToday}
              dailyCap={dailyCap}
              busyAction={busyRows[lead.rowIndex] ?? null}
              onRunAction={runRowAction}
              hasSavedEdits={savedRows[lead.rowIndex] === true}
              onMarkSaved={markRowSaved}
              onSave={handleSaveLead}
              onFindContact={handleFindContact}
              onSendOne={handleSendOne}
              onSendFollowup={handleSendFollowup}
              onCopyToast={(msg) => showToast(msg, 'info')}
            />
          ))}
        </div>
      )}
    </div>
  );
}
