import { expect, test, type Page, type Route } from '@playwright/test';

const LWD_DATE = '2027-01-25';
const DAYS_LEFT = 36;
const DAILY_CAP = 20;

function makeLead() {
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
      'Hi Priya, I saw your opening for an SDET focused on Playwright and TypeScript. I bring 2+ years of manual and release QA testing Instagram across Android, iOS, web, and VR, plus hands-on Playwright and TypeScript automation with Page Object Model and GitHub Actions CI, and I built and deployed vivahvedh.com with Docker. I am serving notice with a last working day of Jan 25, 2027. Would you be open to a short chat this week? Thanks, Sarthak',
    linkedin_note:
      'Hi Priya, I saw your SDET opening. I have 2+ years of QA on Instagram plus hands-on Playwright/TypeScript automation and a Dockerized side project. I am serving notice and would love to connect.',
    eval_status: 'PASS',
    status: 'READY_FOR_REVIEW',
    sent_at: '',
    followup_count: '0',
    replied: '',
    notes: '',
  };
}

async function installApiMocks(page: Page) {
  const lead = makeLead();
  const state = { lead };
  const patches: Array<{ url: string; body: Record<string, unknown> }> = [];

  await page.route('**/api/**', async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();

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
        body: JSON.stringify({ count: 1, leads: [state.lead] }),
      });
      return;
    }

    if (method === 'GET' && path === '/api/followups/due') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 0, leads: [] }),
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
        }),
      });
      return;
    }

    if (method === 'PATCH' && path === `/api/leads/${state.lead.rowIndex}`) {
      const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
      patches.push({ url: path, body });
      state.lead = { ...state.lead, ...body } as typeof state.lead;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, lead: state.lead, mxValid: true }),
      });
      return;
    }

    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: `Unexpected mocked request: ${method} ${path}` }),
    });
  });

  return { state, patches };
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
