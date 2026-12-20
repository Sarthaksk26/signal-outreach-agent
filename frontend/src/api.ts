import type {
  EnrichLeadResponse,
  HealthResponse,
  Lead,
  MailerStatusResponse,
  MetricsSyncResponse,
  PatchLeadPayload,
  PatchLeadResponse,
  ProcessLeadsResponse,
  ScrapeResponse,
  SendOneResponse,
  SniperParseResponse,
} from './types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  const data = (await response.json().catch(() => ({}))) as { error?: string } & T;
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

export const api = {
  getHealth: () => requestJson<HealthResponse>('/api/health'),
  getLeads: () => requestJson<{ count: number; leads: Lead[] }>('/api/leads'),
  getFollowupsDue: () => requestJson<{ count: number; leads: Lead[] }>('/api/followups/due'),
  getMailerStatus: () => requestJson<MailerStatusResponse>('/api/mailer/status'),

  syncMetrics: () =>
    requestJson<MetricsSyncResponse>('/api/metrics/sync', {
      method: 'POST',
    }),

  scrapeJobs: (limit = 3, hours = 72) =>
    requestJson<ScrapeResponse>('/api/scrape', {
      method: 'POST',
      body: JSON.stringify({ limit, hours }),
    }),

  processNewLeads: (limit = 5) =>
    requestJson<ProcessLeadsResponse>('/api/leads/process', {
      method: 'POST',
      body: JSON.stringify({ limit }),
    }),

  parseHiringPost: (rawPost: string, linkedinUrl?: string) =>
    requestJson<SniperParseResponse>('/api/sniper/parse', {
      method: 'POST',
      body: JSON.stringify({ rawPost, linkedinUrl: linkedinUrl?.trim() || undefined }),
    }),

  patchLead: (rowIndex: number, payload: PatchLeadPayload) =>
    requestJson<PatchLeadResponse>(`/api/leads/${rowIndex}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  enrichLead: (rowIndex: number) =>
    requestJson<EnrichLeadResponse>(`/api/leads/${rowIndex}/enrich`, {
      method: 'POST',
    }),

  sendOneEmail: (rowIndex: number) =>
    requestJson<SendOneResponse>(`/api/mailer/send-one/${rowIndex}`, {
      method: 'POST',
    }),

  runBatch: () =>
    requestJson<{ ok: boolean }>('/api/mailer/run-batch', {
      method: 'POST',
    }),

  stopBatch: () =>
    requestJson<{ ok: boolean }>('/api/mailer/stop-batch', {
      method: 'POST',
    }),

  sendFollowup: (rowIndex: number) =>
    requestJson<{ ok: boolean; result: { subject: string; body: string; sendResult: SendOneResponse['result'] } }>(
      `/api/followups/send/${rowIndex}`,
      { method: 'POST' },
    ),
};
