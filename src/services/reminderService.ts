import { PressureScanSubmission } from '@prisma/client';
import { prisma } from '../utils/prisma';
import {
  sendBookingReminder24hEmail,
  sendBookingReminder1hEmail,
  sendScanFollowup1Email,
  sendScanFollowup2Email,
  sendCalendarBookingEmails,
  sendParticipantScanResultsEmail,
  sendAdminBriefing,
  AdminBriefingData,
  resolveScanPdfAttachmentUrl,
  escapeHtml,
} from './email';
import { sendEmail, upsertContact, watchEmailSends } from './ghl';
import { checkParticipantHasBooked } from './scanFollowupService';
import { FPS_INTERNAL_REMINDER_TYPES, INTERNAL_REMINDER_STATUSES, isSafeToSendCommunication } from './fpsCommunicationService';
import { inboxService } from '../modules/automation/notifications/inbox.service';
import { retryUnmaskedGhlSyncs } from './unmaskedPrivateService';
import { isLiveProduction } from '../config/appEnv';
import { formatSlaDeadline, getResponsibleOwnerEmail } from '../utils/businessDays';

let reminderInterval: NodeJS.Timeout | null = null;
let isProcessingBatch = false;
let isStopping = false;

// A claimed row carries its claim time; a claim older than this belongs to a process that stopped mid-batch.
const CLAIM_NOTE = 'Claimed for sending at ';
const STALE_CLAIM_MS = 30 * 60 * 1000;

/**
 * Where ghl.ts sendEmail only pretends to send (not production, ENABLE_OUTBOUND_EMAILS not 'true'), no row may be
 * claimed: it would be marked 'sent' while nothing was sent. Tests mock the senders and keep processing.
 */
function outboundEmailsArePretend(): boolean {
  return (
    process.env.NODE_ENV !== 'production' &&
    process.env.NODE_ENV !== 'test' &&
    process.env.ENABLE_OUTBOUND_EMAILS !== 'true'
  );
}

/** The meeting time a reminder row was scheduled for (its idempotency key ends with it), else from its send time. */
function appointmentTimeOfReminder(record: { idempotencyKey: string | null; sendAt: Date; emailType: string }): Date {
  const last = (record.idempotencyKey || '').split(':').pop() || '';
  const ms = Number(last);
  if (/^\d{12,}$/.test(last) && Number.isFinite(ms)) return new Date(ms);
  const leadMs = record.emailType === 'reminder_24h' ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
  return new Date(record.sendAt.getTime() + leadMs);
}

// ─── Scan submit emails: whatever GHL doesn't accept at submit is queued as a scheduled_emails row ───────────────
const SCAN_BRIEFING_STAFF = [
  { email: 'lionel@leadersperformance.ae', firstName: 'Lionel', lastName: 'Eersteling' },
  { email: 'info@leadersperformance.ae', firstName: 'Leaders', lastName: 'Performance' },
];
// Queued scan emails ('scan_briefing' per staff address, the founder's 'results') retry on any error, this many times.
const QUEUED_SCAN_EMAIL_TYPES = ['scan_briefing', 'results'];
const SCAN_EMAIL_MAX_RETRIES = 5;

function scanBriefingData(
  submission: PressureScanSubmission,
  qualification?: { primaryObjective?: string | null; additionalObjectives?: string[] | null } | null
): AdminBriefingData {
  const ctx = (submission.submittedContext || {}) as Record<string, any>;
  const frontendUrl = process.env.FRONTEND_URL || 'https://staging.leadersperformance.ae';
  const primaryObjective = ctx.primaryObjective || qualification?.primaryObjective || undefined;
  const additionalObjectives = Array.isArray(ctx.additionalObjectives)
    ? ctx.additionalObjectives
    : Array.isArray(qualification?.additionalObjectives)
      ? qualification!.additionalObjectives
      : undefined;
  return {
    name: submission.fullName,
    participant_name: submission.fullName,
    email: submission.email,
    company: submission.companyName,
    company_name: submission.companyName,
    phone: submission.phone || undefined,
    revenue: ctx.revenue || undefined,
    stage: ctx.companyStage || undefined,
    signal_classification: submission.signalClassification,
    reference_number: submission.referenceNumber,
    initial_reason: ctx.initial_reason || undefined,
    additional_reasons: Array.isArray(ctx.additional_reasons) ? ctx.additional_reasons : undefined,
    primary_objective: primaryObjective,
    additional_objectives: additionalObjectives,
    primary_focus: (submission.primarySignalAreas || []).join(' & '),
    // Secure frontend review link only
    review_url: `${frontendUrl}/diagnostics?id=${submission.referenceNumber}`,
    submission_date: submission.createdAt,
  };
}

/**
 * Whether GHL took an email for `contactId` while `watch` ran. A watch that saw no send at all means GHL's send was
 * never reached (the email couldn't be built, or a test stubs sendEmail): not a GHL failure, so nothing is queued.
 */
function ghlTookEmail(watch: { sentTo: string[]; failures: string[] }, contactId: string): boolean {
  if (watch.sentTo.length === 0 && watch.failures.length === 0) return true;
  return watch.sentTo.includes(contactId);
}

/** Sends a scan's staff briefing (Executive Dossier PDF); returns the staff addresses GHL didn't accept it for. */
export async function sendScanStaffBriefing(
  submission: PressureScanSubmission,
  staffEmails: string[] = SCAN_BRIEFING_STAFF.map((s) => s.email)
): Promise<string[]> {
  const staff = SCAN_BRIEFING_STAFF.filter((s) => staffEmails.includes(s.email));
  try {
    const contactIds = new Map<string, string>();
    for (const s of staff) {
      const id = await upsertContact({ email: s.email, firstName: s.firstName, lastName: s.lastName, tags: ['lp-staff'] })
        .catch((e: any) => { console.error('[Pressure Scan] Staff contact upsert failed:', e?.message || e); return undefined; });
      if (id) contactIds.set(s.email, id);
    }
    if (contactIds.size === 0) return staff.map((s) => s.email);
    const ctx = ((submission.submittedContext || {}) as Record<string, any>) || {};
    let qualification: { primaryObjective?: string | null; additionalObjectives?: string[] | null } | null = null;
    if (submission.qualificationId && !ctx.primaryObjective) {
      qualification = await prisma.pressureScanQualification
        .findUnique({
          where: { id: submission.qualificationId },
          select: { primaryObjective: true, additionalObjectives: true },
        })
        .catch(() => null);
    }
    const watch = await watchEmailSends(() =>
      sendAdminBriefing(scanBriefingData(submission, qualification), [...contactIds.values()])
    );
    return staff.filter((s) => !contactIds.has(s.email) || !ghlTookEmail(watch, contactIds.get(s.email)!)).map((s) => s.email);
  } catch (e: any) {
    console.error('[Pressure Scan] Staff briefing failed:', e?.message || e);
    return staff.map((s) => s.email);
  }
}

/** Sends the founder's "scan received, book your review" email; true when GHL accepted it. */
export async function sendScanResultsEmail(submission: PressureScanSubmission, contactId?: string): Promise<boolean> {
  if (!contactId) return false;
  try {
    const watch = await watchEmailSends(() =>
      sendParticipantScanResultsEmail({
        participantName: submission.fullName,
        email: submission.email,
        companyName: submission.companyName,
        referenceNumber: submission.referenceNumber,
        primarySignalArea: (submission.primarySignalAreas || []).join(' & '),
        signalClassification: submission.signalClassification,
        contactId,
      })
    );
    return ghlTookEmail(watch, contactId);
  } catch (e: any) {
    console.error('[Pressure Scan] Results email failed:', e?.message || e);
    return false;
  }
}

/**
 * A scan email GHL didn't accept. On the live backend it becomes a pending row this worker retries; elsewhere it is
 * recorded as failed (the database is shared, so the live worker would otherwise send a laptop's or staging's email).
 */
export async function queueScanEmailRetry(params: {
  emailType: 'scan_briefing' | 'results';
  idempotencyKey: string;
  contactEmail: string;
  contactId?: string;
  subject: string;
  referenceNumber: string;
  reason: string;
}): Promise<void> {
  const live = isLiveProduction();
  const state = {
    status: live ? 'pending' : 'failed',
    sendAt: new Date(Date.now() + 5 * 60 * 1000),
    retryCount: 0,
    maxRetries: SCAN_EMAIL_MAX_RETRIES,
    errorMessage: `${live ? 'Queued for retry' : 'Not sent; retried only on the live backend'}: ${params.reason}`.slice(0, 1000),
  };
  await prisma.scheduledEmail
    .upsert({
      where: { idempotencyKey: params.idempotencyKey },
      create: {
        contactId: params.contactId || '',
        contactEmail: params.contactEmail,
        emailType: params.emailType,
        subject: params.subject,
        htmlBody: '',
        scanType: 'founder_pressure_scan',
        referenceNumber: params.referenceNumber,
        idempotencyKey: params.idempotencyKey,
        ...state,
      },
      update: state,
    })
    .catch((e: any) => console.error('[Pressure Scan] Could not queue the email retry:', e?.message || e));
}

export function formatDubaiDateTime(dateInput: Date | string | number): string {
  try {
    const d = new Date(dateInput);
    return (
      d.toLocaleString('en-GB', {
        dateStyle: 'full',
        timeStyle: 'short',
        timeZone: 'Asia/Dubai',
      }) + ' (Dubai GST)'
    );
  } catch (_) {
    return String(dateInput);
  }
}

export interface ScheduleAppointmentRemindersParams {
  appointmentId?: string;
  referenceNumber?: string;
  contactId?: string;
  email: string;
  participantName: string;
  companyName?: string;
  phone?: string;
  appointmentDate: Date;
  zoomUrl?: string;
  timezone?: string;
}

export function serializeBookingTimezoneMeta(timezone?: string | null): string {
  const clean = (timezone || '').trim();
  return clean ? JSON.stringify({ timezone: clean }) : '';
}

export function extractBookingTimezoneMeta(
  htmlBody?: string | null,
  submittedContext?: any
): string | undefined {
  if (htmlBody && htmlBody.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(htmlBody);
      if (typeof parsed?.timezone === 'string' && parsed.timezone.trim()) {
        return parsed.timezone.trim();
      }
    } catch (_) {}
  }
  const ctxTz = submittedContext && typeof submittedContext === 'object' ? submittedContext.bookingTimezone : undefined;
  return typeof ctxTz === 'string' && ctxTz.trim() ? ctxTz.trim() : undefined;
}

/**
 * Schedules 24-hour and 1-hour appointment reminders in scheduled_emails table.
 * Strictly avoids scheduling reminders for times that have already passed.
 */
export async function scheduleAppointmentReminders(
  params: ScheduleAppointmentRemindersParams
): Promise<{ reminder24hId?: string; reminder1hId?: string }> {
  const now = new Date();
  const appointmentDate = new Date(params.appointmentDate);
  const cleanEmail = params.email.trim().toLowerCase();
  const cleanRef = (params.referenceNumber || '').trim();
  const cleanApptId = (params.appointmentId || '').trim();
  const formattedDate = formatDubaiDateTime(appointmentDate);
  const timezoneMeta = serializeBookingTimezoneMeta(params.timezone);
  const zoomUrl =
    params.zoomUrl ||
    process.env.REVIEW_MEETING_URL ||
    process.env.MASTERCLASS_MEETING_URL ||
    'https://zoom.us/j/7114427991?pwd=leadersperformance';

  let reminder24hId: string | undefined;
  let reminder1hId: string | undefined;

  // 1. Calculate 24-Hour Reminder Time (24h prior)
  const sendAt24h = new Date(appointmentDate.getTime() - 24 * 60 * 60 * 1000);
  if (sendAt24h > now) {
    const subject24h = `[Reminder] Your 1-on-1 Strategic Review with Lionel Eersteling Tomorrow (Ref: ${cleanRef || 'N/A'})`;
    const idempotencyKey24h = `reminder_24h:${cleanApptId || cleanRef || cleanEmail}:${appointmentDate.getTime()}`;

    try {
      const emailRecord = await prisma.scheduledEmail.upsert({
        where: { idempotencyKey: idempotencyKey24h },
        create: {
          contactId: params.contactId || '',
          contactEmail: cleanEmail,
          emailType: 'reminder_24h',
          subject: subject24h,
          htmlBody: timezoneMeta, // Stores optional visitor timezone JSON metadata; HTML rendered on dispatch
          sendAt: sendAt24h,
          status: 'pending',
          scanType: 'founder_pressure_scan',
          appointmentId: cleanApptId || undefined,
          referenceNumber: cleanRef || undefined,
          idempotencyKey: idempotencyKey24h,
        },
        update: {
          sendAt: sendAt24h,
          status: 'pending',
          errorMessage: null,
          ...(timezoneMeta ? { htmlBody: timezoneMeta } : {}),
        },
      });
      reminder24hId = emailRecord.id;
      console.log(`[Reminder Service] Scheduled 24h reminder for ${cleanEmail} at ${sendAt24h.toISOString()} (Appt: ${formattedDate})`);
    } catch (err: any) {
      console.warn(`[Reminder Service] Notice scheduling 24h reminder:`, err.message || err);
    }
  } else {
    console.log(`[Reminder Service] Skipping 24h reminder for ${cleanEmail}: appointment is within 24 hours (${formattedDate}).`);
  }

  // 2. Calculate 1-Hour Reminder Time (1h prior)
  const sendAt1h = new Date(appointmentDate.getTime() - 1 * 60 * 60 * 1000);
  if (sendAt1h > now) {
    const subject1h = `[Starting in 1 Hour] Your 1-on-1 Strategic Review with Lionel Eersteling (Ref: ${cleanRef || 'N/A'})`;
    const idempotencyKey1h = `reminder_1h:${cleanApptId || cleanRef || cleanEmail}:${appointmentDate.getTime()}`;

    try {
      const emailRecord = await prisma.scheduledEmail.upsert({
        where: { idempotencyKey: idempotencyKey1h },
        create: {
          contactId: params.contactId || '',
          contactEmail: cleanEmail,
          emailType: 'reminder_1h',
          subject: subject1h,
          htmlBody: timezoneMeta,
          sendAt: sendAt1h,
          status: 'pending',
          scanType: 'founder_pressure_scan',
          appointmentId: cleanApptId || undefined,
          referenceNumber: cleanRef || undefined,
          idempotencyKey: idempotencyKey1h,
        },
        update: {
          sendAt: sendAt1h,
          status: 'pending',
          errorMessage: null,
          ...(timezoneMeta ? { htmlBody: timezoneMeta } : {}),
        },
      });
      reminder1hId = emailRecord.id;
      console.log(`[Reminder Service] Scheduled 1h reminder for ${cleanEmail} at ${sendAt1h.toISOString()} (Appt: ${formattedDate})`);
    } catch (err: any) {
      console.warn(`[Reminder Service] Notice scheduling 1h reminder:`, err.message || err);
    }
  } else {
    console.log(`[Reminder Service] Skipping 1h reminder for ${cleanEmail}: appointment is within 1 hour (${formattedDate}).`);
  }

  return { reminder24hId, reminder1hId };
}

export interface UpdateRescheduledAppointmentRemindersParams {
  appointmentId?: string;
  referenceNumber?: string;
  email: string;
  newAppointmentDate: Date;
  participantName?: string;
  companyName?: string;
  phone?: string;
  zoomUrl?: string;
  timezone?: string;
}

/**
 * Updates pending appointment reminders when a session is rescheduled.
 * Recalculates reminder send times according to new appointment time in Dubai GST.
 * Automatically cancels reminders whose trigger times have already elapsed.
 */
export async function updateRescheduledAppointmentReminders(
  params: UpdateRescheduledAppointmentRemindersParams
): Promise<{ updatedCount: number; cancelledCount: number }> {
  const now = new Date();
  const newAppointmentDate = new Date(params.newAppointmentDate);
  const cleanEmail = params.email.trim().toLowerCase();
  const cleanRef = (params.referenceNumber || '').trim();
  const cleanApptId = (params.appointmentId || '').trim();
  const formattedNewDate = formatDubaiDateTime(newAppointmentDate);
  const timezoneMeta = serializeBookingTimezoneMeta(params.timezone);

  let updatedCount = 0;
  let cancelledCount = 0;

  // Find existing pending or failed reminders for this one booking (by email only when nothing else identifies it)
  const existingReminders = await prisma.scheduledEmail.findMany({
    where: {
      OR: [
        ...(cleanApptId ? [{ appointmentId: cleanApptId }] : []),
        ...(cleanRef ? [{ referenceNumber: cleanRef }] : []),
        ...(cleanEmail && !cleanApptId && !cleanRef ? [{ contactEmail: cleanEmail }] : []),
      ],
      emailType: { in: ['reminder_24h', 'reminder_1h'] },
      status: { in: ['pending', 'failed'] },
    },
    orderBy: { createdAt: 'desc' },
  });

  const sendAt24h = new Date(newAppointmentDate.getTime() - 24 * 60 * 60 * 1000);
  const sendAt1h = new Date(newAppointmentDate.getTime() - 1 * 60 * 60 * 1000);

  let found24h = false;
  let found1h = false;

  for (const rem of existingReminders) {
    // One reminder of each kind per booking: further rows would get the same idempotency key (unique), so they
    // are cancelled instead of moved.
    if ((rem.emailType === 'reminder_24h' && found24h) || (rem.emailType === 'reminder_1h' && found1h)) {
      await prisma.scheduledEmail.update({
        where: { id: rem.id },
        data: {
          status: 'cancelled',
          errorMessage: `Cancelled due to reschedule: superseded by another ${rem.emailType} reminder for this booking.`,
        },
      });
      cancelledCount++;
      continue;
    }
    if (rem.emailType === 'reminder_24h') {
      found24h = true;
      if (sendAt24h <= now) {
        // 24h reminder has already passed under new schedule
        await prisma.scheduledEmail.update({
          where: { id: rem.id },
          data: {
            status: 'cancelled',
            errorMessage: `Cancelled due to reschedule: new 24h reminder time has already passed (${formattedNewDate}).`,
          },
        });
        cancelledCount++;
      } else {
        await prisma.scheduledEmail.update({
          where: { id: rem.id },
          data: {
            sendAt: sendAt24h,
            status: 'pending',
            errorMessage: null,
            idempotencyKey: `reminder_24h:${cleanApptId || cleanRef || cleanEmail}:${newAppointmentDate.getTime()}`,
            ...(timezoneMeta ? { htmlBody: timezoneMeta } : {}),
          },
        });
        updatedCount++;
      }
    } else if (rem.emailType === 'reminder_1h') {
      found1h = true;
      if (sendAt1h <= now) {
        // 1h reminder has already passed under new schedule
        await prisma.scheduledEmail.update({
          where: { id: rem.id },
          data: {
            status: 'cancelled',
            errorMessage: `Cancelled due to reschedule: new 1h reminder time has already passed (${formattedNewDate}).`,
          },
        });
        cancelledCount++;
      } else {
        await prisma.scheduledEmail.update({
          where: { id: rem.id },
          data: {
            sendAt: sendAt1h,
            status: 'pending',
            errorMessage: null,
            idempotencyKey: `reminder_1h:${cleanApptId || cleanRef || cleanEmail}:${newAppointmentDate.getTime()}`,
            ...(timezoneMeta ? { htmlBody: timezoneMeta } : {}),
          },
        });
        updatedCount++;
      }
    }
  }

  // If a reminder did not previously exist (e.g. was previously in the past, but rescheduled further into the future)
  if (!found24h && sendAt24h > now) {
    await scheduleAppointmentReminders({
      appointmentId: cleanApptId,
      referenceNumber: cleanRef,
      email: cleanEmail,
      participantName: params.participantName || 'Founder',
      companyName: params.companyName,
      phone: params.phone,
      appointmentDate: newAppointmentDate,
      zoomUrl: params.zoomUrl,
      timezone: params.timezone,
    });
    updatedCount++;
  } else if (!found1h && sendAt1h > now) {
    await scheduleAppointmentReminders({
      appointmentId: cleanApptId,
      referenceNumber: cleanRef,
      email: cleanEmail,
      participantName: params.participantName || 'Founder',
      companyName: params.companyName,
      phone: params.phone,
      appointmentDate: newAppointmentDate,
      zoomUrl: params.zoomUrl,
      timezone: params.timezone,
    });
    updatedCount++;
  }

  console.log(`[Reminder Service] Reschedule updated: ${updatedCount} reminder(s) adjusted, ${cancelledCount} cancelled for ${cleanEmail} (New time: ${formattedNewDate})`);
  return { updatedCount, cancelledCount };
}

/**
 * Cancels all pending appointment reminders when a session is cancelled.
 */
export async function cancelAppointmentReminders(params: {
  appointmentId?: string;
  referenceNumber?: string;
  email?: string;
  reason?: string;
}): Promise<number> {
  const cleanEmail = (params.email || '').trim().toLowerCase();
  const cleanRef = (params.referenceNumber || '').trim();
  const cleanApptId = (params.appointmentId || '').trim();

  try {
    const res = await prisma.scheduledEmail.updateMany({
      where: {
        OR: [
          ...(cleanApptId ? [{ appointmentId: cleanApptId }] : []),
          ...(cleanRef ? [{ referenceNumber: cleanRef }] : []),
          ...(cleanEmail && !cleanApptId && !cleanRef ? [{ contactEmail: cleanEmail }] : []),
        ],
        emailType: { in: ['reminder_24h', 'reminder_1h'] },
        status: 'pending',
      },
      data: {
        status: 'cancelled',
        errorMessage: params.reason || 'Appointment cancelled.',
      },
    });

    console.log(`[Reminder Service] Cancelled ${res.count} pending appointment reminder(s)`);
    return res.count;
  } catch (err: any) {
    console.error('[Reminder Service] Error cancelling appointment reminders:', err.message || err);
    return 0;
  }
}

/**
 * Determines whether a dispatch error represents a transient failure eligible for retry.
 */
export function isTransientError(error: any): boolean {
  if (!error) return false;
  const msg = String(error.message || error).toLowerCase();

  // Network / HTTP 5xx / 429 errors are transient
  if (
    msg.includes('network') ||
    msg.includes('timeout') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('fetch failed') ||
    msg.includes('rate limit') ||
    msg.includes('429') ||
    msg.includes('500') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504')
  ) {
    return true;
  }

  // Permanent client errors should not retry indefinitely
  if (
    msg.includes('400') ||
    msg.includes('bad request') ||
    msg.includes('not found') ||
    msg.includes('404') ||
    msg.includes('unauthorized') ||
    msg.includes('suppressed') ||
    msg.includes('invalid email')
  ) {
    return false;
  }

  return false;
}

/**
 * Main scheduled email processing engine (process-scheduled-emails).
 * Executes every 5 minutes in background or on-demand.
 * Includes concurrency protection, duplicate prevention, authoritative booking verification,
 * and reliable retry backoff.
 */
export async function processScheduledEmails(): Promise<{
  processed: number;
  sent: number;
  failed: number;
  cancelled: number;
}> {
  if (isProcessingBatch) {
    console.log('[Reminder Service] Previous email processing job still active. Skipping concurrent execution.');
    return { processed: 0, sent: 0, failed: 0, cancelled: 0 };
  }
  if (isStopping) {
    return { processed: 0, sent: 0, failed: 0, cancelled: 0 };
  }
  if (outboundEmailsArePretend()) {
    console.log('[Reminder Service] Outbound emails are suppressed in this environment; scheduled emails are left for the live backend.');
    return { processed: 0, sent: 0, failed: 0, cancelled: 0 };
  }

  isProcessingBatch = true;
  let sent = 0;
  let failed = 0;
  let cancelled = 0;

  try {
    const now = new Date();

    // 0. Give back rows a stopped process claimed (deploy or crash mid-batch), so they are sent after all.
    const staleClaimBefore = CLAIM_NOTE + new Date(now.getTime() - STALE_CLAIM_MS).toISOString();
    const released = await prisma.scheduledEmail.updateMany({
      where: { status: 'processing', errorMessage: { startsWith: CLAIM_NOTE, lt: staleClaimBefore } },
      data: { status: 'pending', errorMessage: 'Released a stale sending claim (the process stopped mid-batch).' },
    });
    const releasedInternal = await prisma.scheduledEmail.updateMany({
      where: { status: INTERNAL_REMINDER_STATUSES.PROCESSING, errorMessage: { startsWith: CLAIM_NOTE, lt: staleClaimBefore } },
      data: { status: INTERNAL_REMINDER_STATUSES.PENDING, errorMessage: 'Released a stale sending claim (the process stopped mid-batch).' },
    });
    const totalReleased = released.count + releasedInternal.count;
    if (totalReleased > 0) {
      console.warn(`[Reminder Service] Released ${totalReleased} stale processing claim(s).`);
    }

    // 1. Fetch pending/scheduled emails (and isolated internal_pending SLA reminders) whose sendAt has arrived
    // (draft & pending_approval are NEVER fetched for automatic sending — Test F)
    const candidateEmails = await prisma.scheduledEmail.findMany({
      where: {
        status: { in: ['pending', 'scheduled', INTERNAL_REMINDER_STATUSES.PENDING] },
        sendAt: { lte: now },
      },
      orderBy: { sendAt: 'asc' },
      take: 25,
    });

    // 1b. Hold-and-alert check for overdue unapproved personalised FPS emails
    const overdueUnapproved = await prisma.scheduledEmail.findMany({
      where: {
        requiresApproval: true,
        status: 'pending_approval',
        sendAt: { lte: now },
      },
      take: 10,
    });
    for (const held of overdueUnapproved) {
      console.warn(
        `[Reminder Service] Held unapproved personalised email ${held.id} (${held.emailType}, ref=${held.referenceNumber}) past sendAt=${held.sendAt.toISOString()}; advisor approval required.`
      );
      inboxService
        .notify({
          category: 'LEAD',
          type: 'FPS_EMAIL_HELD_UNAPPROVED',
          title: 'Personalised Email Held — Advisor Approval Required',
          message: `${held.emailType} for ${held.contactEmail} (Ref: ${held.referenceNumber || 'N/A'}) reached its scheduled time and is held awaiting approval.`,
          link: '/leads',
          workspace: 'leaders_performance',
          entityId: held.referenceNumber || held.id,
          dedupeKey: `FPS_HELD:${held.id}:v${held.contentVersion}`,
          roles: ['Approver', 'Advisor'],
        })
        .catch(() => {});
    }

    if (candidateEmails.length === 0) {
      return { processed: 0, sent: 0, failed: 0, cancelled: 0 };
    }

    console.log(`[Reminder Service] Processing batch of ${candidateEmails.length} due scheduled email(s)...`);

    for (const emailRecord of candidateEmails) {
      // Shutting down: leave the rest pending for the next process.
      if (isStopping) break;

      // V1.1 Approval Gate (Test F & G): never send an unapproved or post-approval-edited email
      const sendGate = isSafeToSendCommunication(emailRecord);
      if (!sendGate.allowed) {
        console.warn(`[Reminder Service] Blocked unapproved email ${emailRecord.id}: ${sendGate.reason}`);
        await prisma.scheduledEmail.update({
          where: { id: emailRecord.id },
          data: { status: 'pending_approval', errorMessage: sendGate.reason || 'Approval required before sending.' },
        });
        continue;
      }

      const isInternalSlaReminder =
        emailRecord.emailType === FPS_INTERNAL_REMINDER_TYPES.MANUAL_REVIEW_REMINDER ||
        emailRecord.emailType === FPS_INTERNAL_REMINDER_TYPES.STRATEGIC_CONVERSATION_REMINDER;

      // 2. Concurrency Lock: Atomically claim row (with the claim time, see CLAIM_NOTE)
      const claimed = await prisma.scheduledEmail.updateMany({
        where: {
          id: emailRecord.id,
          status: {
            in: isInternalSlaReminder
              ? [INTERNAL_REMINDER_STATUSES.PENDING, 'pending', 'scheduled']
              : ['pending', 'scheduled'],
          },
        },
        data: {
          status: isInternalSlaReminder ? INTERNAL_REMINDER_STATUSES.PROCESSING : 'processing',
          errorMessage: `${CLAIM_NOTE}${new Date().toISOString()}`,
        },
      });

      if (claimed.count === 0) {
        // Claimed by another concurrent process
        continue;
      }

      // 3. Authoritative verification for Follow-Up Emails (Day 2 & Day 5):
      // Before sending either follow-up, verify that participant has not booked a call
      if (emailRecord.emailType === 'followup_1' || emailRecord.emailType === 'followup_2') {
        const hasBooked = await checkParticipantHasBooked(emailRecord.contactEmail, emailRecord.referenceNumber || undefined);
        if (hasBooked) {
          console.log(`[Reminder Service] Participant ${emailRecord.contactEmail} has booked a call. Cancelling ${emailRecord.emailType} (Ref: ${emailRecord.referenceNumber}).`);
          await prisma.scheduledEmail.update({
            where: { id: emailRecord.id },
            data: {
              status: 'cancelled',
              errorMessage: 'Cancelled: Participant has already booked a strategic review session.',
            },
          });
          cancelled++;
          continue;
        }
      }

      // 3b. Authoritative verification for Reset by Discipline Day 30 Reminder:
      // If participant already submitted their Day 30 review, cancel instead of sending.
      if (emailRecord.emailType === 'reset_day30_reminder') {
        const workbookRow = await prisma.masterclassWorkbookSubmission.findFirst({
          where: {
            courseKey: 'reset-by-discipline',
            email: { equals: emailRecord.contactEmail.trim().toLowerCase(), mode: 'insensitive' },
          },
          orderBy: { updatedAt: 'desc' },
          select: { formData: true },
        });
        let reviewSubmitted = false;
        if (workbookRow?.formData) {
          try {
            const parsed = JSON.parse(workbookRow.formData);
            reviewSubmitted = parsed?._review?.status === 'submitted';
          } catch {
            reviewSubmitted = false;
          }
        }
        if (reviewSubmitted) {
          console.log(`[Reminder Service] Participant ${emailRecord.contactEmail} already submitted Day 30 review. Cancelling reset_day30_reminder.`);
          await prisma.scheduledEmail.update({
            where: { id: emailRecord.id },
            data: {
              status: 'cancelled',
              errorMessage: 'Cancelled: Day 30 review already submitted by participant.',
            },
          });
          cancelled++;
          continue;
        }
      }

      // 3c. Authoritative verification for FPS Manual Review internal SLA reminder
      let pendingManualReview: any = null;
      if (emailRecord.emailType === FPS_INTERNAL_REMINDER_TYPES.MANUAL_REVIEW_REMINDER) {
        pendingManualReview = emailRecord.referenceNumber
          ? await prisma.pressureScanQualification.findUnique({ where: { id: emailRecord.referenceNumber } })
          : null;
        if (!pendingManualReview || pendingManualReview.status !== 'MANUAL_REVIEW') {
          await prisma.scheduledEmail.update({
            where: { id: emailRecord.id },
            data: {
              status: 'cancelled',
              errorMessage: 'Cancelled: Manual review request is no longer pending.',
            },
          });
          cancelled++;
          continue;
        }
      }

      // 3d. Authoritative verification for Strategic Conversation internal SLA reminder
      let pendingStrategicInquiry: any = null;
      if (emailRecord.emailType === FPS_INTERNAL_REMINDER_TYPES.STRATEGIC_CONVERSATION_REMINDER) {
        pendingStrategicInquiry = emailRecord.referenceNumber
          ? await prisma.strategicConversationRequest.findUnique({ where: { id: emailRecord.referenceNumber } })
          : null;
        if (
          !pendingStrategicInquiry ||
          pendingStrategicInquiry.followUpStatus === 'RESPONDED' ||
          pendingStrategicInquiry.followUpStatus === 'CLOSED'
        ) {
          await prisma.scheduledEmail.update({
            where: { id: emailRecord.id },
            data: {
              status: 'cancelled',
              errorMessage: 'Cancelled: Strategic conversation inquiry already handled.',
            },
          });
          cancelled++;
          continue;
        }
      }

      // 4. Resolve Contact ID & Details
      let contactId = emailRecord.contactId;
      let submission: any = null;
      if (emailRecord.referenceNumber && !isInternalSlaReminder) {
        submission = await prisma.pressureScanSubmission.findFirst({
          where: {
            OR: [
              { referenceNumber: emailRecord.referenceNumber },
              { id: emailRecord.referenceNumber },
            ],
          },
        });
      }

      const participantName = submission?.fullName || 'Founder';
      const companyName = submission?.companyName || undefined;
      const phone = submission?.phone || undefined;
      const zoomMeetingUrl =
        submission?.zoomMeetingUrl ||
        process.env.REVIEW_MEETING_URL ||
        'https://zoom.us/j/7114427991?pwd=leadersperformance';

      if (!contactId && emailRecord.emailType !== 'scan_briefing' && !isInternalSlaReminder) {
        try {
          contactId = await upsertContact({
            email: emailRecord.contactEmail,
            firstName: participantName.split(' ')[0],
            lastName: participantName.split(' ').slice(1).join(' ') || undefined,
            companyName: companyName,
            phone: phone,
            tags: ['founder-pressure-scan'],
          });
        } catch (e: any) {
          console.warn(`[Reminder Service] Notice resolving contact for ${emailRecord.contactEmail}:`, e.message || e);
        }
      }

      // 5. Dispatch based on emailType
      try {
        let dispatchSuccess = false;

        if (emailRecord.emailType === 'followup_1') {
          const primarySignal = submission?.primarySignalAreas?.[0] || 'Operational Resilience';
          dispatchSuccess = await sendScanFollowup1Email({
            participantName,
            email: emailRecord.contactEmail,
            companyName,
            referenceNumber: emailRecord.referenceNumber || 'FPS-2026-N/A',
            primarySignalArea: primarySignal,
            contactId,
          });
        } else if (emailRecord.emailType === 'followup_2') {
          const primarySignal = submission?.primarySignalAreas?.[0] || 'Operational Resilience';
          dispatchSuccess = await sendScanFollowup2Email({
            participantName,
            email: emailRecord.contactEmail,
            companyName,
            referenceNumber: emailRecord.referenceNumber || 'FPS-2026-N/A',
            primarySignalArea: primarySignal,
            contactId,
          });
        } else if (emailRecord.emailType === 'reminder_24h') {
          const apptTimeStr = submission?.scheduledReviewAt
            ? submission.scheduledReviewAt.toISOString()
            : appointmentTimeOfReminder(emailRecord).toISOString();
          const visitorTimezone = extractBookingTimezoneMeta(emailRecord.htmlBody, submission?.submittedContext);

          dispatchSuccess = await sendBookingReminder24hEmail({
            participantName,
            email: emailRecord.contactEmail,
            companyName,
            phone,
            dateTimeStr: apptTimeStr,
            referenceNumber: emailRecord.referenceNumber || 'FPS-2026-N/A',
            zoomMeetingUrl,
            timezone: visitorTimezone,
          });
        } else if (emailRecord.emailType === 'reminder_1h') {
          const apptTimeStr = submission?.scheduledReviewAt
            ? submission.scheduledReviewAt.toISOString()
            : appointmentTimeOfReminder(emailRecord).toISOString();
          const visitorTimezone = extractBookingTimezoneMeta(emailRecord.htmlBody, submission?.submittedContext);

          dispatchSuccess = await sendBookingReminder1hEmail({
            participantName,
            email: emailRecord.contactEmail,
            companyName,
            phone,
            dateTimeStr: apptTimeStr,
            referenceNumber: emailRecord.referenceNumber || 'FPS-2026-N/A',
            zoomMeetingUrl,
            timezone: visitorTimezone,
          });
        } else if (emailRecord.emailType === 'scan_briefing') {
          // A staff briefing GHL didn't accept at submit (contactEmail is the staff address)
          if (!submission) throw new Error('Scan not found for the queued staff briefing');
          const missed = await sendScanStaffBriefing(submission, [emailRecord.contactEmail]);
          dispatchSuccess = missed.length === 0;
        } else if (emailRecord.emailType === 'results') {
          // The founder's results email GHL didn't accept at submit
          if (!submission) throw new Error('Scan not found for the queued results email');
          dispatchSuccess = await sendScanResultsEmail(submission, contactId || undefined);
        } else if (emailRecord.emailType === FPS_INTERNAL_REMINDER_TYPES.MANUAL_REVIEW_REMINDER) {
          const ownerEmail = (pendingManualReview.assignedTo || emailRecord.contactEmail || getResponsibleOwnerEmail()).trim().toLowerCase();
          const additionalObjs = Array.isArray(pendingManualReview.additionalObjectives)
            ? pendingManualReview.additionalObjectives
            : [];
          const dueLabel = pendingManualReview.responseDueAt
            ? formatSlaDeadline(new Date(pendingManualReview.responseDueAt))
            : 'within 2 business days';
          const applicantLabel = pendingManualReview.companyName || pendingManualReview.email || 'Founder';

          await inboxService
            .notify({
              category: 'LEAD',
              type: 'FPS_MANUAL_REVIEW_REMINDER',
              title: 'Reminder: Manual Review Response Due Soon',
              message: `${applicantLabel} is still awaiting manual advisor qualification. Primary objective: ${pendingManualReview.primaryObjective}. Additional objectives: ${additionalObjs.length ? additionalObjs.join('; ') : 'None'}. Response due: ${dueLabel}.`,
              link: '/leads',
              workspace: 'leaders_performance',
              entityId: pendingManualReview.id,
              dedupeKey: `FPS_MANUAL_REVIEW_REMINDER:${pendingManualReview.id}`,
              recipients: [ownerEmail],
              roles: ['Approver', 'Advisor'],
            })
            .catch(() => {});

          const staffContactId = await upsertContact({
            email: ownerEmail,
            firstName: 'Leaders',
            lastName: 'Advisor',
            tags: ['lp-staff'],
          });
          await sendEmail(
            staffContactId,
            `[Reminder] Manual Review Response Due — ${applicantLabel}`,
            `<p>This is an automatic reminder that a Founder Pressure Scan manual review request is still awaiting a decision.</p>` +
              `<p><strong>Applicant:</strong> ${escapeHtml(pendingManualReview.fullName || '—')} (${escapeHtml(pendingManualReview.email || '—')})<br/>` +
              `<strong>Company:</strong> ${escapeHtml(pendingManualReview.companyName || '—')}<br/>` +
              `<strong>Primary Objective:</strong> ${escapeHtml(pendingManualReview.primaryObjective || '—')}<br/>` +
              `<strong>Additional Objectives:</strong> ${escapeHtml(additionalObjs.length ? additionalObjs.join('; ') : 'None')}<br/>` +
              `<strong>Response Due:</strong> ${escapeHtml(dueLabel)}</p>`
          );
          dispatchSuccess = true;
        } else if (emailRecord.emailType === FPS_INTERNAL_REMINDER_TYPES.STRATEGIC_CONVERSATION_REMINDER) {
          const ownerEmail = (pendingStrategicInquiry.assignedTo || emailRecord.contactEmail || getResponsibleOwnerEmail()).trim().toLowerCase();
          const dueLabel = pendingStrategicInquiry.responseDueAt
            ? formatSlaDeadline(new Date(pendingStrategicInquiry.responseDueAt))
            : 'within 2 business days';
          const fullName = `${pendingStrategicInquiry.firstName} ${pendingStrategicInquiry.lastName}`.trim();

          await inboxService
            .notify({
              category: 'LEAD',
              type: 'STRATEGIC_CONVERSATION_REMINDER',
              title: 'Reminder: Strategic Conversation Follow-Up Due',
              message: `${fullName} (${pendingStrategicInquiry.company || pendingStrategicInquiry.email}) still has follow-up status ${pendingStrategicInquiry.followUpStatus}. Response due: ${dueLabel}.`,
              link: '/analytics',
              workspace: 'leaders_performance',
              entityId: pendingStrategicInquiry.id,
              dedupeKey: `STRATEGIC_CONVERSATION_REMINDER:${pendingStrategicInquiry.id}`,
              recipients: [ownerEmail],
              roles: ['Approver', 'Advisor'],
            })
            .catch(() => {});

          const staffContactId = await upsertContact({
            email: ownerEmail,
            firstName: 'Leaders',
            lastName: 'Advisor',
            tags: ['lp-staff'],
          });
          await sendEmail(
            staffContactId,
            `[Reminder] Strategic Conversation Follow-Up Due — ${pendingStrategicInquiry.company || fullName}`,
            `<p>This is an automatic reminder that a Strategic Conversation inquiry is still awaiting follow-up (status: <strong>${escapeHtml(pendingStrategicInquiry.followUpStatus)}</strong>).</p>` +
              `<p><strong>Name:</strong> ${escapeHtml(fullName)} (${escapeHtml(pendingStrategicInquiry.email)})<br/>` +
              `<strong>Company:</strong> ${escapeHtml(pendingStrategicInquiry.company)}<br/>` +
              `<strong>Preferred Contact:</strong> ${escapeHtml(pendingStrategicInquiry.preferredContactMethod || 'Email')}<br/>` +
              `<strong>Response Due:</strong> ${escapeHtml(dueLabel)}</p>` +
              `<p><strong>Message:</strong><br/>${escapeHtml(pendingStrategicInquiry.message)}</p>`
          );
          dispatchSuccess = true;
        } else {
          // Generic HTML body send (no PDF attached to founder)
          if (!contactId) throw new Error('Contact ID missing for generic scheduled email dispatch');
          await sendEmail(contactId, emailRecord.subject, emailRecord.htmlBody, undefined, undefined);
          dispatchSuccess = true;
        }

        // An email is marked 'sent' ONLY unless the GHL request is accepted
        if (dispatchSuccess) {
          await prisma.scheduledEmail.update({
            where: { id: emailRecord.id },
            data: {
              status: 'sent',
              sentAt: new Date(),
              errorMessage: null,
            },
          });
          sent++;
          console.log(`[Reminder Service] Successfully dispatched ${emailRecord.emailType} to ${emailRecord.contactEmail} (ID: ${emailRecord.id})`);
        } else {
          throw new Error('GHL API delivery failed: request was rejected or not accepted');
        }
      } catch (dispatchError: any) {
        const errorMsg = dispatchError?.message || String(dispatchError);
        console.error(`[Reminder Service] Dispatch error on ${emailRecord.id} (${emailRecord.emailType}):`, errorMsg);

        const currentRetries = (emailRecord.retryCount || 0) + 1;
        // A queued scan email failed because GHL did at submit, so it is retried whatever the error.
        const transient = isTransientError(dispatchError) || QUEUED_SCAN_EMAIL_TYPES.includes(emailRecord.emailType);

        if (transient && currentRetries < (emailRecord.maxRetries || 3)) {
          // Exponential backoff retry: 5m, 10m, 20m
          const backoffMinutes = Math.pow(2, currentRetries) * 5;
          const nextSendAt = new Date(Date.now() + backoffMinutes * 60 * 1000);

          await prisma.scheduledEmail.update({
            where: { id: emailRecord.id },
            data: {
              status: isInternalSlaReminder ? INTERNAL_REMINDER_STATUSES.PENDING : 'pending',
              retryCount: currentRetries,
              sendAt: nextSendAt,
              errorMessage: `Transient error (attempt ${currentRetries}): ${errorMsg}`,
            },
          });
          console.warn(`[Reminder Service] Scheduled retry ${currentRetries}/${emailRecord.maxRetries} for ${emailRecord.id} at ${nextSendAt.toISOString()}`);
        } else {
          // Permanent failure or max retries exceeded
          await prisma.scheduledEmail.update({
            where: { id: emailRecord.id },
            data: {
              status: 'failed',
              retryCount: currentRetries,
              errorMessage: errorMsg,
            },
          });
          failed++;

          // Log failure to SystemLog for auditing
          await prisma.systemLog.create({
            data: {
              level: 'error',
              action: 'SCHEDULED_EMAIL_FAILED',
              details: JSON.stringify({
                scheduledEmailId: emailRecord.id,
                emailType: emailRecord.emailType,
                contactEmail: emailRecord.contactEmail,
                retries: currentRetries,
                error: errorMsg,
              }),
            },
          }).catch(() => {});
        }
      }
    }

    return { processed: candidateEmails.length, sent, failed, cancelled };
  } catch (globalError: any) {
    console.error('[Reminder Service] Global error in processScheduledEmails:', globalError.message || globalError);
    return { processed: 0, sent, failed, cancelled };
  } finally {
    isProcessingBatch = false;
  }
}

/**
 * Backward compatibility alias for checkAndSendReminders
 */
export async function checkAndSendReminders(): Promise<{ checked: number; sent24h: number; sent2h: number }> {
  const result = await processScheduledEmails();
  return {
    checked: result.processed,
    sent24h: result.sent,
    sent2h: 0,
  };
}

/**
 * Initializes the automated appointment reminder background worker (5-minute interval).
 */
export function initAppointmentReminderWorker() {
  if (reminderInterval) {
    clearInterval(reminderInterval);
    reminderInterval = null;
  }

  if (process.env.NODE_ENV === 'test' && !process.env.ENABLE_TEST_WORKER_INTERVAL) {
    return;
  }

  console.log('[Reminder Service] Initializing Automated Appointment Reminder Background Worker (Interval: 5m)...');

  // Initial check after 10 seconds of server boot
  setTimeout(() => {
    processScheduledEmails().catch((e) => console.warn('[Reminder Service] Initial batch notice:', e));
  }, 10 * 1000);

  // Recurring check every 5 minutes (and the GHL retries of Unmasked Private applications)
  reminderInterval = setInterval(() => {
    processScheduledEmails().catch((e) => console.warn('[Reminder Service] Recurring batch notice:', e));
    if (!isStopping) {
      retryUnmaskedGhlSyncs().catch((e) => console.warn('[Reminder Service] Unmasked GHL retry notice:', e?.message || e));
    }
  }, 5 * 60 * 1000);
}

export function stopAppointmentReminderWorker() {
  if (reminderInterval) {
    clearInterval(reminderInterval);
    reminderInterval = null;
  }
}

/**
 * For graceful shutdown (SIGTERM): stops the worker, lets the email being sent finish, and claims nothing more.
 * Resolves when the running batch is done or after `timeoutMs`.
 */
export async function drainAppointmentReminderWorker(timeoutMs = 20 * 1000): Promise<void> {
  isStopping = true;
  stopAppointmentReminderWorker();
  const deadline = Date.now() + timeoutMs;
  while (isProcessingBatch && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export function resetBatchProcessingLockForTesting() {
  isProcessingBatch = false;
}
