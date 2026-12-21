import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../utils/prisma';
import { requireCmsAdmin } from '../../middleware/cmsAuth';
import { createRateLimiter } from '../../middleware/rateLimiter';
import { inboxService } from '../../modules/automation/notifications/inbox.service';
import { sendEmail, upsertContact } from '../../services/ghl';
import {
  evaluateFounderQualification,
  signQualificationToken,
  verifyQualificationToken,
} from '../../services/fpsQualificationService';
import {
  buildAdvisorDossierModules,
  computeContextualDiagnostics,
  parseAnswerScoreOrNa,
  SessionPreparationModule,
} from '../../services/fpsDiagnosticsService';
import {
  approveFpsCommunication,
  buildManualReviewApproveEmail,
  buildManualReviewDeclineEmail,
  createPostSessionSummaryDraft,
  editFpsCommunication,
  FPS_INTERNAL_REMINDER_TYPES,
  INTERNAL_REMINDER_STATUSES,
} from '../../services/fpsCommunicationService';
import { addBusinessDays, formatSlaDeadline, getResponsibleOwnerEmail } from '../../utils/businessDays';
import { resolveOptionalPressureReasonLabel } from '../../utils/pressureReasonLabels';

export const pressureScanV11Router = Router();

const qualifyRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: 'Too many eligibility checks from this network. Please wait a few minutes and try again.',
});

const QualifySchema = z.object({
  email: z.string().trim().email().max(254).optional(),
  fullName: z.string().trim().max(200).optional(),
  companyName: z.string().trim().max(200).optional(),
  founderRole: z.string().trim().min(1).max(120),
  employeeBand: z.string().trim().min(1).max(40),
  usesExternalContractors: z.boolean().optional().default(false),
  contractorDetails: z.string().trim().max(500).optional(),
  revenueBand: z.string().trim().min(1).max(80),
  currency: z.string().trim().min(3).max(5).optional().default('EUR'),
  exactAnnualRevenueLocal: z.number().nonnegative().optional(),
  leadershipCount: z.string().trim().min(1).max(40),
  delegationYesNo: z.enum(['Yes', 'No']),
  primaryObjective: z.string().trim().min(1).max(200),
  additionalObjectives: z.array(z.string().trim().min(1).max(200)).max(2).optional().default([]),
  locale: z.enum(['en', 'nl']).optional(),
});

function sanitizeAdditionalSelections(items: string[] | undefined, primary: string | null | undefined): string[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const primaryNorm = (primary || '').trim().toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (key === primaryNorm || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 2) break;
  }
  return out;
}

function formatQualificationForCrm(row: any) {
  const additional = Array.isArray(row?.additionalObjectives) ? row.additionalObjectives : [];
  return {
    ...row,
    additionalObjectives: additional,
    objectives: {
      primary: row?.primaryObjective || null,
      additional,
    },
  };
}

/**
 * POST /api/v1/pressure-scan/qualify
 * Evaluates Founder Pressure Scan V1.1 eligibility and issues a signed token ONLY for Status A & B.
 */
pressureScanV11Router.post('/qualify', qualifyRateLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = QualifySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_QUALIFICATION_INPUT',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const data = parsed.data;
    const evaluation = evaluateFounderQualification(data);
    const additionalObjectives = sanitizeAdditionalSelections(
      data.additionalObjectives,
      evaluation.normalized.primaryObjective
    );

    if (evaluation.status === 'MANUAL_REVIEW' && !data.email) {
      return res.status(400).json({
        success: false,
        error: 'EMAIL_REQUIRED_FOR_MANUAL_REVIEW',
        message: 'Email is required for advisor review.',
      });
    }

    const now = new Date();
    const isManualReview = evaluation.status === 'MANUAL_REVIEW';
    const assignedTo = isManualReview ? getResponsibleOwnerEmail() : null;
    const responseDueAt = isManualReview ? addBusinessDays(now, 2) : null;
    const reminderAt = isManualReview ? addBusinessDays(now, 1) : null;

    const record = await prisma.pressureScanQualification.create({
      data: {
        email: data.email ? data.email.toLowerCase() : null,
        fullName: data.fullName || null,
        companyName: data.companyName || null,
        founderRole: evaluation.normalized.founderRole,
        employeeBand: evaluation.normalized.employeeBand,
        usesExternalContractors: evaluation.normalized.usesExternalContractors,
        contractorDetails: data.contractorDetails || null,
        revenueBandEur: evaluation.normalized.revenueBandEur,
        originalCurrency: evaluation.normalized.originalCurrency,
        originalRevenueBand: data.revenueBand,
        leadershipCount: evaluation.normalized.leadershipCount,
        delegationYesNo: evaluation.normalized.delegationYesNo,
        primaryObjective: evaluation.normalized.primaryObjective,
        additionalObjectives,
        locale: data.locale || null,
        assignedTo,
        responseDueAt,
        status: evaluation.status,
        ruleVersion: evaluation.ruleVersion,
        outcomeReason: evaluation.outcomeReason,
        isPriority: evaluation.isPriority,
      },
    });

    const qualificationToken =
      evaluation.accessGranted &&
      (evaluation.status === 'IDEAL_CLIENT_PROFILE' || evaluation.status === 'QUALIFIED')
        ? signQualificationToken(record.id, evaluation.status)
        : null;

    if (isManualReview && assignedTo && responseDueAt && reminderAt) {
      const additionalText = additionalObjectives.length > 0 ? additionalObjectives.join('; ') : 'None';
      inboxService
        .notify({
          category: 'LEAD',
          type: 'FPS_MANUAL_REVIEW_REQUESTED',
          title: 'Founder Pressure Scan — Manual Review Requested',
          message: `${data.companyName || data.email || 'A founder'} (${evaluation.normalized.employeeBand} employees, ${evaluation.normalized.revenueBandEur}) requires manual advisor qualification. Primary objective: ${evaluation.normalized.primaryObjective}. Additional objectives: ${additionalText}. Assigned to: ${assignedTo} · Response due: ${formatSlaDeadline(responseDueAt)}.`,
          link: '/leads',
          workspace: 'leaders_performance',
          entityId: record.id,
          dedupeKey: `FPS_MANUAL_REVIEW:${record.id}`,
          recipients: [assignedTo],
          roles: ['Approver', 'Advisor'],
        })
        .catch(() => {});

      prisma.scheduledEmail
        .upsert({
          where: { idempotencyKey: `${FPS_INTERNAL_REMINDER_TYPES.MANUAL_REVIEW_REMINDER}:${record.id}` },
          create: {
            contactId: '',
            contactEmail: assignedTo,
            emailType: FPS_INTERNAL_REMINDER_TYPES.MANUAL_REVIEW_REMINDER,
            subject: `[Reminder] Manual Review Pending — ${data.companyName || data.email || 'Founder Pressure Scan'}`,
            htmlBody: '',
            referenceNumber: record.id,
            sendAt: reminderAt,
            status: INTERNAL_REMINDER_STATUSES.PENDING,
            requiresApproval: false,
            idempotencyKey: `${FPS_INTERNAL_REMINDER_TYPES.MANUAL_REVIEW_REMINDER}:${record.id}`,
          },
          update: {},
        })
        .catch((schedErr: any) => {
          console.warn('[FPS V1.1 /qualify] Could not schedule manual review reminder:', schedErr?.message || schedErr);
        });
    }

    return res.status(200).json({
      success: true,
      qualificationId: record.id,
      status: evaluation.status,
      accessGranted: evaluation.accessGranted,
      isPriority: evaluation.isPriority,
      ruleVersion: evaluation.ruleVersion,
      outcomeReason: evaluation.outcomeReason,
      declineMessage: evaluation.declineMessage,
      qualificationToken,
      assignedTo,
      responseDueAt,
    });
  } catch (err: any) {
    console.error('[FPS V1.1 /qualify] Error:', err?.message || err);
    return res.status(400).json({
      success: false,
      error: 'QUALIFICATION_EVALUATION_FAILED',
      message: 'Unable to verify eligibility right now. Please check your responses and try again.',
    });
  }
});

/**
 * GET /api/v1/pressure-scan/verify-access
 * Verifies a signed qualification token so direct assessment URLs cannot bypass qualification (Test J).
 */
pressureScanV11Router.get('/verify-access', async (req: Request, res: Response) => {
  const token =
    (req.query.token as string) ||
    (req.headers['x-qualification-token'] as string) ||
    '';

  const verified = verifyQualificationToken(token);
  if (!verified) {
    return res.status(403).json({
      success: false,
      accessGranted: false,
      error: 'QUALIFICATION_REQUIRED',
      message: 'Please complete the Founder Pressure Scan eligibility check before accessing the assessment.',
    });
  }

  let eligibility: {
    revenueBand: string;
    revenueBandEur: string;
    currency: string;
    role: string;
    employeeBand: string;
    primaryObjective: string;
    additionalObjectives: string[];
    locale: string | null;
    companyName: string | null;
    email: string | null;
    fullName: string | null;
  } | null = null;

  try {
    const record = await prisma.pressureScanQualification.findUnique({
      where: { id: verified.qid },
      select: {
        email: true,
        fullName: true,
        companyName: true,
        founderRole: true,
        revenueBandEur: true,
        originalCurrency: true,
        originalRevenueBand: true,
        employeeBand: true,
        primaryObjective: true,
        additionalObjectives: true,
        locale: true,
      },
    });
    if (record) {
      eligibility = {
        revenueBand: record.originalRevenueBand || record.revenueBandEur,
        revenueBandEur: record.revenueBandEur,
        currency: record.originalCurrency,
        role: record.founderRole,
        employeeBand: record.employeeBand,
        primaryObjective: record.primaryObjective,
        additionalObjectives: Array.isArray(record.additionalObjectives) ? record.additionalObjectives : [],
        locale: record.locale || null,
        companyName: record.companyName || null,
        email: record.email || null,
        fullName: record.fullName || null,
      };
    }
  } catch (err: any) {
    console.warn('[PressureScan V1.1] verify-access eligibility lookup warning:', err?.message || err);
  }

  return res.status(200).json({
    success: true,
    accessGranted: true,
    qualificationId: verified.qid,
    status: verified.status,
    eligibility,
  });
});

// ============================================================================
// ADVISOR / CRM ENDPOINTS (Protected by requireCmsAdmin — Lionel / Super Admin)
// ============================================================================
const advisorRouter = Router();
advisorRouter.use(requireCmsAdmin);

/** GET /api/v1/pressure-scan/crm/review-queue */
advisorRouter.get('/review-queue', async (req: Request, res: Response) => {
  try {
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : undefined;
    const rows = await prisma.pressureScanQualification.findMany({
      where: statusFilter ? { status: statusFilter } : undefined,
      orderBy: [{ isPriority: 'desc' }, { createdAt: 'desc' }],
      take: 100,
    });
    return res.status(200).json({ success: true, data: rows.map(formatQualificationForCrm) });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load review queue.' });
  }
});

/** GET /api/v1/pressure-scan/crm/qualifications */
advisorRouter.get('/qualifications', async (req: Request, res: Response) => {
  try {
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : undefined;
    const rows = await prisma.pressureScanQualification.findMany({
      where: statusFilter ? { status: statusFilter } : undefined,
      orderBy: [{ isPriority: 'desc' }, { createdAt: 'desc' }],
      take: 100,
    });
    return res.status(200).json({ success: true, data: rows.map(formatQualificationForCrm) });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load qualifications.' });
  }
});

/** POST /api/v1/pressure-scan/crm/qualifications/:id/override */
advisorRouter.post('/qualifications/:id/override', async (req: Request, res: Response) => {
  try {
    const schema = z.object({
      decision: z.enum(['APPROVE', 'DECLINE']),
      reason: z.string().trim().min(3, 'A reason is required for manual advisor decisions.').max(1000),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: 'Invalid override payload.', details: parsed.error.flatten() });
    }

    const existing = await prisma.pressureScanQualification.findUnique({
      where: { id: String(req.params.id) },
    });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Qualification record not found.' });
    }

    const actorEmail = (req as any).cmsAdminUser?.email || 'advisor@leadersperformance.ae';
    const history = Array.isArray(existing.overrideHistory) ? [...(existing.overrideHistory as any[])] : [];
    history.push({
      advisorEmail: actorEmail,
      decision: parsed.data.decision,
      reason: parsed.data.reason,
      previousStatus: existing.status,
      decidedAt: new Date().toISOString(),
    });

    const nextStatus = parsed.data.decision === 'APPROVE' ? 'QUALIFIED' : 'NOT_QUALIFIED';
    const updated = await prisma.pressureScanQualification.update({
      where: { id: existing.id },
      data: {
        status: nextStatus,
        outcomeReason: `Manual advisor override (${parsed.data.decision}) by ${actorEmail}: ${parsed.data.reason}`,
        overrideHistory: history,
      },
    });

    const qualificationToken =
      parsed.data.decision === 'APPROVE'
        ? signQualificationToken(updated.id, 'MANUAL_APPROVED')
        : null;

    // Cancel any pending manual-review SLA reminder now that a decision has been recorded
    await prisma.scheduledEmail
      .updateMany({
        where: {
          emailType: FPS_INTERNAL_REMINDER_TYPES.MANUAL_REVIEW_REMINDER,
          referenceNumber: existing.id,
          status: { in: [INTERNAL_REMINDER_STATUSES.PENDING, 'pending', 'scheduled'] },
        },
        data: {
          status: 'cancelled',
          errorMessage: `Cancelled: Advisor recorded manual review decision (${parsed.data.decision}).`,
        },
      })
      .catch(() => {});

    const siteBase = (process.env.FRONTEND_URL || 'https://leadersperformance.ae').replace(/\/$/, '');
    const localePrefix = (updated.locale || '').toLowerCase() === 'nl' ? '/nl' : '';
    const accessUrl =
      parsed.data.decision === 'APPROVE' && qualificationToken
        ? `${siteBase}${localePrefix}/diagnostics?qt=${encodeURIComponent(qualificationToken)}`
        : null;

    // Email the personal ?qt= access link to the founder on manual approval (localized EN/NL)
    let accessLinkEmailSent = false;
    if (accessUrl && updated.email) {
      try {
        const contactId = await upsertContact({
          email: updated.email,
          firstName: updated.fullName || 'Founder',
          tags: ['Founder Pressure Scan', 'Manual Approved'],
        });
        const approveEmail = buildManualReviewApproveEmail({
          fullName: updated.fullName,
          locale: updated.locale,
          accessUrl,
        });
        await sendEmail(contactId, approveEmail.subject, approveEmail.html);
        accessLinkEmailSent = true;
      } catch (emailErr: any) {
        console.warn('[FPS V1.1 Override] Could not email access link to founder:', emailErr?.message || emailErr);
      }
    }

    // Email Danielle's approved decline message (localized EN/NL) with Knowledge Hub link on DECLINE
    let declineEmailSent = false;
    if (parsed.data.decision === 'DECLINE' && updated.email) {
      try {
        const contactId = await upsertContact({
          email: updated.email,
          firstName: updated.fullName || 'Founder',
          tags: ['Founder Pressure Scan', 'Manual Declined'],
        });
        const declineEmail = buildManualReviewDeclineEmail({
          fullName: updated.fullName,
          locale: updated.locale,
          siteBase,
        });
        await sendEmail(contactId, declineEmail.subject, declineEmail.html);
        declineEmailSent = true;
      } catch (emailErr: any) {
        console.warn('[FPS V1.1 Override] Could not email decline message to founder:', emailErr?.message || emailErr);
      }
    }

    return res.status(200).json({
      success: true,
      data: formatQualificationForCrm(updated),
      qualificationToken,
      accessUrl,
      accessLinkEmailSent,
      declineEmailSent,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Override failed.' });
  }
});

/**
 * GET /api/v1/pressure-scan/crm/dossiers
 * Lists recent Founder Pressure Scan submissions with pending-approval communication counts so advisors
 * can open any dossier directly without manually typing a reference number.
 */
advisorRouter.get('/dossiers', async (_req: Request, res: Response) => {
  try {
    const submissions = await prisma.pressureScanSubmission.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: {
        id: true,
        referenceNumber: true,
        fullName: true,
        companyName: true,
        email: true,
        qualificationStatus: true,
        reviewStatus: true,
        scheduledReviewAt: true,
        createdAt: true,
      },
    });

    const refs = submissions.map((s) => s.referenceNumber);
    const pendingCounts = refs.length
      ? await prisma.scheduledEmail.groupBy({
          by: ['referenceNumber'],
          where: {
            referenceNumber: { in: refs },
            status: 'pending_approval',
          },
          _count: { id: true },
        })
      : [];
    const pendingMap = new Map(pendingCounts.map((p) => [p.referenceNumber, p._count.id]));

    return res.status(200).json({
      success: true,
      data: submissions.map((s) => ({
        ...s,
        pendingApprovalCount: pendingMap.get(s.referenceNumber) || 0,
      })),
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load dossiers.' });
  }
});

/**
 * GET /api/v1/pressure-scan/crm/dossier/:reference
 * Returns the 4 logically separated modules (A: Client Report, B: Advisor Intelligence, C: Session Prep, D: Comms).
 */
advisorRouter.get('/dossier/:reference', async (req: Request, res: Response) => {
  try {
    const submission = await prisma.pressureScanSubmission.findFirst({
      where: { referenceNumber: String(req.params.reference) },
    });
    if (!submission) {
      return res.status(404).json({ success: false, error: 'Founder Pressure Scan submission not found.' });
    }

    const qualification = submission.qualificationId
      ? await prisma.pressureScanQualification.findUnique({ where: { id: submission.qualificationId } })
      : null;

    const submittedCtx = ((submission.submittedContext || {}) as Record<string, any>) || {};
    const primaryObjective: string | null = qualification?.primaryObjective || submittedCtx.primaryObjective || null;
    const additionalObjectives: string[] = Array.isArray(qualification?.additionalObjectives)
      ? qualification.additionalObjectives
      : Array.isArray(submittedCtx.additionalObjectives)
        ? submittedCtx.additionalObjectives
        : [];
    const primaryReasonRaw: string | null = submittedCtx.initial_reason || null;
    const additionalReasonsRaw: string[] = Array.isArray(submittedCtx.additional_reasons)
      ? submittedCtx.additional_reasons
      : [];

    // Build contextual Module B & C on demand if not yet persisted (respects LEGACY / solo safeguard)
    let advisorIntelligence = submission.advisorIntelligence;
    let sessionPreparation = submission.sessionPreparation;

    if (!advisorIntelligence || !sessionPreparation) {
      const rawAnswers = Array.isArray(submission.answers) ? submission.answers : [];
      const parsedScores =
        rawAnswers.length === 10
          ? rawAnswers.map((a: any, i: number) => {
              try {
                return parseAnswerScoreOrNa(a, i + 1);
              } catch {
                return null;
              }
            })
          : null;

      if (parsedScores && parsedScores.some((s) => s !== null)) {
        const diag = computeContextualDiagnostics(parsedScores);
        const built = buildAdvisorDossierModules(diag, {
          qualificationStatus: submission.qualificationStatus,
          employeeBand: qualification?.employeeBand,
          usesExternalContractors: qualification?.usesExternalContractors,
          revenueBandEur: qualification?.revenueBandEur,
          leadershipCount: qualification?.leadershipCount,
          delegationYesNo: qualification?.delegationYesNo,
          primaryObjective: primaryObjective || undefined,
          additionalObjectives,
          initialReason: primaryReasonRaw || undefined,
          additionalReasons: additionalReasonsRaw,
          companyName: submission.companyName,
        });
        advisorIntelligence = advisorIntelligence || (built.advisorIntelligence as any);
        sessionPreparation = sessionPreparation || (built.sessionPreparation as any);
      }
    }

    const communications = await prisma.scheduledEmail.findMany({
      where: { referenceNumber: submission.referenceNumber },
      orderBy: { createdAt: 'asc' },
    });

    return res.status(200).json({
      success: true,
      dossier: {
        referenceNumber: submission.referenceNumber,
        qualificationStatus: submission.qualificationStatus,
        isLegacy: submission.qualificationStatus === 'LEGACY',
        qualification: qualification ? formatQualificationForCrm(qualification) : null,
        objectives: {
          primary: primaryObjective,
          additional: additionalObjectives,
        },
        initialReasons: {
          primary: resolveOptionalPressureReasonLabel(primaryReasonRaw),
          primaryKey: primaryReasonRaw,
          additional: additionalReasonsRaw
            .map((k) => resolveOptionalPressureReasonLabel(k))
            .filter(Boolean) as string[],
          additionalKeys: additionalReasonsRaw,
        },
        moduleA_clientReport: {
          fullName: submission.fullName,
          email: submission.email,
          companyName: submission.companyName,
          overallRawMean: submission.overallRawMean,
          overallNormalised: submission.overallNormalised,
          domainScores: submission.domainScores,
          primarySignalAreas: submission.primarySignalAreas,
          signalClassification: submission.signalClassification,
          scheduledReviewAt: submission.scheduledReviewAt,
          zoomMeetingUrl: submission.zoomMeetingUrl,
          createdAt: submission.createdAt,
        },
        moduleB_advisorIntelligence: advisorIntelligence,
        moduleC_sessionPreparation: sessionPreparation,
        moduleD_communications: communications,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load dossier.' });
  }
});

/** PUT /api/v1/pressure-scan/crm/dossier/:reference/session-prep (Module C) */
advisorRouter.put('/dossier/:reference/session-prep', async (req: Request, res: Response) => {
  try {
    const submission = await prisma.pressureScanSubmission.findFirst({
      where: { referenceNumber: String(req.params.reference) },
    });
    if (!submission) {
      return res.status(404).json({ success: false, error: 'Submission not found.' });
    }

    const existing = (submission.sessionPreparation || {}) as Partial<SessionPreparationModule>;
    const nextPrep: SessionPreparationModule = {
      agenda: Array.isArray(req.body.agenda) ? req.body.agenda : existing.agenda || [],
      discoveryQuestions: Array.isArray(req.body.discoveryQuestions)
        ? req.body.discoveryQuestions
        : existing.discoveryQuestions || [],
      hypothesesToValidate: Array.isArray(req.body.hypothesesToValidate)
        ? req.body.hypothesesToValidate
        : existing.hypothesesToValidate || [],
      advisorNotes: typeof req.body.advisorNotes === 'string' ? req.body.advisorNotes : existing.advisorNotes || '',
      agreedActions: Array.isArray(req.body.agreedActions)
        ? req.body.agreedActions
        : existing.agreedActions || [],
      completedAt: existing.completedAt || null,
      completedBy: existing.completedBy || null,
    };

    const updated = await prisma.pressureScanSubmission.update({
      where: { id: submission.id },
      data: {
        sessionPreparation: nextPrep as any,
        reviewerNotes: nextPrep.advisorNotes || submission.reviewerNotes,
      },
    });

    return res.status(200).json({ success: true, sessionPreparation: updated.sessionPreparation });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to save session prep.' });
  }
});

/**
 * POST /api/v1/pressure-scan/crm/dossier/:reference/complete-review
 * Marks Strategic Review completed and generates Email 04 draft (PENDING_APPROVAL).
 */
advisorRouter.post('/dossier/:reference/complete-review', async (req: Request, res: Response) => {
  try {
    const submission = await prisma.pressureScanSubmission.findFirst({
      where: { referenceNumber: String(req.params.reference) },
    });
    if (!submission) {
      return res.status(404).json({ success: false, error: 'Submission not found.' });
    }

    const actorEmail = (req as any).cmsAdminUser?.email || 'lionel@leadersperformance.ae';
    const existingPrep = (submission.sessionPreparation || {}) as Partial<SessionPreparationModule>;
    const completedPrep: SessionPreparationModule = {
      agenda: existingPrep.agenda || [],
      discoveryQuestions: existingPrep.discoveryQuestions || [],
      hypothesesToValidate: existingPrep.hypothesesToValidate || [],
      advisorNotes: typeof req.body.advisorNotes === 'string' ? req.body.advisorNotes : existingPrep.advisorNotes || '',
      agreedActions: Array.isArray(req.body.agreedActions)
        ? req.body.agreedActions
        : existingPrep.agreedActions || [],
      completedAt: new Date().toISOString(),
      completedBy: actorEmail,
    };

    await prisma.pressureScanSubmission.update({
      where: { id: submission.id },
      data: {
        reviewStatus: 'REVIEWED',
        reviewedAt: new Date(),
        reviewedBy: actorEmail,
        sessionPreparation: completedPrep as any,
      },
    });

    const firstName = (submission.fullName || 'Founder').trim().split(/\s+/)[0];
    const validatedFindings: string[] = Array.isArray(req.body.validatedFindings) && req.body.validatedFindings.length > 0
      ? req.body.validatedFindings
      : submission.primarySignalAreas.map((area) => `Primary organisational pressure validated in ${area}.`);
    const strategicPriorities: string[] = Array.isArray(req.body.strategicPriorities) && req.body.strategicPriorities.length > 0
      ? req.body.strategicPriorities
      : completedPrep.agreedActions.length > 0
      ? completedPrep.agreedActions
      : ['Clarify leadership ownership and decision boundaries over the next 30 days.'];
    const recommendedNextStep =
      typeof req.body.recommendedNextStep === 'string' && req.body.recommendedNextStep.trim()
        ? req.body.recommendedNextStep.trim()
        : 'Schedule a follow-up strategy conversation to align on the next phase of execution.';

    // Resolve real GHL contactId (never pass Prisma submission.id UUID to GHL)
    let ghlContactId = '';
    try {
      const priorEmail = await prisma.scheduledEmail.findFirst({
        where: { referenceNumber: submission.referenceNumber, contactId: { not: '' } },
        select: { contactId: true },
      });
      ghlContactId =
        priorEmail?.contactId ||
        (await upsertContact({
          email: submission.email,
          firstName: submission.fullName || 'Founder',
          phone: submission.phone || undefined,
          tags: ['Founder Pressure Scan'],
        }));
    } catch (ghlErr: any) {
      console.warn('[FPS V1.1 Email 04] GHL contact lookup warning:', ghlErr?.message || ghlErr);
    }

    const email04Draft = await createPostSessionSummaryDraft({
      contactId: ghlContactId,
      contactEmail: submission.email,
      firstName,
      referenceNumber: submission.referenceNumber,
      validatedFindings,
      strategicPriorities,
      recommendedNextStep,
      actorEmail,
    });

    return res.status(200).json({
      success: true,
      sessionPreparation: completedPrep,
      email04Draft,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to complete review.' });
  }
});

/** PUT /api/v1/pressure-scan/crm/communications/:emailId (Edit — invalidates prior approval, Test G) */
advisorRouter.put('/communications/:emailId', async (req: Request, res: Response) => {
  try {
    const actorEmail = (req as any).cmsAdminUser?.email || 'lionel@leadersperformance.ae';
    const updated = await editFpsCommunication({
      emailId: String(req.params.emailId),
      subject: typeof req.body.subject === 'string' ? req.body.subject : undefined,
      htmlBody: typeof req.body.htmlBody === 'string' ? req.body.htmlBody : undefined,
      sendAt: req.body.sendAt ? new Date(req.body.sendAt) : undefined,
      actorEmail,
    });
    return res.status(200).json({ success: true, data: updated });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Edit failed.' });
  }
});

/** POST /api/v1/pressure-scan/crm/communications/:emailId/approve */
advisorRouter.post('/communications/:emailId/approve', async (req: Request, res: Response) => {
  try {
    const actorEmail = (req as any).cmsAdminUser?.email || 'lionel@leadersperformance.ae';
    const updated = await approveFpsCommunication({
      emailId: String(req.params.emailId),
      actorEmail,
      sendAt: req.body.sendAt ? new Date(req.body.sendAt) : undefined,
    });
    return res.status(200).json({ success: true, data: updated });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Approval failed.' });
  }
});

/** POST /api/v1/pressure-scan/crm/communications/:emailId/cancel */
advisorRouter.post('/communications/:emailId/cancel', async (req: Request, res: Response) => {
  try {
    const updated = await prisma.scheduledEmail.update({
      where: { id: String(req.params.emailId) },
      data: {
        status: 'cancelled',
        errorMessage: 'Cancelled manually by advisor.',
      },
    });
    return res.status(200).json({ success: true, data: updated });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Cancel failed.' });
  }
});

pressureScanV11Router.use('/crm', advisorRouter);
