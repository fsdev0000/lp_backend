import { IResetAfterCourseAdapter } from '../adapters/interfaces';
import {
  CourseNotCompletedError,
  NotFoundError,
  ReviewAlreadySubmittedError,
} from '../../domain/errors/CourseDomainError';
import {
  ICourseRepository,
  IEnrollmentRepository,
  IResetWorkbookRepository,
} from '../../domain/repositories/interfaces';
import {
  buildRuleBased30DayPlan,
  GeneratedResetPlan,
  normalizeCourseLocale,
  normalizePlanAnswers,
  normalizeReviewDraft,
  PlanAnswersRecord,
  ReviewSubmissionPayload,
  validatePlanForGeneration,
  validateReviewForSubmission,
} from '../../domain/rules/resetPlanReviewRules';
import { normalizeCompletedSteps, RESET_COURSE_KEY } from '../../domain/rules/resetWorksheetRules';
import { resolveEntitledParticipant } from './resetProgressUseCases';
import { generateReset30DayPlanPdf } from '../../../../services/masterclassPdfService';

interface StoredPlanMeta {
  status?: string;
  locale?: 'en' | 'nl';
  generatedAt?: string | null;
  consentAuditId?: string | null;
  scheduledReminderId?: string | null;
  answers?: PlanAnswersRecord;
  generatedPlan?: GeneratedResetPlan | null;
}

interface StoredReviewMeta {
  status?: string;
  submittedAt?: string | null;
  answers?: ReviewSubmissionPayload;
  bookingRef?: string | null;
  slotTime?: string | null;
  meetingLink?: string | null;
}

function mergePlanAnswers(
  existing: PlanAnswersRecord | undefined,
  incoming: PlanAnswersRecord
): PlanAnswersRecord {
  return { ...(existing || {}), ...incoming };
}

function assertClosingStepCompleted(formData: Record<string, unknown>): void {
  const rawProgress =
    formData._progress && typeof formData._progress === 'object'
      ? (formData._progress as { completedSteps?: unknown })
      : {};
  const completedSteps = normalizeCompletedSteps(rawProgress.completedSteps);
  if (!completedSteps.includes('closing')) {
    throw new CourseNotCompletedError();
  }
}

export class SaveResetPlanDraftUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly resetWorkbookRepo: IResetWorkbookRepository
  ) {}

  async execute(input: { email: string; answers: Record<string, unknown>; locale?: string }) {
    const { email, enrollment } = await resolveEntitledParticipant(
      this.courseRepo,
      this.enrollmentRepo,
      input.email
    );
    const existing = await this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email);
    const formData: Record<string, unknown> = { ...(existing?.formData || {}) };
    assertClosingStepCompleted(formData);
    const existingPlan = ((formData._plan && typeof formData._plan === 'object' ? formData._plan : {}) ||
      {}) as StoredPlanMeta;

    const normalized = normalizePlanAnswers(input.answers || {});
    const mergedAnswers = mergePlanAnswers(existingPlan.answers, normalized);

    const updatedPlan: StoredPlanMeta = {
      ...existingPlan,
      status: existingPlan.status === 'generated' ? 'generated' : 'draft',
      locale: normalizeCourseLocale(input.locale ?? existingPlan.locale),
      answers: mergedAnswers,
    };

    const saved = await this.resetWorkbookRepo.upsertByEmail({
      courseKey: RESET_COURSE_KEY,
      email,
      fullName: enrollment.fullName ?? undefined,
      company: enrollment.company ?? undefined,
      status: existing?.status || 'draft',
      currentStage: existing?.currentStage || 4,
      formData: { ...formData, _plan: updatedPlan },
      personalNotes: existing?.personalNotes || {},
      submittedAt: existing?.submittedAt ?? null,
    });

    const savedPlan = (saved.formData._plan || updatedPlan) as StoredPlanMeta;
    return {
      status: savedPlan.status || 'draft',
      answers: savedPlan.answers || {},
      generatedPlan: savedPlan.generatedPlan ?? null,
      lastSavedAt: saved.lastSavedAt.toISOString(),
    };
  }
}

export class GenerateResetPlanUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly resetWorkbookRepo: IResetWorkbookRepository,
    private readonly afterCourseAdapter: IResetAfterCourseAdapter
  ) {}

  async execute(input: {
    email: string;
    answers: Record<string, unknown>;
    consent: boolean;
    consentTextVersion?: string;
    locale?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }) {
    const { email, enrollment } = await resolveEntitledParticipant(
      this.courseRepo,
      this.enrollmentRepo,
      input.email
    );

    const existing = await this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email);
    const formData: Record<string, unknown> = { ...(existing?.formData || {}) };
    assertClosingStepCompleted(formData);
    const existingPlan = ((formData._plan && typeof formData._plan === 'object' ? formData._plan : {}) ||
      {}) as StoredPlanMeta;

    const incomingAnswers = normalizePlanAnswers(input.answers || {});
    const mergedAnswers = mergePlanAnswers(existingPlan.answers, incomingAnswers);
    validatePlanForGeneration(mergedAnswers, input.consent);

    const locale = normalizeCourseLocale(input.locale ?? existingPlan.locale);
    const generatedAt = new Date();
    const consentAudit = await this.afterCourseAdapter.recordPlanConsentAudit({
      email,
      consentTextVersion: input.consentTextVersion || 'reset-30-day-plan-not-reviewed-by-lionel-v1',
      acceptedAt: generatedAt,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    });

    const plan = buildRuleBased30DayPlan(mergedAnswers, locale, generatedAt);
    const fullName = enrollment.fullName || existing?.fullName || 'Reset Participant';
    const pdfBuffer = generateReset30DayPlanPdf({
      participantName: fullName,
      email,
      locale,
      generatedAt: plan.generatedAt,
      commitment: plan.commitment,
      routine: plan.routine,
      minimumVersion: plan.minimumVersion,
      ifThen: plan.ifThen,
      whereApplied: plan.whereApplied,
      fourWeekRhythm: plan.fourWeekRhythm,
      trackerDaysCount: plan.tracker.length,
    });

    const reminder = await this.afterCourseAdapter.upsertDay30Reminder({
      email,
      fullName,
      locale,
      generatedAt,
      submissionRef: existing?.submissionRef ?? null,
    });

    await this.afterCourseAdapter.sendPlanEmailWithPdf({
      email,
      fullName,
      locale,
      plan,
      pdfBuffer,
    });

    const updatedPlan: StoredPlanMeta = {
      status: 'generated',
      locale,
      generatedAt: plan.generatedAt,
      consentAuditId: consentAudit.id,
      scheduledReminderId: reminder.scheduledEmailId,
      answers: mergedAnswers,
      generatedPlan: plan,
    };

    await this.resetWorkbookRepo.upsertByEmail({
      courseKey: RESET_COURSE_KEY,
      email,
      fullName: enrollment.fullName ?? undefined,
      company: enrollment.company ?? undefined,
      status: existing?.status || 'draft',
      currentStage: existing?.currentStage || 4,
      formData: { ...formData, _plan: updatedPlan },
      personalNotes: existing?.personalNotes || {},
      submittedAt: existing?.submittedAt ?? null,
    });

    return {
      status: 'generated',
      answers: mergedAnswers,
      plan,
      consentAuditId: consentAudit.id,
      scheduledReminderId: reminder.scheduledEmailId,
      reminderSendAt: reminder.sendAt.toISOString(),
    };
  }
}

export class GetResetPlanUseCase {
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
    const existing = await this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email);
    const planMeta = (existing?.formData?._plan || {}) as StoredPlanMeta;
    return {
      status: planMeta.status || 'not_started',
      answers: planMeta.answers || null,
      plan: planMeta.generatedPlan || null,
      generatedAt: planMeta.generatedAt || null,
    };
  }
}

export class GetResetPlanPdfUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly resetWorkbookRepo: IResetWorkbookRepository
  ) {}

  async execute(rawEmail: string) {
    const { email, enrollment } = await resolveEntitledParticipant(
      this.courseRepo,
      this.enrollmentRepo,
      rawEmail
    );
    const existing = await this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email);
    const planMeta = (existing?.formData?._plan || {}) as StoredPlanMeta;
    if (!planMeta.generatedPlan) {
      throw new NotFoundError('No generated 30-Day Plan found for this participant.');
    }
    const plan = planMeta.generatedPlan;
    const buffer = generateReset30DayPlanPdf({
      participantName: enrollment.fullName || existing?.fullName || 'Reset Participant',
      email,
      locale: plan.locale || 'en',
      generatedAt: plan.generatedAt,
      commitment: plan.commitment,
      routine: plan.routine,
      minimumVersion: plan.minimumVersion,
      ifThen: plan.ifThen,
      whereApplied: plan.whereApplied,
      fourWeekRhythm: plan.fourWeekRhythm,
      trackerDaysCount: plan.tracker?.length || 30,
    });
    return { buffer, filename: 'Reset-by-Discipline-30-Day-Plan.pdf' };
  }
}

export class SaveResetReviewDraftUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly resetWorkbookRepo: IResetWorkbookRepository
  ) {}

  async execute(input: { email: string; body: Record<string, unknown> }) {
    const { email, enrollment } = await resolveEntitledParticipant(
      this.courseRepo,
      this.enrollmentRepo,
      input.email
    );
    const existing = await this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email);
    const formData: Record<string, unknown> = { ...(existing?.formData || {}) };
    const existingReview = ((formData._review && typeof formData._review === 'object' ? formData._review : {}) ||
      {}) as StoredReviewMeta;

    if (existingReview.status === 'submitted') {
      throw new ReviewAlreadySubmittedError();
    }

    const normalized = normalizeReviewDraft(input.body || {});
    const merged: ReviewSubmissionPayload = { ...(existingReview.answers || {}), ...normalized };
    const updatedReview: StoredReviewMeta = {
      ...existingReview,
      status: 'draft',
      answers: merged,
    };

    const saved = await this.resetWorkbookRepo.upsertByEmail({
      courseKey: RESET_COURSE_KEY,
      email,
      fullName: enrollment.fullName ?? undefined,
      company: enrollment.company ?? undefined,
      status: existing?.status || 'draft',
      currentStage: existing?.currentStage || 4,
      formData: { ...formData, _review: updatedReview },
      personalNotes: existing?.personalNotes || {},
      submittedAt: existing?.submittedAt ?? null,
    });

    return {
      status: 'draft',
      answers: merged,
      lastSavedAt: saved.lastSavedAt.toISOString(),
    };
  }
}

export class GetResetReviewSlotsUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly afterCourseAdapter: IResetAfterCourseAdapter
  ) {}

  async execute(input: { email: string; timezone?: string }) {
    await resolveEntitledParticipant(this.courseRepo, this.enrollmentRepo, input.email);
    const slots = await this.afterCourseAdapter.getNext7DaysSlots(input.timezone);
    return {
      durationMinutes: 45,
      slots,
    };
  }
}

export class SubmitResetReviewUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly resetWorkbookRepo: IResetWorkbookRepository,
    private readonly afterCourseAdapter: IResetAfterCourseAdapter
  ) {}

  async execute(input: { email: string; body: Record<string, unknown> }) {
    const { email, enrollment } = await resolveEntitledParticipant(
      this.courseRepo,
      this.enrollmentRepo,
      input.email
    );
    const existing = await this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email);
    const formData: Record<string, unknown> = { ...(existing?.formData || {}) };
    const existingReview = ((formData._review && typeof formData._review === 'object' ? formData._review : {}) ||
      {}) as StoredReviewMeta;

    if (existingReview.status === 'submitted') {
      throw new ReviewAlreadySubmittedError();
    }

    const incoming = normalizeReviewDraft(input.body || {});
    const merged: ReviewSubmissionPayload = { ...(existingReview.answers || {}), ...incoming };
    validateReviewForSubmission(merged);

    const locale = normalizeCourseLocale(merged.locale ?? (formData._plan as any)?.locale);
    let bookingResult: {
      bookingId: string;
      bookingRef: string;
      ghlAppointmentId: string | null;
      slotStart: string;
      slotTime: string;
      meetingLink: string;
    } | null = null;

    if (merged.q9 === 'yes') {
      const reviewAnswersOnly: Record<string, string> = {};
      for (const k of ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9'] as const) {
        if (merged[k]) reviewAnswersOnly[k] = String(merged[k]);
      }
      bookingResult = await this.afterCourseAdapter.bookBusinessSession({
        email,
        fullName: enrollment.fullName || existing?.fullName || 'Reset Participant',
        company: enrollment.company || existing?.company || 'Reset by Discipline',
        locale,
        slotStart: String(merged.slotStart),
        timezone: merged.timezone,
        topic: String(merged.topic),
        goal: String(merged.goal),
        reviewAnswers: reviewAnswersOnly,
        submissionId: existing?.id ?? null,
      });
    }

    const submittedAt = new Date().toISOString();
    const updatedReview: StoredReviewMeta = {
      status: 'submitted',
      submittedAt,
      answers: merged,
      bookingRef: bookingResult?.bookingRef ?? null,
      slotTime: bookingResult?.slotTime ?? null,
      meetingLink: bookingResult?.meetingLink ?? null,
    };

    await this.resetWorkbookRepo.upsertByEmail({
      courseKey: RESET_COURSE_KEY,
      email,
      fullName: enrollment.fullName ?? undefined,
      company: enrollment.company ?? undefined,
      status: existing?.status || 'submitted',
      currentStage: existing?.currentStage || 4,
      formData: { ...formData, _review: updatedReview },
      personalNotes: existing?.personalNotes || {},
      submittedAt: existing?.submittedAt ?? new Date(submittedAt),
    });

    if (this.afterCourseAdapter.cancelPendingDay30Reminders) {
      await this.afterCourseAdapter.cancelPendingDay30Reminders(email).catch((err: any) => {
        console.warn(
          '[Courses][Reset] Failed to cancel pending Day 30 reminder after review submission:',
          err instanceof Error ? err.message : String(err)
        );
      });
    }

    return {
      status: 'submitted',
      submittedAt,
      answers: merged,
      booked: Boolean(bookingResult),
      booking: bookingResult,
    };
  }
}
