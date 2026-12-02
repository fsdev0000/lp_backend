import {
  CourseNotEntitledError,
  NotFoundError,
  StepLockedError,
} from '../../domain/errors/CourseDomainError';
import {
  ICourseRepository,
  IEnrollmentRepository,
  IResetWorkbookRepository,
  ResetWorkbookState,
} from '../../domain/repositories/interfaces';
import { hasActiveEntitlement, normalizeEmail } from '../../domain/rules/courseRules';
import {
  assertStageCompleteOrThrow,
  computeOpenSteps,
  computeResetPercent,
  extractStageWorksheetPayload,
  normalizeCompletedSteps,
  normalizeLastStep,
  parseStageParam,
  RESET_COURSE_KEY,
  RESET_STEPS,
  ResetStageNumber,
  ResetStep,
  sanitizeNotes,
  sanitizeStageAnswers,
  STAGE_NOTE_KEYS,
  stageStepName,
  stepToStageNumber,
} from '../../domain/rules/resetWorksheetRules';

interface StoredProgressMeta {
  lastStep?: unknown;
  completedSteps?: unknown;
}

export function buildResetProgressSnapshot(state: ResetWorkbookState | null) {
  const formData = (state?.formData || {}) as Record<string, unknown>;
  const personalNotes = (state?.personalNotes || {}) as Record<string, unknown>;
  const rawProgress = (formData._progress && typeof formData._progress === 'object'
    ? formData._progress
    : {}) as StoredProgressMeta;

  const completedSteps = normalizeCompletedSteps(rawProgress.completedSteps);
  const openSteps = computeOpenSteps(completedSteps);
  const rawLastStep = normalizeLastStep(rawProgress.lastStep);
  const lastStep: ResetStep = openSteps.includes(rawLastStep)
    ? rawLastStep
    : openSteps[openSteps.length - 1];

  const worksheets = {
    'stage-1': extractStageWorksheetPayload(1, formData, personalNotes),
    'stage-2': extractStageWorksheetPayload(2, formData, personalNotes),
    'stage-3': extractStageWorksheetPayload(3, formData, personalNotes),
    'stage-4': extractStageWorksheetPayload(4, formData, personalNotes),
  };

  const planMeta =
    formData._plan && typeof formData._plan === 'object'
      ? (formData._plan as Record<string, unknown>)
      : null;

  const reviewMeta =
    formData._review && typeof formData._review === 'object'
      ? (formData._review as Record<string, unknown>)
      : null;

  return {
    courseKey: RESET_COURSE_KEY,
    submissionRef: state?.submissionRef ?? null,
    lastStep,
    completedSteps,
    openSteps,
    percent: computeResetPercent(completedSteps),
    worksheets,
    plan: {
      status: typeof planMeta?.status === 'string' ? planMeta.status : 'not_started',
      generatedAt: typeof planMeta?.generatedAt === 'string' ? planMeta.generatedAt : null,
      answers:
        planMeta?.answers && typeof planMeta.answers === 'object'
          ? (planMeta.answers as Record<string, unknown>)
          : null,
      generatedPlan:
        planMeta?.generatedPlan && typeof planMeta.generatedPlan === 'object'
          ? (planMeta.generatedPlan as Record<string, unknown>)
          : null,
    },
    review: {
      status: typeof reviewMeta?.status === 'string' ? reviewMeta.status : 'not_started',
      submittedAt: typeof reviewMeta?.submittedAt === 'string' ? reviewMeta.submittedAt : null,
      answers:
        reviewMeta?.answers && typeof reviewMeta.answers === 'object'
          ? (reviewMeta.answers as Record<string, unknown>)
          : null,
      bookingRef: typeof reviewMeta?.bookingRef === 'string' ? reviewMeta.bookingRef : null,
    },
    lastSavedAt: state?.lastSavedAt ? state.lastSavedAt.toISOString() : null,
  };
}

export async function resolveEntitledParticipant(
  courseRepo: ICourseRepository,
  enrollmentRepo: IEnrollmentRepository,
  rawEmail: string
) {
  const email = normalizeEmail(rawEmail);
  const course = await courseRepo.findBySlug(RESET_COURSE_KEY);
  if (!course || course.status !== 'PUBLISHED') {
    throw new NotFoundError('Course not found.');
  }

  const enrollment = await enrollmentRepo.findByCourseAndEmail(course.id, email);
  if (!hasActiveEntitlement(enrollment) || !enrollment) {
    throw new CourseNotEntitledError();
  }

  return { email, enrollment };
}

function deriveCurrentStageNumber(completedSteps: readonly ResetStep[], lastStep: ResetStep): number {
  const openSteps = computeOpenSteps(completedSteps);
  const target = openSteps.includes(lastStep) ? lastStep : openSteps[openSteps.length - 1];
  const fromLast = stepToStageNumber(target);
  if (fromLast) return fromLast;
  if (target === 'closing') return 4;
  return 1;
}

export class GetResetProgressUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly resetWorkbookRepo: IResetWorkbookRepository
  ) {}

  async execute(rawEmail: string) {
    const { email } = await resolveEntitledParticipant(
      this.courseRepo,
      this.enrollmentRepo,
      rawEmail
    );
    const state = await this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email);
    return buildResetProgressSnapshot(state);
  }
}

export class RecordResetProgressUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly resetWorkbookRepo: IResetWorkbookRepository
  ) {}

  async execute(input: { email: string; step: ResetStep; event: 'opened' | 'completed' }) {
    const { email, enrollment } = await resolveEntitledParticipant(
      this.courseRepo,
      this.enrollmentRepo,
      input.email
    );

    const existing = await this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email);
    const formData: Record<string, unknown> = { ...(existing?.formData || {}) };
    const personalNotes: Record<string, unknown> = { ...(existing?.personalNotes || {}) };

    const rawProgress = (formData._progress && typeof formData._progress === 'object'
      ? formData._progress
      : {}) as StoredProgressMeta;

    let completedSteps = normalizeCompletedSteps(rawProgress.completedSteps);
    let lastStep = normalizeLastStep(rawProgress.lastStep);
    const openSteps = computeOpenSteps(completedSteps);

    if (!openSteps.includes(input.step)) {
      throw new StepLockedError(input.step);
    }

    if (input.event === 'opened') {
      lastStep = input.step;
    } else {
      const stageNum = stepToStageNumber(input.step);
      if (stageNum) {
        const extracted = extractStageWorksheetPayload(stageNum, formData, personalNotes);
        assertStageCompleteOrThrow(stageNum, extracted.answers);
      }

      if (!completedSteps.includes(input.step)) {
        completedSteps = RESET_STEPS.filter(
          (s) => s === input.step || completedSteps.includes(s)
        );
      }
      const nextOpen = computeOpenSteps(completedSteps);
      lastStep = nextOpen.includes(input.step) ? input.step : lastStep;
    }

    const updatedFormData: Record<string, unknown> = {
      ...formData,
      _progress: {
        lastStep,
        completedSteps,
      },
    };

    const allDone = RESET_STEPS.every((s) => completedSteps.includes(s));
    const saved = await this.resetWorkbookRepo.upsertByEmail({
      courseKey: RESET_COURSE_KEY,
      email,
      fullName: enrollment.fullName ?? undefined,
      company: enrollment.company ?? undefined,
      status: allDone ? 'submitted' : existing?.status || 'draft',
      currentStage: deriveCurrentStageNumber(completedSteps, lastStep),
      formData: updatedFormData,
      personalNotes,
      submittedAt: allDone && !existing?.submittedAt ? new Date() : existing?.submittedAt ?? null,
    });

    return buildResetProgressSnapshot(saved);
  }
}

export class SaveResetWorksheetUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly resetWorkbookRepo: IResetWorkbookRepository
  ) {}

  async execute(input: {
    email: string;
    stageRaw: string;
    answers: Record<string, unknown>;
    notes?: string;
    final: boolean;
  }) {
    const stage: ResetStageNumber = parseStageParam(input.stageRaw);
    const step = stageStepName(stage);

    const { email, enrollment } = await resolveEntitledParticipant(
      this.courseRepo,
      this.enrollmentRepo,
      input.email
    );

    const existing = await this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email);
    const formData: Record<string, unknown> = { ...(existing?.formData || {}) };
    const personalNotes: Record<string, unknown> = { ...(existing?.personalNotes || {}) };

    const rawProgress = (formData._progress && typeof formData._progress === 'object'
      ? formData._progress
      : {}) as StoredProgressMeta;

    let completedSteps = normalizeCompletedSteps(rawProgress.completedSteps);
    const openSteps = computeOpenSteps(completedSteps);

    if (!openSteps.includes(step)) {
      throw new StepLockedError(step);
    }

    const sanitizedAnswers = sanitizeStageAnswers(stage, input.answers);
    const sanitizedNotes = sanitizeNotes(input.notes);

    const mergedFormData: Record<string, unknown> = {
      ...formData,
      ...sanitizedAnswers,
    };

    const mergedNotes: Record<string, unknown> = {
      ...personalNotes,
    };
    if (sanitizedNotes !== undefined) {
      mergedNotes[STAGE_NOTE_KEYS[stage]] = sanitizedNotes;
    }

    if (input.final) {
      const stagePayload = extractStageWorksheetPayload(stage, mergedFormData, mergedNotes);
      assertStageCompleteOrThrow(stage, stagePayload.answers);
      if (!completedSteps.includes(step)) {
        completedSteps = RESET_STEPS.filter((s) => s === step || completedSteps.includes(s));
      }
    }

    const updatedOpen = computeOpenSteps(completedSteps);
    const currentLast = normalizeLastStep(rawProgress.lastStep);
    const lastStep: ResetStep = input.final
      ? updatedOpen[Math.min(updatedOpen.length - 1, RESET_STEPS.indexOf(step) + 1)]
      : step;

    mergedFormData._progress = {
      lastStep: updatedOpen.includes(lastStep) ? lastStep : currentLast,
      completedSteps,
    };

    const allStagesComplete = (['stage-1', 'stage-2', 'stage-3', 'stage-4'] as ResetStep[]).every(
      (s) => completedSteps.includes(s)
    );

    const saved = await this.resetWorkbookRepo.upsertByEmail({
      courseKey: RESET_COURSE_KEY,
      email,
      fullName: enrollment.fullName ?? undefined,
      company: enrollment.company ?? undefined,
      status: allStagesComplete ? 'submitted' : existing?.status || 'draft',
      currentStage: stage,
      formData: mergedFormData,
      personalNotes: mergedNotes,
      submittedAt:
        allStagesComplete && !existing?.submittedAt ? new Date() : existing?.submittedAt ?? null,
    });

    return buildResetProgressSnapshot(saved);
  }
}
