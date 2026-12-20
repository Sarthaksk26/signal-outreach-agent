import type { z } from 'zod';
import { getEnv, type AppEnv } from '../env.js';

export interface LlmTierConfig {
  providerUsed: string;
  modelUsed: string;
  endpoint: string;
  apiKey?: string;
  requiresApiKey: boolean;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmJsonResult<T> {
  data: T;
  providerUsed: string;
  modelUsed: string;
}

export interface LlmRouterOptions {
  tiers?: LlmTierConfig[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  temperature?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const GEMINI_OPENAI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const GROQ_OPENAI_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';

export function buildDefaultTiers(env: AppEnv = getEnv()): LlmTierConfig[] {
  const localBase = env.LOCAL_LLM_BASE_URL.replace(/\/+$/, '');
  return [
    {
      providerUsed: 'gemini',
      modelUsed: env.GEMINI_MODEL,
      endpoint: GEMINI_OPENAI_ENDPOINT,
      apiKey: env.GEMINI_API_KEY,
      requiresApiKey: true,
    },
    {
      providerUsed: 'gemini-fallback',
      modelUsed: env.GEMINI_FALLBACK_MODEL,
      endpoint: GEMINI_OPENAI_ENDPOINT,
      apiKey: env.GEMINI_API_KEY,
      requiresApiKey: true,
    },
    {
      providerUsed: 'groq',
      modelUsed: env.GROQ_MODEL,
      endpoint: GROQ_OPENAI_ENDPOINT,
      apiKey: env.GROQ_API_KEY,
      requiresApiKey: true,
    },
    {
      providerUsed: 'ollama',
      modelUsed: env.LOCAL_LLM_MODEL,
      endpoint: `${localBase}/chat/completions`,
      requiresApiKey: false,
    },
  ];
}

/**
 * Strips `<think>...</think>` reasoning blocks (e.g. qwen3:8b) and markdown
 * code fences, then extracts the JSON payload text for parsing.
 */
export function stripReasoningAndFences(rawText: string): string {
  let cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }

  return cleaned;
}

function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) {
    return null;
  }

  let depth = 0;
  let inString = false;
  let escapeNext = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) {
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }

  return null;
}

export function extractJsonFromText(rawText: string): unknown {
  const cleaned = stripReasoningAndFences(rawText);
  if (!cleaned) {
    throw new Error('LLM returned empty content.');
  }

  try {
    return JSON.parse(cleaned);
  } catch {
    const candidate = extractFirstJsonObject(cleaned);
    if (!candidate) {
      throw new Error('No valid JSON object found in LLM response.');
    }
    return JSON.parse(candidate);
  }
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
    };
  }>;
}

function readMessageContent(payload: OpenAiChatResponse): string {
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim();
  }
  return '';
}

async function callSingleTier(
  tier: LlmTierConfig,
  messages: ChatMessage[],
  options: { fetchImpl: typeof fetch; timeoutMs: number; temperature: number },
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (tier.apiKey) {
    headers['Authorization'] = `Bearer ${tier.apiKey}`;
  }

  try {
    const response = await options.fetchImpl(tier.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: tier.modelUsed,
        messages,
        temperature: options.temperature,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const bodySnippet = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(
        `HTTP ${response.status} from ${tier.providerUsed} (${tier.modelUsed})${bodySnippet ? `: ${bodySnippet}` : ''}`,
      );
    }

    const json = (await response.json()) as OpenAiChatResponse;
    const text = readMessageContent(json);
    if (!text) {
      throw new Error(`Empty message content from ${tier.providerUsed} (${tier.modelUsed}).`);
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export async function generateStructuredJson<T>(
  messages: ChatMessage[],
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  options: LlmRouterOptions = {},
): Promise<LlmJsonResult<T>> {
  const tiers = options.tiers ?? buildDefaultTiers();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const temperature = options.temperature ?? 0.3;

  const errors: string[] = [];

  for (const tier of tiers) {
    if (tier.requiresApiKey && !tier.apiKey) {
      errors.push(`${tier.providerUsed}: skipped (missing API key)`);
      continue;
    }

    try {
      const rawContent = await callSingleTier(tier, messages, {
        fetchImpl,
        timeoutMs,
        temperature,
      });
      const extracted = extractJsonFromText(rawContent);
      const validated = schema.safeParse(extracted);
      if (!validated.success) {
        const issueSummary = validated.error.issues
          .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
          .join('; ');
        throw new Error(`Schema validation failed (${issueSummary})`);
      }

      return {
        data: validated.data,
        providerUsed: tier.providerUsed,
        modelUsed: tier.modelUsed,
      };
    } catch (error) {
      const msg =
        error instanceof Error
          ? error.name === 'AbortError'
            ? `timeout after ${timeoutMs}ms`
            : error.message
          : String(error);
      errors.push(`${tier.providerUsed}/${tier.modelUsed}: ${msg}`);
    }
  }

  throw new Error(`All LLM tiers failed. Details: ${errors.join(' | ')}`);
}
