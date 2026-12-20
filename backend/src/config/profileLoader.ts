import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { CandidateProfile } from '../types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROFILE_FILE_NAME = 'profile.json';
export const PROFILE_EXAMPLE_FILE_NAME = 'profile.example.json';

const CandidateProfileSchema = z.object({
  name: z.string().trim().min(1),
  location: z.string().trim().min(1),
  preferred_locations: z.array(z.string()).default([]),
  lwd_date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'lwd_date must be YYYY-MM-DD'),
  summary: z.string().trim().min(1),
  allowed_skills: z.array(z.string()).default([]),
});

export interface LoadedProfile {
  profile: CandidateProfile;
  sourcePath: string;
  usedFallback: boolean;
}

/**
 * Config can be read from backend/src/config (tsx/vitest) or backend/dist/config
 * after compilation; in the compiled layout we fall back to the source folder.
 */
function getCandidateConfigDirs(): string[] {
  const dirs = [__dirname];
  const backendSrcConfig = path.resolve(__dirname, '../../src/config');
  if (!dirs.includes(backendSrcConfig)) {
    dirs.push(backendSrcConfig);
  }
  return dirs;
}

export function readProfileFile(filePath: string): CandidateProfile {
  const raw = fs.readFileSync(filePath, 'utf8');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new Error(`Candidate profile at ${filePath} is not valid JSON.`);
  }

  const parsed = CandidateProfileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Candidate profile at ${filePath} failed validation (${issues}).`);
  }

  // Strip unknown keys (for example private compensation fields) from the result.
  return parsed.data;
}

export function loadProfileFromPaths(primaryPath: string, examplePath: string): LoadedProfile {
  if (fs.existsSync(primaryPath)) {
    return {
      profile: readProfileFile(primaryPath),
      sourcePath: primaryPath,
      usedFallback: false,
    };
  }

  if (fs.existsSync(examplePath)) {
    return {
      profile: readProfileFile(examplePath),
      sourcePath: examplePath,
      usedFallback: true,
    };
  }

  throw new Error(
    `No candidate profile found. Provide ${PROFILE_FILE_NAME} or ${PROFILE_EXAMPLE_FILE_NAME} in the config directory.`,
  );
}

let cachedProfile: CandidateProfile | null = null;

export function loadCandidateProfile(): CandidateProfile {
  if (cachedProfile) {
    return cachedProfile;
  }

  const dirs = getCandidateConfigDirs();
  let primaryPath = '';
  let examplePath = '';

  for (const dir of dirs) {
    const candidatePrimary = path.join(dir, PROFILE_FILE_NAME);
    const candidateExample = path.join(dir, PROFILE_EXAMPLE_FILE_NAME);
    if (!primaryPath && fs.existsSync(candidatePrimary)) {
      primaryPath = candidatePrimary;
    }
    if (!examplePath && fs.existsSync(candidateExample)) {
      examplePath = candidateExample;
    }
  }

  if (!primaryPath && !examplePath) {
    throw new Error(
      `No candidate profile found. Provide ${PROFILE_FILE_NAME} or ${PROFILE_EXAMPLE_FILE_NAME} in backend/src/config.`,
    );
  }

  const loaded = loadProfileFromPaths(
    primaryPath || path.join(dirs[0] ?? __dirname, PROFILE_FILE_NAME),
    examplePath || path.join(dirs[0] ?? __dirname, PROFILE_EXAMPLE_FILE_NAME),
  );
  cachedProfile = loaded.profile;
  return cachedProfile;
}
