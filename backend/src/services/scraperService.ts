import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PROJECT_ROOT } from '../env.js';
import { MARKET_TRACKS, type ScrapedJob } from '../types.js';

const ScrapedJobSchema = z.object({
  source: z.string().default('unknown'),
  market_track: z.enum(MARKET_TRACKS).default('India-Local'),
  company: z.string().default(''),
  role: z.string().default(''),
  location: z.string().default(''),
  job_url: z.string().default(''),
  description: z.string().default(''),
  extracted_email: z.string().default(''),
});

const ScrapedJobsArraySchema = z.array(ScrapedJobSchema);

export interface RunScraperOptions {
  limit: number;
  hours: number;
  projectRoot?: string;
  timeoutMs?: number;
}

export interface RunScraperResult {
  jobs: ScrapedJob[];
  warnings: string[];
}

export function getScraperPythonPath(projectRoot: string = PROJECT_ROOT): string {
  if (process.platform === 'win32') {
    return path.join(projectRoot, 'scraper', '.venv', 'Scripts', 'python.exe');
  }
  return path.join(projectRoot, 'scraper', '.venv', 'bin', 'python');
}

export function getScraperScriptPath(projectRoot: string = PROJECT_ROOT): string {
  return path.join(projectRoot, 'scraper', 'fetch_jobs.py');
}

export async function runJobScraper(options: RunScraperOptions): Promise<RunScraperResult> {
  const projectRoot = options.projectRoot ?? PROJECT_ROOT;
  const pythonPath = getScraperPythonPath(projectRoot);
  const scriptPath = getScraperScriptPath(projectRoot);
  const timeoutMs = options.timeoutMs ?? 180_000;

  if (!fs.existsSync(pythonPath)) {
    throw new Error(
      `Scraper Python venv not found at ${pythonPath}. Create it with: python -m venv scraper/.venv`,
    );
  }
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Scraper script not found at ${scriptPath}.`);
  }

  return new Promise<RunScraperResult>((resolve, reject) => {
    const child = spawn(
      pythonPath,
      ['-u', scriptPath, '--limit', String(options.limit), '--hours', String(options.hours)],
      {
        cwd: projectRoot,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
        },
      },
    );

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Failed to spawn job scraper: ${error.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);

      const rawStdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const rawStderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      const warnings = rawStderr
        ? rawStderr
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
        : [];

      if (timedOut) {
        reject(new Error(`Job scraper timed out after ${Math.round(timeoutMs / 1000)}s.`));
        return;
      }

      if (code !== 0) {
        const details = warnings.slice(-5).join(' | ') || `exit code ${code}`;
        reject(new Error(`Job scraper failed (${details})`));
        return;
      }

      if (!rawStdout) {
        reject(new Error('Job scraper produced empty stdout instead of a JSON array.'));
        return;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawStdout);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        reject(new Error(`Job scraper returned invalid JSON: ${msg}`));
        return;
      }

      const validated = ScrapedJobsArraySchema.safeParse(parsedJson);
      if (!validated.success) {
        reject(new Error(`Job scraper JSON failed schema validation: ${validated.error.message}`));
        return;
      }

      resolve({
        jobs: validated.data,
        warnings,
      });
    });
  });
}
