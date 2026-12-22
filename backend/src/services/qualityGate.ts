import type { CandidateProfile } from '../types.js';

export interface OutreachDraft {
  email_subject: string;
  email_body: string;
  linkedin_note: string;
}

export interface QualityGateResult {
  passed: boolean;
  issues: string[];
}

export const EMAIL_SUBJECT_MAX_CHARS = 85;
export const EMAIL_BODY_TARGET_MIN_WORDS = 75;
export const EMAIL_BODY_TARGET_MAX_WORDS = 120;
export const EMAIL_BODY_MIN_WORDS = 60;
export const EMAIL_BODY_MAX_WORDS = 130;
export const LINKEDIN_NOTE_MIN_CHARS = 30;
export const LINKEDIN_NOTE_TARGET_MIN_CHARS = 200;
export const LINKEDIN_NOTE_TARGET_MAX_CHARS = 265;
export const LINKEDIN_NOTE_MAX_CHARS = 280;
/** Greeting + 3 body beats + signoff separated by blank lines. */
const EMAIL_BODY_MIN_PARAGRAPH_BLOCKS = 5;

const CLICHE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'delve', pattern: /\bdelve\b/i },
  { label: 'thrilled', pattern: /\bthrilled\b/i },
  { label: 'thrilled to share', pattern: /\bthrilled to share\b/i },
  { label: 'synergy', pattern: /\bsynergy\b/i },
  { label: 'leverage', pattern: /\bleverage\b/i },
  { label: 'testament', pattern: /\btestament\b/i },
  {
    label: 'i hope this email finds you well',
    pattern: /\bi hope this email finds you well\b/i,
  },
  { label: 'passionate', pattern: /\bpassionate\b/i },
  { label: 'rockstar', pattern: /\brockstar\b/i },
  { label: 'ninja', pattern: /\bninja\b/i },
  { label: 'cutting-edge', pattern: /\bcutting-edge\b/i },
  { label: 'game-changer', pattern: /\bgame-changer\b/i },
  { label: 'journey of a thousand miles', pattern: /\bjourney of a thousand miles\b/i },
  { label: 'ever since i was', pattern: /\bever since i was\b/i },
  { label: 'humbled', pattern: /\bhumbled\b/i },
  { label: 'esteemed', pattern: /\besteemed\b/i },
  { label: 'robust', pattern: /\brobust\b/i },
];

const PLACEHOLDER_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '[name]', pattern: /\[name\]/i },
  { label: '[company]', pattern: /\[company\]/i },
  { label: '[role]', pattern: /\[role\]/i },
  { label: '{{', pattern: /\{\{/ },
  { label: '}}', pattern: /\}\}/ },
  { label: 'undefined', pattern: /\bundefined\b/i },
  { label: 'null', pattern: /\bnull\b/i },
  { label: 'tbd', pattern: /\btbd\b/i },
];

const UNOWNED_SKILL_PATTERNS: ReadonlyArray<{ label: string; skillKey: string; pattern: RegExp }> =
  [
    { label: 'Selenium', skillKey: 'selenium', pattern: /\bselenium\b/i },
    { label: 'Cypress', skillKey: 'cypress', pattern: /\bcypress\b/i },
    { label: 'Katalon', skillKey: 'katalon', pattern: /\bkatalon\b/i },
    { label: 'Appium', skillKey: 'appium', pattern: /\bappium\b/i },
    { label: 'PyTorch', skillKey: 'pytorch', pattern: /\bpytorch\b/i },
    { label: 'TensorFlow', skillKey: 'tensorflow', pattern: /\btensorflow\b/i },
    { label: 'Kubernetes', skillKey: 'kubernetes', pattern: /\bkubernetes\b/i },
    { label: 'Terraform', skillKey: 'terraform', pattern: /\bterraform\b/i },
    // Guard against matching "JavaScript" when checking for Java.
    { label: 'Java', skillKey: 'java', pattern: /\bjava\b(?!script)/i },
    { label: 'C#', skillKey: 'c#', pattern: /(?<![a-z0-9])c#(?![a-z0-9])/i },
    { label: 'Ruby', skillKey: 'ruby', pattern: /\bruby\b/i },
    { label: 'Golang', skillKey: 'golang', pattern: /\bgolang\b/i },
    { label: 'Rust', skillKey: 'rust', pattern: /\brust\b/i },
  ];

const PROOF_POINTS = [
  'playwright',
  'instagram',
  'vivahvedh',
  'typescript',
  'docker',
  'istqb',
] as const;

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) {
    return 0;
  }
  return trimmed.split(/\s+/).length;
}

export function detectMinimumYearsRequirement(text: string): number | null {
  const value = String(text || '');
  const range = /(\d+)\s*(?:-to-|[-–—]|to)\s*(\d+)[\s-]*(?:years?|yrs?)\b/i.exec(value);
  if (range && range[1]) {
    return Number(range[1]);
  }
  const explicit =
    /(?:requires?|requiring|minimum|min\.?|at least)\s+(?:of\s+)?(\d+)\s*\+?[\s-]*(?:years?|yrs?)\b/i.exec(
      value,
    );
  if (explicit && explicit[1]) {
    return Number(explicit[1]);
  }
  const plus = /\b(\d+)\s*\+\s*(?:years?|yrs?)\b/i.exec(value);
  if (plus && plus[1]) {
    return Number(plus[1]);
  }
  const trailing =
    /(\d+)\s*\+?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:experience\s+)?(?:required|minimum|mandatory)\b/i.exec(
      value,
    );
  if (trailing && trailing[1]) {
    return Number(trailing[1]);
  }
  return null;
}

export function formatEmailBody(
  body: string,
  recruiterName: string,
  candidateName: string = 'Sarthak Kumbhar',
): string {
  let text = String(body || '').replace(/\r\n?/g, '\n').trim();
  const firstRecruiterName = recruiterName.trim().split(/\s+/)[0] || '';
  const fallbackGreetingName =
    !firstRecruiterName || /^(hiring|unknown|there)$/i.test(firstRecruiterName)
      ? 'there'
      : firstRecruiterName;

  const escapedCandidate = candidateName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const signoffPattern = new RegExp(
    `\\n*\\s*(?:best(?:\\s+regards)?|thanks|thank you|regards|warm regards|sincerely)[,!.]?\\s*\\n*\\s*(?:sarthak(?:\\s+kumbhar)?|${escapedCandidate})?\\s*$`,
    'i',
  );

  text = text
    .replace(/^(hi|hello|dear)\s+[^,\n]+[,\n]\s*/i, '')
    .replace(signoffPattern, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!text) {
    return `Hi ${fallbackGreetingName},\n\nBest,\n${candidateName}`;
  }

  return `Hi ${fallbackGreetingName},\n\n${text}\n\nBest,\n${candidateName}`;
}

function isSkillAllowed(skillKey: string, allowedSkills: readonly string[]): boolean {
  const lowerAllowed = allowedSkills.map((s) => s.toLowerCase());
  return lowerAllowed.some((allowed) => {
    if (skillKey === 'java') {
      return /\bjava\b(?!script)/i.test(allowed);
    }
    return allowed.includes(skillKey);
  });
}

export function findClichesAndPlaceholders(text: string): string[] {
  const issues: string[] = [];
  for (const { label, pattern } of CLICHE_PATTERNS) {
    if (pattern.test(text)) {
      issues.push(`Contains banned cliché: "${label}"`);
    }
  }
  for (const { label, pattern } of PLACEHOLDER_PATTERNS) {
    if (pattern.test(text)) {
      issues.push(`Contains unresolved placeholder: "${label}"`);
    }
  }
  return issues;
}

export function evaluateDraft(
  draft: OutreachDraft,
  profile: CandidateProfile,
): QualityGateResult {
  const issues: string[] = [];

  const subject = draft.email_subject.trim();
  const body = draft.email_body.trim();
  const linkedinNote = draft.linkedin_note.trim();

  const allText = `${subject}\n${body}\n${linkedinNote}`;
  const bodyAndNote = `${body}\n${linkedinNote}`;

  // 1. Cliché blocker & 2. Placeholder guard
  issues.push(...findClichesAndPlaceholders(allText));

  // 3. Length limits
  if (subject.length === 0) {
    issues.push('email_subject is empty');
  } else if (subject.length > EMAIL_SUBJECT_MAX_CHARS) {
    issues.push(`email_subject exceeds ${EMAIL_SUBJECT_MAX_CHARS} chars (${subject.length})`);
  }

  const bodyWords = countWords(body);
  if (bodyWords < EMAIL_BODY_MIN_WORDS) {
    issues.push(
      `email_body is too short (${bodyWords} words; minimum ${EMAIL_BODY_MIN_WORDS})`,
    );
  } else if (bodyWords > EMAIL_BODY_MAX_WORDS) {
    issues.push(`email_body exceeds ${EMAIL_BODY_MAX_WORDS} words (${bodyWords} words)`);
  }

  if (linkedinNote.length < LINKEDIN_NOTE_MIN_CHARS) {
    issues.push(
      `linkedin_note is too short (${linkedinNote.length} chars; minimum ${LINKEDIN_NOTE_MIN_CHARS})`,
    );
  } else if (linkedinNote.length > LINKEDIN_NOTE_MAX_CHARS) {
    issues.push(
      `linkedin_note exceeds ${LINKEDIN_NOTE_MAX_CHARS} chars (${linkedinNote.length} chars)`,
    );
  }

  const normalizedBody = body.replace(/\r\n?/g, '\n');
  if (!/^(hi|hello|dear)\s+[^,\n]+,\n\s*\n/i.test(normalizedBody)) {
    issues.push('email_body must start with "Hi <Name>,\\n\\n"');
  }
  if (!/\n\s*\n/.test(normalizedBody)) {
    issues.push('email_body must use blank lines between paragraphs');
  }
  const paragraphBlocks = normalizedBody
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean);
  if (paragraphBlocks.length < EMAIL_BODY_MIN_PARAGRAPH_BLOCKS) {
    issues.push(
      'email_body must use 3 short body paragraphs (hook, micro-story, close) separated by blank lines',
    );
  }
  if (!normalizedBody.endsWith(`Best,\n${profile.name}`)) {
    issues.push(`email_body must end with "Best,\\n${profile.name}"`);
  }

  // 4. Hallucination / unowned-skill guard
  for (const { label, skillKey, pattern } of UNOWNED_SKILL_PATTERNS) {
    if (isSkillAllowed(skillKey, profile.allowed_skills)) {
      continue;
    }
    if (pattern.test(bodyAndNote)) {
      issues.push(`Claims unowned skill not in profile.allowed_skills: "${label}"`);
    }
  }

  // 5. Proof-point anchor check
  const lowerBodyAndNote = bodyAndNote.toLowerCase();
  const hasProofPoint = PROOF_POINTS.some((anchor) => lowerBodyAndNote.includes(anchor));
  if (!hasProofPoint) {
    issues.push(
      `Missing genuine proof-point anchor (need one of: ${PROOF_POINTS.join(', ')})`,
    );
  }

  return {
    passed: issues.length === 0,
    issues,
  };
}
