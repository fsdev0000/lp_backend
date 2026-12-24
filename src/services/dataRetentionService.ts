import { getAppEnv, isLiveProduction } from '../config/appEnv';
import { prisma } from '../utils/prisma';

/**
 * Daily 24-month operational data retention job.
 *
 * Mirrors Privacy Policy v2.4 Section 5 ("Retention Periods & Technical Security"):
 * - Operational/PII datasets (Founder Pressure Scan submissions/qualifications,
 *   Strategic Conversation enquiries, UNMASKED PRIVATE applications, course
 *   workbooks/progress/bookings/auth artifacts, visit attribution, scheduled emails,
 *   and legacy diagnostics) are retained for up to 24 months.
 * - Statutory commercial/tax records (5-7 years), consent/terms proof logs, and
 *   active/suppressed newsletter subscribers are explicitly excluded.
 *
 * Safety invariant:
 * - On ANY non-production environment (staging, development, test), this job is
 *   ALWAYS forced into read-only dry-run mode: count() queries only, ZERO deletes,
 *   and ZERO writes to SystemLog (safe even when staging and production share a DB).
 */
export const DEFAULT_RETENTION_MONTHS = 24;

export const EXCLUDED_STATUTORY_TABLES = [
  'course_payments',
  'course_enrollments',
  'audiobook_purchases',
  'masterclass_enrollments',
  'stripe_events',
  'consent_audit_logs',
  'newsletter_subscribers',
] as const;

export interface RetentionCategoryResult {
  matched: number;
  deleted: number;
}

export interface DataRetentionReport {
  appEnv: string;
  dryRun: boolean;
  reason: string;
  retentionMonths: number;
  cutoffIso: string;
  executedAt: string;
  totals: {
    matched: number;
    deleted: number;
  };
  categories: Record<string, RetentionCategoryResult>;
  excludedStatutoryTables: readonly string[];
}

export function computeRetentionCutoff(
  now: Date = new Date(),
  retentionMonths: number = DEFAULT_RETENTION_MONTHS
): Date {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCMonth(cutoff.getUTCMonth() - retentionMonths);
  return cutoff;
}

export function resolveRetentionDryRun(requestedDryRun?: boolean): {
  dryRun: boolean;
  reason: string;
} {
  if (!isLiveProduction()) {
    return { dryRun: true, reason: 'non_production_environment' };
  }
  if (requestedDryRun === true || process.env.DATA_RETENTION_DRY_RUN === 'true') {
    return { dryRun: true, reason: 'dry_run_requested' };
  }
  return { dryRun: false, reason: 'live_production' };
}

async function processDelegate(
  dryRun: boolean,
  countFn: () => Promise<number>,
  deleteFn: () => Promise<{ count: number }>
): Promise<RetentionCategoryResult> {
  if (dryRun) {
    const matched = await countFn();
    return { matched, deleted: 0 };
  }
  const res = await deleteFn();
  return { matched: res.count, deleted: res.count };
}

export async function runDataRetentionJob(options?: {
  dryRun?: boolean;
  retentionMonths?: number;
  now?: Date;
}): Promise<DataRetentionReport> {
  const now = options?.now ?? new Date();
  const retentionMonths = options?.retentionMonths ?? DEFAULT_RETENTION_MONTHS;
  const cutoff = computeRetentionCutoff(now, retentionMonths);
  const { dryRun, reason } = resolveRetentionDryRun(options?.dryRun);
  const appEnv = getAppEnv();

  const categories: Record<string, RetentionCategoryResult> = {};

  const pressureScanSubmissionsWhere = {
    updatedAt: { lt: cutoff },
    OR: [
      { scheduledReviewAt: null },
      { scheduledReviewAt: { lt: now } },
    ],
  };
  categories.pressureScanSubmissions = await processDelegate(
    dryRun,
    () => prisma.pressureScanSubmission.count({ where: pressureScanSubmissionsWhere }),
    () => prisma.pressureScanSubmission.deleteMany({ where: pressureScanSubmissionsWhere })
  );

  const pressureScanQualificationsWhere = { updatedAt: { lt: cutoff } };
  categories.pressureScanQualifications = await processDelegate(
    dryRun,
    () => prisma.pressureScanQualification.count({ where: pressureScanQualificationsWhere }),
    () => prisma.pressureScanQualification.deleteMany({ where: pressureScanQualificationsWhere })
  );

  const strategicConversationRequestsWhere = { updatedAt: { lt: cutoff } };
  categories.strategicConversationRequests = await processDelegate(
    dryRun,
    () => prisma.strategicConversationRequest.count({ where: strategicConversationRequestsWhere }),
    () => prisma.strategicConversationRequest.deleteMany({ where: strategicConversationRequestsWhere })
  );

  const unmaskedApplicationsWhere = {
    updatedAt: { lt: cutoff },
    OR: [
      { key: { startsWith: 'unmasked_application_' } },
      { key: { startsWith: 'unmasked_ghl_retry_' } },
    ],
  };
  categories.unmaskedApplications = await processDelegate(
    dryRun,
    () => prisma.systemConfig.count({ where: unmaskedApplicationsWhere }),
    () => prisma.systemConfig.deleteMany({ where: unmaskedApplicationsWhere })
  );

  const scheduledEmailsWhere = {
    updatedAt: { lt: cutoff },
    sendAt: { lt: cutoff },
  };
  categories.scheduledEmails = await processDelegate(
    dryRun,
    () => prisma.scheduledEmail.count({ where: scheduledEmailsWhere }),
    () => prisma.scheduledEmail.deleteMany({ where: scheduledEmailsWhere })
  );

  const courseWorkbooksWhere = { lastSavedAt: { lt: cutoff } };
  categories.courseWorkbooks = await processDelegate(
    dryRun,
    () => prisma.masterclassWorkbookSubmission.count({ where: courseWorkbooksWhere }),
    () => prisma.masterclassWorkbookSubmission.deleteMany({ where: courseWorkbooksWhere })
  );

  const courseBookingsWhere = { updatedAt: { lt: cutoff } };
  categories.courseBookings = await processDelegate(
    dryRun,
    () => prisma.masterclassBooking.count({ where: courseBookingsWhere }),
    () => prisma.masterclassBooking.deleteMany({ where: courseBookingsWhere })
  );

  const courseVideoProgressWhere = {
    OR: [
      { lastAccessedAt: { lt: cutoff } },
      { lastAccessedAt: null, updatedAt: { lt: cutoff } },
    ],
  };
  categories.courseVideoProgress = await processDelegate(
    dryRun,
    () => prisma.courseVideoProgress.count({ where: courseVideoProgressWhere }),
    () => prisma.courseVideoProgress.deleteMany({ where: courseVideoProgressWhere })
  );

  const courseProgressWhere = {
    OR: [
      { lastAccessedAt: { lt: cutoff } },
      { lastAccessedAt: null, updatedAt: { lt: cutoff } },
    ],
  };
  categories.courseProgress = await processDelegate(
    dryRun,
    () => prisma.courseProgress.count({ where: courseProgressWhere }),
    () => prisma.courseProgress.deleteMany({ where: courseProgressWhere })
  );

  const courseOtpWhere = { expiresAt: { lt: cutoff } };
  const courseSessionWhere = { expiresAt: { lt: cutoff } };
  const otpResult = await processDelegate(
    dryRun,
    () => prisma.courseOtpVerification.count({ where: courseOtpWhere }),
    () => prisma.courseOtpVerification.deleteMany({ where: courseOtpWhere })
  );
  const sessionResult = await processDelegate(
    dryRun,
    () => prisma.courseSession.count({ where: courseSessionWhere }),
    () => prisma.courseSession.deleteMany({ where: courseSessionWhere })
  );
  categories.courseAuthArtifacts = {
    matched: otpResult.matched + sessionResult.matched,
    deleted: otpResult.deleted + sessionResult.deleted,
  };

  const attributionVisitsWhere = { updatedAt: { lt: cutoff } };
  categories.attributionVisits = await processDelegate(
    dryRun,
    () => prisma.attributionVisit.count({ where: attributionVisitsWhere }),
    () => prisma.attributionVisit.deleteMany({ where: attributionVisitsWhere })
  );

  const legacyAssessmentWhere = { createdAt: { lt: cutoff } };
  const legacyTranscriptWhere = { createdAt: { lt: cutoff } };
  const legacyBookingWhere = { createdAt: { lt: cutoff } };
  const legacyFounderWhere = {
    createdAt: { lt: cutoff },
    assessments: { none: {} },
    transcripts: { none: {} },
    bookings: { none: {} },
  };
  const assessmentRes = await processDelegate(
    dryRun,
    () => prisma.assessment.count({ where: legacyAssessmentWhere }),
    () => prisma.assessment.deleteMany({ where: legacyAssessmentWhere })
  );
  const transcriptRes = await processDelegate(
    dryRun,
    () => prisma.transcript.count({ where: legacyTranscriptWhere }),
    () => prisma.transcript.deleteMany({ where: legacyTranscriptWhere })
  );
  const bookingRes = await processDelegate(
    dryRun,
    () => prisma.booking.count({ where: legacyBookingWhere }),
    () => prisma.booking.deleteMany({ where: legacyBookingWhere })
  );
  const founderRes = await processDelegate(
    dryRun,
    () => prisma.founder.count({ where: legacyFounderWhere }),
    () => prisma.founder.deleteMany({ where: legacyFounderWhere })
  );
  categories.legacyDiagnostics = {
    matched: assessmentRes.matched + transcriptRes.matched + bookingRes.matched + founderRes.matched,
    deleted: assessmentRes.deleted + transcriptRes.deleted + bookingRes.deleted + founderRes.deleted,
  };

  const totals = Object.values(categories).reduce(
    (acc, item) => ({
      matched: acc.matched + item.matched,
      deleted: acc.deleted + item.deleted,
    }),
    { matched: 0, deleted: 0 }
  );

  const report: DataRetentionReport = {
    appEnv,
    dryRun,
    reason,
    retentionMonths,
    cutoffIso: cutoff.toISOString(),
    executedAt: now.toISOString(),
    totals,
    categories,
    excludedStatutoryTables: EXCLUDED_STATUTORY_TABLES,
  };

  if (dryRun) {
    console.log(
      `[DataRetention][DRY-RUN] env=${appEnv} reason=${reason} cutoff=${report.cutoffIso} matched=${totals.matched} deleted=0 categories=${JSON.stringify(categories)}`
    );
  } else {
    console.log(
      `[DataRetention][LIVE] env=${appEnv} cutoff=${report.cutoffIso} matched=${totals.matched} deleted=${totals.deleted} categories=${JSON.stringify(categories)}`
    );
    try {
      await prisma.systemLog.create({
        data: {
          level: 'info',
          action: 'DATA_RETENTION_RUN',
          details: JSON.stringify(report),
        },
      });
    } catch (logErr: any) {
      console.warn('[DataRetention] Could not write SystemLog audit entry:', logErr?.message || logErr);
    }
  }

  return report;
}
