import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolve project root from backend/src (or backend/dist after compilation).
 * Always loads <project-root>/.env regardless of process.cwd().
 */
export const PROJECT_ROOT = path.resolve(__dirname, '../..');
export const ENV_FILE_PATH = path.resolve(__dirname, '../../.env');

dotenv.config({ path: ENV_FILE_PATH });

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  SPREADSHEET_ID: z.string().trim().min(1, 'SPREADSHEET_ID is required in root .env'),
  GOOGLE_SERVICE_ACCOUNT_PATH: z
    .string()
    .trim()
    .min(1, 'GOOGLE_SERVICE_ACCOUNT_PATH is required in root .env'),
  RESUME_SDET_PATH: z.string().trim().optional(),
  GMAIL_USER: z.string().trim().optional(),
  GMAIL_APP_PASSWORD: z.string().trim().optional(),
  TEST_RECIPIENT_EMAIL: z.string().trim().optional(),
  GEMINI_API_KEY: z.string().trim().optional(),
  GEMINI_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_FALLBACK_MODEL: z.string().trim().min(1).default('gemma-4-31b-it'),
  GROQ_API_KEY: z.string().trim().optional(),
  GROQ_MODEL: z.string().trim().min(1).default('openai/gpt-oss-20b'),
  LOCAL_LLM_BASE_URL: z.string().trim().min(1).default('http://localhost:11434/v1'),
  LOCAL_LLM_MODEL: z.string().trim().default('qwen3:8b'),
  SERPER_API_KEY: z.string().trim().optional(),
  HUNTER_API_KEY: z.string().trim().optional(),
});

export interface AppEnv {
  PORT: number;
  SPREADSHEET_ID: string;
  GOOGLE_SERVICE_ACCOUNT_PATH: string;
  RESUME_SDET_PATH: string | undefined;
  GMAIL_USER: string | undefined;
  GMAIL_APP_PASSWORD: string | undefined;
  TEST_RECIPIENT_EMAIL: string | undefined;
  GEMINI_API_KEY: string | undefined;
  GEMINI_MODEL: string;
  GEMINI_FALLBACK_MODEL: string;
  GROQ_API_KEY: string | undefined;
  GROQ_MODEL: string;
  LOCAL_LLM_BASE_URL: string;
  LOCAL_LLM_MODEL: string;
  SERPER_API_KEY: string | undefined;
  HUNTER_API_KEY: string | undefined;
  PROJECT_ROOT: string;
}

export function resolveFromRoot(filePath: string): string {
  return path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.resolve(PROJECT_ROOT, filePath);
}

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (cachedEnv) {
    return cachedEnv;
  }

  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const missing = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration (${missing})`);
  }

  cachedEnv = {
    PORT: parsed.data.PORT,
    SPREADSHEET_ID: parsed.data.SPREADSHEET_ID,
    GOOGLE_SERVICE_ACCOUNT_PATH: resolveFromRoot(parsed.data.GOOGLE_SERVICE_ACCOUNT_PATH),
    RESUME_SDET_PATH: parsed.data.RESUME_SDET_PATH
      ? resolveFromRoot(parsed.data.RESUME_SDET_PATH)
      : undefined,
    GMAIL_USER: parsed.data.GMAIL_USER || undefined,
    GMAIL_APP_PASSWORD: parsed.data.GMAIL_APP_PASSWORD || undefined,
    TEST_RECIPIENT_EMAIL: parsed.data.TEST_RECIPIENT_EMAIL || undefined,
    GEMINI_API_KEY: parsed.data.GEMINI_API_KEY || undefined,
    GEMINI_MODEL: parsed.data.GEMINI_MODEL,
    GEMINI_FALLBACK_MODEL: parsed.data.GEMINI_FALLBACK_MODEL,
    GROQ_API_KEY: parsed.data.GROQ_API_KEY || undefined,
    GROQ_MODEL: parsed.data.GROQ_MODEL,
    LOCAL_LLM_BASE_URL: parsed.data.LOCAL_LLM_BASE_URL.replace(/\/+$/, ''),
    LOCAL_LLM_MODEL: parsed.data.LOCAL_LLM_MODEL,
    SERPER_API_KEY: parsed.data.SERPER_API_KEY || undefined,
    HUNTER_API_KEY: parsed.data.HUNTER_API_KEY || undefined,
    PROJECT_ROOT,
  };

  return cachedEnv;
}
