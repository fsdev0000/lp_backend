import { MissingRequiredFieldsError, ValidationError } from '../errors/CourseDomainError';
import { MAX_FIELD_LENGTH, stripHtmlToPlainText } from './resetWorksheetRules';

export const PLAN_QUESTION_KEYS = [
  'q1',
  'q2',
  'q3',
  'q4',
  'q5',
  'q6',
  'q7',
  'q8',
  'q9',
  'q10',
] as const;

export type PlanQuestionKey = (typeof PLAN_QUESTION_KEYS)[number];

export type PlanQ6Normalized =
  | { notApplicable: true }
  | { obstacle: string; response: string };

export type PlanOptionalTextNormalized = { notApplicable: true } | string;

export interface PlanAnswersRecord {
  q1?: string;
  q2?: string;
  q3?: string;
  q4?: string;
  q5?: string;
  q6?: PlanQ6Normalized;
  q7?: PlanOptionalTextNormalized;
  q8?: PlanOptionalTextNormalized;
  q9?: string;
  q10?: string;
}

export interface GeneratedResetPlan {
  locale: 'en' | 'nl';
  generatedAt: string;
  commitment: string;
  routine: string;
  minimumVersion: string;
  ifThen: string | null;
  whereApplied: string;
  fourWeekRhythm: Array<{ week: string; title: string; focus: string }>;
  tracker: Array<{ day: number; completed: boolean }>;
}

export const REVIEW_Q2_OPTIONS = [
  'never',
  'occasionally',
  'aboutHalf',
  'most',
  'almostEvery',
] as const;

export const REVIEW_Q8_OPTIONS = [
  'continue',
  'adjust',
  'applyElsewhere',
  'stopForNow',
] as const;

export const REVIEW_Q9_OPTIONS = ['yes', 'no'] as const;

export const REVIEW_TOPICS = [
  'disciplineRole',
  'focusPriorities',
  'teamDiscipline',
  'businessExecution',
  'extendChange',
  'missingPieces',
  'otherBusiness',
] as const;

export type ReviewTopic = (typeof REVIEW_TOPICS)[number];

export interface ReviewSubmissionPayload {
  q1?: string;
  q2?: string;
  q3?: string;
  q4?: string;
  q5?: string;
  q6?: string;
  q7?: string;
  q8?: string;
  q9?: string;
  topic?: string;
  goal?: string;
  slotStart?: string;
  timezone?: string;
  locale?: string;
}

export function normalizeCourseLocale(raw?: unknown): 'en' | 'nl' {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .startsWith('nl')
    ? 'nl'
    : 'en';
}

function isNotApplicableFlag(val: unknown): boolean {
  if (val === 'notApplicable' || val === 'not_applicable') return true;
  if (val && typeof val === 'object' && (val as any).notApplicable === true) return true;
  return false;
}

function sanitizePlainLimit(key: string, raw: string): string {
  const plain = stripHtmlToPlainText(raw);
  if (plain.length > MAX_FIELD_LENGTH) {
    throw new ValidationError(
      `Answer for "${key}" exceeds the ${MAX_FIELD_LENGTH}-character plain text limit.`,
      { field: key, maxLength: MAX_FIELD_LENGTH }
    );
  }
  return plain;
}

export function normalizePlanAnswers(raw: Record<string, unknown>): PlanAnswersRecord {
  const out: PlanAnswersRecord = {};

  for (const key of ['q1', 'q2', 'q3', 'q4', 'q5', 'q9', 'q10'] as const) {
    if (key in raw) {
      const val = raw[key];
      out[key] = val === undefined || val === null ? '' : sanitizePlainLimit(key, String(val));
    }
  }

  for (const key of ['q7', 'q8'] as const) {
    if (key in raw) {
      const val = raw[key];
      if (isNotApplicableFlag(val)) {
        out[key] = { notApplicable: true };
      } else if (val === undefined || val === null) {
        out[key] = '';
      } else {
        out[key] = sanitizePlainLimit(key, String(val));
      }
    }
  }

  if ('q6' in raw) {
    const val = raw.q6;
    if (isNotApplicableFlag(val)) {
      out.q6 = { notApplicable: true };
    } else if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      out.q6 = {
        obstacle: obj.obstacle !== undefined && obj.obstacle !== null ? sanitizePlainLimit('q6.obstacle', String(obj.obstacle)) : '',
        response: obj.response !== undefined && obj.response !== null ? sanitizePlainLimit('q6.response', String(obj.response)) : '',
      };
    }
  }

  return out;
}

export function validatePlanForGeneration(
  answers: PlanAnswersRecord,
  consentAccepted: boolean
): void {
  const missingKeys: string[] = [];

  if (!consentAccepted) {
    missingKeys.push('consent');
  }

  for (const key of ['q1', 'q2', 'q3', 'q4', 'q5'] as const) {
    const val = answers[key];
    if (typeof val !== 'string' || val.trim().length === 0) {
      missingKeys.push(key);
    }
  }

  // q6: { obstacle, response } or { notApplicable: true }
  const q6 = answers.q6;
  if (!q6) {
    missingKeys.push('q6');
  } else if (!('notApplicable' in q6)) {
    if (!q6.obstacle || q6.obstacle.trim().length === 0 || !q6.response || q6.response.trim().length === 0) {
      missingKeys.push('q6');
    }
  }

  // q7 & q8: non-empty string or { notApplicable: true }
  for (const key of ['q7', 'q8'] as const) {
    const val = answers[key];
    if (!val) {
      missingKeys.push(key);
    } else if (typeof val === 'string' && val.trim().length === 0) {
      missingKeys.push(key);
    }
  }

  for (const key of ['q9', 'q10'] as const) {
    const val = answers[key];
    if (typeof val !== 'string' || val.trim().length === 0) {
      missingKeys.push(key);
    }
  }

  if (missingKeys.length > 0) {
    throw new MissingRequiredFieldsError(
      missingKeys,
      'Please accept the consent notice and complete all required 30-Day Plan answers.'
    );
  }
}

export function buildRuleBased30DayPlan(
  answers: PlanAnswersRecord,
  locale: 'en' | 'nl',
  generatedAt: Date = new Date()
): GeneratedResetPlan {
  const isNl = locale === 'nl';
  const commitment = String(answers.q1 || '').trim();
  const routine = String(answers.q4 || '').trim();
  const minimumVersion = String(answers.q5 || '').trim();

  let ifThen: string | null = null;
  if (answers.q6 && !('notApplicable' in answers.q6)) {
    ifThen = isNl
      ? `Als ${answers.q6.obstacle.trim()} gebeurt, dan zal ik ${answers.q6.response.trim()}.`
      : `If ${answers.q6.obstacle.trim()} happens, I will ${answers.q6.response.trim()}.`;
  }

  let whereApplied: string;
  if (!answers.q7 || (typeof answers.q7 === 'object' && answers.q7.notApplicable)) {
    whereApplied = isNl ? 'Dagelijks leven' : 'Daily life';
  } else {
    whereApplied = String(answers.q7).trim();
  }

  const fourWeekRhythm = isNl
    ? [
        {
          week: 'Week 1',
          title: 'Begin',
          focus: 'oefen de actie met de routine die je in de masterclass koos en noteer elke poging.',
        },
        {
          week: 'Week 2',
          title: 'Herhaal',
          focus: 'ga door in de geplande frequentie en gebruik de kleinste versie wanneer dat nodig is.',
        },
        {
          week: 'Week 3',
          title: 'Blijf consequent',
          focus: 'merk triggers op, gebruik je eigen reactie op obstakels en keer na een tegenslag terug naar de routine.',
        },
        {
          week: 'Week 4',
          title: 'Evalueer',
          focus: 'blijf oefenen en bereid je voor om op dag 30 het bewijs te beoordelen.',
        },
      ]
    : [
        {
          week: 'Week 1',
          title: 'Start',
          focus: 'practise the action using the routine chosen in the masterclass and record each attempt.',
        },
        {
          week: 'Week 2',
          title: 'Repeat',
          focus: 'continue at the planned frequency and use the minimum version when needed.',
        },
        {
          week: 'Week 3',
          title: 'Stay consistent',
          focus: 'notice triggers, use your own obstacle response and return to the routine after a setback.',
        },
        {
          week: 'Week 4',
          title: 'Review',
          focus: 'continue practising and prepare to assess the evidence at Day 30.',
        },
      ];

  const tracker = Array.from({ length: 30 }, (_, idx) => ({ day: idx + 1, completed: false }));

  return {
    locale,
    generatedAt: generatedAt.toISOString(),
    commitment,
    routine,
    minimumVersion,
    ifThen,
    whereApplied,
    fourWeekRhythm,
    tracker,
  };
}

export function normalizeReviewDraft(raw: Record<string, unknown>): ReviewSubmissionPayload {
  const out: ReviewSubmissionPayload = {};
  for (const key of ['q1', 'q3', 'q4', 'q5', 'q6', 'q7', 'goal'] as const) {
    if (raw[key] !== undefined && raw[key] !== null) {
      out[key] = sanitizePlainLimit(key, String(raw[key]));
    }
  }
  for (const key of ['q2', 'q8', 'q9', 'topic', 'slotStart', 'timezone', 'locale'] as const) {
    if (raw[key] !== undefined && raw[key] !== null) {
      out[key] = String(raw[key]).trim();
    }
  }
  return out;
}

export function isValidIsoWithTimezone(value: string): boolean {
  const trimmed = String(value || '').trim();
  if (!trimmed) return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    return false;
  }
  return !Number.isNaN(Date.parse(trimmed));
}

export function validateReviewForSubmission(input: ReviewSubmissionPayload): void {
  const missingKeys: string[] = [];

  for (const key of ['q1', 'q3', 'q4', 'q5', 'q6', 'q7'] as const) {
    const val = input[key];
    if (!val || val.trim().length === 0) {
      missingKeys.push(key);
    }
  }

  if (!input.q2 || !(REVIEW_Q2_OPTIONS as readonly string[]).includes(input.q2)) {
    missingKeys.push('q2');
  }
  if (!input.q8 || !(REVIEW_Q8_OPTIONS as readonly string[]).includes(input.q8)) {
    missingKeys.push('q8');
  }
  if (!input.q9 || !(REVIEW_Q9_OPTIONS as readonly string[]).includes(input.q9)) {
    missingKeys.push('q9');
  }

  if (input.q9 === 'yes') {
    if (!input.topic || !(REVIEW_TOPICS as readonly string[]).includes(input.topic)) {
      missingKeys.push('topic');
    }
    if (!input.goal || input.goal.trim().length === 0) {
      missingKeys.push('goal');
    }
    if (!input.slotStart || !isValidIsoWithTimezone(input.slotStart)) {
      missingKeys.push('slotStart');
    }
  }

  if (missingKeys.length > 0) {
    throw new MissingRequiredFieldsError(
      missingKeys,
      'Please complete all required Day 30 review fields.'
    );
  }
}
