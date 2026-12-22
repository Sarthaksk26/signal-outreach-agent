import { expect, test, type Page, type Route } from '@playwright/test';

const LWD_DATE = '2027-01-25';
const DAYS_LEFT = 36;
const DAILY_CAP = 20;
const SNIPER_GUARD_MESSAGE =
  "Please paste the actual job post text (not just the LinkedIn link) so the AI doesn't guess company/role details.";

function makeLead(overrides: Record<string, unknown> = {}) {
  return {
    rowIndex: 2,
    lead_id: 'LEAD-TEST0001',
    source: 'linkedin',
    market_track: 'India-Remote',
    company: 'Acme QA Labs',
    role: 'SDET - Playwright',
    location: 'Remote (India)',
    job_url: 'https://jobs.example/role/123',
    recruiter_name: 'Priya Sharma',
    recruiter_email: 'priya@acme.example',
    linkedin_url: 'https://linkedin.example/in/priya-sharma',
    fit_score: '5',
    resume_track: 'SDET_PLAYWRIGHT',
    email_subject: 'SDET - Playwright — Serving Notice (LWD Jan 25) | Sarthak Kumbhar',
    email_body:
      'Hi Priya,\n\nI saw your SDET opening at Acme QA Labs focused on Playwright and TypeScript, especially the mix of UI and API coverage across weekly releases.\n\nIn my 2+ years of release QA at Instagram, I validated weekly builds across Android, iOS, web, and VR hardware, spotted manual regression bottlenecks, and built a Playwright + TypeScript UI/API framework with POM and GitHub Actions CI.\n\nI am serving notice with a last working day of Jan 25, 2027, so I can join within 30 days—would a short call this week work?\n\nBest,\nSarthak Kumbhar',
    linkedin_note:
      'Hi Priya, I saw your SDET opening at Acme QA Labs and its Playwright + TypeScript focus. In 2+ years of release QA at Instagram, I built a Playwright UI/API framework with CI. Serving notice (LWD Jan 25, 2027) — open to connect?',
    eval_status: 'PASS',
    status: 'READY_FOR_REVIEW',
    sent_at: '',
    followup_count: '0',
    replied: '',
    notes: '',
    ...overrides,
  };
}

type LeadFixture = ReturnType<typeof makeLead>;

interface MockOptions {
  leads?: LeadFixture[];
  followups?: LeadFixture[];
  mailerStatus?: Record<string, unknown>;
  scrapeDelayMs?: number;
  processDelayMs?: number;
  patchDelayMs?: number;
  enrichDelayMs?: number;
  enrichResult?: Record<string, unknown>;
}

async function installApiMocks(page: Page, options: MockOptions = {}) {
  const initialLead = makeLead();
  const state = {
    leads: options.leads ?? [initialLead],
  };
  const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
  const followupSends: string[] = [];
  const enrichCalls: string[] = [];
  const calls: string[] = [];

  await page.route('**/api/**', async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    calls.push(`${method} ${path}`);

    if (method === 'GET' && path === '/api/health') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          config: {
            dry_run: 'TRUE',
            lwd_date: LWD_DATE,
            daily_email_cap: String(DAILY_CAP),
          },
          daysLeftToLwd: DAYS_LEFT,
        }),
      });
      return;
    }

    if (method === 'GET' && path === '/api/leads') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: state.leads.length, leads: state.leads }),
      });
      return;
    }

    if (method === 'GET' && path === '/api/followups/due') {
      const followups = options.followups ?? [];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: followups.length, leads: followups }),
      });
      return;
    }

    if (method === 'GET' && path === '/api/mailer/status') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          running: false,
          queued: 0,
          sentInBatch: 0,
          failedInBatch: 0,
          currentLeadId: null,
          dryRun: true,
          nextSendAt: null,
          lastError: null,
          sentToday: 0,
          dailyCap: DAILY_CAP,
          ...(options.mailerStatus ?? {}),
        }),
      });
      return;
    }

    if (method === 'POST' && path === '/api/scrape') {
      if (options.scrapeDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.scrapeDelayMs));
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          scrapedCount: 2,
          insertedCount: 1,
          skippedDuplicates: 1,
          warnings: [],
        }),
      });
      return;
    }

    if (method === 'POST' && path === '/api/leads/process') {
      if (options.processDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.processDelayMs));
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          processedCount: 1,
          readyCount: 1,
          lowFitCount: 0,
          needsEditCount: 0,
        }),
      });
      return;
    }

    if (method === 'POST' && path === '/api/metrics/sync') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          metrics: {
            date: '2026-12-20',
            scraped: 0,
            emails_sent: 0,
            linkedin_sent: 0,
            followups_sent: 0,
            replies: 0,
            interviews: 0,
          },
        }),
      });
      return;
    }

    if (method === 'POST' && /^\/api\/leads\/\d+\/enrich$/.test(path)) {
      const rowIndex = Number(path.split('/')[3]);
      enrichCalls.push(path);
      if (options.enrichDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.enrichDelayMs));
      }
      const existing = state.leads.find((lead) => lead.rowIndex === rowIndex);
      if (!existing) {
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: 'Lead not found.' }),
        });
        return;
      }
      const found = {
        recruiter_name: 'Priya Sharma',
        recruiter_email: 'priya.sharma@acme.example',
        linkedin_url: 'https://www.linkedin.com/in/priya-sharma',
        notes: 'Suggested Contacts:\n- Rahul Verma — https://www.linkedin.com/in/rahul-verma',
        ...(options.enrichResult ?? {}),
      };
      const updates: Record<string, unknown> = {};
      const updatedFields: string[] = [];
      for (const key of ['recruiter_name', 'recruiter_email', 'linkedin_url'] as const) {
        const current = String((existing as Record<string, unknown>)[key] ?? '').trim();
        const next = String(found[key] ?? '').trim();
        if (!current && next) {
          updates[key] = next;
          updatedFields.push(key);
        }
      }
      const existingNotes = String((existing as Record<string, unknown>).notes ?? '');
      const foundNotes = String(found.notes ?? '').trim();
      if (foundNotes && !existingNotes.includes(foundNotes)) {
        updates.notes = existingNotes ? `${existingNotes}\n${foundNotes}` : foundNotes;
        updatedFields.push('notes');
      }
      const updated = { ...existing, ...updates };
      state.leads = state.leads.map((lead) => (lead.rowIndex === rowIndex ? updated : lead));
      const foundEmail = updatedFields.includes('recruiter_email');
      const foundLinkedIn = updatedFields.includes('linkedin_url');
      const message =
        foundEmail && foundLinkedIn
          ? 'Found recruiter email & LinkedIn profile'
          : foundEmail
            ? 'Found recruiter email'
            : foundLinkedIn
              ? 'Found LinkedIn profile'
              : 'No public email found — use Search on LinkedIn';
      const summary = { updatedFields, foundEmail, foundLinkedIn, message };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, lead: updated, ...summary, summary }),
      });
      return;
    }

    if (method === 'PATCH' && /^\/api\/leads\/\d+$/.test(path)) {
      const rowIndex = Number(path.split('/').pop());
      const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
      patches.push({ url: path, body });
      if (options.patchDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.patchDelayMs));
      }
      const existing = state.leads.find((lead) => lead.rowIndex === rowIndex);
      if (!existing) {
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: 'Lead not found.' }),
        });
        return;
      }
      const updated = { ...existing, ...body };
      state.leads = state.leads.map((lead) => (lead.rowIndex === rowIndex ? updated : lead));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, lead: updated, mxValid: true }),
      });
      return;
    }

    if (method === 'POST' && /^\/api\/mailer\/send-one\/\d+$/.test(path)) {
      const rowIndex = Number(path.split('/').pop());
      const lead = state.leads.find((item) => item.rowIndex === rowIndex);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          result: {
            lead_id: lead?.lead_id ?? 'LEAD',
            rowIndex,
            status: 'DRY_RUN_SENT',
            dryRun: true,
            deliveredTo: 'test@me.example',
            originalRecipient: lead?.recruiter_email ?? '',
            subject: lead?.email_subject ?? '',
          },
        }),
      });
      return;
    }

    if (method === 'POST' && /^\/api\/followups\/send\/\d+$/.test(path)) {
      const rowIndex = Number(path.split('/').pop());
      followupSends.push(path);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          result: {
            subject: 'Re: SDET - Playwright',
            body: 'Following up on my note.',
            sendResult: {
              lead_id: 'LEAD-FOLLOWUP',
              rowIndex,
              status: 'SENT',
              dryRun: true,
              deliveredTo: 'test@me.example',
              originalRecipient: 'priya@acme.example',
              subject: 'Re: SDET - Playwright',
            },
          },
        }),
      });
      return;
    }

    if (method === 'POST' && path === '/api/mailer/run-batch') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, state: { running: false, queued: 0 } }),
      });
      return;
    }

    if (method === 'POST' && path === '/api/mailer/stop-batch') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, state: { running: false } }),
      });
      return;
    }

    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: `Unexpected mocked request: ${method} ${path}` }),
    });
  });

  return { state, patches, followupSends, enrichCalls, calls };
}

function cardFor(page: Page, leadId: string) {
  return page.locator('article.lead-card').filter({ hasText: leadId });
}

async function openTab(page: Page, label: string) {
  await page.getByRole('button', { name: new RegExp(`^${label}`) }).click();
}

test('dashboard shows LWD countdown, dry-run badge, live note counter, and approves via PATCH', async ({
  page,
}) => {
  const { patches } = await installApiMocks(page);

  await page.goto('/');

  await expect(page.getByRole('heading', { name: 'Signal Outreach Agent' })).toBeVisible();
  await expect(page.getByText(`${DAYS_LEFT} days to ${LWD_DATE}`)).toBeVisible();
  await expect(page.getByText('DRY RUN: ON')).toBeVisible();
  await expect(page.getByText(`Sent today: 0 / ${DAILY_CAP}`)).toBeVisible();

  const noteLabel = page.locator('label.field', { hasText: 'LinkedIn Note' });
  const noteTextarea = noteLabel.locator('textarea');
  const initialNote = await noteTextarea.inputValue();
  await expect(noteLabel).toContainText(`${initialNote.length} / 280 chars`);

  const bodyLabel = page.locator('label.field', { hasText: 'Email Body' });
  const bodyTextarea = bodyLabel.locator('textarea');
  const initialBody = await bodyTextarea.inputValue();
  const initialBodyWords = initialBody.trim().split(/\s+/).filter(Boolean).length;
  await expect(bodyLabel).toContainText(`${initialBodyWords} / 130 words`);
  expect(initialBodyWords).toBeLessThanOrEqual(130);
  expect(initialBodyWords).toBeGreaterThanOrEqual(75);

  const updatedNote = 'Short QA note under 280 chars.';
  await noteTextarea.fill(updatedNote);
  await expect(noteLabel).toContainText(`${updatedNote.length} / 280 chars`);

  const patchRequestPromise = page.waitForRequest(
    (request) =>
      request.method() === 'PATCH' &&
      new URL(request.url()).pathname === `/api/leads/${makeLead().rowIndex}`,
  );

  await page.getByRole('button', { name: 'Approve for Batch', exact: true }).click();
  const patchRequest = await patchRequestPromise;
  const sentPayload = patchRequest.postDataJSON() as Record<string, unknown>;

  expect(sentPayload.status).toBe('APPROVED');
  expect(sentPayload.linkedin_note).toBe(updatedNote);
  expect(patches).toHaveLength(1);
  expect(patches[0].url).toBe('/api/leads/2');
  expect(patches[0].body.status).toBe('APPROVED');

  await expect(page.getByText('Updated row #2 → APPROVED.')).toBeVisible();
});

test('Save Edits is disabled when pristine and shows Saved confirmation after saving', async ({
  page,
}) => {
  const { patches } = await installApiMocks(page);
  await page.goto('/');

  const card = cardFor(page, 'LEAD-TEST0001');
  const saveButton = card.getByRole('button', { name: 'Save Edits', exact: true });
  await expect(saveButton).toBeDisabled();

  const noteTextarea = card.locator('label.field', { hasText: 'LinkedIn Note' }).locator('textarea');
  await noteTextarea.fill('Edited LinkedIn note for save confirmation.');
  await expect(saveButton).toBeEnabled();

  await saveButton.click();
  await expect(card.getByRole('button', { name: 'Saved', exact: true })).toBeVisible();
  expect(patches).toHaveLength(1);
  expect(patches[0].body.linkedin_note).toBe('Edited LinkedIn note for save confirmation.');
});

test('review tab enforces Approve and Send Email Now visibility, disabled hints, and NEW restrictions', async ({
  page,
}) => {
  const leads = [
    makeLead({ rowIndex: 2, lead_id: 'LEAD-READY', status: 'READY_FOR_REVIEW' }),
    makeLead({
      rowIndex: 3,
      lead_id: 'LEAD-NOEMAIL',
      status: 'READY_FOR_REVIEW',
      recruiter_email: '',
    }),
    makeLead({
      rowIndex: 4,
      lead_id: 'LEAD-FAILEVAL',
      status: 'NEEDS_MANUAL_EDIT',
      eval_status: 'FAIL: missing proof point',
    }),
    makeLead({
      rowIndex: 5,
      lead_id: 'LEAD-FAILED',
      status: 'FAILED',
      eval_status: 'FAIL: smtp',
    }),
    makeLead({ rowIndex: 6, lead_id: 'LEAD-DRYRUN', status: 'DRY_RUN_SENT' }),
    makeLead({ rowIndex: 7, lead_id: 'LEAD-NEW', status: 'NEW', eval_status: '' }),
  ];
  await installApiMocks(page, { leads });
  await page.goto('/');

  const readyCard = cardFor(page, 'LEAD-READY');
  await expect(readyCard.getByRole('button', { name: 'Approve for Batch', exact: true })).toBeEnabled();
  await expect(readyCard.getByRole('button', { name: /^Send Email Now/ })).toBeEnabled();
  await expect(readyCard.getByRole('button', { name: 'Save Edits', exact: true })).toBeDisabled();
  await expect(readyCard.getByRole('button', { name: 'Move to Review', exact: true })).toHaveCount(0);
  await expect(readyCard.getByRole('button', { name: 'Reset Stuck Sending', exact: true })).toHaveCount(0);
  await expect(readyCard.getByRole('button', { name: 'Mark Replied', exact: true })).toHaveCount(0);
  await expect(readyCard.getByRole('button', { name: 'Skip', exact: true })).toBeVisible();
  await expect(readyCard.getByRole('button', { name: 'Mark LinkedIn Sent', exact: true })).toBeVisible();
  await expect(readyCard.getByRole('button', { name: 'Copy Note & Open LinkedIn', exact: true })).toBeVisible();

  const noEmailCard = cardFor(page, 'LEAD-NOEMAIL');
  await expect(noEmailCard.getByRole('button', { name: 'Approve for Batch', exact: true })).toBeDisabled();
  await expect(noEmailCard.getByRole('button', { name: /^Send Email Now/ })).toBeDisabled();
  await expect(noEmailCard.locator('.action-hint')).toContainText('Add a recruiter email before approving.');

  const failEvalCard = cardFor(page, 'LEAD-FAILEVAL');
  await expect(failEvalCard.getByRole('button', { name: 'Approve for Batch', exact: true })).toBeEnabled();
  await expect(failEvalCard.getByRole('button', { name: /^Send Email Now/ })).toBeDisabled();
  await expect(failEvalCard.locator('.action-hint')).toContainText('quality-gate');

  const failedCard = cardFor(page, 'LEAD-FAILED');
  await expect(failedCard.getByRole('button', { name: 'Approve for Batch', exact: true })).toBeEnabled();
  await expect(failedCard.getByRole('button', { name: 'Move to Review', exact: true })).toBeVisible();
  await expect(failedCard.getByRole('button', { name: /^Send Email Now/ })).toBeDisabled();

  await openTab(page, 'Sent');
  const dryRunCard = cardFor(page, 'LEAD-DRYRUN');
  await expect(dryRunCard.getByRole('button', { name: 'Approve for Batch', exact: true })).toBeVisible();
  await expect(dryRunCard.getByRole('button', { name: /^Send Email Now/ })).toBeEnabled();
  await expect(dryRunCard.getByRole('button', { name: 'Move to Review', exact: true })).toHaveCount(0);
  await expect(dryRunCard.getByRole('button', { name: 'Skip', exact: true })).toBeVisible();

  await openTab(page, 'All');
  const newCard = cardFor(page, 'LEAD-NEW');
  await expect(newCard.getByRole('button', { name: 'Approve for Batch', exact: true })).toHaveCount(0);
  await expect(newCard.getByRole('button', { name: /^Send Email Now/ })).toHaveCount(0);
  await expect(newCard.getByRole('button', { name: 'Copy Note & Open LinkedIn', exact: true })).toHaveCount(0);
  await expect(newCard.getByRole('button', { name: 'Mark LinkedIn Sent', exact: true })).toHaveCount(0);
  await expect(newCard.getByRole('button', { name: 'Skip', exact: true })).toBeVisible();
});

test('approved, sending, sent, linkedin, interview, and follow-up states expose the correct actions', async ({
  page,
}) => {
  const leads = [
    makeLead({
      rowIndex: 10,
      lead_id: 'LEAD-APPROVED-EMPTY',
      status: 'APPROVED',
      recruiter_email: '',
    }),
    makeLead({ rowIndex: 11, lead_id: 'LEAD-APPROVED-OK', status: 'APPROVED' }),
    makeLead({ rowIndex: 12, lead_id: 'LEAD-SENDING', status: 'SENDING' }),
    makeLead({
      rowIndex: 13,
      lead_id: 'LEAD-SENT',
      status: 'SENT',
      sent_at: '2026-12-10T05:00:00.000Z',
      followup_count: '0',
      replied: 'FALSE',
    }),
    makeLead({
      rowIndex: 14,
      lead_id: 'LEAD-LINKEDIN-REPLIED',
      status: 'LINKEDIN_SENT',
      replied: 'TRUE',
    }),
    makeLead({ rowIndex: 15, lead_id: 'LEAD-SKIPPED', status: 'SKIPPED' }),
    makeLead({
      rowIndex: 16,
      lead_id: 'LEAD-INTERVIEW',
      status: 'INTERVIEW',
      replied: 'TRUE',
    }),
  ];
  const followupLead = leads[3]!;
  const { patches, followupSends } = await installApiMocks(page, {
    leads,
    followups: [followupLead],
  });
  await page.goto('/');

  await openTab(page, 'Approved Queue');
  await expect(page.getByText('1 approved lead ready with recruiter email')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start Spaced Batch Send', exact: true })).toBeEnabled();

  const approvedEmpty = cardFor(page, 'LEAD-APPROVED-EMPTY');
  await expect(approvedEmpty.getByRole('button', { name: 'Approve for Batch', exact: true })).toHaveCount(0);
  await expect(approvedEmpty.getByRole('button', { name: /^Send Email Now/ })).toBeDisabled();
  await expect(approvedEmpty.getByRole('button', { name: 'Move to Review', exact: true })).toBeVisible();
  await expect(approvedEmpty.getByRole('button', { name: 'Mark LinkedIn Sent', exact: true })).toBeVisible();
  await expect(approvedEmpty.getByRole('button', { name: 'Skip', exact: true })).toBeVisible();

  const approvedOk = cardFor(page, 'LEAD-APPROVED-OK');
  await expect(approvedOk.getByRole('button', { name: /^Send Email Now/ })).toBeEnabled();
  await expect(approvedOk.getByRole('button', { name: 'Move to Review', exact: true })).toBeVisible();

  const sending = cardFor(page, 'LEAD-SENDING');
  await expect(sending.getByRole('button', { name: 'Approve for Batch', exact: true })).toHaveCount(0);
  await expect(sending.getByRole('button', { name: /^Send Email Now/ })).toHaveCount(0);
  await expect(sending.getByRole('button', { name: 'Reset Stuck Sending', exact: true })).toBeVisible();
  await expect(sending.getByRole('button', { name: 'Move to Review', exact: true })).toHaveCount(0);
  await expect(sending.getByRole('button', { name: 'Skip', exact: true })).toHaveCount(0);

  await openTab(page, 'Sent');
  const sent = cardFor(page, 'LEAD-SENT');
  await expect(sent.getByRole('button', { name: 'Approve for Batch', exact: true })).toHaveCount(0);
  await expect(sent.getByRole('button', { name: /^Send Email Now/ })).toHaveCount(0);
  await expect(sent.getByRole('button', { name: 'Move to Review', exact: true })).toHaveCount(0);
  await expect(sent.getByRole('button', { name: 'Mark Replied', exact: true })).toBeVisible();
  await expect(sent.getByRole('button', { name: 'Mark Interview', exact: true })).toHaveCount(0);
  await expect(sent.getByRole('button', { name: 'Skip', exact: true })).toHaveCount(0);
  await expect(sent.getByRole('button', { name: 'Mark LinkedIn Sent', exact: true })).toHaveCount(0);
  await expect(sent.getByRole('button', { name: 'Copy Note & Open LinkedIn', exact: true })).toBeVisible();
  await expect(sent.getByRole('button', { name: 'Send Follow-up', exact: true })).toHaveCount(0);

  const linkedInReplied = cardFor(page, 'LEAD-LINKEDIN-REPLIED');
  await expect(linkedInReplied.getByRole('button', { name: /^Send Email Now/ })).toBeEnabled();
  await expect(linkedInReplied.getByRole('button', { name: 'Unmark Replied', exact: true })).toBeVisible();
  await expect(linkedInReplied.getByRole('button', { name: 'Mark Interview', exact: true })).toBeVisible();
  await expect(linkedInReplied.getByRole('button', { name: 'Mark LinkedIn Sent', exact: true })).toHaveCount(0);
  await expect(linkedInReplied.getByRole('button', { name: 'Skip', exact: true })).toBeVisible();

  await openTab(page, 'Follow-ups Due');
  const followupCard = cardFor(page, 'LEAD-SENT');
  await expect(followupCard.getByRole('button', { name: 'Send Follow-up', exact: true })).toBeEnabled();
  await followupCard.getByRole('button', { name: 'Send Follow-up', exact: true }).click();
  await expect.poll(() => followupSends).toEqual(['/api/followups/send/13']);

  await openTab(page, 'All');
  const skipped = cardFor(page, 'LEAD-SKIPPED');
  await expect(skipped.getByRole('button', { name: 'Move to Review', exact: true })).toBeVisible();
  await expect(skipped.getByRole('button', { name: 'Skip', exact: true })).toHaveCount(0);
  await expect(skipped.getByRole('button', { name: 'Approve for Batch', exact: true })).toHaveCount(0);
  await expect(skipped.getByRole('button', { name: /^Send Email Now/ })).toHaveCount(0);

  const interview = cardFor(page, 'LEAD-INTERVIEW');
  await expect(interview.getByRole('button', { name: 'Unmark Replied', exact: true })).toBeVisible();
  await expect(interview.getByRole('button', { name: 'Mark Interview', exact: true })).toHaveCount(0);
  await expect(interview.getByRole('button', { name: 'Skip', exact: true })).toHaveCount(0);
  await expect(interview.getByRole('button', { name: /^Send Email Now/ })).toHaveCount(0);
  await expect(interview.getByRole('button', { name: 'Approve for Batch', exact: true })).toHaveCount(0);

  await openTab(page, 'Approved Queue');
  await approvedOk.getByRole('button', { name: 'Mark LinkedIn Sent', exact: true }).click();
  await expect.poll(() => patches.map((p) => p.body.status)).toContain('LINKEDIN_SENT');

  await openTab(page, 'Sent');
  await sent.getByRole('button', { name: 'Mark Replied', exact: true }).click();
  await expect.poll(() => patches.map((p) => p.body.replied)).toContain('TRUE');
  await sent.getByRole('button', { name: 'Mark Interview', exact: true }).click();
  await expect.poll(() => patches.map((p) => p.body.status)).toContain('INTERVIEW');
});

test('top header and batch buttons disable while busy, without NEW leads, without approved email leads, or at cap', async ({
  page,
}) => {
  const leads = [
    makeLead({ rowIndex: 2, lead_id: 'LEAD-NEW-BUSY', status: 'NEW', eval_status: '' }),
  ];
  await installApiMocks(page, { leads, scrapeDelayMs: 250, processDelayMs: 250 });
  await page.goto('/');

  const scrapeButton = page.getByRole('button', { name: 'Scrape Fresh Jobs', exact: true });
  const processButton = page.getByRole('button', { name: 'Process 5 New Leads', exact: true });
  await expect(scrapeButton).toBeEnabled();
  await expect(processButton).toBeEnabled();

  await scrapeButton.click();
  await expect(page.getByRole('button', { name: 'Scraping...', exact: true })).toBeDisabled();
  await expect(processButton).toBeDisabled();
  await expect(scrapeButton).toBeEnabled({ timeout: 5000 });

  await processButton.click();
  await expect(page.getByRole('button', { name: 'Processing...', exact: true })).toBeDisabled();
  await expect(scrapeButton).toBeDisabled();
  await expect(processButton).toBeEnabled({ timeout: 5000 });

  await openTab(page, 'Approved Queue');
  await expect(page.getByRole('button', { name: 'Start Spaced Batch Send', exact: true })).toBeDisabled();
});

test('batch send disables when no approved leads have valid email or the daily cap is reached', async ({
  page,
}) => {
  const leads = [
    makeLead({
      rowIndex: 2,
      lead_id: 'LEAD-APPROVED-EMPTY-ONLY',
      status: 'APPROVED',
      recruiter_email: '',
    }),
  ];
  await installApiMocks(page, { leads });
  await page.goto('/');

  await openTab(page, 'Approved Queue');
  await expect(page.getByRole('button', { name: 'Start Spaced Batch Send', exact: true })).toBeDisabled();
  await expect(page.getByText('0 approved leads ready with recruiter email')).toBeVisible();
});

test('batch send and Send Email Now disable at the daily cap, and URL-only sniper posts show the guard toast', async ({
  page,
}) => {
  const leads = [makeLead({ rowIndex: 2, lead_id: 'LEAD-CAP', status: 'APPROVED' })];
  const { calls } = await installApiMocks(page, {
    leads,
    mailerStatus: { sentToday: DAILY_CAP, dailyCap: DAILY_CAP },
  });
  await page.goto('/');

  await openTab(page, 'Approved Queue');
  const batchButton = page.getByRole('button', { name: 'Start Spaced Batch Send', exact: true });
  await expect(batchButton).toBeDisabled();
  await expect(batchButton).toHaveAttribute('title', 'Daily email cap reached.');

  const capCard = cardFor(page, 'LEAD-CAP');
  await expect(capCard.getByRole('button', { name: /^Send Email Now/ })).toBeDisabled();
  await expect(capCard.locator('.action-hint')).toContainText('Daily email cap reached.');

  await page.getByRole('button', { name: /Hiring-Post Sniper/ }).click();
  await page
    .getByPlaceholder('Paste the full LinkedIn recruiter post here...')
    .fill('https://www.linkedin.com/jobs/view/1234567890');
  await page.getByRole('button', { name: 'Parse & Draft', exact: true }).click();
  await expect(page.getByText(SNIPER_GUARD_MESSAGE)).toBeVisible();
  expect(calls.filter((call) => call.includes('/api/sniper/parse'))).toHaveLength(0);
});

test('Approve for Batch only disables the clicked lead while its PATCH is pending', async ({
  page,
}) => {
  const leads = [
    makeLead({ rowIndex: 2, lead_id: 'LEAD-FIRST', status: 'READY_FOR_REVIEW' }),
    makeLead({ rowIndex: 3, lead_id: 'LEAD-SECOND', status: 'READY_FOR_REVIEW' }),
  ];
  const { patches } = await installApiMocks(page, { leads, patchDelayMs: 700 });
  await page.goto('/');

  const firstCard = cardFor(page, 'LEAD-FIRST');
  const secondCard = cardFor(page, 'LEAD-SECOND');
  const firstApprove = firstCard.getByRole('button', { name: 'Approve for Batch', exact: true });
  const secondApprove = secondCard.getByRole('button', { name: 'Approve for Batch', exact: true });

  await expect(firstApprove).toBeEnabled();
  await expect(secondApprove).toBeEnabled();

  await firstApprove.click();

  // While Lead 1's PATCH is in flight, only Lead 1 may be busy/disabled.
  await expect(firstCard.getByRole('button', { name: 'Approving...', exact: true })).toBeDisabled();
  await expect(secondApprove).toBeEnabled();
  await expect(secondApprove).toHaveText('Approve for Batch');
  await expect(secondCard.getByRole('button', { name: 'Save Edits', exact: true })).toBeDisabled();

  // Lead 1 leaves Ready for Review once the PATCH resolves.
  await expect(firstCard).toHaveCount(0, { timeout: 10_000 });
  await expect(secondApprove).toBeEnabled();
  await expect(secondApprove).toHaveText('Approve for Batch');

  // Lead 2 stays fully interactive after its sibling completed.
  await secondApprove.click();
  await expect.poll(() => patches.map((patch) => patch.url)).toEqual(['/api/leads/2', '/api/leads/3']);
  await expect(secondCard).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(() => patches.map((patch) => patch.body.status)).toEqual(['APPROVED', 'APPROVED']);
});

test('a saved edit keeps the quality-gate bypass after the card remounts on a tab switch', async ({
  page,
}) => {
  const leads = [
    makeLead({
      rowIndex: 8,
      lead_id: 'LEAD-GATE-SAVED',
      status: 'READY_FOR_REVIEW',
      eval_status: 'FAIL: missing proof point',
    }),
  ];
  const { patches } = await installApiMocks(page, { leads });
  await page.goto('/');

  const sendButton = cardFor(page, 'LEAD-GATE-SAVED').getByRole('button', { name: /^Send Email Now/ });
  await expect(sendButton).toBeDisabled();
  await expect(cardFor(page, 'LEAD-GATE-SAVED').locator('.action-hint')).toContainText('quality-gate');

  const noteTextarea = cardFor(page, 'LEAD-GATE-SAVED')
    .locator('label.field', { hasText: 'LinkedIn Note' })
    .locator('textarea');
  await noteTextarea.fill('Edited note that makes the draft dirty.');
  await expect(sendButton).toBeEnabled();

  await cardFor(page, 'LEAD-GATE-SAVED')
    .getByRole('button', { name: 'Save Edits', exact: true })
    .click();
  await expect(cardFor(page, 'LEAD-GATE-SAVED').getByRole('button', { name: 'Saved', exact: true })).toBeVisible();
  expect(patches).toHaveLength(1);
  await expect(sendButton).toBeEnabled();

  await openTab(page, 'All');
  await expect(cardFor(page, 'LEAD-GATE-SAVED')).toBeVisible();
  await openTab(page, 'Ready for Review');
  await expect(
    cardFor(page, 'LEAD-GATE-SAVED').getByRole('button', { name: /^Send Email Now/ }),
  ).toBeEnabled();
});

test('an in-flight row action stays locked on that row after switching tabs (no duplicate PATCH)', async ({
  page,
}) => {
  const leads = [makeLead({ rowIndex: 4, lead_id: 'LEAD-REMOUNT', status: 'READY_FOR_REVIEW' })];
  const { patches } = await installApiMocks(page, { leads, patchDelayMs: 700 });
  await page.goto('/');

  const approveButton = cardFor(page, 'LEAD-REMOUNT').getByRole('button', {
    name: 'Approve for Batch',
    exact: true,
  });
  await approveButton.click();
  await expect(
    cardFor(page, 'LEAD-REMOUNT').getByRole('button', { name: 'Approving...', exact: true }),
  ).toBeDisabled();

  // Remount the same row by switching tabs while the PATCH is still in flight.
  await openTab(page, 'All');
  const remountedCard = cardFor(page, 'LEAD-REMOUNT');
  await expect(remountedCard).toBeVisible();
  await expect(
    remountedCard.getByRole('button', { name: 'Approving...', exact: true }),
  ).toBeDisabled();
  await expect(
    remountedCard.getByRole('button', { name: 'Approve for Batch', exact: true }),
  ).toHaveCount(0);

  await expect.poll(() => patches.map((patch) => patch.url)).toEqual(['/api/leads/4']);
  await expect(remountedCard.getByText('APPROVED', { exact: true })).toBeVisible();
  expect(patches).toHaveLength(1);
});

test('Find Contact updates only the clicked card, enables Approve for Batch, and shows the LinkedIn fallback link', async ({
  page,
}) => {
  const leads = [
    makeLead({
      rowIndex: 2,
      lead_id: 'LEAD-FIND-ONE',
      status: 'READY_FOR_REVIEW',
      recruiter_name: '',
      recruiter_email: '',
      linkedin_url: '',
    }),
    makeLead({
      rowIndex: 3,
      lead_id: 'LEAD-FIND-TWO',
      status: 'READY_FOR_REVIEW',
      recruiter_name: '',
      recruiter_email: '',
      linkedin_url: '',
    }),
  ];
  const { enrichCalls } = await installApiMocks(page, { leads, enrichDelayMs: 600 });
  await page.goto('/');

  const firstCard = cardFor(page, 'LEAD-FIND-ONE');
  const secondCard = cardFor(page, 'LEAD-FIND-TWO');
  const firstFind = firstCard.getByRole('button', { name: 'Find Contact', exact: true });
  const secondFind = secondCard.getByRole('button', { name: 'Find Contact', exact: true });
  await expect(firstFind).toBeVisible();
  await expect(secondFind).toBeEnabled();

  const fallbackLink = firstCard.getByRole('link', { name: /Find on LinkedIn/ });
  await expect(fallbackLink).toBeVisible();
  await expect(fallbackLink).toHaveAttribute(
    'href',
    `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(
      '"Acme QA Labs" Recruiter OR "Talent Acquisition" OR QA Manager',
    )}`,
  );

  const emailInput = firstCard.locator('input[type="email"]');
  const linkedInInput = firstCard.getByPlaceholder('https://linkedin.com/in/...');
  const firstApprove = firstCard.getByRole('button', { name: 'Approve for Batch', exact: true });
  await expect(firstApprove).toBeDisabled();
  await expect(emailInput).toHaveValue('');
  await expect(linkedInInput).toHaveValue('');

  await firstFind.click();

  // While Lead 1's enrichment is in flight, only Lead 1 is busy.
  await expect(firstCard.getByRole('button', { name: 'Finding...', exact: true })).toBeDisabled();
  await expect(secondFind).toBeEnabled();
  await expect(secondCard.getByRole('button', { name: 'Approve for Batch', exact: true })).toBeDisabled();
  await expect(secondCard.locator('input[type="email"]')).toHaveValue('');

  await expect(emailInput).toHaveValue('priya.sharma@acme.example');
  await expect(linkedInInput).toHaveValue('https://www.linkedin.com/in/priya-sharma');
  await expect(firstApprove).toBeEnabled();
  await expect(page.getByText('Found recruiter email & LinkedIn profile')).toBeVisible();
  await expect(firstCard.getByRole('link', { name: /Find on LinkedIn/ })).toHaveCount(0);
  await expect(firstCard.getByRole('button', { name: 'Find Contact', exact: true })).toHaveCount(0);

  // Sibling card is untouched and keeps its own LinkedIn fallback link.
  await expect(secondCard.locator('input[type="email"]')).toHaveValue('');
  await expect(secondCard.getByRole('link', { name: /Find on LinkedIn/ })).toBeVisible();
  await expect(secondFind).toBeEnabled();
  expect(enrichCalls).toEqual(['/api/leads/2/enrich']);
});

test('Find Contact shows a clear fallback toast when no public email is found', async ({ page }) => {
  const leads = [
    makeLead({
      rowIndex: 6,
      lead_id: 'LEAD-NORESULT',
      status: 'READY_FOR_REVIEW',
      recruiter_name: '',
      recruiter_email: '',
      linkedin_url: '',
    }),
  ];
  const { enrichCalls } = await installApiMocks(page, {
    leads,
    enrichResult: { recruiter_name: '', recruiter_email: '', linkedin_url: '', notes: '' },
  });
  await page.goto('/');

  const card = cardFor(page, 'LEAD-NORESULT');
  await card.getByRole('button', { name: 'Find Contact', exact: true }).click();
  await expect(page.getByText('No public email found — use Search on LinkedIn')).toBeVisible();
  expect(enrichCalls).toEqual(['/api/leads/6/enrich']);
  await expect(card.locator('input[type="email"]')).toHaveValue('');
  await expect(card.getByRole('link', { name: /Find on LinkedIn/ })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Find Contact', exact: true })).toBeEnabled();
});

test('Find Contact is hidden for SENT, SENDING, SKIPPED, and NEW leads', async ({ page }) => {
  const leads = [
    makeLead({ rowIndex: 20, lead_id: 'LEAD-HIDE-SENT', status: 'SENT', recruiter_email: '', linkedin_url: '' }),
    makeLead({ rowIndex: 21, lead_id: 'LEAD-HIDE-SENDING', status: 'SENDING', recruiter_email: '', linkedin_url: '' }),
    makeLead({ rowIndex: 22, lead_id: 'LEAD-HIDE-SKIPPED', status: 'SKIPPED', recruiter_email: '', linkedin_url: '' }),
    makeLead({ rowIndex: 23, lead_id: 'LEAD-HIDE-NEW', status: 'NEW', recruiter_email: '', linkedin_url: '' }),
  ];
  await installApiMocks(page, { leads });
  await page.goto('/');

  await openTab(page, 'All');
  for (const leadId of [
    'LEAD-HIDE-SENT',
    'LEAD-HIDE-SENDING',
    'LEAD-HIDE-SKIPPED',
    'LEAD-HIDE-NEW',
  ]) {
    await expect(
      cardFor(page, leadId).getByRole('button', { name: 'Find Contact', exact: true }),
    ).toHaveCount(0);
  }
});
