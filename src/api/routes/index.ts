import { Router, Request, Response, NextFunction } from 'express';
import { randomUUID, timingSafeEqual } from 'crypto';
import { prisma } from '../../utils/prisma';
import { z } from 'zod';
import { upsertContact, createOpportunity, createOpportunityWithDedup, bookAppointment, updateAppointment, cancelAppointment, getFreeSlots, getMonthAvailability, getCalendarInfo } from '../../services/ghl';
import { sendCalendarBookingEmails, sendBookingCancelledEmail, normalizeVisitorTimezone } from '../../services/email';
import { syncLeadAttribution, siteHostFromRequest } from '../../services/attributionService';
import { consentRoutes } from './consent';
import { assessmentRateLimiter, createRateLimiter } from '../../middleware/rateLimiter';
import { sendNewsletterWelcomeEmail } from './newsletter';
import { validateEmailBasic } from '../../services/emailValidation';
import { generatePressureScanPdf } from '../../services/pressureScanPdfService';
import { scheduleScanFollowups, cancelPendingScanFollowups } from '../../services/scanFollowupService';
import { verifyQualificationToken } from '../../services/fpsQualificationService';
import {
  buildAdvisorDossierModules,
  computeContextualDiagnostics,
  parseAnswerScoreOrNa,
} from '../../services/fpsDiagnosticsService';
import {
  cancelFpsAppointmentComms,
  createPreSessionBriefingDraft,
  rescheduleFpsAppointmentComms,
} from '../../services/fpsCommunicationService';
import {
  scheduleAppointmentReminders,
  updateRescheduledAppointmentReminders,
  cancelAppointmentReminders,
  processScheduledEmails,
  formatDubaiDateTime,
  sendScanStaffBriefing,
  sendScanResultsEmail,
  queueScanEmailRetry,
  serializeBookingTimezoneMeta,
  extractBookingTimezoneMeta,
} from '../../services/reminderService';
import { inboxService } from '../../modules/automation/notifications/inbox.service';
import {
  requireCrmAuth,
  requireWorkspaceAuth,
  requireCrmRoles,
  checkCanAccessPostWorkspace,
} from '../../middleware/crmRoleAuth';
import { requireInternalKey } from '../../middleware/internalKeyAuth';
import { signBookingToken } from '../../utils/bookingToken';
import { runDataRetentionJob } from '../../services/dataRetentionService';

// Pressure Scans belong to Leaders Performance: their review routes are closed to users without that brand.
function requireLeadersPerformanceBrand(req: Request, res: Response, next: NextFunction): void {
  const check = checkCanAccessPostWorkspace(req.crmUser, 'leaders_performance');
  if (!check.allowed) {
    res.status(check.statusCode).json({
      success: false,
      code: check.code,
      error: 'Access denied to workspace "leaders_performance".',
    });
    return;
  }
  next();
}

// Public booking calls (schedule, reschedule, cancel): 10 per IP per hour.
const bookingRateLimiter = createRateLimiter({ limit: 10 });
// Public scan lookup calls: 30 per IP per hour (protects against reference/email enumeration).
const scanLookupRateLimiter = createRateLimiter({ limit: 30 });
// Public calendar reads, which call GHL: 120 per IP per hour.
const availabilityRateLimiter = createRateLimiter({ limit: 120 });
// A review conversation needs preparation: it can be booked, rescheduled, or cancelled up to 24 hours before start.
const BOOKING_MIN_NOTICE_MS = 24 * 60 * 60 * 1000;
// First bookable date for Founder Pressure Scan strategic reviews (Dubai GST). Configurable via BOOKING_MIN_DATE.
function getBookingMinDateMs(): number {
  const minDate = (process.env.BOOKING_MIN_DATE || '2027-01-05').trim();
  const parsed = new Date(`${minDate}T00:00:00+04:00`).getTime();
  return Number.isFinite(parsed) ? parsed : new Date('2027-01-05T00:00:00+04:00').getTime();
}

function verifyBookingToken(key: string, token: string): boolean {
  const expected = signBookingToken(key);
  if (!expected) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Public booking bodies: plain strings of bounded length only (no objects reach Prisma filters).
const optionalText = (max: number) => z.string().trim().max(max).optional();
const bookingEmail = z.string().trim().toLowerCase().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);
const bookingDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/);
const bookingTime = z.string().trim().regex(/^\d{1,2}:\d{2}(\s*[AaPp][Mm])?$/);

// A scan reference as the server generates it (LP-FPS-2026-123456); empty when the booking has no scan.
const bookingReference = z.string().trim().max(60).regex(/^(LP-FPS-[A-Za-z0-9-]{1,40})?$/).optional();

const BookingScheduleSchema = z.object({
  email: bookingEmail,
  date: bookingDate,
  time: bookingTime,
  timezone: optionalText(64),
  name: optionalText(200),
  phone: optionalText(50),
  company: optionalText(200),
  reference: bookingReference,
  // The scan's bookingToken (from /assessments/submit or the email link's &t=)
  token: optionalText(200),
});

const BookingRescheduleSchema = z.object({
  reference: bookingReference,
  appointmentId: optionalText(100),
  token: z.string().trim().min(1).max(200),
  date: bookingDate,
  time: bookingTime,
  timezone: optionalText(64),
  reason: optionalText(500),
  email: optionalText(254),
  name: optionalText(200),
  phone: optionalText(50),
  company: optionalText(200),
});

const BookingCancelSchema = z.object({
  reference: bookingReference,
  appointmentId: optionalText(100),
  token: z.string().trim().min(1).max(200),
  reason: optionalText(500),
  email: optionalText(254),
});

/**
 * The booking a reschedule or cancel refers to, from our own records only (never matched by the caller's email).
 * The token is checked against the scan reference, or against the appointment id when there is no scan.
 */
async function findVerifiedBooking(reference: string | undefined, appointmentId: string | undefined, token: string) {
  const scan = reference
    ? await prisma.pressureScanSubmission.findFirst({ where: { referenceNumber: reference } })
    : null;
  if (reference && !scan) return null;

  const tokenKey = scan ? scan.referenceNumber : appointmentId;
  if (!tokenKey || !verifyBookingToken(tokenKey, token)) return null;

  const ledger = await prisma.scheduledEmail.findFirst({
    where: appointmentId
      ? {
          appointmentId,
          ...(scan ? { referenceNumber: scan.referenceNumber } : {}),
        }
      : {
          ...(scan ? { referenceNumber: scan.referenceNumber } : {}),
          OR: [
            { appointmentId: { not: null } },
            { emailType: { in: ['booking_confirmation', 'reminder_24h', 'reminder_1h'] } },
          ],
        },
    orderBy: { createdAt: 'desc' },
  });
  if (appointmentId && !ledger) return null;

  // Prefer the email address typed at booking time (ledger.contactEmail) over scan.email
  const email = (ledger?.contactEmail || scan?.email || '').trim().toLowerCase();
  if (!email) return null;

  const timezone = extractBookingTimezoneMeta(ledger?.htmlBody, scan?.submittedContext);

  // Resolve the current appointment start time from the scan record or scheduled email ledger
  let currentAppointmentAt: Date | null = scan?.scheduledReviewAt ?? null;
  if (!currentAppointmentAt && ledger) {
    const lastSeg = (ledger.idempotencyKey || '').split(':').pop() || '';
    if (/^\d{12,}$/.test(lastSeg)) {
      const parsedMs = Number(lastSeg);
      if (Number.isFinite(parsedMs)) currentAppointmentAt = new Date(parsedMs);
    }
    if (!currentAppointmentAt && ledger.emailType === 'reminder_24h') {
      currentAppointmentAt = new Date(ledger.sendAt.getTime() + 24 * 60 * 60 * 1000);
    } else if (!currentAppointmentAt && ledger.emailType === 'reminder_1h') {
      currentAppointmentAt = new Date(ledger.sendAt.getTime() + 60 * 60 * 1000);
    }
  }

  return {
    scan,
    email,
    appointmentId: ledger?.appointmentId || undefined,
    referenceNumber: scan?.referenceNumber,
    currentAppointmentAt,
    timezone,
    alreadyCancelled: scan ? !scan.scheduledReviewAt : ledger?.status === 'cancelled',
  };
}

const apiRoutes = Router();

apiRoutes.use('/consent', consentRoutes);

// Ephemeral in-memory session store (Zero Database Retention)
interface EphemeralSession {
  answers: any[];
  domainScores?: { domain: string; mean: number; normalised: number }[];
  finalScore?: number;
  overallMean?: number;
  tier?: string;
  methodologyVersion?: string;
  founder: {
    name: string;
    company: string;
    email: string;
    phone: string;
    revenue: string;
    reference_number?: string;
  };
  expiresAt: number;
}

const ephemeralSessions = new Map<string, EphemeralSession>();

// Periodically clean up expired ephemeral sessions every 15 minutes
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of ephemeralSessions.entries()) {
    if (session.expiresAt < now) {
      ephemeralSessions.delete(id);
    }
  }
}, 15 * 60 * 1000);

/**
 * @openapi
 * components:
 *   schemas:
 *     Question:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *         domain:
 *           type: string
 *         text:
 *           type: string
 *         order:
 *           type: integer
 *     PressureOption:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *         key:
 *           type: string
 *         title:
 *           type: string
 *         hint:
 *           type: string
 *         order:
 *           type: integer
 *     ScaleOption:
 *       type: object
 *       properties:
 *         key:
 *           type: string
 *         label:
 *           type: string
 *         value:
 *           type: integer
 *     AssessmentSubmission:
 *       type: object
 *       properties:
 *         founder:
 *           type: object
 *           properties:
 *             founder:
 *               type: string
 *             company:
 *               type: string
 *             phone:
 *               type: string
 *             email:
 *               type: string
 *             revenue:
 *               type: string
 *             team:
 *               type: string
 *             industry:
 *               type: string
 *             role:
 *               type: string
 *             stage:
 *               type: string
 *         answers:
 *           type: array
 *           items:
 *             type: integer
 *           description: Array of numeric scores from 1-4
 */

/**
 * @openapi
 * /ping:
 *   get:
 *     summary: Health check ping
 *     description: Returns pong to verify the API is responsive.
 *     tags:
 *       - Health
 *     responses:
 *       200:
 *         description: Success
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: pong
 */
apiRoutes.get('/ping', (req, res) => {
  res.json({ message: 'pong' });
});

/**
 * @openapi
 * /scan/config:
 *   get:
 *     summary: Get Dynamic Scan Configuration
 *     description: Returns the dynamic diagnostic questions, pressure options, and form fields (revenue bands, stages, scale options).
 *     tags:
 *       - Configuration
 *     responses:
 *       200:
 *         description: Scan configuration payload
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 questions:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Question'
 *                 pressureOptions:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/PressureOption'
 *                 revenueBands:
 *                   type: array
 *                   items:
 *                     type: string
 *                 stages:
 *                   type: array
 *                   items:
 *                     type: string
 *                 scaleOptions:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/ScaleOption'
 */
let cachedConfig: any = null;
let cacheTime = 0;
const CACHE_TTL = 30 * 1000; // 30 seconds

apiRoutes.get('/scan/config', async (req, res) => {
  try {
    const now = Date.now();
    // No public cache bypass (?refresh): every call would cost 5 queries.
    if (cachedConfig && now - cacheTime < CACHE_TTL) {
      return res.json(cachedConfig);
    }

    const [questions, pressureOptions, rawRevenue, rawStages, rawScale] = await Promise.all([
      prisma.question.findMany({ orderBy: { order: 'asc' } }),
      prisma.pressureOption.findMany({ orderBy: { order: 'asc' } }),
      prisma.systemConfig.findUnique({ where: { key: 'revenueBands' } }),
      prisma.systemConfig.findUnique({ where: { key: 'stages' } }),
      prisma.systemConfig.findUnique({ where: { key: 'scaleOptions' } })
    ]);

    cachedConfig = {
      questions,
      pressureOptions,
      revenueBands: rawRevenue ? JSON.parse(rawRevenue.value) : [],
      stages: rawStages ? JSON.parse(rawStages.value) : [],
      scaleOptions: rawScale ? JSON.parse(rawScale.value) : []
    };
    cacheTime = now;

    res.json(cachedConfig);
  } catch (error) {
    console.error('Error fetching scan config:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * @openapi
 * /assessments/submit:
 *   post:
 *     summary: Submit a new assessment
 *     description: Saves founder assessment data and triggers asynchronous scoring.
 *     tags:
 *       - Assessment
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/AssessmentSubmission'
 *     responses:
 *       201:
 *         description: Assessment submitted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 id:
 *                   type: string
 *                   description: The ID of the saved assessment
 */
/**
 * @openapi
 * /assessments/session/{sessionId}:
 *   get:
 *     summary: Retrieve session data
 *     description: Gets the assessment and founder context by sessionId
 *     tags:
 *       - Assessment
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Session data
 *       404:
 *         description: Not found
 */
apiRoutes.get('/assessments/session/:sessionId', async (req, res) => {
  try {
    const { sessionId } = req.params;

    // 1. Search persistent PostgreSQL PressureScanSubmission first (by ID or referenceNumber)
    const dbSub = await prisma.pressureScanSubmission.findFirst({
      where: {
        OR: [
          { id: sessionId },
          { referenceNumber: sessionId },
        ],
      },
    });

    // Public: only what the website's results page reads (reference and the founder's own name, email, company).
    if (dbSub) {
      return res.json({
        id: dbSub.id,
        sessionId: dbSub.id,
        referenceNumber: dbSub.referenceNumber,
        reference_number: dbSub.referenceNumber,
        founder: {
          name: dbSub.fullName,
          email: dbSub.email,
          company: dbSub.companyName,
        },
      });
    }

    // 2. Fallback to in-memory ephemeral sessions for backward compatibility
    const session = ephemeralSessions.get(sessionId);
    if (session && session.expiresAt > Date.now()) {
      return res.json({
        id: sessionId,
        sessionId,
        referenceNumber: session.founder?.reference_number || sessionId,
        reference_number: session.founder?.reference_number || sessionId,
        founder: {
          name: session.founder?.name || '',
          email: session.founder?.email || '',
          company: session.founder?.company || '',
        },
      });
    }

    return res.status(404).json({ error: 'Session not found or expired' });
  } catch (error) {
    console.error('Error fetching session:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Helper for deterministic domains
const OFFICIAL_DOMAINS = [
  { domain: 'Founder Involvement', qNums: [1, 2] },
  { domain: 'Decision Load', qNums: [3, 4] },
  { domain: 'Execution Rhythm', qNums: [5, 6] },
  { domain: 'Leadership Ownership', qNums: [7, 8] },
  { domain: 'Operational Resilience', qNums: [9, 10] },
];

function domainToSlug(d: string): string {
  return d.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

async function generateUniqueScanRef(): Promise<string> {
  const year = new Date().getFullYear();
  for (let attempt = 0; attempt < 25; attempt++) {
    const seq = Math.floor(100000 + Math.random() * 900000);
    const candidate = `LP-FPS-${year}-${seq}`;
    const exists = await prisma.pressureScanSubmission.findUnique({
      where: { referenceNumber: candidate },
    });
    if (!exists) {
      return candidate;
    }
  }
  return `LP-FPS-${year}-${Date.now().toString().slice(-6)}`;
}

apiRoutes.post('/assessments/submit', assessmentRateLimiter, async (req, res) => {
  try {
    const { founder, answers } = req.body;

    // V1.1 Qualification Access Control (Test J):
    // Enforced by default (only disabled if explicitly set to FPS_ENFORCE_QUALIFICATION=false).
    const rawQualToken =
      (typeof req.body.qualificationToken === 'string' ? req.body.qualificationToken : '') ||
      (typeof req.headers['x-qualification-token'] === 'string' ? req.headers['x-qualification-token'] : '');
    let verifiedQual = rawQualToken ? verifyQualificationToken(rawQualToken) : null;
    if ((process.env.FPS_ENFORCE_QUALIFICATION !== 'false' || rawQualToken) && !verifiedQual) {
      return res.status(403).json({
        success: false,
        error: 'QUALIFICATION_REQUIRED',
        message: 'A valid Founder Pressure Scan qualification is required before submitting the assessment.',
      });
    }

    if (!founder || typeof founder !== 'object') {
      return res.status(400).json({ error: 'Founder information is required.' });
    }

    // ─── Sub-Task 2: Strict Validation Engine ────────────────────────────────
    // 2.1 Exactly 10 answers: integer 1..5 OR explicit "N/A" / "Not Applicable" (excluded from scoring)
    if (!answers || !Array.isArray(answers) || answers.length !== 10) {
      return res.status(400).json({ error: 'Answers array length MUST equal exactly 10 complete answers.' });
    }

    const validatedScores: Array<number | null> = [];
    for (let i = 0; i < 10; i++) {
      const item = answers[i];
      const rawVal =
        item && typeof item === 'object'
          ? (item.score ?? item.value ?? item.rating ?? item.answer ?? item.val)
          : item;
      const isExplicitNa =
        rawVal === null ||
        (typeof rawVal === 'string' && /^(n\/?a|not applicable|n\.v\.t\.?)$/i.test(rawVal.trim()));

      if (isExplicitNa) {
        validatedScores.push(null);
        continue;
      }

      let parsedScore: number | null = null;
      try {
        parsedScore = parseAnswerScoreOrNa(item, i + 1);
      } catch {
        return res.status(400).json({
          error: `Question ${i + 1} score must be an integer between 1 and 5, or "N/A".`,
        });
      }
      if (parsedScore === null || !Number.isInteger(parsedScore) || parsedScore < 1 || parsedScore > 5) {
        return res.status(400).json({
          error: `Question ${i + 1} score must be an integer between 1 and 5, or "N/A".`,
        });
      }
      validatedScores.push(parsedScore);
    }

    const numericScores = validatedScores.filter((s): s is number => s !== null);
    if (numericScores.length === 0) {
      return res.status(400).json({ error: 'At least one question must be answered with a 1–5 rating.' });
    }

    // 2.2 Mandatory Consent & Disclosures (supporting both backend and frontend property conventions)
    const methodologyAcknowledged = Boolean(
      req.body.methodologyAcknowledged ??
      founder.methodologyAcknowledged ??
      req.body.consent?.methodologyAcknowledged ??
      req.body.consent?.acknowledgedHowItWorks ??
      founder.understandsScan ??
      founder.acknowledgedHowItWorks
    );
    const privacyAcknowledged = Boolean(
      req.body.privacyAcknowledged ??
      founder.privacyAcknowledged ??
      req.body.consent?.privacyAcknowledged ??
      req.body.consent?.privacyAccepted ??
      founder.agreedToPolicy ??
      founder.privacyAccepted
    );

    if (!methodologyAcknowledged) {
      return res.status(400).json({ error: 'methodologyAcknowledged must be explicitly accepted.' });
    }
    if (!privacyAcknowledged) {
      return res.status(400).json({ error: 'privacyAcknowledged must be explicitly accepted.' });
    }

    const marketingConsent = Boolean(
      req.body.marketingConsent ??
      req.body.consent?.marketingOptional ??
      founder.marketingConsent ??
      founder.marketingOptional
    );

    // 2.3 Founder text fields: plain strings of bounded length (they reach Prisma, GHL and staff emails)
    for (const field of ['founder', 'name', 'company', 'email', 'phone', 'revenue', 'companyStage', 'stage', 'role', 'industry', 'initial_reason', 'reason', 'pressure', 'howDidYouHear']) {
      const value = founder[field];
      if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 500)) {
        return res.status(400).json({ error: `Invalid value for ${field}.` });
      }
    }
    // A phone GHL would refuse would otherwise skip the briefing, results email and follow-ups.
    if (founder.phone && !/^\+?[0-9\s()\-]{5,30}$/.test(founder.phone.trim())) {
      return res.status(400).json({ error: 'Please enter a valid phone number.' });
    }

    // 2.4 Email Validation
    const cleanEmail = (founder.email || '').trim().toLowerCase();
    if (!cleanEmail) {
      return res.status(400).json({ error: 'Business email is required.' });
    }
    const emailCheck = validateEmailBasic(cleanEmail);
    if (!emailCheck.valid) {
      return res.status(400).json({ error: emailCheck.error || 'Please enter a valid business email.' });
    }

    // 2.5 Idempotency: a retry of the same scan (the website sends one key per scan) returns the saved one.
    const idempotencyKey =
      typeof req.body.idempotencyKey === 'string' && /^[A-Za-z0-9-]{8,100}$/.test(req.body.idempotencyKey)
        ? req.body.idempotencyKey
        : null;
    if (idempotencyKey) {
      const saved = await prisma.pressureScanSubmission.findFirst({
        where: { email: cleanEmail, submittedContext: { path: ['idempotencyKey'], equals: idempotencyKey } },
        select: { id: true, referenceNumber: true },
      });
      if (saved) {
        return res.status(201).json({
          success: true,
          referenceNumber: saved.referenceNumber,
          humanReviewNotice:
            "The automated outcome identifies directional signals based on your answers. Lionel Eersteling's Human Review will examine the context, interpretation, and deliberate control structures.",
          nextSteps: {
            title: 'Begin a Strategic Conversation',
            actionUrl: '/connect',
          },
          id: saved.id,
          sessionId: saved.id,
          bookingToken: signBookingToken(saved.referenceNumber) || undefined,
        });
      }
    }

    // ─── Sub-Task 3: Deterministic Scoring & 5-Domain Engine (N/A excluded) ──
    const domainScores: Array<{ domain: string; mean: number; normalised: number }> = [];
    let maxDomainMean = -1;

    OFFICIAL_DOMAINS.forEach((dGroup) => {
      const vals = [validatedScores[dGroup.qNums[0] - 1], validatedScores[dGroup.qNums[1] - 1]].filter(
        (v): v is number => v !== null
      );
      if (vals.length === 0) {
        domainScores.push({ domain: dGroup.domain, mean: 0, normalised: 0 });
        return;
      }
      const mean = Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2));
      const normalised = Number((((mean - 1) / 4) * 100).toFixed(2));
      domainScores.push({ domain: dGroup.domain, mean, normalised });
      if (mean > maxDomainMean) {
        maxDomainMean = mean;
      }
    });

    // Overall Raw Mean across answered questions only (N/A excluded)
    const rawSum = numericScores.reduce((sum, s) => sum + s, 0);
    const overallRawMean = Number((rawSum / numericScores.length).toFixed(2));

    // Normalised Score = ((Mean - 1) / 4) * 100
    const overallNormalised = Number((((overallRawMean - 1) / 4) * 100).toFixed(2));

    // Classify signal
    let signalClassification = 'Limited Signal';
    if (overallNormalised >= 75) signalClassification = 'Priority Signal';
    else if (overallNormalised >= 50) signalClassification = 'Active Signal';
    else if (overallNormalised >= 25) signalClassification = 'Emerging Signal';

    // Primary Signal Area(s) (supports joint ties)
    const primarySignalAreas = domainScores
      .filter((d) => Math.abs(d.mean - maxDomainMean) < 0.001)
      .map((d) => d.domain);

    const primaryJoined = primarySignalAreas.join(' & ');

    // Qualitative Copy
    const insights: Record<string, { opp: string; q: string; interp: string }> = {
      'Founder Involvement': {
        opp: 'Delegation of Operational Execution',
        q: 'Where does progress slow down when you are not directly involved?',
        interp: 'Your responses indicate that organizational momentum and daily progress remain concentrated around your personal oversight.',
      },
      'Decision Load': {
        opp: 'Distribution of Strategic and Operational Decision Rights',
        q: 'Which decisions continue to bottleneck around you?',
        interp: 'Your responses indicate that a relatively high proportion of operational and strategic decisions may still require your direct involvement.',
      },
      'Execution Rhythm': {
        opp: 'Operating Cadence and Delivery Consistency',
        q: 'Are priorities holding their schedule without repeated founder intervention?',
        interp: 'Your responses indicate that strategic delivery cadence and commitments require continuous founder intervention to stay on schedule.',
      },
      'Leadership Ownership': {
        opp: 'Executive Mandates and Autonomous Ownership',
        q: 'Do your leaders resolve ambiguous issues within clear boundaries?',
        interp: 'Your responses indicate that leadership accountability repeatedly defers consequential decisions back to you instead of resolving outcomes autonomously.',
      },
      'Operational Resilience': {
        opp: 'Scalable Operating Systems and Team Resilience',
        q: 'How well does the organisation absorb pressure without losing cadence?',
        interp: 'Your responses indicate that the organisation experiences operational friction and strain when key leaders are under sustained demand.',
      },
    };

    const firstPrimary = primarySignalAreas[0] || 'Founder Involvement';
    const primaryInsight = insights[firstPrimary] || insights['Founder Involvement'];

    // ─── Sub-Task 4: Reference Generation & PostgreSQL Persistence ───────────
    // Always generated here: a client-chosen reference would reach staff emails and links.
    const referenceNumber = await generateUniqueScanRef();

    const structuredAnswers = validatedScores.map((score, i) => ({
      questionNumber: i + 1,
      domain: OFFICIAL_DOMAINS[Math.floor(i / 2)].domain,
      score,
    }));

    const participantName = (founder.founder || founder.name || 'Anonymous Founder').trim();
    const companyName = (founder.company || 'Confidential').trim();

    // V1.1 Contextual Dossier Modules (B & C) when qualification record exists
    let qualificationRecord: any = null;
    if (verifiedQual) {
      qualificationRecord = await prisma.pressureScanQualification
        .findUnique({ where: { id: verifiedQual.qid } })
        .catch(() => null);
    }

    // Multi-select initial pressure reasons (context-only; scoring/weighting unchanged)
    const primaryPressureRaw = String(founder.initial_reason || founder.reason || founder.pressure || '').trim() || null;
    const rawAdditionalPressures =
      founder.additionalPressures ?? founder.additional_pressures ?? founder.additional_reasons;
    const additionalPressures: string[] = [];
    if (Array.isArray(rawAdditionalPressures)) {
      const primaryNorm = (primaryPressureRaw || '').toLowerCase();
      const seen = new Set<string>();
      for (const item of rawAdditionalPressures) {
        const clean = String(item || '').trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (key === primaryNorm || seen.has(key)) continue;
        seen.add(key);
        additionalPressures.push(clean);
        if (additionalPressures.length >= 2) break;
      }
    }
    const additionalObjectives: string[] = Array.isArray(qualificationRecord?.additionalObjectives)
      ? qualificationRecord.additionalObjectives
      : [];

    const v11Diagnostics = computeContextualDiagnostics(validatedScores);
    const v11Dossier = buildAdvisorDossierModules(v11Diagnostics, {
      qualificationStatus: verifiedQual ? verifiedQual.status : 'LEGACY',
      employeeBand: qualificationRecord?.employeeBand,
      usesExternalContractors: qualificationRecord?.usesExternalContractors,
      revenueBandEur: qualificationRecord?.revenueBandEur,
      leadershipCount: qualificationRecord?.leadershipCount,
      delegationYesNo: qualificationRecord?.delegationYesNo,
      primaryObjective: qualificationRecord?.primaryObjective,
      additionalObjectives,
      initialReason: primaryPressureRaw || undefined,
      additionalReasons: additionalPressures,
      companyName,
    });

    const submission = await prisma.pressureScanSubmission.create({
      data: {
        referenceNumber,
        methodologyVersion: verifiedQual ? '1.1' : '1.0',
        questionSetVersion: '1.0',
        fullName: participantName,
        email: cleanEmail,
        companyName,
        phone: founder.phone || null,
        qualificationId: verifiedQual?.qid || null,
        qualificationStatus: verifiedQual ? verifiedQual.status : 'LEGACY',
        advisorIntelligence: v11Dossier.advisorIntelligence as any,
        sessionPreparation: v11Dossier.sessionPreparation as any,
        submittedContext: {
          revenue: founder.revenue || null,
          companyStage: founder.companyStage || founder.stage || null,
          role: founder.role || 'Founder / CEO',
          industry: founder.industry || null,
          initial_reason: primaryPressureRaw,
          additional_reasons: additionalPressures,
          primaryObjective: qualificationRecord?.primaryObjective || null,
          additionalObjectives,
          locale: qualificationRecord?.locale || null,
          howDidYouHear: founder.howDidYouHear || req.body.howDidYouHear || null,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        },
        answers: structuredAnswers,
        overallRawMean,
        overallNormalised,
        domainScores,
        primarySignalAreas,
        signalClassification,
        methodologyAcknowledged: true,
        privacyAcknowledged: true,
        marketingConsent,
        reviewStatus: 'AWAITING_REVIEW',
        zoomMeetingUrl: process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance',
        // The site the scan came from, so staging and laptop scans stay out of production numbers.
        host: siteHostFromRequest(req),
      },
    });

    // Also cache in memory for backwards compatibility with legacy session polling
    ephemeralSessions.set(submission.id, {
      answers: validatedScores,
      domainScores,
      finalScore: Math.round(overallNormalised),
      overallMean: overallRawMean,
      tier: signalClassification,
      methodologyVersion: '1.0',
      founder: {
        name: participantName,
        company: companyName,
        email: cleanEmail,
        phone: founder.phone || '',
        revenue: founder.revenue || '',
        reference_number: referenceNumber,
      },
      expiresAt: Date.now() + 30 * 60 * 1000,
    });

    // CRM in-app notification feed (Item 1 & 2 in Implementation Plan)
    inboxService.notify({
      category: 'LEAD',
      type: 'PRESSURE_SCAN_SUBMITTED',
      title: 'New Founder Pressure Scan',
      message: `${participantName} (${companyName || 'Founder'}) completed scan · Score ${Math.round(overallNormalised)}/100`,
      link: '/analytics',
      workspace: 'leaders_performance',
      entityId: submission.id,
      dedupeKey: `PRESSURE_SCAN_SUBMITTED:${submission.id}`,
      roles: ['Approver', 'Advisor'],
    }).catch((err) => console.warn('[PressureScan] Inbox notify warning:', err?.message));

    // ─── Sub-Task 4 & 6: GHL Smart Deduplication & Secure Staff Alert ─────────
    try {
      const primarySlug = domainToSlug(primarySignalAreas[0] || 'founder-involvement');
      const contactTags = [
        'founder-pressure-scan',
        'scan-v1.0',
        `primary-${primarySlug}`,
        ...(marketingConsent ? ['Newsletter'] : []),
      ];

      // A GHL failure no longer skips the emails below: whatever GHL doesn't accept is queued for a retry.
      const contactId: string | undefined = await upsertContact({
        email: cleanEmail,
        firstName: participantName,
        phone: founder.phone,
        tags: contactTags,
        customFields: [
          { name: 'Last Scan Ref', value: referenceNumber },
          { name: 'Primary Signal Area', value: primaryJoined },
          { name: 'Normalised Score', value: `${overallNormalised}%` },
        ],
        howDidYouHear: founder.howDidYouHear || req.body.howDidYouHear,
        attribution: req.body.attribution,
      }).catch((e: any) => {
        console.error('[Pressure Scan] GHL contact upsert failed:', e?.message || e);
        return undefined;
      });

      // Persist lead attribution to PostgreSQL
      syncLeadAttribution(
        {
          email: cleanEmail,
          leadName: participantName,
          leadForm: 'founder_pressure_scan',
          howDidYouHear: founder.howDidYouHear || req.body.howDidYouHear,
          attribution: req.body.attribution,
          phone: founder.phone,
          ghlContactId: contactId,
          tags: contactTags,
        },
        req
      ).catch((attrErr) => console.warn('[Pressure Scan] Attribution tracking notice:', attrErr));

      // Enroll in newsletter if opted in
      if (marketingConsent) {
        try {
          const existingSub = await prisma.newsletterSubscriber.findUnique({
            where: { email: cleanEmail },
          });
          let token: string = randomUUID();
          let shouldSendWelcome = false;
          if (!existingSub) {
            shouldSendWelcome = true;
            await prisma.newsletterSubscriber.create({
              data: {
                email: cleanEmail,
                firstName: participantName || null,
                consentGiven: true,
                consentDate: new Date(),
                consentSource: 'founder_pressure_scan',
                privacyPolicyVersion: 'v2026.3',
                subscribed: true,
                status: 'subscribed',
                unsubscribeToken: token,
                source: 'Founder Pressure Scan',
                ghlContactId: contactId || null,
                subscribedAt: new Date(),
              },
            });
          } else if (!existingSub.subscribed) {
            // An unsubscribe is never undone from here: anyone can type any email into the scan.
            console.log('[Pressure Scan] Newsletter: address previously unsubscribed; left unsubscribed.');
          } else {
            // Already an active subscriber (e.g. enrolled during calibrate step or prior) - do NOT re-send welcome email!
            token = existingSub.unsubscribeToken || token;
            shouldSendWelcome = false;
          }

          if (shouldSendWelcome) {
            sendNewsletterWelcomeEmail(cleanEmail, contactId, token, participantName).catch((nlErr) =>
              console.warn('[Pressure Scan] Newsletter subscriber record notice:', nlErr)
            );
          }
        } catch (nlErr) {
          console.warn('[Pressure Scan] Newsletter subscriber record notice:', nlErr);
        }
      }

      if (contactId) {
        // GHL Opportunity Deduplication: Checks for existing open opportunities first
        await createOpportunityWithDedup(
          contactId,
          `Founder Pressure Scan - ${companyName || participantName}`,
          referenceNumber
        );
      }

      // 1. Internal Advisor Briefing (Executive Dossier PDF) to Lionel & Staff; a staff address GHL didn't accept
      //    it for is queued for a retry.
      const missedStaff = await sendScanStaffBriefing(submission);
      for (const staffEmail of missedStaff) {
        await queueScanEmailRetry({
          emailType: 'scan_briefing',
          idempotencyKey: `scan_briefing:${referenceNumber}:${staffEmail}`,
          contactEmail: staffEmail,
          subject: `Staff briefing: Founder Pressure Scan (Ref: ${referenceNumber})`,
          referenceNumber,
          reason: 'GHL did not accept the staff briefing',
        });
      }

      // 2. Participant-Facing Results Email to Founder, and 3. its row in the scheduled_emails ledger: 'sent', or
      //    queued for a retry when GHL didn't accept it.
      const resultsSubject = 'Your Founder Pressure Scan — Next Step';
      if (await sendScanResultsEmail(submission, contactId)) {
        await prisma.scheduledEmail.upsert({
          where: { idempotencyKey: `results:${referenceNumber}` },
          create: {
            contactId: contactId || '',
            contactEmail: cleanEmail,
            emailType: 'results',
            subject: resultsSubject,
            htmlBody: '',
            sendAt: submission.createdAt || new Date(),
            status: 'sent',
            sentAt: new Date(),
            scanType: 'founder_pressure_scan',
            referenceNumber,
            idempotencyKey: `results:${referenceNumber}`,
          },
          update: {
            status: 'sent',
            sentAt: new Date(),
          },
        }).catch((e: any) => console.warn('[Pressure Scan] Notice recording results email:', e.message || e));
      } else {
        await queueScanEmailRetry({
          emailType: 'results',
          idempotencyKey: `results:${referenceNumber}`,
          contactEmail: cleanEmail,
          contactId,
          subject: resultsSubject,
          referenceNumber,
          reason: contactId ? 'GHL did not accept the results email' : 'The GHL contact could not be written',
        });
      }

      // 4. Schedule First Follow-up (Day 2) and Final Follow-up (Day 5): sales emails, only with marketing consent.
      //    Without a GHL contact yet, the worker writes it when the follow-up is due.
      if (marketingConsent) {
        await scheduleScanFollowups({
          contactId: contactId || '',
          email: cleanEmail,
          participantName,
          companyName,
          referenceNumber,
          primarySignalArea: primaryJoined,
          submittedAt: submission.createdAt || new Date(),
        });
      }
    } catch (ghlError) {
      console.error('[Pressure Scan] GHL/Email integration non-fatal error:', ghlError);
    }

    // ─── Sub-Task 5: Public API Response Sanitization ─────────────────────────
    // Strictly ZERO numerical percentages, scores, or diagnostic signal details returned to founder
    return res.status(201).json({
      success: true,
      referenceNumber,
      humanReviewNotice:
        "The automated outcome identifies directional signals based on your answers. Lionel Eersteling's Human Review will examine the context, interpretation, and deliberate control structures.",
      nextSteps: {
        title: 'Begin a Strategic Conversation',
        actionUrl: '/connect',
      },
      id: submission.id,
      sessionId: submission.id,
      // Proves this browser owns the scan, for /booking/schedule, /reschedule and /cancel.
      bookingToken: signBookingToken(referenceNumber) || undefined,
    });
  } catch (error) {
    console.error('Error submitting assessment:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * @openapi
 * /scan/lookup:
 *   get:
 *     summary: Lookup Previous Scan Submission
 *     description: Checks if a business email has already completed a scan or booked a review session (Resumption logic).
 *     tags:
 *       - Assessment
 *     parameters:
 *       - in: query
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *         description: Participant business email to lookup
 *     responses:
 *       200:
 *         description: Scan lookup result (ALREADY_SCHEDULED, AWAITING_SCHEDULE, or NOT_FOUND)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 found:
 *                   type: boolean
 *                   example: true
 *                 status:
 *                   type: string
 *                   enum: [ALREADY_SCHEDULED, AWAITING_SCHEDULE, NOT_FOUND]
 *                   example: ALREADY_SCHEDULED
 *                 referenceNumber:
 *                   type: string
 *                   example: LP-FPS-2026-1042
 *                   description: Only for a lookup by reference.
 *                 submission:
 *                   type: object
 *                   description: Only for a lookup by reference (referenceNumber, fullName, companyName, email, scheduledReviewAt, zoomJoinUrl). A lookup by email returns found and status only.
 *       400:
 *         description: Valid business email is required
 *       500:
 *         description: Internal Server Error
 */
apiRoutes.get('/scan/lookup', scanLookupRateLimiter, async (req, res) => {
  try {
    const rawEmail = (typeof req.query.email === 'string' ? req.query.email : '').trim().toLowerCase();
    const rawRef = (typeof req.query.ref === 'string' ? req.query.ref : typeof req.query.id === 'string' ? req.query.id : '').trim();
    const rawToken = (typeof req.query.t === 'string' ? req.query.t : typeof req.query.token === 'string' ? req.query.token : '').trim();

    if (!rawEmail && !rawRef) {
      return res.status(400).json({ error: 'Valid business email or reference number is required.' });
    }

    // Direct lookup by reference number or ID: PII (name, email, company, Zoom link) is returned ONLY when
    // accompanied by a valid signed booking token (`t` / `token`). Without a valid token, return status only.
    if (rawRef) {
      const submission = await prisma.pressureScanSubmission.findFirst({
        where: {
          OR: [{ referenceNumber: rawRef }, { id: rawRef }],
        },
      });

      if (!submission) {
        return res.json({ found: false, status: 'NOT_FOUND' });
      }

      const hasValidToken = Boolean(rawToken && verifyBookingToken(submission.referenceNumber, rawToken));
      const zoomUrl = submission.zoomMeetingUrl || process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance';
      // Only a review still ahead counts as scheduled (cancel clears the time; a past one can be booked again).
      const isScheduled = Boolean(submission.scheduledReviewAt && submission.scheduledReviewAt.getTime() > Date.now());

      return res.json({
        found: true,
        status: isScheduled ? 'ALREADY_SCHEDULED' : 'AWAITING_SCHEDULE',
        submission: hasValidToken
          ? {
              referenceNumber: submission.referenceNumber,
              fullName: submission.fullName,
              companyName: submission.companyName,
              email: submission.email,
              scheduledReviewAt: submission.scheduledReviewAt,
              zoomJoinUrl: isScheduled ? zoomUrl : null,
            }
          : {
              referenceNumber: submission.referenceNumber,
              scheduledReviewAt: submission.scheduledReviewAt,
            },
        referenceNumber: submission.referenceNumber,
      });
    }

    // By email anyone can type any address: answer only whether a scan exists (all the website reads).
    // 1. Check if there is an active confirmed scheduled review for this email first
    const scheduledSubmission = await prisma.pressureScanSubmission.findFirst({
      where: {
        email: rawEmail,
        scheduledReviewAt: { gt: new Date() },
      },
      select: { id: true },
    });

    if (scheduledSubmission) {
      return res.json({ found: true, status: 'ALREADY_SCHEDULED' });
    }

    // 2. Otherwise any scan submission awaiting review scheduling
    const latestSubmission = await prisma.pressureScanSubmission.findFirst({
      where: { email: rawEmail },
      select: { id: true },
    });

    if (!latestSubmission) {
      return res.json({ found: false, status: 'NOT_FOUND' });
    }

    return res.json({ found: true, status: 'AWAITING_SCHEDULE' });
  } catch (error) {
    console.error('[Scan Lookup] Error checking email status:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ─── Sub-Task 6: Secure Human Review Dossier APIs ─────────────────────────────

/**
 * GET /api/v1/scan/review/:referenceNumber
 * Protected dossier view for Mr. Lionel (Requires CRM Auth)
 */
apiRoutes.get('/scan/review/:referenceNumber', requireCrmAuth, requireWorkspaceAuth, requireLeadersPerformanceBrand, async (req, res) => {
  try {
    const referenceNumber = String(req.params.referenceNumber);
    const submission = await prisma.pressureScanSubmission.findFirst({
      where: {
        OR: [{ referenceNumber }, { id: referenceNumber }],
      },
    });

    if (!submission) {
      return res.status(404).json({ error: 'Review dossier not found for given reference.' });
    }

    return res.json({
      success: true,
      referenceNumber: submission.referenceNumber,
      fullName: submission.fullName,
      email: submission.email,
      companyName: submission.companyName,
      phone: submission.phone,
      submittedContext: submission.submittedContext,
      answers: submission.answers,
      overallRawMean: submission.overallRawMean,
      overallNormalised: submission.overallNormalised,
      domainScores: submission.domainScores,
      primarySignalAreas: submission.primarySignalAreas,
      signalClassification: submission.signalClassification,
      reviewStatus: submission.reviewStatus,
      reviewerNotes: submission.reviewerNotes,
      reviewerDecision: submission.reviewerDecision,
      reviewedAt: submission.reviewedAt,
      reviewedBy: submission.reviewedBy,
      zoomMeetingUrl: submission.zoomMeetingUrl || process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance',
      scheduledReviewAt: submission.scheduledReviewAt,
      submittedAt: submission.createdAt,
    });
  } catch (error) {
    console.error('Error fetching review dossier:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * PATCH /api/v1/scan/review/:referenceNumber
 * Allows Lionel to save reviewer notes, decision, and update reviewStatus (Requires CRM Auth)
 */
apiRoutes.patch('/scan/review/:referenceNumber', requireCrmAuth, requireWorkspaceAuth, requireLeadersPerformanceBrand, requireCrmRoles('super_admin', 'admin', 'manager'), async (req, res) => {
  try {
    const referenceNumber = String(req.params.referenceNumber);
    const { reviewerNotes, reviewerDecision, reviewStatus, zoomMeetingUrl, scheduledReviewAt } = req.body;

    // Participants see this link on /scan/lookup: only https Zoom links (or the configured meeting host).
    if (zoomMeetingUrl !== undefined && zoomMeetingUrl !== null && zoomMeetingUrl !== '') {
      let allowed = false;
      try {
        const url = new URL(String(zoomMeetingUrl));
        const host = url.hostname.toLowerCase();
        let configuredHost = '';
        try {
          configuredHost = process.env.REVIEW_MEETING_URL ? new URL(process.env.REVIEW_MEETING_URL).hostname.toLowerCase() : '';
        } catch (_) { }
        allowed =
          typeof zoomMeetingUrl === 'string' &&
          zoomMeetingUrl.length <= 500 &&
          url.protocol === 'https:' &&
          (host === 'zoom.us' || host.endsWith('.zoom.us') || (!!configuredHost && host === configuredHost));
      } catch (_) {
        allowed = false;
      }
      if (!allowed) {
        return res.status(400).json({ error: 'zoomMeetingUrl must be an https Zoom meeting link.' });
      }
    }

    const existing = await prisma.pressureScanSubmission.findFirst({
      where: {
        OR: [{ referenceNumber }, { id: referenceNumber }],
      },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Submission not found to update.' });
    }

    const updated = await prisma.pressureScanSubmission.update({
      where: { id: existing.id },
      data: {
        reviewerNotes: reviewerNotes !== undefined ? reviewerNotes : existing.reviewerNotes,
        reviewerDecision: reviewerDecision !== undefined ? reviewerDecision : existing.reviewerDecision,
        reviewStatus: reviewStatus !== undefined ? reviewStatus : existing.reviewStatus,
        zoomMeetingUrl: zoomMeetingUrl !== undefined ? zoomMeetingUrl || null : existing.zoomMeetingUrl,
        scheduledReviewAt: scheduledReviewAt ? new Date(scheduledReviewAt) : existing.scheduledReviewAt,
        reviewedAt: new Date(),
        // The signed-in reviewer, never a name from the request body.
        reviewedBy: req.crmUser?.name || req.crmUser?.email || existing.reviewedBy || 'Lionel Eersteling',
      },
    });

    return res.json({ success: true, submission: updated });
  } catch (error) {
    console.error('Error updating review dossier:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * GET /api/v1/scan/review/:referenceNumber/pdf
 * Downloads standard PDF 1.4 Dossier (Requires CRM Auth)
 */
apiRoutes.get('/scan/review/:referenceNumber/pdf', requireCrmAuth, requireWorkspaceAuth, requireLeadersPerformanceBrand, async (req, res) => {
  try {
    const referenceNumber = String(req.params.referenceNumber);
    const submission = await prisma.pressureScanSubmission.findFirst({
      where: {
        OR: [{ referenceNumber }, { id: referenceNumber }],
      },
    });

    if (!submission) {
      return res.status(404).json({ error: 'Submission not found for PDF export' });
    }

    const answersList = Array.isArray(submission.answers) ? (submission.answers as any[]) : [];
    const domainScoresList = Array.isArray(submission.domainScores) ? (submission.domainScores as any[]) : [];

    const audience = (req.query.audience === 'participant' ? 'participant' : 'internal') as 'internal' | 'participant';

    const rawCtx = ((submission.submittedContext || {}) as Record<string, any>) || {};
    let pdfContext: Record<string, any> = { ...rawCtx };
    if (submission.qualificationId && !pdfContext.primaryObjective) {
      const qual = await prisma.pressureScanQualification
        .findUnique({
          where: { id: submission.qualificationId },
          select: { primaryObjective: true, additionalObjectives: true },
        })
        .catch(() => null);
      if (qual) {
        pdfContext = {
          ...pdfContext,
          primaryObjective: qual.primaryObjective || null,
          additionalObjectives: Array.isArray(qual.additionalObjectives) ? qual.additionalObjectives : [],
        };
      }
    }

    const pdfBuffer = generatePressureScanPdf(
      {
        referenceNumber: submission.referenceNumber,
        fullName: submission.fullName,
        email: submission.email,
        companyName: submission.companyName,
        phone: submission.phone,
        submittedContext: pdfContext as any,
        answers: answersList,
        overallRawMean: submission.overallRawMean,
        overallNormalised: submission.overallNormalised,
        domainScores: domainScoresList,
        primarySignalAreas: submission.primarySignalAreas,
        signalClassification: submission.signalClassification,
        submittedAt: submission.createdAt,
        reviewStatus: submission.reviewStatus,
        reviewerNotes: submission.reviewerNotes,
        reviewerDecision: submission.reviewerDecision,
        reviewedAt: submission.reviewedAt,
        reviewedBy: submission.reviewedBy,
        zoomMeetingUrl: submission.zoomMeetingUrl,
        scheduledReviewAt: submission.scheduledReviewAt,
      },
      audience
    );

    const suffix = audience === 'participant' ? '_Results' : '_Executive_Dossier';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Founder_Pressure_Scan_${submission.referenceNumber}${suffix}.pdf"`
    );
    res.setHeader('Content-Length', pdfBuffer.length);
    return res.end(pdfBuffer);
  } catch (error) {
    console.error('Error generating PDF dossier:', error);
    res.status(500).json({ error: 'Failed to generate PDF dossier' });
  }
});

// The Daisy chat and voice routes (/chat/init, /chat/message, /voice/state, /voice/token) were removed: no website
// step leads to the Daisy screens any more, and they were public paid AI calls with unbounded in-memory sessions.

/**
 * @openapi
 * /booking/schedule:
 *   post:
 *     summary: Schedule a strategic review session
 *     description: Accepts founder info and selected time, stores booking, and returns success.
 *     tags:
 *       - Booking
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               email:
 *                 type: string
 *               date:
 *                 type: string
 *               time:
 *                 type: string
 *               timezone:
 *                 type: string
 *               reference:
 *                 type: string
 *               token:
 *                 type: string
 *                 description: The scan's bookingToken; required with a reference when BOOKING_TOKEN_SECRET is set and BOOKING_TOKEN_REQUIRED_FOR_SCHEDULE=true.
 *     responses:
 *       200:
 *         description: Booking scheduled
 *       403:
 *         description: INVALID_BOOKING_TOKEN (the token doesn't match the scan reference)
 */
apiRoutes.post('/booking/schedule', bookingRateLimiter, async (req, res) => {
  const parsed = BookingScheduleSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: 'Missing required booking fields' });
  }
  const { email, date, time, name, phone } = parsed.data;
  const bookingTimezone = normalizeVisitorTimezone(parsed.data.timezone);
  const reference = parsed.data.reference || undefined;

  // Booking for a scan proves the browser owns that scan, once tokens are issued (BOOKING_TOKEN_SECRET set).
  // Enforced only with BOOKING_TOKEN_REQUIRED_FOR_SCHEDULE=true, set once the website sends the token; until then a
  // missing or wrong token is only logged, so setting the secret (needed for reschedule/cancel) can't break booking.
  if (reference && signBookingToken(reference) && !verifyBookingToken(reference, parsed.data.token || '')) {
    if (process.env.BOOKING_TOKEN_REQUIRED_FOR_SCHEDULE === 'true') {
      return res.status(403).json({ error: 'This booking link is not valid.', code: 'INVALID_BOOKING_TOKEN' });
    }
    console.warn(`[booking/schedule] Missing or invalid booking token for ${reference}; allowed until BOOKING_TOKEN_REQUIRED_FOR_SCHEDULE=true`);
  }

  try {
    // Convert '02:30 PM' to '14:30'
    let formattedTime = time;
    const timeMatch = time.match(/(\d+):(\d+)\s*(AM|PM)/i);
    if (timeMatch) {
      let hours = parseInt(timeMatch[1], 10);
      const minutes = timeMatch[2];
      const modifier = timeMatch[3].toUpperCase();
      if (modifier === 'PM' && hours < 12) hours += 12;
      if (modifier === 'AM' && hours === 12) hours = 0;
      formattedTime = `${hours.toString().padStart(2, '0')}:${minutes}`;
    }

    // Checked before anything is written to GHL.
    if (formattedTime < '13:30' || formattedTime > '18:00') {
      return res.status(400).json({ error: 'Bookings are limited to 1:30 PM - 7:00 PM (Dubai time).' });
    }

    const rawDateTimeStr = `${date}T${formattedTime}:00`;
    const dateTimeWithTz = `${rawDateTimeStr}+04:00`;
    const appointmentDate = new Date(dateTimeWithTz);
    if (isNaN(appointmentDate.getTime()) || appointmentDate.getTime() < Date.now() + BOOKING_MIN_NOTICE_MS) {
      return res.status(400).json({ error: 'Please choose a time at least 24 hours from now.' });
    }
    if (appointmentDate.getTime() < getBookingMinDateMs()) {
      return res.status(400).json({ error: 'Appointments are available from 5 January 2027 onwards.' });
    }

    const scan = reference
      ? await prisma.pressureScanSubmission.findFirst({
          where: { referenceNumber: reference },
          select: { id: true, referenceNumber: true, fullName: true, companyName: true, phone: true, primarySignalAreas: true, submittedContext: true },
        })
      : null;

    const contactId = await upsertContact({
      email,
      firstName: name,
      phone,
      tags: ['Booking']
    });

    const appointmentTitle = `Personal Review Conversation - ${name || email}${reference ? ` (${reference})` : ''}`;
    const appointmentData: any = await bookAppointment(contactId, dateTimeWithTz, appointmentTitle);
    const appointmentId = appointmentData?.id || appointmentData?.calendarEvent?.id || undefined;

    console.log(`[Booking Scheduled] Successfully booked for ${email} (${name || 'Founder'}) at ${dateTimeWithTz} [Ref: ${reference || 'N/A'}]`);

    if (scan) {
      const existingCtx =
        scan.submittedContext && typeof scan.submittedContext === 'object'
          ? (scan.submittedContext as Record<string, unknown>)
          : {};
      await prisma.pressureScanSubmission.update({
        where: { id: scan.id },
        data: {
          scheduledReviewAt: appointmentDate,
          zoomMeetingUrl: process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance',
          ...(bookingTimezone ? { submittedContext: { ...existingCtx, bookingTimezone } as any } : {}),
        },
      }).catch((e: unknown) => console.warn('[Pressure Scan] Could not link booking to scan ref:', e));
    }

    // Resolve founder name/company from scan submission if not directly provided in booking body
    let finalName = name;
    let finalCompany = parsed.data.company;
    let finalPhone = phone;

    if (scan) {
      if (!finalName && scan.fullName) finalName = scan.fullName;
      if (!finalCompany && scan.companyName) finalCompany = scan.companyName;
      if (!finalPhone && scan.phone) finalPhone = scan.phone;
    }

    // Cancel pending follow-ups (Day 2 & Day 5) because participant booked a call
    await cancelPendingScanFollowups(email, reference);

    // V1.1 Email 03 — Generate personalised Pre-Session Briefing draft (PENDING_APPROVAL, 2h before session)
    if (scan) {
      const firstName = (finalName || 'Founder').trim().split(/\s+/)[0];
      const primaryFindings =
        Array.isArray(scan.primarySignalAreas) && scan.primarySignalAreas.length > 0
          ? scan.primarySignalAreas.map((area: string) => `Elevated structural pressure signal in ${area}.`)
          : ['Initial organisational pressure signals identified across your scan responses.'];
      await createPreSessionBriefingDraft({
        contactId,
        contactEmail: email,
        firstName,
        companyName: finalCompany || scan.companyName || 'Your Organisation',
        referenceNumber: scan.referenceNumber,
        appointmentId,
        appointmentAt: appointmentDate,
        primaryFindings,
        strategicQuestion: `What structural shift in ${scan.primarySignalAreas?.[0] || 'leadership and delegation'} would create the highest leverage over the next 90 days?`,
        reflectionQuestion: 'Which single recurring decision or operational bottleneck are you ready to delegate permanently?',
      }).catch((e: unknown) => console.warn('[Booking Scheduled] Non-fatal Email 03 draft warning:', e));
    }

    // Record Immediate Booking Confirmation Email in scheduled_emails
    const bookingConfSubject = 'Your Strategic Review Is Confirmed';
    const bookingConfKey = `booking_confirmation:${reference || email}:${appointmentDate.getTime()}`;
    const bookingTimezoneMeta = serializeBookingTimezoneMeta(bookingTimezone);
    await prisma.scheduledEmail.upsert({
      where: { idempotencyKey: bookingConfKey },
      create: {
        contactId,
        contactEmail: email.toLowerCase().trim(),
        emailType: 'booking_confirmation',
        subject: bookingConfSubject,
        htmlBody: bookingTimezoneMeta,
        sendAt: new Date(),
        status: 'sent',
        sentAt: new Date(),
        scanType: 'founder_pressure_scan',
        appointmentId: appointmentId || undefined,
        referenceNumber: reference || undefined,
        idempotencyKey: bookingConfKey,
      },
      update: {
        status: 'sent',
        sentAt: new Date(),
        ...(bookingTimezoneMeta ? { htmlBody: bookingTimezoneMeta } : {}),
      },
    }).catch((e: any) => console.warn('[Pressure Scan] Notice recording booking confirmation:', e.message || e));

    // Schedule 24-hour and 1-hour appointment reminders
    await scheduleAppointmentReminders({
      appointmentId,
      referenceNumber: reference,
      contactId,
      email: email.toLowerCase().trim(),
      participantName: finalName || 'Founder',
      companyName: finalCompany,
      phone: finalPhone,
      appointmentDate: appointmentDate,
      zoomUrl: process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance',
      timezone: bookingTimezone,
    });

    // Dispatch Calendar Booking Emails:
    // 1) Founder receives calendar confirmation with confirmed time & Zoom meeting link
    // 2) Lionel's side receives notification alert with founder details and link to review
    sendCalendarBookingEmails({
      participantName: finalName || 'Founder',
      email: email,
      phone: finalPhone || undefined,
      companyName: finalCompany || 'Enterprise',
      dateTimeStr: dateTimeWithTz,
      referenceNumber: reference || 'FPS-2026-N/A',
      zoomMeetingUrl: process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance',
      timezone: bookingTimezone,
    }).catch((e) => console.error('[Pressure Scan] Error sending calendar booking emails:', e));

    // CRM in-app notification feed
    inboxService.notify({
      category: 'LEAD',
      type: 'BOOKING_SCHEDULED',
      title: 'Strategy Call Booked',
      message: `${finalName || email} booked consultation for ${date} at ${time}`,
      link: '/analytics',
      workspace: 'leaders_performance',
      entityId: reference || appointmentId || email,
      dedupeKey: `BOOKING_SCHEDULED:${email}:${date}:${time}`,
      roles: ['Approver', 'Advisor'],
    }).catch((err) => console.warn('[Booking] Inbox notify warning:', err?.message));

    // Emit event to connected clients for real-time update & clear month availability cache
    clearBookingMonthCache();
    const io = req.app.get('io');
    if (io) {
      io.emit('booking_updated', { date });
    }

    res.json({
      success: true,
      message: 'Session successfully booked',
      scheduledReviewAt: appointmentDate.toISOString(),
      zoomMeetingUrl: process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance',
      // Needed for /booking/reschedule and /booking/cancel of this booking.
      bookingToken: signBookingToken(scan?.referenceNumber || appointmentId || '') || undefined,
    });
  } catch (error: any) {
    console.error('Error scheduling booking:', error);
    const msg = (error?.message || String(error)).toLowerCase();
    if (
      msg.includes('already taken') ||
      msg.includes('conflict') ||
      msg.includes('busy') ||
      msg.includes('unavailable') ||
      msg.includes('slot') ||
      error?.status === 409
    ) {
      return res.status(409).json({ error: 'This time slot is no longer available. Please select another time.' });
    }
    res.status(500).json({ error: 'Failed to schedule booking' });
  }
});

/**
 * @openapi
 * /booking/reschedule:
 *   post:
 *     summary: Reschedule Consultation Slot
 *     description: Reschedules an existing consultation (moves the GHL appointment), updates reminder schedule, and sends notification. Needs the bookingToken returned by /booking/schedule and the scan reference (or the appointment id for a booking without a scan).
 *     tags:
 *       - Booking
 */
apiRoutes.post('/booking/reschedule', bookingRateLimiter, async (req, res) => {
  const parsed = BookingRescheduleSchema.safeParse(req.body || {});
  if (!parsed.success || (!parsed.data.reference && !parsed.data.appointmentId)) {
    return res.status(400).json({ error: 'Missing required fields (reference or appointmentId, token, date, time)' });
  }
  const { date, time, token } = parsed.data;

  try {
    const booking = await findVerifiedBooking(parsed.data.reference || undefined, parsed.data.appointmentId || undefined, token);
    if (!booking) {
      return res.status(403).json({ error: 'This booking link is not valid.' });
    }

    // 24-hour rule on the existing appointment: rescheduling is only allowed up to 24 hours before start
    if (
      booking.currentAppointmentAt &&
      booking.currentAppointmentAt.getTime() < Date.now() + BOOKING_MIN_NOTICE_MS
    ) {
      return res.status(400).json({
        error: 'Appointments can only be rescheduled up to 24 hours before the scheduled start time.',
      });
    }

    let formattedTime = time;
    const timeMatch = time.match(/(\d+):(\d+)\s*(AM|PM)/i);
    if (timeMatch) {
      let hours = parseInt(timeMatch[1], 10);
      const minutes = timeMatch[2];
      const modifier = timeMatch[3].toUpperCase();
      if (modifier === 'PM' && hours < 12) hours += 12;
      if (modifier === 'AM' && hours === 12) hours = 0;
      formattedTime = `${hours.toString().padStart(2, '0')}:${minutes}`;
    }

    if (formattedTime < '13:30' || formattedTime > '18:00') {
      return res.status(400).json({ error: 'Bookings are limited to 1:30 PM - 7:00 PM (Dubai time).' });
    }

    const rawDateTimeStr = `${date}T${formattedTime}:00`;
    const dateTimeWithTz = `${rawDateTimeStr}+04:00`;
    const newAppointmentDate = new Date(dateTimeWithTz);
    if (isNaN(newAppointmentDate.getTime()) || newAppointmentDate.getTime() < Date.now() + BOOKING_MIN_NOTICE_MS) {
      return res.status(400).json({ error: 'Please choose a time at least 24 hours from now.' });
    }
    if (newAppointmentDate.getTime() < getBookingMinDateMs()) {
      return res.status(400).json({ error: 'Appointments are available from 5 January 2027 onwards.' });
    }

    // Move the GHL appointment first: if the slot can't be had, nothing else changes.
    if (booking.appointmentId) {
      let duration = 30;
      try {
        const info = await getCalendarInfo();
        if (info.duration) duration = info.duration;
      } catch (_) { }
      const title = `Personal Review Conversation - ${booking.scan?.fullName || booking.email}${booking.referenceNumber ? ` (${booking.referenceNumber})` : ''}`;
      try {
        await updateAppointment(booking.appointmentId, dateTimeWithTz, title, duration);
      } catch (ghlErr: any) {
        console.error('[Booking Reschedule] GHL appointment update failed:', ghlErr?.message || ghlErr);
        return res.status(409).json({ error: 'This time slot is no longer available. Please select another time.' });
      }
    } else {
      console.warn('[Booking Reschedule] No GHL appointment id on record; only the review time is updated.');
    }

    const effectiveTimezone = normalizeVisitorTimezone(parsed.data.timezone) || booking.timezone;
    if (booking.scan) {
      const existingCtx =
        booking.scan.submittedContext && typeof booking.scan.submittedContext === 'object'
          ? (booking.scan.submittedContext as Record<string, unknown>)
          : {};
      await prisma.pressureScanSubmission.update({
        where: { id: booking.scan.id },
        data: {
          scheduledReviewAt: newAppointmentDate,
          ...(effectiveTimezone ? { submittedContext: { ...existingCtx, bookingTimezone: effectiveTimezone } as any } : {}),
        },
      });
    }

    // Update pending reminders in scheduled_emails
    const reminderUpdate = await updateRescheduledAppointmentReminders({
      appointmentId: booking.appointmentId,
      referenceNumber: booking.referenceNumber,
      email: booking.email,
      newAppointmentDate,
      timezone: effectiveTimezone,
    });
    // V1.1 Test E: Reschedule Email 03 & flag content validity check
    await rescheduleFpsAppointmentComms({
      appointmentId: booking.appointmentId,
      referenceNumber: booking.referenceNumber,
      newAppointmentAt: newAppointmentDate,
    }).catch((e: unknown) => console.warn('[Booking Reschedule] Email 03 reschedule warning:', e));

    // Send rescheduled booking confirmation (details from our records, not the request)
    sendCalendarBookingEmails({
      participantName: booking.scan?.fullName || 'Founder',
      email: booking.email,
      phone: booking.scan?.phone || undefined,
      companyName: booking.scan?.companyName || undefined,
      dateTimeStr: dateTimeWithTz,
      referenceNumber: booking.referenceNumber || 'FPS-2026-N/A',
      zoomMeetingUrl: process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance',
      isReschedule: true,
      timezone: effectiveTimezone,
    }).catch((e) => console.error('[Booking Reschedule] Error sending confirmation:', e));

    // CRM in-app notification feed
    const bookingKey = booking.referenceNumber || booking.appointmentId || booking.email;
    inboxService.notify({
      category: 'LEAD',
      type: 'BOOKING_RESCHEDULED',
      title: 'Strategy Call Rescheduled',
      message: `${booking.email} rescheduled consultation to ${date} at ${time}`,
      link: '/analytics',
      workspace: 'leaders_performance',
      entityId: bookingKey,
      dedupeKey: `BOOKING_RESCHEDULED:${bookingKey}:${date}:${time}`,
      roles: ['Approver', 'Advisor'],
      }).catch((err) => console.warn('[Booking Reschedule] Inbox notify warning:', err?.message));

    clearBookingMonthCache();

    return res.status(200).json({
      success: true,
      message: 'Appointment successfully rescheduled',
      scheduledReviewAt: newAppointmentDate.toISOString(),
      reminderUpdate,
    });
  } catch (err: any) {
    console.error('Error rescheduling booking:', err);
    return res.status(500).json({ error: 'Failed to reschedule booking' });
  }
});

/**
 * @openapi
 * /booking/cancel:
 *   post:
 *     summary: Cancel Consultation Slot
 *     description: Cancels an existing consultation (cancels the GHL appointment) and cancels all pending appointment reminders. Needs the bookingToken returned by /booking/schedule and the scan reference (or the appointment id for a booking without a scan).
 *     tags:
 *       - Booking
 */
apiRoutes.post('/booking/cancel', bookingRateLimiter, async (req, res) => {
  const parsed = BookingCancelSchema.safeParse(req.body || {});
  if (!parsed.success || (!parsed.data.reference && !parsed.data.appointmentId)) {
    return res.status(400).json({ error: 'Missing identifying field (reference or appointmentId) and token' });
  }
  const { token, reason } = parsed.data;

  try {
    const booking = await findVerifiedBooking(parsed.data.reference || undefined, parsed.data.appointmentId || undefined, token);
    if (!booking) {
      return res.status(403).json({ error: 'This booking link is not valid.' });
    }

    // Idempotency guard: refuse cancelling an already-cancelled appointment so no duplicate emails are sent
    if (booking.alreadyCancelled) {
      return res.status(409).json({
        success: false,
        error: 'ALREADY_CANCELLED',
        message: 'This appointment has already been cancelled.',
      });
    }

    // 24-hour rule on the existing appointment: cancelling is only allowed up to 24 hours before start
    if (
      booking.currentAppointmentAt &&
      booking.currentAppointmentAt.getTime() < Date.now() + BOOKING_MIN_NOTICE_MS
    ) {
      return res.status(400).json({
        error: 'Appointments can only be cancelled up to 24 hours before the scheduled start time.',
      });
    }

    if (booking.appointmentId) {
      try {
        await cancelAppointment(booking.appointmentId);
      } catch (ghlErr: any) {
        console.error('[Booking Cancel] GHL appointment cancel failed:', ghlErr?.message || ghlErr);
        return res.status(502).json({ error: 'The appointment could not be cancelled. Please try again later.' });
      }
    } else {
      console.warn('[Booking Cancel] No GHL appointment id on record; only the review time is cleared.');
    }

    const previousReviewAt = booking.scan?.scheduledReviewAt || null;
    if (booking.scan) {
      await prisma.pressureScanSubmission.update({
        where: { id: booking.scan.id },
        data: { scheduledReviewAt: null },
      });
    } else if (booking.appointmentId) {
      await prisma.scheduledEmail.updateMany({
        where: { appointmentId: booking.appointmentId, emailType: 'booking_confirmation' },
        data: { status: 'cancelled' },
      });
    }

    const cancelledCount = await cancelAppointmentReminders({
      appointmentId: booking.appointmentId,
      referenceNumber: booking.referenceNumber,
      reason: reason || 'Appointment cancelled by user request.',
    });
    // V1.1 Test H: Cancel all pending appointment-related personalised communications
    await cancelFpsAppointmentComms({
      appointmentId: booking.appointmentId,
      referenceNumber: booking.referenceNumber,
    }).catch((e: unknown) => console.warn('[Booking Cancel] Email 02/03 cancel warning:', e));

    // Send appointment cancellation confirmation to visitor + brief staff alert
    sendBookingCancelledEmail({
      participantName: booking.scan?.fullName || 'Founder',
      email: booking.email,
      phone: booking.scan?.phone || undefined,
      companyName: booking.scan?.companyName || undefined,
      previousDateTime: previousReviewAt || booking.currentAppointmentAt,
      referenceNumber: booking.referenceNumber,
      reason: reason || undefined,
      timezone: booking.timezone,
    }).catch((e) => console.error('[Booking Cancel] Error sending cancellation email:', e));

    // CRM in-app notification feed (one per cancelled booking time)
    const bookingKey = booking.referenceNumber || booking.appointmentId || booking.email;
    inboxService.notify({
      category: 'LEAD',
      type: 'BOOKING_CANCELLED',
      title: 'Strategy Call Cancelled',
      message: `${booking.email} cancelled consultation session`,
      link: '/analytics',
      workspace: 'leaders_performance',
      entityId: bookingKey,
      dedupeKey: `BOOKING_CANCELLED:${bookingKey}:${previousReviewAt ? previousReviewAt.getTime() : 'none'}`,
      roles: ['Approver', 'Advisor'],
    }).catch((err) => console.warn('[Booking Cancel] Inbox notify warning:', err?.message));

    clearBookingMonthCache();

    return res.status(200).json({
      success: true,
      message: 'Appointment successfully cancelled',
      cancelledReminders: cancelledCount,
    });
  } catch (err: any) {
    console.error('Error cancelling booking:', err);
    return res.status(500).json({ error: 'Failed to cancel booking' });
  }
});

/**
 * @openapi
 * /cron/process-scheduled-emails:
 *   post:
 *     summary: Process Scheduled Email Queue
 *     description: Triggers on-demand processing of due emails in scheduled_emails ledger. Requires the X-Internal-Key header.
 *     tags:
 *       - Email
 */
apiRoutes.post('/cron/process-scheduled-emails', requireInternalKey, async (_req, res) => {
  try {
    const result = await processScheduledEmails();
    return res.status(200).json({
      success: true,
      result,
    });
  } catch (err: any) {
    console.error('[Cron] process-scheduled-emails failed:', err?.message || err);
    return res.status(500).json({ error: 'Processing failed' });
  }
});

/**
 * @openapi
 * /cron/run-data-retention:
 *   post:
 *     summary: Run or preview 24-month data retention job
 *     description: Always executes in read-only dry-run mode on non-production environments (staging/dev/test). Requires the X-Internal-Key header.
 *     tags:
 *       - Privacy
 */
apiRoutes.post('/cron/run-data-retention', requireInternalKey, async (req, res) => {
  try {
    const requestedDryRun = req.query.dryRun === 'true' || req.body?.dryRun === true;
    const report = await runDataRetentionJob({ dryRun: requestedDryRun });
    return res.status(200).json({
      success: true,
      ...report,
    });
  } catch (err: any) {
    console.error('[Cron] run-data-retention failed:', err?.message || err);
    return res.status(500).json({ error: 'Data retention run failed' });
  }
});

/**
 * @openapi
 * /bookings/availability:
 *   get:
 *     summary: Get Available Booking Slots
 *     description: Fetches available calendar slots from GoHighLevel adapter.
 *     tags:
 *       - Booking
 *     responses:
 *       200:
 *         description: List of available time slots in ISO 8601 format
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: string
 *                 format: date-time
 */
apiRoutes.get('/bookings/availability', availabilityRateLimiter, async (req, res) => {
  try {
    const date = (typeof req.query.date === 'string' && req.query.date) || new Date().toISOString().split('T')[0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Math.abs(Number(date.slice(0, 4)) - new Date().getFullYear()) > 1) {
      return res.status(400).json({ error: 'A valid date (YYYY-MM-DD) is required' });
    }
    const slots = await getFreeSlots(date);
    const earliest = Math.max(Date.now() + BOOKING_MIN_NOTICE_MS, getBookingMinDateMs());
    const filteredSlots = Array.isArray(slots)
      ? slots.filter((s: any) => {
          const ts = new Date(typeof s === 'string' ? s : s?.startTime || '').getTime();
          return !Number.isFinite(ts) || ts >= earliest;
        })
      : slots;
    res.status(200).json(filteredSlots);
  } catch (error) {
    console.error('Failed to get availability:', error);
    res.status(500).json({ error: 'Failed to fetch availability' });
  }
});

/**
 * @openapi
 * /bookings/availability/month:
 *   get:
 *     summary: Get Month Availability
 *     description: Fetches available calendar slots for an entire month from GoHighLevel.
 *     tags:
 *       - Booking
 *     parameters:
 *       - in: query
 *         name: year
 *         schema:
 *           type: integer
 *         required: true
 *       - in: query
 *         name: month
 *         schema:
 *           type: integer
 *         required: true
 *     responses:
 *       200:
 *         description: Dictionary mapping date strings to arrays of available time slots
 */
const bookingMonthCache: Record<string, { data: Record<string, string[]>; expiresAt: number }> = {};
const BOOKING_MONTH_CACHE_TTL_MS = 60 * 1000;
const BOOKING_MONTH_CACHE_MAX_KEYS = 36;

function clearBookingMonthCache() {
  for (const key of Object.keys(bookingMonthCache)) {
    delete bookingMonthCache[key];
  }
}

apiRoutes.get('/bookings/availability/month', availabilityRateLimiter, async (req, res) => {
  try {
    const year = parseInt(req.query.year as string);
    const month = parseInt(req.query.month as string); // 1-12
    if (!year || !month) return res.status(400).json({ error: 'Year and month required' });
    // Bounded: every other year/month would be a new GHL call and a new cache entry.
    const currentYear = new Date().getFullYear();
    if (month < 1 || month > 12 || year < currentYear - 1 || year > currentYear + 1) {
      return res.status(400).json({ error: 'Year and month out of range' });
    }

    const cacheKey = `${year}-${month}`;
    const now = Date.now();
    let availability: Record<string, string[]>;
    if (bookingMonthCache[cacheKey] && bookingMonthCache[cacheKey].expiresAt > now) {
      availability = bookingMonthCache[cacheKey].data;
    } else {
      availability = await getMonthAvailability(year, month);
      for (const k of Object.keys(bookingMonthCache)) {
        if (bookingMonthCache[k].expiresAt <= now) delete bookingMonthCache[k];
      }
      const keys = Object.keys(bookingMonthCache);
      if (keys.length >= BOOKING_MONTH_CACHE_MAX_KEYS && !(cacheKey in bookingMonthCache)) {
        delete bookingMonthCache[keys[0]];
      }
      bookingMonthCache[cacheKey] = {
        data: availability,
        expiresAt: now + BOOKING_MONTH_CACHE_TTL_MS,
      };
    }

    // Only times at least 24 hours away AND on/after BOOKING_MIN_DATE (default 2027-01-05, Dubai GST).
    const earliest = Math.max(Date.now() + BOOKING_MIN_NOTICE_MS, getBookingMinDateMs());
    const bookable: Record<string, string[]> = {};
    for (const [dateStr, times] of Object.entries(availability)) {
      const filtered = times.filter((t) => new Date(`${dateStr}T${t}:00+04:00`).getTime() >= earliest);
      if (filtered.length > 0) {
        bookable[dateStr] = filtered;
      }
    }
    res.status(200).json(bookable);
  } catch (error) {
    console.error('Failed to get month availability:', error);
    res.status(500).json({ error: 'Failed to fetch month availability' });
  }
});

/**
 * @openapi
 * /bookings/calendar-info:
 *   get:
 *     summary: Get Calendar Info
 *     description: Returns the GHL calendar name and slot duration for dynamic session label display.
 *     tags:
 *       - Booking
 *     responses:
 *       200:
 *         description: Calendar name and duration
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 name:
 *                   type: string
 *                 duration:
 *                   type: number
 *                 sessionLabel:
 *                   type: string
 */
let calendarInfoCache: { value: { name: string; duration: number }; expiresAt: number } | null = null;

apiRoutes.get('/bookings/calendar-info', availabilityRateLimiter, async (_req, res) => {
  try {
    // The calendar's name and slot length rarely change: one GHL call per 10 minutes.
    if (!calendarInfoCache || calendarInfoCache.expiresAt < Date.now()) {
      calendarInfoCache = { value: await getCalendarInfo(), expiresAt: Date.now() + 10 * 60 * 1000 };
    }
    const info = calendarInfoCache.value;
    const duration = process.env.REVIEW_SESSION_DURATION ? parseInt(process.env.REVIEW_SESSION_DURATION, 10) : info.duration;
    res.status(200).json({
      name: info.name,
      duration,
      sessionLabel: `Personal Review Conversation · ${duration} min`,
    });
  } catch (error) {
    console.error('Failed to get calendar info:', error);
    // Fallback so the UI always has something to show
    const fallbackDuration = process.env.REVIEW_SESSION_DURATION ? parseInt(process.env.REVIEW_SESSION_DURATION, 10) : 30;
    res.status(200).json({
      name: 'Personal Review Conversation',
      duration: fallbackDuration,
      sessionLabel: `Personal Review Conversation · ${fallbackDuration} min`,
    });
  }
});

export { apiRoutes };
