import crypto from 'crypto';
import { prisma } from '../utils/prisma';
import { escapeHtml } from './email';

/**
 * Founder Pressure Scan V1.1 — Client Communication Engine (Sections 9 & 10)
 *
 * Reuses the existing `ScheduledEmail` table & worker with:
 * - 7 statuses: draft | pending_approval | approved | scheduled | sent | failed | cancelled
 * - Exact Email 01–04 templates from Section 9
 * - Version-bound approval (approvedContentHash); editing an approved email invalidates approval (Test G)
 * - Reschedule updates sendAt + flags validity check (Test E)
 * - Cancel cancels all pending appointment-related communications (Test H)
 * - Never sends unapproved Email 03/04 (Test F); flags <2h bookings as urgent review
 */

export type FpsCommStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'scheduled'
  | 'sent'
  | 'failed'
  | 'cancelled';

export const FPS_EMAIL_TYPES = {
  EMAIL_01_COMPLETION: 'fps_email_01_completion',
  EMAIL_02_BOOKING_CONFIRMATION: 'fps_email_02_booking_confirmation',
  EMAIL_03_PRE_SESSION_BRIEFING: 'fps_email_03_pre_session_briefing',
  EMAIL_04_POST_SESSION_SUMMARY: 'fps_email_04_post_session_summary',
} as const;

export const FPS_INTERNAL_REMINDER_TYPES = {
  MANUAL_REVIEW_REMINDER: 'fps_manual_review_reminder',
  STRATEGIC_CONVERSATION_REMINDER: 'strategic_conversation_reminder',
} as const;

/**
 * Dedicated statuses so older production deployments (which only poll
 * `status IN ('pending', 'scheduled')` and `'processing'`) never claim or
 * send empty internal SLA reminder rows from the shared database.
 */
export const INTERNAL_REMINDER_STATUSES = {
  PENDING: 'internal_pending',
  PROCESSING: 'internal_processing',
} as const;

export function computeCommunicationHash(subject: string, htmlBody: string): string {
  return crypto
    .createHash('sha256')
    .update(`${subject.trim()}:::${htmlBody.trim()}`, 'utf8')
    .digest('hex');
}

/**
 * Strict send-time guard (Test F):
 * No unapproved personalised email may ever be sent automatically.
 */
export function isSafeToSendCommunication(record: {
  requiresApproval?: boolean | null;
  status: string;
  subject: string;
  htmlBody: string;
  approvedAt?: Date | string | null;
  approvedContentHash?: string | null;
  validityCheckNeeded?: boolean | null;
}): { allowed: boolean; reason?: string } {
  if (!record.requiresApproval) {
    return { allowed: true };
  }
  if (record.validityCheckNeeded) {
    return {
      allowed: false,
      reason: 'Appointment was rescheduled; advisor content validity check required before sending.',
    };
  }
  if (record.status !== 'approved' && record.status !== 'scheduled') {
    return { allowed: false, reason: `Status is "${record.status}" (requires advisor approval).` };
  }
  if (!record.approvedAt || !record.approvedContentHash) {
    return { allowed: false, reason: 'Missing advisor approval timestamp or content hash.' };
  }
  const currentHash = computeCommunicationHash(record.subject, record.htmlBody);
  if (currentHash !== record.approvedContentHash) {
    return { allowed: false, reason: 'Content was modified after approval; re-approval required.' };
  }
  return { allowed: true };
}

function appendAudit(existing: unknown, entry: { action: string; actor: string; note?: string }) {
  const arr = Array.isArray(existing) ? [...existing] : [];
  arr.push({ ...entry, at: new Date().toISOString() });
  return arr;
}

function wrapBrandedEmail(bodyParagraphsHtml: string): string {
  return `<!doctype html>
<html>
<body style="font-family:Inter,Arial,sans-serif;color:#202925;background:#F7F6F2;padding:24px;">
  <div style="max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #E5E2D9;border-radius:8px;padding:28px;">
    <p style="font-size:11px;font-weight:700;letter-spacing:0.18em;color:#A88B50;text-transform:uppercase;margin:0 0 18px 0;">LEADERS PERFORMANCE</p>
    ${bodyParagraphsHtml}
    <p style="margin-top:24px;font-size:14px;line-height:1.6;">
      Lionel Eersteling<br/>
      Strategic Growth Partner<br/>
      Leaders Performance
    </p>
  </div>
</body>
</html>`;
}

/** Email 01 — Assessment Completion (Section 9, pre-approved standard template) */
export function buildFpsEmail01Completion(params: {
  firstName: string;
  bookingLink: string;
}): { subject: string; htmlBody: string } {
  const fn = escapeHtml(params.firstName || 'Founder');
  const link = escapeHtml(params.bookingLink);
  return {
    subject: 'Your Founder Pressure Scan — Next Step',
    htmlBody: wrapBrandedEmail(`
      <p>Hi ${fn},</p>
      <p>Thank you for completing the Founder Pressure Scan.</p>
      <p>Your responses provide an initial perspective on the organisational pressures that may influence your company’s performance and future growth.</p>
      <p>The next step is a complimentary 30-minute Strategic Review, during which we will explore your results, validate the key findings and identify the most relevant strategic opportunities for your organisation.</p>
      <p>You can schedule your Strategic Review using the following link:</p>
      <p><a href="${link}" style="color:#8A6B2F;font-weight:600;">${link}</a></p>
      <p>I look forward to exploring your results with you.</p>
    `),
  };
}

/** Email 02 — Appointment Confirmation / Reschedule Confirmation (Section 9, pre-approved standard template) */
export function buildFpsEmail02BookingConfirmation(params: {
  firstName: string;
  appointmentDate: string;
  appointmentTimeAndTimezone: string;
  meetingDetails: string;
  manageUrl?: string;
  isReschedule?: boolean;
}): { subject: string; htmlBody: string } {
  const fn = escapeHtml(params.firstName || 'Founder');
  const isReschedule = Boolean(params.isReschedule);
  const manageBlock = params.manageUrl
    ? `<p>Rescheduling and cancellation are available up to 24 hours before your appointment: <a href="${escapeHtml(params.manageUrl)}" target="_blank" style="color:#9f6511;text-decoration:underline;">Manage your booking</a>.</p>`
    : `<p>Rescheduling and cancellation are available up to 24 hours before your appointment.</p>`;
  return {
    subject: isReschedule
      ? 'Your Strategic Review Has Been Rescheduled'
      : 'Your Strategic Review Is Confirmed',
    htmlBody: wrapBrandedEmail(`
      <p>Hi ${fn},</p>
      <p>${
        isReschedule
          ? 'Your Founder Pressure Scan Strategic Review has been rescheduled to a new time.'
          : 'Your Founder Pressure Scan Strategic Review has been confirmed.'
      }</p>
      <p>
        <strong>Date:</strong> ${escapeHtml(params.appointmentDate)}<br/>
        <strong>Time:</strong> ${escapeHtml(params.appointmentTimeAndTimezone)}<br/>
        <strong>Duration:</strong> 30 minutes<br/>
        <strong>Location / Meeting Link:</strong> <a href="${escapeHtml(params.meetingDetails)}" target="_blank" style="color:#9f6511;text-decoration:underline;">${escapeHtml(params.meetingDetails)}</a>
      </p>
      ${manageBlock}
      <p>During our session, we will explore the findings from your assessment in the context of your organisation, leadership structure and business ambitions.</p>
      <p>On the day of our meeting, you will receive a personalised overview of the primary areas we will explore together.</p>
      <p>I look forward to our conversation.</p>
    `),
  };
}

/** Email 03 — Personalised Pre-Session Briefing (Section 9, MANDATORY Lionel approval) */
export function buildFpsEmail03PreSessionBriefing(params: {
  firstName: string;
  companyName: string;
  primaryFindings: string[];
  strategicQuestion: string;
  reflectionQuestion: string;
}): { subject: string; htmlBody: string } {
  const fn = escapeHtml(params.firstName || 'Founder');
  const findingsHtml = params.primaryFindings
    .slice(0, 3)
    .map((f) => `<p>• ${escapeHtml(f)}</p>`)
    .join('');

  return {
    subject: `Ahead of Today’s Strategic Review — ${params.companyName || 'Your Organisation'}`,
    htmlBody: wrapBrandedEmail(`
      <p>Hi ${fn},</p>
      <p>Ahead of our Strategic Review today, I would like to share the primary areas of focus identified through your Founder Pressure Scan.</p>
      <p>Based on your responses, the following areas stand out:</p>
      ${findingsHtml}
      <p>These findings raise an important strategic question:</p>
      <p><em>${escapeHtml(params.strategicQuestion)}</em></p>
      <p>During our conversation, we will explore these findings in the context of your current organisational structure, leadership responsibilities and future business ambitions.</p>
      <p>Before our session, I would encourage you to reflect on the following question:</p>
      <p><em>${escapeHtml(params.reflectionQuestion)}</em></p>
      <p>The objective of our conversation is to validate the initial findings and identify the areas where meaningful improvement could create the greatest strategic impact.</p>
      <p>I look forward to our session today.</p>
    `),
  };
}

/** Email 04 — Post-Session Strategic Summary (Section 9, MANDATORY Lionel approval) */
export function buildFpsEmail04PostSessionSummary(params: {
  firstName: string;
  validatedFindings: string[];
  strategicPriorities: string[];
  recommendedNextStep: string;
}): { subject: string; htmlBody: string } {
  const fn = escapeHtml(params.firstName || 'Founder');
  const findingsHtml = params.validatedFindings
    .slice(0, 3)
    .map((f) => `<p>• ${escapeHtml(f)}</p>`)
    .join('');
  const prioritiesHtml = params.strategicPriorities
    .slice(0, 3)
    .map((p) => `<p>• ${escapeHtml(p)}</p>`)
    .join('');

  return {
    subject: 'Strategic Review — Key Insights & Next Steps',
    htmlBody: wrapBrandedEmail(`
      <p>Hi ${fn},</p>
      <p>Thank you for our conversation.</p>
      <p>Following our Strategic Review, I have summarised the key insights and areas of opportunity we identified together.</p>
      <p><strong>Key findings</strong></p>
      ${findingsHtml}
      <p><strong>Strategic priorities</strong></p>
      ${prioritiesHtml}
      <p><strong>Recommended next step</strong></p>
      <p>${escapeHtml(params.recommendedNextStep)}</p>
      <p>These insights provide a starting point for addressing the organisational pressures we discussed and supporting the next stage of your company’s development.</p>
      <p>Thank you for the openness and transparency during our conversation.</p>
    `),
  };
}

/**
 * Generates Email 03 draft upon appointment confirmation (scheduled 2 hours before session).
 * Flags `needsUrgentReview: true` when booked less than 2 hours before the session.
 */
export async function createPreSessionBriefingDraft(params: {
  contactId: string;
  contactEmail: string;
  firstName: string;
  companyName: string;
  referenceNumber: string;
  appointmentId?: string;
  appointmentAt: Date;
  primaryFindings: string[];
  strategicQuestion: string;
  reflectionQuestion: string;
}) {
  const twoHoursMs = 2 * 60 * 60 * 1000;
  const now = Date.now();
  const sendAt = new Date(params.appointmentAt.getTime() - twoHoursMs);
  const needsUrgentReview = params.appointmentAt.getTime() - now < twoHoursMs;

  const { subject, htmlBody } = buildFpsEmail03PreSessionBriefing(params);
  const idempotencyKey = `${FPS_EMAIL_TYPES.EMAIL_03_PRE_SESSION_BRIEFING}:${params.referenceNumber}`;

  return prisma.scheduledEmail.upsert({
    where: { idempotencyKey },
    create: {
      contactId: params.contactId,
      contactEmail: params.contactEmail.trim().toLowerCase(),
      emailType: FPS_EMAIL_TYPES.EMAIL_03_PRE_SESSION_BRIEFING,
      subject,
      htmlBody,
      sendAt,
      status: 'pending_approval',
      scanType: 'founder_pressure_scan',
      referenceNumber: params.referenceNumber,
      appointmentId: params.appointmentId || null,
      idempotencyKey,
      requiresApproval: true,
      contentVersion: 1,
      needsUrgentReview,
      validityCheckNeeded: false,
      auditLog: appendAudit([], {
        action: 'DRAFT_CREATED',
        actor: 'system',
        note: needsUrgentReview
          ? 'Booked less than 2 hours before session — flagged for immediate advisor review.'
          : 'Scheduled 2 hours before Strategic Review pending Lionel approval.',
      }),
    },
    update: {
      contactId: params.contactId,
      subject,
      htmlBody,
      sendAt,
      appointmentId: params.appointmentId || undefined,
      needsUrgentReview,
      status: 'pending_approval',
      approvedAt: null,
      approvedBy: null,
      approvedContentHash: null,
      validityCheckNeeded: false,
      errorMessage: null,
      contentVersion: { increment: 1 },
    },
  });
}

/**
 * Generates Email 04 draft when Lionel completes session notes & marks Strategic Review completed.
 */
export async function createPostSessionSummaryDraft(params: {
  contactId: string;
  contactEmail: string;
  firstName: string;
  referenceNumber: string;
  appointmentId?: string;
  validatedFindings: string[];
  strategicPriorities: string[];
  recommendedNextStep: string;
  actorEmail: string;
}) {
  const { subject, htmlBody } = buildFpsEmail04PostSessionSummary(params);
  const idempotencyKey = `${FPS_EMAIL_TYPES.EMAIL_04_POST_SESSION_SUMMARY}:${params.referenceNumber}`;
  const sendAt = new Date(Date.now() + 2 * 60 * 60 * 1000); // Default +2h (within 24h target, once approved)

  return prisma.scheduledEmail.upsert({
    where: { idempotencyKey },
    create: {
      contactId: params.contactId,
      contactEmail: params.contactEmail.trim().toLowerCase(),
      emailType: FPS_EMAIL_TYPES.EMAIL_04_POST_SESSION_SUMMARY,
      subject,
      htmlBody,
      sendAt,
      status: 'pending_approval',
      scanType: 'founder_pressure_scan',
      referenceNumber: params.referenceNumber,
      appointmentId: params.appointmentId || null,
      idempotencyKey,
      requiresApproval: true,
      contentVersion: 1,
      auditLog: appendAudit([], {
        action: 'DRAFT_CREATED',
        actor: params.actorEmail,
        note: 'Generated upon Strategic Review completion — awaiting advisor approval.',
      }),
    },
    update: {
      subject,
      htmlBody,
      status: 'pending_approval',
      approvedContentHash: null,
      approvedAt: null,
      approvedBy: null,
    },
  });
}

/**
 * Edits a communication draft.
 * Rule (Test G): Editing an approved/scheduled message ALWAYS invalidates prior approval.
 */
export async function editFpsCommunication(params: {
  emailId: string;
  subject?: string;
  htmlBody?: string;
  sendAt?: Date;
  actorEmail: string;
}) {
  const existing = await prisma.scheduledEmail.findUnique({ where: { id: params.emailId } });
  if (!existing) throw new Error('Communication record not found.');
  if (existing.status === 'sent') {
    throw new Error('Cannot edit a communication that has already been sent.');
  }

  const nextSubject = params.subject !== undefined ? params.subject : existing.subject;
  const nextBody = params.htmlBody !== undefined ? params.htmlBody : existing.htmlBody;
  const contentChanged = nextSubject !== existing.subject || nextBody !== existing.htmlBody;
  const wasApproved = existing.status === 'approved' || existing.status === 'scheduled';

  const invalidateApproval = existing.requiresApproval && contentChanged;
  const nextStatus: FpsCommStatus = invalidateApproval
    ? 'pending_approval'
    : (existing.status as FpsCommStatus);

  return prisma.scheduledEmail.update({
    where: { id: existing.id },
    data: {
      subject: nextSubject,
      htmlBody: nextBody,
      sendAt: params.sendAt ?? existing.sendAt,
      status: nextStatus,
      contentVersion: contentChanged ? existing.contentVersion + 1 : existing.contentVersion,
      approvedContentHash: invalidateApproval ? null : existing.approvedContentHash,
      approvedAt: invalidateApproval ? null : existing.approvedAt,
      approvedBy: invalidateApproval ? null : existing.approvedBy,
      validityCheckNeeded: false,
      auditLog: appendAudit(existing.auditLog, {
        action: invalidateApproval && wasApproved ? 'EDITED_APPROVAL_INVALIDATED' : 'EDITED',
        actor: params.actorEmail,
        note:
          invalidateApproval && wasApproved
            ? 'Approved message edited; previous approval invalidated and reset to pending_approval.'
            : 'Draft updated.',
      }),
    },
  });
}

/**
 * Approves a specific version of a personalised email and schedules it for delivery.
 */
export async function approveFpsCommunication(params: {
  emailId: string;
  actorEmail: string;
  sendAt?: Date;
}) {
  const existing = await prisma.scheduledEmail.findUnique({ where: { id: params.emailId } });
  if (!existing) throw new Error('Communication record not found.');
  if (existing.status === 'sent' || existing.status === 'cancelled') {
    throw new Error(`Cannot approve communication in status "${existing.status}".`);
  }

  const hash = computeCommunicationHash(existing.subject, existing.htmlBody);
  const now = new Date();

  return prisma.scheduledEmail.update({
    where: { id: existing.id },
    data: {
      status: 'scheduled',
      sendAt: params.sendAt ?? existing.sendAt,
      approvedContentHash: hash,
      approvedBy: params.actorEmail,
      approvedAt: now,
      validityCheckNeeded: false,
      needsUrgentReview: false,
      auditLog: appendAudit(existing.auditLog, {
        action: 'APPROVED_AND_SCHEDULED',
        actor: params.actorEmail,
        note: `Approved version v${existing.contentVersion} (hash ${hash.slice(0, 10)}).`,
      }),
    },
  });
}

/**
 * Reschedule hook (Test E): updates sendAt to 2h before new appointment time & flags content validity check.
 */
export async function rescheduleFpsAppointmentComms(params: {
  referenceNumber?: string;
  appointmentId?: string;
  newAppointmentAt: Date;
  actor?: string;
}): Promise<number> {
  if (!params.referenceNumber && !params.appointmentId) return 0;

  const twoHoursMs = 2 * 60 * 60 * 1000;
  const nextSendAt = new Date(params.newAppointmentAt.getTime() - twoHoursMs);
  const needsUrgentReview = params.newAppointmentAt.getTime() - Date.now() < twoHoursMs;

  const matching = await prisma.scheduledEmail.findMany({
    where: {
      emailType: FPS_EMAIL_TYPES.EMAIL_03_PRE_SESSION_BRIEFING,
      status: { in: ['draft', 'pending_approval', 'approved', 'scheduled'] },
      OR: [
        ...(params.referenceNumber ? [{ referenceNumber: params.referenceNumber }] : []),
        ...(params.appointmentId ? [{ appointmentId: params.appointmentId }] : []),
      ],
    },
  });

  for (const row of matching) {
    await prisma.scheduledEmail.update({
      where: { id: row.id },
      data: {
        sendAt: nextSendAt,
        needsUrgentReview,
        validityCheckNeeded: true,
        auditLog: appendAudit(row.auditLog, {
          action: 'APPOINTMENT_RESCHEDULED',
          actor: params.actor || 'system',
          note: `Rescheduled delivery to ${nextSendAt.toISOString()}; flagged for content validity check.`,
        }),
      },
    });
  }
  return matching.length;
}

/**
 * Cancellation hook (Test H): cancels all pending appointment-related communications.
 */
export async function cancelFpsAppointmentComms(params: {
  referenceNumber?: string;
  appointmentId?: string;
  actor?: string;
}): Promise<number> {
  if (!params.referenceNumber && !params.appointmentId) return 0;

  const matching = await prisma.scheduledEmail.findMany({
    where: {
      emailType: {
        in: [
          FPS_EMAIL_TYPES.EMAIL_02_BOOKING_CONFIRMATION,
          FPS_EMAIL_TYPES.EMAIL_03_PRE_SESSION_BRIEFING,
        ],
      },
      status: { in: ['draft', 'pending_approval', 'approved', 'scheduled', 'pending'] },
      OR: [
        ...(params.referenceNumber ? [{ referenceNumber: params.referenceNumber }] : []),
        ...(params.appointmentId ? [{ appointmentId: params.appointmentId }] : []),
      ],
    },
  });

  for (const row of matching) {
    await prisma.scheduledEmail.update({
      where: { id: row.id },
      data: {
        status: 'cancelled',
        errorMessage: 'Cancelled: Associated Strategic Review appointment was cancelled.',
        auditLog: appendAudit(row.auditLog, {
          action: 'CANCELLED_BY_APPOINTMENT_CANCELLATION',
          actor: params.actor || 'system',
        }),
      },
    });
  }
  return matching.length;
}

export function buildManualReviewDeclineEmail(params: {
  fullName?: string | null;
  locale?: string | null;
  siteBase?: string;
}): { subject: string; html: string; knowledgeHubUrl: string; locale: 'en' | 'nl' } {
  const isNl = (params.locale || '').toLowerCase() === 'nl';
  const locale: 'en' | 'nl' = isNl ? 'nl' : 'en';
  const base = (params.siteBase || process.env.FRONTEND_URL || 'https://leadersperformance.ae').replace(/\/$/, '');
  const firstName = escapeHtml((params.fullName || (isNl ? 'Ondernemer' : 'Founder')).trim().split(/\s+/)[0]);
  const knowledgeHubUrl = isNl ? `${base}/nl/knowledge` : `${base}/knowledge`;

  if (isNl) {
    return {
      locale,
      knowledgeHubUrl,
      subject: 'Update over je aanvraag voor de Founder Pressure Scan — Leaders Performance',
      html: `<p>Beste ${firstName},</p><p>Bedankt voor je interesse in de Founder Pressure Scan. Na beoordeling van je aanvraag denken wij dat andere mogelijkheden binnen Leaders Performance op dit moment beter aansluiten bij je bedrijfsprofiel en huidige ontwikkelingsfase. We nodigen je graag uit om ons gratis Knowledge Hub te ontdekken, waar je relevante inzichten en hulpmiddelen vindt voor jouw volgende stappen.</p><p><a href="${escapeHtml(knowledgeHubUrl)}" style="display:inline-block;padding:12px 24px;background:#010D20;color:#ffffff;text-decoration:none;font-weight:600;">Ontdek het Knowledge Hub</a></p><p>Of open deze link: ${escapeHtml(knowledgeHubUrl)}</p><p>Met vriendelijke groet,<br/>Lionel Eersteling<br/>Strategic Growth Partner · Leaders Performance</p>`,
    };
  }

  return {
    locale,
    knowledgeHubUrl,
    subject: 'Update on Your Founder Pressure Scan Request — Leaders Performance',
    html: `<p>Hi ${firstName},</p><p>Thank you for your interest in the Founder Pressure Scan. Following our review, we believe that other resources within Leaders Performance may be better aligned with your current business profile and stage of development. We invite you to explore our free Knowledge Hub, where you will find relevant insights and resources to support your next steps.</p><p><a href="${escapeHtml(knowledgeHubUrl)}" style="display:inline-block;padding:12px 24px;background:#010D20;color:#ffffff;text-decoration:none;font-weight:600;">Explore the Knowledge Hub</a></p><p>Or copy this link: ${escapeHtml(knowledgeHubUrl)}</p><p>Lionel Eersteling<br/>Strategic Growth Partner · Leaders Performance</p>`,
  };
}

export function buildManualReviewApproveEmail(params: {
  fullName?: string | null;
  locale?: string | null;
  accessUrl: string;
}): { subject: string; html: string; locale: 'en' | 'nl' } {
  const isNl = (params.locale || '').toLowerCase() === 'nl';
  const locale: 'en' | 'nl' = isNl ? 'nl' : 'en';
  const firstName = escapeHtml((params.fullName || (isNl ? 'Ondernemer' : 'Founder')).trim().split(/\s+/)[0]);
  const safeUrl = escapeHtml(params.accessUrl);

  if (isNl) {
    return {
      locale,
      subject: 'Je toegang tot de Founder Pressure Scan — Leaders Performance',
      html: `<p>Beste ${firstName},</p><p>Bedankt voor je interesse in de Founder Pressure Scan. Na beoordeling door onze adviseur is je organisatie goedgekeurd om de scan in te vullen.</p><p><a href="${safeUrl}" style="display:inline-block;padding:12px 24px;background:#010D20;color:#ffffff;text-decoration:none;font-weight:600;">Start je Founder Pressure Scan</a></p><p>Of kopieer deze link: ${safeUrl}</p><p>Lionel Eersteling<br/>Strategic Growth Partner · Leaders Performance</p>`,
    };
  }

  return {
    locale,
    subject: 'Your Founder Pressure Scan Access Link — Leaders Performance',
    html: `<p>Hi ${firstName},</p><p>Thank you for your interest in the Founder Pressure Scan. Following our advisor review, your organisation has been approved to complete the assessment.</p><p><a href="${safeUrl}" style="display:inline-block;padding:12px 24px;background:#010D20;color:#ffffff;text-decoration:none;font-weight:600;">Begin Your Founder Pressure Scan</a></p><p>Or copy this link: ${safeUrl}</p><p>Lionel Eersteling<br/>Strategic Growth Partner · Leaders Performance</p>`,
  };
}
