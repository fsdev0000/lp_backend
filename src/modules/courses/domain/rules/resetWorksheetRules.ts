import { MissingRequiredFieldsError, ValidationError } from '../errors/CourseDomainError';

export const RESET_COURSE_KEY = 'reset-by-discipline' as const;

export const RESET_STEPS = [
  'orientation',
  'stage-1',
  'stage-2',
  'stage-3',
  'stage-4',
  'closing',
] as const;

export type ResetStep = (typeof RESET_STEPS)[number];
export type ResetStageNumber = 1 | 2 | 3 | 4;

export const MAX_FIELD_LENGTH = 2000;
export const MAX_NOTES_LENGTH = 5000;

export interface ResetFieldDefinition {
  key: string;
  label: string;
}

export const RESET_STAGE_FIELDS: Record<ResetStageNumber, readonly ResetFieldDefinition[]> = {
  1: [
    { key: 'focusArea', label: 'The life or work area I want to focus on' },
    { key: 'currentPattern', label: 'My current pattern and its cost' },
    { key: 'sevenDayAction', label: 'One small, realistic action to repeat for 7 days' },
  ],
  2: [
    { key: 'chosenAction', label: 'My chosen action from Stage 1' },
    { key: 'routineWhen', label: 'Routine / when I will do it' },
    { key: 'routineWhere', label: 'Where I will do it' },
    { key: 'minimumVersion', label: 'My minimum manageable version' },
    { key: 'reviewPoint', label: 'My review point' },
    { key: 'likelyObstacle', label: 'Likely obstacle / where effort drops' },
    { key: 'obstacleResponse', label: 'My response when this happens' },
  ],
  3: [
    { key: 'timeLeaks', label: 'My time leaks / where attention is being lost' },
    { key: 'priority1', label: 'Weekly priority 1' },
    { key: 'priority2', label: 'Weekly priority 2' },
    { key: 'priority3', label: 'Weekly priority 3' },
    { key: 'trigger', label: 'The trigger I notice' },
    { key: 'alternativeResponse', label: 'The alternative response I choose' },
    { key: 'futureDirection', label: 'My future direction: physical, mental, financial and personal standards' },
  ],
  4: [
    { key: 'setback', label: 'A setback I can learn from' },
    { key: 'betterResponse', label: 'My better response next time' },
    { key: 'standard', label: 'The leadership / personal standard I choose' },
    { key: 'demonstratingAction', label: 'A concrete action that demonstrates it' },
  ],
};

export const STAGE_NOTE_KEYS: Record<ResetStageNumber, string> = {
  1: 'stage1_notes',
  2: 'stage2_notes',
  3: 'stage3_notes',
  4: 'stage4_notes',
};

export function parseStageParam(raw: string): ResetStageNumber {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^stage-/, '');
  if (cleaned === '1' || cleaned === '2' || cleaned === '3' || cleaned === '4') {
    return Number(cleaned) as ResetStageNumber;
  }
  throw new ValidationError('Invalid stage parameter. Expected 1, 2, 3, or 4 (or stage-1..stage-4).');
}

export function stageStepName(stage: ResetStageNumber): ResetStep {
  return `stage-${stage}` as ResetStep;
}

export function stepToStageNumber(step: ResetStep): ResetStageNumber | null {
  if (step === 'stage-1') return 1;
  if (step === 'stage-2') return 2;
  if (step === 'stage-3') return 3;
  if (step === 'stage-4') return 4;
  return null;
}

export function stripHtmlToPlainText(raw: string): string {
  return String(raw || '')
    .replace(/<[^>]*>/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
}

export function normalizeCompletedSteps(rawSteps: unknown): ResetStep[] {
  if (!Array.isArray(rawSteps)) return [];
  const valid = new Set<ResetStep>();
  for (const item of rawSteps) {
    if (typeof item === 'string' && (RESET_STEPS as readonly string[]).includes(item)) {
      valid.add(item as ResetStep);
    }
  }
  return RESET_STEPS.filter((s) => valid.has(s));
}

export function normalizeLastStep(rawStep: unknown): ResetStep {
  if (typeof rawStep === 'string' && (RESET_STEPS as readonly string[]).includes(rawStep)) {
    return rawStep as ResetStep;
  }
  return 'orientation';
}

export function computeOpenSteps(completedSteps: readonly ResetStep[]): ResetStep[] {
  const completedSet = new Set<ResetStep>(completedSteps);
  const open: ResetStep[] = ['orientation'];
  for (let i = 1; i < RESET_STEPS.length; i += 1) {
    if (completedSet.has(RESET_STEPS[i - 1])) {
      open.push(RESET_STEPS[i]);
    } else {
      break;
    }
  }
  return open;
}

export function computeResetPercent(completedSteps: readonly ResetStep[]): number {
  const completedCount = new Set(completedSteps).size;
  return Math.round((completedCount / RESET_STEPS.length) * 100);
}

export function sanitizeStageAnswers(
  stage: ResetStageNumber,
  rawAnswers: Record<string, unknown>
): Record<string, string> {
  const defs = RESET_STAGE_FIELDS[stage];
  const allowedKeys = new Set(defs.map((d) => d.key));
  const cleaned: Record<string, string> = {};

  for (const [key, value] of Object.entries(rawAnswers || {})) {
    if (!allowedKeys.has(key)) continue;
    if (value === undefined || value === null) {
      cleaned[key] = '';
      continue;
    }
    const plain = stripHtmlToPlainText(String(value));
    if (plain.length > MAX_FIELD_LENGTH) {
      throw new ValidationError(
        `Answer for "${key}" exceeds the ${MAX_FIELD_LENGTH}-character plain text limit.`,
        { field: key, maxLength: MAX_FIELD_LENGTH }
      );
    }
    cleaned[key] = plain;
  }

  return cleaned;
}

export function sanitizeNotes(rawNotes?: string | null): string | undefined {
  if (rawNotes === undefined || rawNotes === null) return undefined;
  const plain = stripHtmlToPlainText(String(rawNotes));
  if (plain.length > MAX_NOTES_LENGTH) {
    throw new ValidationError(
      `Notes exceed the ${MAX_NOTES_LENGTH}-character plain text limit.`,
      { field: 'notes', maxLength: MAX_NOTES_LENGTH }
    );
  }
  return plain;
}

export function findMissingStageKeys(
  stage: ResetStageNumber,
  stageAnswers: Record<string, string>
): string[] {
  const defs = RESET_STAGE_FIELDS[stage];
  const missing: string[] = [];
  for (const def of defs) {
    const val = stageAnswers[def.key];
    if (!val || val.trim().length === 0) {
      missing.push(def.key);
    }
  }
  return missing;
}

export function assertStageCompleteOrThrow(
  stage: ResetStageNumber,
  stageAnswers: Record<string, string>
): void {
  const missing = findMissingStageKeys(stage, stageAnswers);
  if (missing.length > 0) {
    throw new MissingRequiredFieldsError(missing);
  }
}

export function extractStageWorksheetPayload(
  stage: ResetStageNumber,
  formData: Record<string, unknown>,
  personalNotes: Record<string, unknown>
): { answers: Record<string, string>; notes: string } {
  const defs = RESET_STAGE_FIELDS[stage];
  const answers: Record<string, string> = {};
  for (const def of defs) {
    const raw = formData[def.key];
    answers[def.key] = typeof raw === 'string' ? raw : '';
  }
  const noteKey = STAGE_NOTE_KEYS[stage];
  const rawNote = personalNotes[noteKey];
  const notes = typeof rawNote === 'string' ? rawNote : '';
  return { answers, notes };
}
