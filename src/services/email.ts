import fs from 'fs';
import path from 'path';
import { sendEmail, upsertContact } from './ghl';
import {
  buildFpsEmail01Completion,
  buildFpsEmail02BookingConfirmation,
} from './fpsCommunicationService';
import { getSecret } from './secrets';
import { prisma } from '../utils/prisma';
import { generatePressureScanPdf } from './pressureScanPdfService';
import { PRESSURE_REASON_LABELS, resolveOptionalPressureReasonLabel } from '../utils/pressureReasonLabels';
export { PRESSURE_REASON_LABELS, resolveOptionalPressureReasonLabel };
import { getSupabaseClient } from './supabaseStorageService';
import { signBookingToken } from '../utils/bookingToken';

// Safely escapes dynamic user-provided strings for HTML injection
export function escapeHtml(str: string | undefined | null): string {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The scan's booking page. With BOOKING_TOKEN_SECRET set it also carries the signed booking token (`t`). */
function scanScheduleUrl(frontendUrl: string, referenceNumber: string): string {
  const token = signBookingToken(referenceNumber);
  return `${frontendUrl}/diagnostics?book=${encodeURIComponent(referenceNumber)}${token ? `&t=${token}` : ''}`;
}

export function normalizeVisitorTimezone(tz?: string | null): string | undefined {
  const clean = (tz || '').trim();
  if (!clean) return undefined;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: clean }).format(new Date());
    return clean;
  } catch {
    return undefined;
  }
}

function timezoneCityLabel(tz: string): string {
  const last = tz.split('/').pop() || tz;
  return last.replace(/_/g, ' ');
}

/**
 * Formats an appointment date/time showing BOTH visitor local time and Dubai time when a
 * non-Dubai visitor timezone is supplied (e.g. "12:00 Amsterdam (15:00 Dubai)"), or
 * Dubai GST alone otherwise (e.g. "15:00 (Dubai GST)").
 */
export function formatAppointmentDateTime(
  dateInput: Date | string,
  visitorTimezone?: string | null
): { dateLabel: string; timeLabel: string; fullLabel: string } {
  const str =
    typeof dateInput === 'string'
      ? dateInput.includes('+') || dateInput.endsWith('Z')
        ? dateInput
        : `${dateInput}+04:00`
      : dateInput.toISOString();
  const d = new Date(str);
  if (isNaN(d.getTime())) {
    return { dateLabel: String(dateInput), timeLabel: 'Dubai GST', fullLabel: String(dateInput) };
  }

  const dubaiDate = d.toLocaleDateString('en-GB', { dateStyle: 'full', timeZone: 'Asia/Dubai' });
  const dubaiTime = d.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Dubai',
  });
  const validTz = normalizeVisitorTimezone(visitorTimezone);

  if (!validTz || validTz === 'Asia/Dubai') {
    return {
      dateLabel: dubaiDate,
      timeLabel: `${dubaiTime} (Dubai GST)`,
      fullLabel: `${dubaiDate} at ${dubaiTime} (Dubai GST)`,
    };
  }

  const localDate = d.toLocaleDateString('en-GB', { dateStyle: 'full', timeZone: validTz });
  const localTime = d.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: validTz,
  });
  const city = timezoneCityLabel(validTz);
  const differentDay = localDate !== dubaiDate;
  const timeLabel = differentDay
    ? `${localTime} ${city} (${dubaiTime} Dubai, ${dubaiDate})`
    : `${localTime} ${city} (${dubaiTime} Dubai)`;
  const fullLabel = differentDay
    ? `${localDate} at ${localTime} ${city} (${dubaiDate} at ${dubaiTime} Dubai)`
    : `${localDate} at ${localTime} ${city} (${dubaiTime} Dubai)`;
  return {
    dateLabel: localDate,
    timeLabel,
    fullLabel,
  };
}

// Formats submission date and time using operational timezone supplied by the system
export function formatOperationalSubmissionDate(dateInput?: Date | string | number): string {
  const date = dateInput ? new Date(dateInput) : new Date();
  const operationalTz = process.env.OPERATIONAL_TIMEZONE || 'Asia/Dubai';

  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: operationalTz,
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZoneName: 'short',
    });

    const parts = formatter.formatToParts(date);
    const partMap: Record<string, string> = {};
    for (const p of parts) {
      partMap[p.type] = p.value;
    }

    const day = partMap.day || String(date.getDate());
    const month = partMap.month || date.toLocaleString('en-US', { month: 'long' });
    const year = partMap.year || String(date.getFullYear());
    const hour = partMap.hour || '12';
    const minute = partMap.minute || '00';
    const dayPeriod = (partMap.dayPeriod || '').toUpperCase();
    const timeZoneName = partMap.timeZoneName || 'GST';

    return `${day} ${month} ${year} · ${hour}:${minute} ${dayPeriod} ${timeZoneName}`.trim();
  } catch (err) {
    return date.toUTCString();
  }
}

// Generates a reference number if not provided (e.g. FPS-2026-6418)
export function generateReferenceNumber(): string {
  const year = new Date().getFullYear();
  const seq = String(Math.floor(1000 + Math.random() * 9000));
  return `FPS-${year}-${seq}`;
}

// Resolves the secure review URL pointing to authenticated internal CRM/portal
export async function getSecureReviewUrl(): Promise<string> {
  if (process.env.INTERNAL_REVIEW_URL) {
    return process.env.INTERNAL_REVIEW_URL;
  }

  try {
    const locationId = (await getSecret('GHL_LOCATION_ID').catch(() => null)) || process.env.GHL_LOCATION_ID;
    if (locationId) {
      return `https://app.gohighlevel.com/v2/location/${encodeURIComponent(locationId)}/opportunities`;
    }
  } catch {
    // ignore
  }

  return 'https://leadersperformance.ae/admin/review';
}

// Interpolates variables like {{name}} into the template
export function renderTemplate(templateHtml: string, variables: Record<string, string>): string {
  let rendered = templateHtml;
  for (const [key, value] of Object.entries(variables)) {
    const regex = new RegExp(`{{${key}}}`, 'g');
    // Function replacer: `$&`, `$'` etc. in a value are inserted as text, not as replacement patterns.
    rendered = rendered.replace(regex, () => value ?? '');
  }
  return rendered;
}

export async function sendAssessmentEmail(contactId: string, emailData: { tier: string, firstName: string, score: number, sessionId: string }) {
  let templateName = 'strong.html';
  const lowerTier = (emailData.tier || '').toLowerCase();
  if (lowerTier.includes('priority') || lowerTier === 'critical') {
    templateName = 'critical.html';
  } else if (lowerTier.includes('active') || lowerTier.includes('emerging') || lowerTier === 'moderate') {
    templateName = 'moderate.html';
  } else {
    templateName = 'strong.html';
  }

  const templatePath = path.join(__dirname, '../../templates', templateName);
  
  try {
    const rawTemplate = fs.readFileSync(templatePath, 'utf8');
    
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:8080';
    const redirectUrl = `${frontendUrl}?session_id=${emailData.sessionId}`;

    const html = renderTemplate(rawTemplate, {
      name: escapeHtml(emailData.firstName),
      SCORE: emailData.score.toString(),
      strategic_url: redirectUrl,
      daisy_url: redirectUrl,
      unsubscribe_url: '#',
    });
    
    await sendEmail(contactId, `Your Founder Pressure Profile is ready`, html);
    console.log(`[SUCCESS] Founder Email Sent: Delivered ${templateName} to contact ${contactId} (${emailData.firstName})`);
  } catch (error) {
    console.error(`[ERROR] Failed to load or send Founder email (${templateName}):`, error);
  }
}

export interface AdminBriefingData {
  name?: string;
  participant_name?: string;
  email?: string;
  company?: string;
  company_name?: string;
  phone?: string;
  revenue?: string;
  stage?: string;
  signal_classification?: string;
  reference_number?: string;
  ref?: string;
  initial_reason?: string;
  reason?: string;
  additional_reasons?: string[];
  primary_objective?: string;
  additional_objectives?: string[];
  review_status?: string;
  review_url?: string;
  submission_date?: Date | string | number;
  // Legacy fields accepted for backwards compatibility
  score?: number;
  tier?: string;
  primary_focus?: string;
  focus_area?: string;
  greatest_opportunity?: string;
  opening_question?: string;
}

export function resolvePressureReasonLabel(raw?: string | null): string {
  return (
    resolveOptionalPressureReasonLabel(raw) ||
    'We are preparing for the next stage of growth and I want to understand where my involvement may be limiting leadership ownership and execution.'
  );
}

export async function buildAdminBriefingEmail(founderData: AdminBriefingData): Promise<{ subject: string; html: string; referenceNumber: string; companyName: string }> {
  const templatePath = path.join(__dirname, '../../templates/internal-consultant-briefing.html');
  const rawTemplate = fs.readFileSync(templatePath, 'utf8');

  const participantName = (founderData.participant_name || founderData.name || 'Anonymous Founder').trim();
  const companyName = (founderData.company_name || founderData.company || 'Confidential').trim();
  const referenceNumber = (founderData.reference_number || founderData.ref || generateReferenceNumber()).trim();
  const submittedAt = formatOperationalSubmissionDate(founderData.submission_date);
  const reviewStatus = (founderData.review_status || 'Awaiting Human Review').trim();
  const frontendUrl = process.env.FRONTEND_URL || 'https://staging.leadersperformance.ae';
  const backendUrl = process.env.BACKEND_URL || frontendUrl;
  const reviewUrl = founderData.review_url || `${backendUrl}/api/v1/scan/review/${encodeURIComponent(referenceNumber)}/pdf`;

  const initialReason = resolvePressureReasonLabel(founderData.initial_reason || founderData.reason);
  const additionalReasons = (founderData.additional_reasons || [])
    .map((k) => resolveOptionalPressureReasonLabel(k))
    .filter((v): v is string => Boolean(v));
  const primaryObjective = (founderData.primary_objective || '').trim() || '—';
  const additionalObjectives = (founderData.additional_objectives || [])
    .map((s) => String(s || '').trim())
    .filter(Boolean);

  // Subject requirement: [Founder Pressure Scan] New Submission: [Name] - [Company] (Ref: [Ref])
  const subject = `[Founder Pressure Scan] New Submission: ${participantName} — ${companyName} (Ref: ${referenceNumber})`;

  // HTML template variables map including full founder profile details
  const variables: Record<string, string> = {
    participant_name: escapeHtml(participantName),
    company_name: escapeHtml(companyName),
    email: escapeHtml(founderData.email || '—'),
    phone: escapeHtml(founderData.phone || '—'),
    revenue: escapeHtml(founderData.revenue || '—'),
    stage: escapeHtml(founderData.stage || '—'),
    signal_classification: escapeHtml(founderData.signal_classification || 'Pending Review'),
    primary_focus: escapeHtml(founderData.primary_focus || 'General Operating Cadence'),
    primary_objective: escapeHtml(primaryObjective),
    additional_objectives: escapeHtml(additionalObjectives.length > 0 ? additionalObjectives.join(' · ') : 'None'),
    submitted_at: escapeHtml(submittedAt),
    review_status: escapeHtml(reviewStatus),
    reference_number: escapeHtml(referenceNumber),
    review_url: escapeHtml(reviewUrl),
    initial_reason: escapeHtml(initialReason),
    additional_reasons: escapeHtml(additionalReasons.length > 0 ? additionalReasons.join(' · ') : 'None'),
    // Backward compatibility mappings
    name: escapeHtml(participantName),
    company: escapeHtml(companyName),
    submission_url: escapeHtml(reviewUrl),
  };

  const html = renderTemplate(rawTemplate, variables);

  return { subject, html, referenceNumber, companyName };
}

export async function resolveScanPdfAttachmentUrl(
  referenceNumber: string,
  audience: 'internal' | 'participant' = 'internal'
): Promise<string | null> {
  try {
    const cleanRef = (referenceNumber || '').trim();
    if (!cleanRef) return null;

    const submission = await prisma.pressureScanSubmission.findFirst({
      where: {
        OR: [{ referenceNumber: cleanRef }, { id: cleanRef }],
      },
    });

    if (submission) {
      const answersList = Array.isArray(submission.answers) ? (submission.answers as any[]) : [];
      const domainScoresList = Array.isArray(submission.domainScores) ? (submission.domainScores as any[]) : [];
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
          submittedAt: (submission as any).submittedAt || submission.createdAt,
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

      try {
        const supabase = await getSupabaseClient();
        const suffix = audience === 'participant' ? 'Results' : 'Executive_Dossier';
        const objectPath = `scans/Founder_Pressure_Scan_${submission.referenceNumber}_${suffix}.pdf`;
        const bucket = 'dossiers';
        
        // Ensure private 'dossiers' bucket exists (public: false)
        try {
          const { data: bucketInfo } = await supabase.storage.getBucket(bucket);
          if (!bucketInfo) {
            await supabase.storage.createBucket(bucket, {
              public: false,
              fileSizeLimit: 10485760, // 10MB
              allowedMimeTypes: ['application/pdf'],
            });
          }
        } catch {
          await supabase.storage.createBucket(bucket, {
            public: false,
            fileSizeLimit: 10485760,
            allowedMimeTypes: ['application/pdf'],
          }).catch(() => {});
        }

        const { error: uploadError } = await supabase.storage.from(bucket).upload(objectPath, pdfBuffer, {
          contentType: 'application/pdf',
          upsert: true,
        });

        if (!uploadError) {
          // Short-lived signed URL (valid for 7 days / 604800s)
          const { data: signedData } = await supabase.storage.from(bucket).createSignedUrl(objectPath, 7 * 24 * 3600);
          if (signedData?.signedUrl) {
            return signedData.signedUrl;
          }
        } else {
          console.error('[PDF Attachment] Failed to upload PDF to private dossiers bucket:', uploadError?.message || uploadError);
        }
      } catch (uploadErr) {
        console.warn('[PDF Attachment] Supabase storage upload notice:', uploadErr);
      }
    }

    // Do NOT fall back to avatars or public endpoints; send without attachment if private storage fails
    return null;
  } catch (err: any) {
    console.warn('[PDF Attachment] Notice resolving scan PDF attachment:', err?.message || err);
    return null;
  }
}

export async function sendAdminBriefing(founderData: AdminBriefingData, adminContactIds: string[]) {
  try {
    const { subject, html, referenceNumber, companyName } = await buildAdminBriefingEmail(founderData);
    const pdfAttachmentUrl = await resolveScanPdfAttachmentUrl(referenceNumber, 'internal');
    const attachments = pdfAttachmentUrl ? [pdfAttachmentUrl] : undefined;
    
    for (const adminContactId of adminContactIds) {
      if (adminContactId) {
        await sendEmail(adminContactId, subject, html, undefined, attachments);
        console.log(`[SUCCESS] Admin Email Sent with PDF attachment: Delivered briefing to contact ${adminContactId} (Company: ${companyName}, Ref: ${referenceNumber})`);
      }
    }
  } catch (error) {
    console.error(`[ERROR] Failed to send Admin briefing:`, error);
  }
}

export interface ParticipantScanResultsEmailData {
  participantName: string;
  email: string;
  companyName?: string;
  referenceNumber: string;
  primarySignalArea: string;
  signalClassification?: string;
  contactId?: string;
}

export async function sendParticipantScanResultsEmail(data: ParticipantScanResultsEmailData) {
  try {
    const frontendUrl = process.env.FRONTEND_URL || 'https://staging.leadersperformance.ae';
    const scheduleUrl = scanScheduleUrl(frontendUrl, data.referenceNumber);
    const subject = `[Founder Pressure Scan] Next Steps: Schedule Your Executive Review (Ref: ${data.referenceNumber})`;

    const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
  <!--[if mso]>
  <style type="text/css">
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
  </style>
  <![endif]-->
  <style type="text/css">
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Playfair+Display:wght@400;500&display=swap');
    body, table, td, p, a, li, blockquote {
      -webkit-text-size-adjust: 100%;
      -ms-text-size-adjust: 100%;
    }
    img { -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }
    body { margin: 0 !important; padding: 0 !important; width: 100% !important; background-color: #f2ede3; }

    /* Mobile Responsive Rules */
    @media only screen and (max-width: 599px) {
      .email-container {
        width: 100% !important;
        max-width: 100% !important;
      }
      .header-padding {
        padding: 24px 20px !important;
      }
      .content-padding {
        padding: 28px 18px !important;
      }
      .headline-text {
        font-size: 24px !important;
        line-height: 30px !important;
      }
      /* Metadata rows stack vertically on mobile so labels and values never collide */
      .meta-cell-label {
        display: block !important;
        width: 100% !important;
        padding-top: 12px !important;
        padding-bottom: 4px !important;
        padding-right: 0 !important;
        font-size: 11px !important;
        letter-spacing: 1.2px !important;
      }
      .meta-cell-value {
        display: block !important;
        width: 100% !important;
        padding-top: 0 !important;
        padding-bottom: 12px !important;
        padding-left: 0 !important;
        font-size: 14.5px !important;
        line-height: 20px !important;
      }
      .cta-btn {
        display: block !important;
        width: 100% !important;
        box-sizing: border-box !important;
        -webkit-box-sizing: border-box !important;
        text-align: center !important;
        padding: 14px 16px !important;
      }
      .footer-padding {
        padding: 20px 18px !important;
      }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#f2ede3;font-family:'Inter',Arial,Helvetica,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2ede3;width:100%;margin:0;padding:32px 0;">
    <tr>
      <td align="center" style="padding:0 12px;">
        <table role="presentation" class="email-container" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background-color:#fbf8f2;border:1px solid #ebe4db;border-collapse:separate;margin:0 auto;text-align:left;">
          <!-- Header Banner -->
          <tr>
            <td class="header-padding" style="background-color:#021329;border-bottom:1px solid #d0a35a;padding:34px 40px;">
              <a href="https://leadersperformance.ae" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png" alt="Leaders Performance" width="146" style="display:block;width:146px;height:auto;max-width:146px;border:0;outline:none;" />
              </a>
            </td>
          </tr>

          <!-- Content Body -->
          <tr>
            <td class="content-padding" style="padding:40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;padding-bottom:12px;">
                    FOUNDER PRESSURE SCAN &middot; ASSESSMENT RECEIVED
                  </td>
                </tr>
                <tr>
                  <td class="headline-text" style="font-family:'Playfair Display',Georgia,'Times New Roman',serif;font-size:28px;font-weight:400;line-height:34px;color:#1b2637;padding-bottom:12px;">
                    Your assessment has been received
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:400;line-height:24px;color:#4a5568;padding-bottom:28px;">
                    Dear ${escapeHtml(data.participantName)}, thank you for completing the Founder Pressure Scan. Your responses have been successfully compiled for executive evaluation.
                  </td>
                </tr>
              </table>

              <!-- Metadata Section -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #ebe4db;border-collapse:collapse;margin-bottom:28px;">
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td class="meta-cell-label" style="padding:14px 20px 14px 0;width:190px;vertical-align:top;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    PARTICIPANT
                  </td>
                  <td class="meta-cell-value" style="padding:14px 0;vertical-align:top;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.participantName)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td class="meta-cell-label" style="padding:14px 20px 14px 0;width:190px;vertical-align:top;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    ORGANISATION
                  </td>
                  <td class="meta-cell-value" style="padding:14px 0;vertical-align:top;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.companyName || 'Confidential')}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td class="meta-cell-label" style="padding:14px 20px 14px 0;width:190px;vertical-align:top;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    SCAN REFERENCE
                  </td>
                  <td class="meta-cell-value" style="padding:14px 0;vertical-align:top;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;word-break:break-word;">
                    ${escapeHtml(data.referenceNumber)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td class="meta-cell-label" style="padding:14px 20px 14px 0;width:190px;vertical-align:top;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    REVIEW STATUS
                  </td>
                  <td class="meta-cell-value" style="padding:14px 0;vertical-align:top;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;line-height:22px;color:#9f6511;">
                    Pending Scheduled Consultation
                  </td>
                </tr>
              </table>

              <!-- Callout Box: Results Reviewed in Private Consultation -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#faf7f2;border:1px solid #d0a35a;border-radius:2px;margin-bottom:28px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#9f6511;margin-bottom:4px;">
                      RESULTS REVIEW IN PRIVATE CONSULTATION
                    </div>
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:13.5px;color:#1b2637;line-height:20px;">
                      To ensure your scan results are accurately interpreted in context, your complete 5-domain results will be reviewed and discussed directly with you in a private consultation with Lionel Eersteling.
                    </div>
                  </td>
                </tr>
              </table>

              <!-- Next Step Invitation -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:28px;">
                <tr>
                  <td style="font-family:'Inter',Arial,sans-serif;font-size:14px;line-height:22px;color:#4a5568;padding-bottom:18px;">
                    Please select a convenient time below to schedule your complimentary <strong>30-minute private consultation</strong> to review your scan results and discuss actionable executive decoupling priorities.
                  </td>
                </tr>
                <tr>
                  <td align="center">
                    <a href="${escapeHtml(scheduleUrl)}" target="_blank" class="cta-btn" style="display:inline-block;background-color:#d0a35a;border:1px solid #d0a35a;color:#010d20;text-decoration:none;font-family:'Inter',Arial,sans-serif;font-size:15px;font-weight:600;line-height:22px;padding:14px 32px;text-align:center;border-radius:2px;">
                      Schedule Your Review Session &rarr;
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td class="footer-padding" style="background-color:#010d20;border-top:1px solid #d0a35a;padding:22px 40px;color:#fbf8f2;font-family:'Inter',Arial,sans-serif;font-size:12px;line-height:18px;text-align:left;">
              Leaders Performance &middot; Executive Advisory &middot; Dubai, UAE
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    let contactId = data.contactId;
    if (!contactId) {
      contactId = await upsertContact({
        email: data.email,
        firstName: data.participantName.split(' ')[0],
        lastName: data.participantName.split(' ').slice(1).join(' ') || undefined,
        companyName: data.companyName,
        tags: ['founder-pressure-scan', 'assessment-received'],
      });
    }

    if (contactId) {
      // V1.1 Email 01 — Official Assessment Completion template (Section 9)
      const firstName = (data.participantName || 'Founder').trim().split(/\s+/)[0];
      const email01 = buildFpsEmail01Completion({
        firstName,
        bookingLink: scheduleUrl,
      });
      await sendEmail(contactId, email01.subject, email01.htmlBody, undefined, undefined);
      console.log(`[SUCCESS] V1.1 Email 01 (Assessment Completion) Sent to: ${data.email} (Ref: ${data.referenceNumber})`);
    }
  } catch (err: any) {
    console.error('[ERROR] Failed to send Participant Results email:', err.message || err);
  }
}

export interface CalendarBookingEmailData {
  participantName: string;
  email: string;
  phone?: string;
  companyName?: string;
  dateTimeStr: string;
  referenceNumber: string;
  zoomMeetingUrl?: string;
  isReschedule?: boolean;
  timezone?: string;
}

export async function sendCalendarBookingEmails(data: CalendarBookingEmailData) {
  const frontendUrl = process.env.FRONTEND_URL || 'https://staging.leadersperformance.ae';
  const backendUrl = process.env.BACKEND_URL || frontendUrl;
  const secureReviewUrl = `${backendUrl}/api/v1/scan/review/${encodeURIComponent(data.referenceNumber)}/pdf`;
  const zoomUrl = data.zoomMeetingUrl || process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance';

  const formattedAppt = formatAppointmentDateTime(data.dateTimeStr, data.timezone);
  const formattedDate = formattedAppt.fullLabel;

  // 1. FOUNDER CONFIRMATION EMAIL (Sent ONLY to Founder)
  try {
    const founderSubject = `[Confirmed] 1-on-1 Strategic Review with Lionel Eersteling (Ref: ${data.referenceNumber})`;
    const founderHtml = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(founderSubject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f2ede3;font-family:'Inter',Arial,Helvetica,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2ede3;width:100%;margin:0;padding:32px 0;">
    <tr>
      <td align="center" style="padding:0 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background-color:#fbf8f2;border:1px solid #ebe4db;border-collapse:separate;margin:0 auto;text-align:left;">
          <!-- Header Banner -->
          <tr>
            <td style="background-color:#021329;border-bottom:1px solid #d0a35a;padding:34px 40px;">
              <a href="https://leadersperformance.ae" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png" alt="Leaders Performance" width="146" style="display:block;width:146px;height:auto;max-width:146px;border:0;outline:none;" />
              </a>
            </td>
          </tr>

          <!-- Content Body -->
          <tr>
            <td style="padding:40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;padding-bottom:12px;">
                    CONFIRMED 1-ON-1 STRATEGIC REVIEW
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Playfair Display',Georgia,'Times New Roman',serif;font-size:28px;font-weight:400;line-height:34px;color:#1b2637;padding-bottom:12px;">
                    Your consultation with Lionel Eersteling is confirmed.
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:400;line-height:24px;color:#4a5568;padding-bottom:28px;">
                    Dear ${escapeHtml(data.participantName)}, your private 30-minute strategic review conversation with <strong>Lionel Eersteling</strong> has been scheduled.
                  </td>
                </tr>
              </table>

              <!-- Metadata Section -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #ebe4db;border-collapse:collapse;margin-bottom:28px;">
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    CONFIRMED DATE &amp; TIME
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;line-height:22px;color:#9f6511;">
                    ${escapeHtml(formattedDate)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    EXECUTIVE ADVISOR
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    Lionel Eersteling
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    SCAN REFERENCE
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.referenceNumber)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    MEETING ROOM (ZOOM)
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:14px;font-weight:500;line-height:20px;color:#1b2637;">
                    <a href="${escapeHtml(zoomUrl)}" target="_blank" style="color:#9f6511;text-decoration:underline;word-break:break-all;">${escapeHtml(zoomUrl)}</a>
                  </td>
                </tr>
              </table>

              <!-- CTA Button -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:28px;">
                <tr>
                  <td align="center">
                    <a href="${escapeHtml(zoomUrl)}" target="_blank" style="display:inline-block;background-color:#d0a35a;border:1px solid #d0a35a;color:#010d20;text-decoration:none;font-family:'Inter',Arial,sans-serif;font-size:15px;font-weight:600;line-height:22px;padding:14px 32px;text-align:center;border-radius:2px;">
                      Launch Zoom Meeting Room &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Session Overview -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#faf7f2;border:1px solid #d0a35a;border-radius:2px;margin-bottom:28px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#9f6511;margin-bottom:4px;">
                      CONSULTATION &amp; RESULTS REVIEW
                    </div>
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:13.5px;color:#1b2637;line-height:20px;">
                      During your 30-minute private consultation, Lionel will walk you through your scan evaluation, analyze operational dependencies, and outline actionable priorities tailored to your organisation.
                    </div>
                  </td>
                </tr>
              </table>

              <!-- Preparation Note -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#faf7f2;border-left:3px solid #9f6511;border-top:1px solid #ebe4db;border-right:1px solid #ebe4db;border-bottom:1px solid #ebe4db;padding:16px 20px;">
                <tr>
                  <td style="font-family:'Inter',Arial,sans-serif;font-size:13px;line-height:20px;color:#4a5568;">
                    <strong style="color:#1b2637;">Preparation Note:</strong> Please ensure your camera and microphone are ready 2 minutes before the session starts. Lionel will review your scan answers beforehand to focus directly on strategic priorities.
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#010d20;border-top:1px solid #d0a35a;padding:22px 40px;color:#fbf8f2;font-family:'Inter',Arial,sans-serif;font-size:12px;line-height:18px;text-align:left;">
              Leaders Performance &middot; Executive Advisory &middot; Dubai, UAE
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const founderContactId = await upsertContact({
      email: data.email,
      firstName: data.participantName.split(' ')[0],
      lastName: data.participantName.split(' ').slice(1).join(' ') || undefined,
      phone: data.phone,
      companyName: data.companyName,
      tags: ['founder-pressure-scan', 'booking-confirmed'],
    });

    if (founderContactId) {
      // V1.1 Email 02 — Official Appointment Confirmation template (Section 9)
      const firstName = (data.participantName || 'Founder').trim().split(/\s+/)[0];
      const manageUrl =
        data.referenceNumber && data.referenceNumber !== 'FPS-2026-N/A'
          ? scanScheduleUrl(frontendUrl, data.referenceNumber)
          : undefined;
      const email02 = buildFpsEmail02BookingConfirmation({
        firstName,
        appointmentDate: formattedAppt.dateLabel,
        appointmentTimeAndTimezone: formattedAppt.timeLabel,
        meetingDetails: zoomUrl,
        manageUrl,
        isReschedule: data.isReschedule,
      });
      await sendEmail(founderContactId, email02.subject, email02.htmlBody, undefined, undefined);
      console.log(
        `[SUCCESS] V1.1 Email 02 (${data.isReschedule ? 'Reschedule' : 'Appointment'} Confirmation) Sent to Founder: ${data.email} (Ref: ${data.referenceNumber})`
      );
    }
  } catch (err: any) {
    console.error('[ERROR] Failed to send Calendar booking email to founder:', err.message);
  }

  // 2. LIONEL'S SIDE CALENDAR ALERT (Sent to lionel@leadersperformance.ae & info@leadersperformance.ae)
  try {
    const staffSubject = data.isReschedule
      ? `[Calendar Rescheduled] 1-on-1 Session Updated: ${data.participantName} — ${data.companyName || 'Enterprise'} (Ref: ${data.referenceNumber})`
      : `[Calendar Booked] 1-on-1 Session Confirmed: ${data.participantName} — ${data.companyName || 'Enterprise'} (Ref: ${data.referenceNumber})`;
    const staffHtml = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(staffSubject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f2ede3;font-family:'Inter',Arial,Helvetica,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2ede3;width:100%;margin:0;padding:32px 0;">
    <tr>
      <td align="center" style="padding:0 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background-color:#fbf8f2;border:1px solid #ebe4db;border-collapse:separate;margin:0 auto;text-align:left;">
          <!-- Header Banner -->
          <tr>
            <td style="background-color:#021329;border-bottom:1px solid #d0a35a;padding:34px 40px;">
              <a href="https://leadersperformance.ae" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png" alt="Leaders Performance" width="146" style="display:block;width:146px;height:auto;max-width:146px;border:0;outline:none;" />
              </a>
            </td>
          </tr>

          <!-- Content Body -->
          <tr>
            <td style="padding:40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;padding-bottom:12px;">
                    1-ON-1 CALENDAR RESERVATION CONFIRMED
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Playfair Display',Georgia,'Times New Roman',serif;font-size:28px;font-weight:400;line-height:34px;color:#1b2637;padding-bottom:12px;">
                    New consultation booked on your calendar
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:400;line-height:24px;color:#4a5568;padding-bottom:28px;">
                    A founder has scheduled their 30-minute private executive review session.
                  </td>
                </tr>
              </table>

              <!-- Metadata Section -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #ebe4db;border-collapse:collapse;margin-bottom:28px;">
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    FOUNDER / PARTICIPANT
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.participantName)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    ORGANISATION
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.companyName || 'Confidential')}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    DIRECT EMAIL &amp; PHONE
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.email)} &middot; ${escapeHtml(data.phone || '—')}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    BOOKED SESSION TIME
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;line-height:22px;color:#9f6511;">
                    ${escapeHtml(formattedDate)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    SCAN REFERENCE
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.referenceNumber)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    ZOOM MEETING LINK
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:14px;font-weight:500;line-height:20px;color:#1b2637;">
                    <a href="${escapeHtml(zoomUrl)}" target="_blank" style="color:#9f6511;text-decoration:underline;word-break:break-all;">${escapeHtml(zoomUrl)}</a>
                  </td>
                </tr>
              </table>

              <!-- Callout Box: Executive Dossier Attached -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#faf7f2;border:1px solid #d0a35a;border-radius:2px;margin-bottom:28px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#9f6511;margin-bottom:4px;">
                      EXECUTIVE DOSSIER ATTACHED
                    </div>
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:13.5px;color:#1b2637;line-height:20px;">
                      The complete Founder Pressure Scan Executive Review PDF (dossier with full 10-question breakdown, domain scores, and founder profile) is attached directly to this email.
                    </div>
                  </td>
                </tr>
              </table>

              <!-- CTA Button -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="center">
                    <a href="${escapeHtml(zoomUrl)}" target="_blank" style="display:inline-block;background-color:#d0a35a;border:1px solid #d0a35a;color:#010d20;text-decoration:none;font-family:'Inter',Arial,sans-serif;font-size:15px;font-weight:600;line-height:22px;padding:14px 32px;text-align:center;border-radius:2px;">
                      Launch Zoom Meeting Room &rarr;
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#010d20;border-top:1px solid #d0a35a;padding:22px 40px;color:#fbf8f2;font-family:'Inter',Arial,sans-serif;font-size:12px;line-height:18px;text-align:left;">
              Leaders Performance &middot; Internal Calendar Notification &middot; Executive Advisory
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const staffEmails = ['lionel@leadersperformance.ae', 'info@leadersperformance.ae'];
    const staffPdfAttachmentUrl = await resolveScanPdfAttachmentUrl(data.referenceNumber);
    const staffAttachments = staffPdfAttachmentUrl ? [staffPdfAttachmentUrl] : undefined;

    for (const email of staffEmails) {
      const staffContactId = await upsertContact({
        email,
        firstName: email.startsWith('lionel') ? 'Lionel' : 'Leaders',
        lastName: email.startsWith('lionel') ? 'Eersteling' : 'Performance',
        tags: ['lp-staff', 'calendar-alert'],
      });
      if (staffContactId) {
        await sendEmail(staffContactId, staffSubject, staffHtml, undefined, staffAttachments);
        console.log(`[SUCCESS] Calendar Alert Sent to Staff with PDF attachment: ${email} (Founder: ${data.participantName}, Ref: ${data.referenceNumber})`);
      }
    }
  } catch (err: any) {
    console.error('[ERROR] Failed to send Calendar alert to Lionel staff:', err.message);
  }
}

export interface BookingCancelledEmailData {
  participantName: string;
  email: string;
  phone?: string;
  companyName?: string;
  previousDateTime?: Date | string | null;
  referenceNumber?: string;
  reason?: string;
  timezone?: string;
}

/**
 * Appointment Cancellation Confirmation Email (sent to visitor + brief staff alert)
 */
export async function sendBookingCancelledEmail(data: BookingCancelledEmailData) {
  const frontendUrl = process.env.FRONTEND_URL || 'https://staging.leadersperformance.ae';
  const ref = data.referenceNumber || '';
  const rebookUrl = ref ? scanScheduleUrl(frontendUrl, ref) : `${frontendUrl}/diagnostics`;

  const formattedPrev = data.previousDateTime
    ? formatAppointmentDateTime(data.previousDateTime, data.timezone).fullLabel
    : '';

  const firstName = (data.participantName || 'Founder').trim().split(/\s+/)[0];

  // 1. Visitor cancellation confirmation
  try {
    const founderContactId = await upsertContact({
      email: data.email,
      firstName,
      lastName: (data.participantName || '').trim().split(/\s+/).slice(1).join(' ') || undefined,
      phone: data.phone,
      companyName: data.companyName,
      tags: ['founder-pressure-scan', 'booking-cancelled'],
    });
    if (founderContactId) {
      const subject = 'Your Strategic Review Appointment Has Been Cancelled';
      const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#f2ede3;font-family:'Inter',Arial,Helvetica,sans-serif;color:#1b2637;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2ede3;padding:32px 0;">
    <tr>
      <td align="center" style="padding:0 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background-color:#fbf8f2;border:1px solid #ebe4db;margin:0 auto;text-align:left;">
          <tr>
            <td style="background-color:#021329;border-bottom:1px solid #d0a35a;padding:30px 40px;">
              <a href="https://leadersperformance.ae" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png" alt="Leaders Performance" width="146" style="display:block;width:146px;height:auto;border:0;" />
              </a>
            </td>
          </tr>
          <tr>
            <td style="padding:36px 40px;font-size:15px;line-height:24px;color:#1b2637;">
              <p>Hi ${escapeHtml(firstName)},</p>
              <p>Your Founder Pressure Scan Strategic Review appointment with <strong>Lionel Eersteling</strong> has been cancelled.</p>
              ${formattedPrev ? `<p><strong>Cancelled Slot:</strong> ${escapeHtml(formattedPrev)}</p>` : ''}
              ${ref ? `<p><strong>Scan Reference:</strong> ${escapeHtml(ref)}</p>` : ''}
              <p>If you would like to schedule a new time in the future, you can choose a new slot here: <a href="${escapeHtml(rebookUrl)}" target="_blank" style="color:#9f6511;text-decoration:underline;">Book a new Strategic Review</a>.</p>
              <p style="margin-top:28px;">Best regards,<br/><strong>Lionel Eersteling</strong><br/><span style="color:#64748b;font-size:13px;">Strategic Growth Partner<br/>Leaders Performance</span></p>
            </td>
          </tr>
          <tr>
            <td style="background-color:#010d20;border-top:1px solid #d0a35a;padding:20px 40px;color:#fbf8f2;font-size:12px;">
              Leaders Performance &middot; Executive Advisory &middot; Dubai, UAE
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
      await sendEmail(founderContactId, subject, html, undefined, undefined);
      console.log(`[SUCCESS] Booking Cancellation Email Sent to Founder: ${data.email} (Ref: ${ref || 'N/A'})`);
    }
  } catch (err: any) {
    console.error('[ERROR] Failed to send Booking Cancellation email to founder:', err?.message || err);
  }

  // 2. Staff notification
  try {
    const staffEmails = ['lionel@leadersperformance.ae', 'info@leadersperformance.ae'];
    const staffSubject = `[Calendar Cancelled] 1-on-1 Session Cancelled: ${data.participantName || data.email}${ref ? ` (Ref: ${ref})` : ''}`;
    const staffHtml = `<div style="font-family:Inter,Arial,sans-serif;color:#1b2637;line-height:1.6;">
      <p><strong>${escapeHtml(data.participantName || data.email)}</strong> (${escapeHtml(data.email)}) cancelled their Founder Pressure Scan Strategic Review appointment.</p>
      ${formattedPrev ? `<p><strong>Previous Slot:</strong> ${escapeHtml(formattedPrev)}</p>` : ''}
      ${ref ? `<p><strong>Reference:</strong> ${escapeHtml(ref)}</p>` : ''}
      ${data.reason ? `<p><strong>Reason:</strong> ${escapeHtml(data.reason)}</p>` : ''}
    </div>`;
    for (const staffEmail of staffEmails) {
      const staffContactId = await upsertContact({
        email: staffEmail,
        firstName: staffEmail.startsWith('lionel') ? 'Lionel' : 'Leaders',
        lastName: staffEmail.startsWith('lionel') ? 'Eersteling' : 'Performance',
        tags: ['lp-staff', 'calendar-alert'],
      });
      if (staffContactId) {
        await sendEmail(staffContactId, staffSubject, staffHtml, undefined, undefined);
      }
    }
  } catch (err: any) {
    console.error('[ERROR] Failed to send Booking Cancellation alert to staff:', err?.message || err);
  }
}

export interface BookingReminderEmailData {
  participantName: string;
  email: string;
  phone?: string;
  companyName?: string;
  dateTimeStr: string;
  referenceNumber: string;
  zoomMeetingUrl?: string;
  timezone?: string;
}

/**
 * 24-Hour (1 Day Prior) Appointment Reminder Email with Participant Results PDF
 */
export async function sendBookingReminder24hEmail(data: BookingReminderEmailData) {
  try {
    const frontendUrl = process.env.FRONTEND_URL || 'https://staging.leadersperformance.ae';
    const manageUrl =
      data.referenceNumber && data.referenceNumber !== 'FPS-2026-N/A'
        ? scanScheduleUrl(frontendUrl, data.referenceNumber)
        : undefined;
    const zoomUrl = data.zoomMeetingUrl || process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance';
    const formattedDate = formatAppointmentDateTime(data.dateTimeStr, data.timezone).fullLabel;

    const subject = `[Reminder] Your 1-on-1 Strategic Review with Lionel Eersteling Tomorrow (Ref: ${data.referenceNumber})`;
    const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f2ede3;font-family:'Inter',Arial,Helvetica,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2ede3;width:100%;margin:0;padding:32px 0;">
    <tr>
      <td align="center" style="padding:0 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background-color:#fbf8f2;border:1px solid #ebe4db;border-collapse:separate;margin:0 auto;text-align:left;">
          <!-- Header Banner -->
          <tr>
            <td style="background-color:#021329;border-bottom:1px solid #d0a35a;padding:34px 40px;">
              <a href="https://leadersperformance.ae" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png" alt="Leaders Performance" width="146" style="display:block;width:146px;height:auto;max-width:146px;border:0;outline:none;" />
              </a>
            </td>
          </tr>

          <!-- Content Body -->
          <tr>
            <td style="padding:40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;padding-bottom:12px;">
                    APPOINTMENT REMINDER &middot; 24 HOURS PRIOR
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Playfair Display',Georgia,'Times New Roman',serif;font-size:28px;font-weight:400;line-height:34px;color:#1b2637;padding-bottom:12px;">
                    Your consultation with Lionel Eersteling is tomorrow
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:400;line-height:24px;color:#4a5568;padding-bottom:28px;">
                    Dear ${escapeHtml(data.participantName)}, this is a brief reminder that your private 30-minute strategic review conversation with <strong>Lionel Eersteling</strong> is scheduled for tomorrow.
                  </td>
                </tr>
              </table>

              <!-- Metadata Section -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #ebe4db;border-collapse:collapse;margin-bottom:28px;">
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    CONFIRMED DATE &amp; TIME
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;line-height:22px;color:#9f6511;">
                    ${escapeHtml(formattedDate)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    EXECUTIVE ADVISOR
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    Lionel Eersteling
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    SCAN REFERENCE
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.referenceNumber)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    MEETING ROOM (ZOOM)
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:14px;font-weight:500;line-height:20px;color:#1b2637;">
                    <a href="${escapeHtml(zoomUrl)}" target="_blank" style="color:#9f6511;text-decoration:underline;word-break:break-all;">${escapeHtml(zoomUrl)}</a>
                  </td>
                </tr>
              </table>

              <!-- CTA Button -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:28px;">
                <tr>
                  <td align="center">
                    <a href="${escapeHtml(zoomUrl)}" target="_blank" style="display:inline-block;background-color:#d0a35a;border:1px solid #d0a35a;color:#010d20;text-decoration:none;font-family:'Inter',Arial,sans-serif;font-size:15px;font-weight:600;line-height:22px;padding:14px 32px;text-align:center;border-radius:2px;">
                      Launch Zoom Meeting Room &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Callout Box: Consultation Focus -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#faf7f2;border:1px solid #d0a35a;border-radius:2px;margin-bottom:28px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#9f6511;margin-bottom:4px;">
                      STRATEGIC REVIEW CONSULTATION
                    </div>
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:13.5px;color:#1b2637;line-height:20px;">
                      Lionel will review and discuss your scan results live with you during tomorrow's consultation to identify actionable executive decoupling priorities.
                    </div>
                  </td>
                </tr>
              </table>

              <!-- Preparation Note -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#faf7f2;border-left:3px solid #9f6511;border-top:1px solid #ebe4db;border-right:1px solid #ebe4db;border-bottom:1px solid #ebe4db;padding:16px 20px;">
                <tr>
                  <td style="font-family:'Inter',Arial,sans-serif;font-size:13px;line-height:20px;color:#4a5568;">
                    <strong style="color:#1b2637;">Preparation Note:</strong> Please ensure your camera and audio are set up 2 minutes prior. Lionel will review your scan answers beforehand to focus directly on strategic priorities.${
                      manageUrl
                        ? `<br/><br/><a href="${escapeHtml(manageUrl)}" target="_blank" style="color:#9f6511;text-decoration:underline;">View booking details</a>`
                        : ''
                    }
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#010d20;border-top:1px solid #d0a35a;padding:22px 40px;color:#fbf8f2;font-family:'Inter',Arial,sans-serif;font-size:12px;line-height:18px;text-align:left;">
              Leaders Performance &middot; Executive Advisory &middot; Dubai, UAE
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const contactId = await upsertContact({
      email: data.email,
      firstName: data.participantName.split(' ')[0],
      lastName: data.participantName.split(' ').slice(1).join(' ') || undefined,
      phone: data.phone,
      companyName: data.companyName,
      tags: ['founder-pressure-scan', 'reminder-24h'],
    });

    if (contactId) {
      // Results are reviewed in consultation; no PDF attached to reminder emails
      await sendEmail(contactId, subject, html, undefined, undefined);
      console.log(`[SUCCESS] 24-Hour Reminder Email Sent (No PDF attached) to: ${data.email} (Ref: ${data.referenceNumber})`);
      return true;
    }
    return false;
  } catch (err: any) {
    console.error('[ERROR] Failed to send 24-hour reminder email:', err.message || err);
    throw err;
  }
}

/**
 * 2-Hour Appointment Reminder Email
 */
export async function sendBookingReminder2hEmail(data: BookingReminderEmailData) {
  try {
    const zoomUrl = data.zoomMeetingUrl || process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance';
    const formattedDate = formatAppointmentDateTime(data.dateTimeStr, data.timezone).fullLabel;

    const subject = `[Starting in 2 Hours] Your 1-on-1 Strategic Review with Lionel Eersteling (Ref: ${data.referenceNumber})`;
    const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f2ede3;font-family:'Inter',Arial,Helvetica,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2ede3;width:100%;margin:0;padding:32px 0;">
    <tr>
      <td align="center" style="padding:0 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background-color:#fbf8f2;border:1px solid #ebe4db;border-collapse:separate;margin:0 auto;text-align:left;">
          <!-- Header Banner -->
          <tr>
            <td style="background-color:#021329;border-bottom:1px solid #d0a35a;padding:34px 40px;">
              <a href="https://leadersperformance.ae" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png" alt="Leaders Performance" width="146" style="display:block;width:146px;height:auto;max-width:146px;border:0;outline:none;" />
              </a>
            </td>
          </tr>

          <!-- Content Body -->
          <tr>
            <td style="padding:40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;padding-bottom:12px;">
                    URGENT REMINDER &middot; STARTING IN 2 HOURS
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Playfair Display',Georgia,'Times New Roman',serif;font-size:28px;font-weight:400;line-height:34px;color:#1b2637;padding-bottom:12px;">
                    Your consultation begins in 2 hours
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:400;line-height:24px;color:#4a5568;padding-bottom:28px;">
                    Dear ${escapeHtml(data.participantName)}, your private 30-minute strategic review conversation with <strong>Lionel Eersteling</strong> begins shortly.
                  </td>
                </tr>
              </table>

              <!-- Prominent Join Button -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:28px;">
                <tr>
                  <td align="center">
                    <a href="${escapeHtml(zoomUrl)}" target="_blank" style="display:inline-block;background-color:#d0a35a;border:1px solid #d0a35a;color:#010d20;text-decoration:none;font-family:'Inter',Arial,sans-serif;font-size:16px;font-weight:600;line-height:24px;padding:16px 36px;text-align:center;border-radius:2px;box-shadow:0 2px 8px rgba(208,163,90,0.3);">
                      Join Zoom Meeting Room Now &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Metadata Section -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #ebe4db;border-collapse:collapse;margin-bottom:28px;">
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    SESSION START TIME
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;line-height:22px;color:#9f6511;">
                    ${escapeHtml(formattedDate)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    EXECUTIVE ADVISOR
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    Lionel Eersteling
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    DIRECT ZOOM LINK
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:14px;font-weight:500;line-height:20px;color:#1b2637;">
                    <a href="${escapeHtml(zoomUrl)}" target="_blank" style="color:#9f6511;text-decoration:underline;word-break:break-all;">${escapeHtml(zoomUrl)}</a>
                  </td>
                </tr>
              </table>

              <!-- Callout Box: Consultation Focus -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#faf7f2;border:1px solid #d0a35a;border-radius:2px;margin-bottom:28px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#9f6511;margin-bottom:4px;">
                      CONSULTATION &amp; RESULTS REVIEW
                    </div>
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:13.5px;color:#1b2637;line-height:20px;">
                      Lionel will walk you through your scan results live during this session.
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#010d20;border-top:1px solid #d0a35a;padding:22px 40px;color:#fbf8f2;font-family:'Inter',Arial,sans-serif;font-size:12px;line-height:18px;text-align:left;">
              Leaders Performance &middot; Executive Advisory &middot; Dubai, UAE
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const contactId = await upsertContact({
      email: data.email,
      firstName: data.participantName.split(' ')[0],
      lastName: data.participantName.split(' ').slice(1).join(' ') || undefined,
      phone: data.phone,
      companyName: data.companyName,
      tags: ['founder-pressure-scan', 'reminder-2h'],
    });

    if (contactId) {
      // Results are reviewed in consultation; no PDF attached to reminder emails
      await sendEmail(contactId, subject, html, undefined, undefined);
      console.log(`[SUCCESS] 2-Hour Reminder Email Sent (No PDF attached) to: ${data.email} (Ref: ${data.referenceNumber})`);
      return true;
    }
    return false;
  } catch (err: any) {
    console.error('[ERROR] Failed to send 2-hour reminder email:', err.message || err);
    return false;
  }
}

/**
 * 1-Hour Appointment Reminder Email
 */
export async function sendBookingReminder1hEmail(data: BookingReminderEmailData): Promise<boolean> {
  try {
    const frontendUrl = process.env.FRONTEND_URL || 'https://staging.leadersperformance.ae';
    const manageUrl =
      data.referenceNumber && data.referenceNumber !== 'FPS-2026-N/A'
        ? scanScheduleUrl(frontendUrl, data.referenceNumber)
        : undefined;
    const zoomUrl = data.zoomMeetingUrl || process.env.REVIEW_MEETING_URL || process.env.MASTERCLASS_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance';
    const formattedDate = formatAppointmentDateTime(data.dateTimeStr, data.timezone).fullLabel;

    const subject = `[Starting in 1 Hour] Your 1-on-1 Strategic Review with Lionel Eersteling (Ref: ${data.referenceNumber})`;
    const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f2ede3;font-family:'Inter',Arial,Helvetica,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2ede3;width:100%;margin:0;padding:32px 0;">
    <tr>
      <td align="center" style="padding:0 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background-color:#fbf8f2;border:1px solid #ebe4db;border-collapse:separate;margin:0 auto;text-align:left;">
          <!-- Header Banner -->
          <tr>
            <td style="background-color:#021329;border-bottom:1px solid #d0a35a;padding:34px 40px;">
              <a href="https://leadersperformance.ae" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png" alt="Leaders Performance" width="146" style="display:block;width:146px;height:auto;max-width:146px;border:0;outline:none;" />
              </a>
            </td>
          </tr>

          <!-- Content Body -->
          <tr>
            <td style="padding:40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;padding-bottom:12px;">
                    URGENT REMINDER &middot; STARTING IN 1 HOUR
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Playfair Display',Georgia,'Times New Roman',serif;font-size:28px;font-weight:400;line-height:34px;color:#1b2637;padding-bottom:12px;">
                    Your consultation begins in 1 hour
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:400;line-height:24px;color:#4a5568;padding-bottom:28px;">
                    Dear ${escapeHtml(data.participantName)}, your private 30-minute strategic review conversation with <strong>Lionel Eersteling</strong> begins in 1 hour.
                  </td>
                </tr>
              </table>

              <!-- Prominent Join Button -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:28px;">
                <tr>
                  <td align="center">
                    <a href="${escapeHtml(zoomUrl)}" target="_blank" style="display:inline-block;background-color:#d0a35a;border:1px solid #d0a35a;color:#010d20;text-decoration:none;font-family:'Inter',Arial,sans-serif;font-size:16px;font-weight:600;line-height:24px;padding:16px 36px;text-align:center;border-radius:2px;box-shadow:0 2px 8px rgba(208,163,90,0.3);">
                      Join Zoom Meeting Room Now &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Metadata Section -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #ebe4db;border-collapse:collapse;margin-bottom:28px;">
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    SESSION START TIME
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;line-height:22px;color:#9f6511;">
                    ${escapeHtml(formattedDate)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    EXECUTIVE ADVISOR
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    Lionel Eersteling
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    DIRECT ZOOM LINK
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:14px;font-weight:500;line-height:20px;color:#1b2637;">
                    <a href="${escapeHtml(zoomUrl)}" target="_blank" style="color:#9f6511;text-decoration:underline;word-break:break-all;">${escapeHtml(zoomUrl)}</a>
                  </td>
                </tr>
              </table>

              <!-- Callout Box: Live Review -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#faf7f2;border:1px solid #d0a35a;border-radius:2px;margin-bottom:28px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:#9f6511;margin-bottom:4px;">
                      LIVE RESULTS REVIEW
                    </div>
                    <div style="font-family:'Inter',Arial,sans-serif;font-size:13.5px;color:#1b2637;line-height:20px;">
                      Lionel will review and discuss your scan results live with you during this consultation.${
                        manageUrl
                          ? `<br/><br/><a href="${escapeHtml(manageUrl)}" target="_blank" style="color:#9f6511;text-decoration:underline;font-size:13px;">View booking details</a>`
                          : ''
                      }
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#010d20;border-top:1px solid #d0a35a;padding:22px 40px;color:#fbf8f2;font-family:'Inter',Arial,sans-serif;font-size:12px;line-height:18px;text-align:left;">
              Leaders Performance &middot; Executive Advisory &middot; Dubai, UAE
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    let contactId = undefined;
    try {
      contactId = await upsertContact({
        email: data.email,
        firstName: data.participantName.split(' ')[0],
        lastName: data.participantName.split(' ').slice(1).join(' ') || undefined,
        phone: data.phone,
        companyName: data.companyName,
        tags: ['founder-pressure-scan', 'reminder-1h'],
      });
    } catch (_) {}

    if (contactId) {
      // Results are reviewed in consultation; no PDF attached to reminder emails
      await sendEmail(contactId, subject, html, undefined, undefined);
      console.log(`[SUCCESS] 1-Hour Reminder Email Sent (No PDF attached) to: ${data.email} (Ref: ${data.referenceNumber})`);
      return true;
    }
    return false;
  } catch (err: any) {
    console.error('[ERROR] Failed to send 1-hour reminder email:', err.message || err);
    throw err;
  }
}

export interface FollowupEmailData {
  participantName: string;
  email: string;
  companyName?: string;
  referenceNumber: string;
  primarySignalArea?: string;
  contactId?: string;
}

/**
 * First Follow-up Email: 2 days (48 hours) after scan submission if no call booked
 */
export function buildScanFollowup1Email(data: FollowupEmailData): { subject: string; html: string } {
  const frontendUrl = process.env.FRONTEND_URL || 'https://staging.leadersperformance.ae';
  const scheduleUrl = scanScheduleUrl(frontendUrl, data.referenceNumber);
  const subject = `[Founder Pressure Scan] Schedule your consultation to review your results (Ref: ${data.referenceNumber})`;

  const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f2ede3;font-family:'Inter',Arial,Helvetica,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2ede3;width:100%;margin:0;padding:32px 0;">
    <tr>
      <td align="center" style="padding:0 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background-color:#fbf8f2;border:1px solid #ebe4db;border-collapse:separate;margin:0 auto;text-align:left;">
          <!-- Header Banner -->
          <tr>
            <td style="background-color:#021329;border-bottom:1px solid #d0a35a;padding:34px 40px;">
              <a href="https://leadersperformance.ae" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png" alt="Leaders Performance" width="146" style="display:block;width:146px;height:auto;max-width:146px;border:0;outline:none;" />
              </a>
            </td>
          </tr>

          <!-- Content Body -->
          <tr>
            <td style="padding:40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;padding-bottom:12px;">
                    FOUNDER PRESSURE SCAN &middot; 48-HOUR STRATEGIC FOLLOW-UP
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Playfair Display',Georgia,'Times New Roman',serif;font-size:28px;font-weight:400;line-height:34px;color:#1b2637;padding-bottom:12px;">
                    Translating your scan answers into operational velocity
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:400;line-height:24px;color:#4a5568;padding-bottom:24px;">
                    Dear ${escapeHtml(data.participantName)}, two days ago you completed the Founder Pressure Scan. Your scan answers have been compiled for executive evaluation.
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:400;line-height:24px;color:#4a5568;padding-bottom:28px;">
                    To review your findings and explore practical steps to systematically remove executive bottlenecks with Lionel Eersteling, we invite you to schedule your private 30-minute consultation.
                  </td>
                </tr>
              </table>

              <!-- Metadata Section -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #ebe4db;border-collapse:collapse;margin-bottom:28px;">
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    PARTICIPANT
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.participantName)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    ORGANISATION
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.companyName || 'Confidential')}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    SCAN REFERENCE
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.referenceNumber)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    STATUS
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;line-height:22px;color:#9f6511;">
                    Pending Consultation Review
                  </td>
                </tr>
              </table>

              <!-- CTA Button -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:28px;">
                <tr>
                  <td align="center">
                    <a href="${escapeHtml(scheduleUrl)}" target="_blank" style="display:inline-block;background-color:#d0a35a;border:1px solid #d0a35a;color:#010d20;text-decoration:none;font-family:'Inter',Arial,sans-serif;font-size:15px;font-weight:600;line-height:22px;padding:14px 32px;text-align:center;border-radius:2px;">
                      Schedule Your Private Review Session &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Advisory Note -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#faf7f2;border-left:3px solid #9f6511;border-top:1px solid #ebe4db;border-right:1px solid #ebe4db;border-bottom:1px solid #ebe4db;padding:16px 20px;">
                <tr>
                  <td style="font-family:'Inter',Arial,sans-serif;font-size:13px;line-height:20px;color:#4a5568;">
                    <strong style="color:#1b2637;">Note:</strong> The consultation is conducted privately via Zoom and is limited to qualified executive founders. Lionel reviews your full scan results beforehand.
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#010d20;border-top:1px solid #d0a35a;padding:22px 40px;color:#fbf8f2;font-family:'Inter',Arial,sans-serif;font-size:12px;line-height:18px;text-align:left;">
              Leaders Performance &middot; Executive Advisory &middot; Dubai, UAE
              <br />Prefer not to receive these follow-ups? Reply STOP to this email or write to <a href="mailto:info@leadersperformance.ae" style="color:#d0a35a;text-decoration:underline;">info@leadersperformance.ae</a> and we will stop them.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, html };
}

export async function sendScanFollowup1Email(data: FollowupEmailData): Promise<boolean> {
  try {
    const { subject, html } = buildScanFollowup1Email(data);
    let contactId = data.contactId;
    if (!contactId) {
      contactId = await upsertContact({
        email: data.email,
        firstName: data.participantName.split(' ')[0],
        lastName: data.participantName.split(' ').slice(1).join(' ') || undefined,
        companyName: data.companyName,
        tags: ['founder-pressure-scan', 'followup-day-2'],
      });
    }

    if (contactId) {
      // Results are reviewed in consultation; no PDF attached to follow-up emails
      await sendEmail(contactId, subject, html, undefined, undefined);
      console.log(`[SUCCESS] Follow-up 1 (Day 2) Email Sent (No PDF attached) to: ${data.email} (Ref: ${data.referenceNumber})`);
      return true;
    }
    return false;
  } catch (err: any) {
    console.error('[ERROR] Failed to send Follow-up 1 email:', err.message || err);
    throw err;
  }
}

/**
 * Final Follow-up Email: 5 days (120 hours) after scan submission if no call booked
 */
export function buildScanFollowup2Email(data: FollowupEmailData): { subject: string; html: string } {
  const frontendUrl = process.env.FRONTEND_URL || 'https://staging.leadersperformance.ae';
  const scheduleUrl = scanScheduleUrl(frontendUrl, data.referenceNumber);
  const subject = `[Founder Pressure Scan] Final note regarding your strategic review (Ref: ${data.referenceNumber})`;

  const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f2ede3;font-family:'Inter',Arial,Helvetica,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2ede3;width:100%;margin:0;padding:32px 0;">
    <tr>
      <td align="center" style="padding:0 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background-color:#fbf8f2;border:1px solid #ebe4db;border-collapse:separate;margin:0 auto;text-align:left;">
          <!-- Header Banner -->
          <tr>
            <td style="background-color:#021329;border-bottom:1px solid #d0a35a;padding:34px 40px;">
              <a href="https://leadersperformance.ae" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png" alt="Leaders Performance" width="146" style="display:block;width:146px;height:auto;max-width:146px;border:0;outline:none;" />
              </a>
            </td>
          </tr>

          <!-- Content Body -->
          <tr>
            <td style="padding:40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;padding-bottom:12px;">
                    FOUNDER PRESSURE SCAN &middot; FINAL FOLLOW-UP
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Playfair Display',Georgia,'Times New Roman',serif;font-size:28px;font-weight:400;line-height:34px;color:#1b2637;padding-bottom:12px;">
                    Final note regarding your executive review consultation
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:400;line-height:24px;color:#4a5568;padding-bottom:24px;">
                    Dear ${escapeHtml(data.participantName)}, this is a final follow-up regarding your Founder Pressure Scan (Ref: ${escapeHtml(data.referenceNumber)}).
                  </td>
                </tr>
                <tr>
                  <td style="font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:400;line-height:24px;color:#4a5568;padding-bottom:28px;">
                    Your assessment answers remain on file. If you would like to review your scan results and discuss practical decoupling priorities with Lionel Eersteling, please reserve your preferred consultation slot before your initial review window closes.
                  </td>
                </tr>
              </table>

              <!-- Metadata Section -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #ebe4db;border-collapse:collapse;margin-bottom:28px;">
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    PARTICIPANT
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.participantName)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    ORGANISATION
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.companyName || 'Confidential')}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    SCAN REFERENCE
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:500;line-height:22px;color:#1b2637;">
                    ${escapeHtml(data.referenceNumber)}
                  </td>
                </tr>
                <tr style="border-bottom:1px solid #ebe4db;">
                  <td style="padding:15px 0;width:170px;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;line-height:17px;letter-spacing:1.44px;text-transform:uppercase;color:#9f6511;">
                    STATUS
                  </td>
                  <td style="padding:15px 0;vertical-align:middle;font-family:'Inter',Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;line-height:22px;color:#9f6511;">
                    Review Window Closing
                  </td>
                </tr>
              </table>

              <!-- CTA Button -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:28px;">
                <tr>
                  <td align="center">
                    <a href="${escapeHtml(scheduleUrl)}" target="_blank" style="display:inline-block;background-color:#d0a35a;border:1px solid #d0a35a;color:#010d20;text-decoration:none;font-family:'Inter',Arial,sans-serif;font-size:15px;font-weight:600;line-height:22px;padding:14px 32px;text-align:center;border-radius:2px;">
                      Schedule Your Private Review Session &rarr;
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#010d20;border-top:1px solid #d0a35a;padding:22px 40px;color:#fbf8f2;font-family:'Inter',Arial,sans-serif;font-size:12px;line-height:18px;text-align:left;">
              Leaders Performance &middot; Executive Advisory &middot; Dubai, UAE
              <br />Prefer not to receive these follow-ups? Reply STOP to this email or write to <a href="mailto:info@leadersperformance.ae" style="color:#d0a35a;text-decoration:underline;">info@leadersperformance.ae</a> and we will stop them.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, html };
}

export async function sendScanFollowup2Email(data: FollowupEmailData): Promise<boolean> {
  try {
    const { subject, html } = buildScanFollowup2Email(data);
    let contactId = data.contactId;
    if (!contactId) {
      contactId = await upsertContact({
        email: data.email,
        firstName: data.participantName.split(' ')[0],
        lastName: data.participantName.split(' ').slice(1).join(' ') || undefined,
        companyName: data.companyName,
        tags: ['founder-pressure-scan', 'followup-day-5'],
      });
    }

    if (contactId) {
      // Results are reviewed in consultation; no PDF attached to follow-up emails
      await sendEmail(contactId, subject, html, undefined, undefined);
      console.log(`[SUCCESS] Follow-up 2 (Day 5) Email Sent (No PDF attached) to: ${data.email} (Ref: ${data.referenceNumber})`);
      return true;
    }
    return false;
  } catch (err: any) {
    console.error('[ERROR] Failed to send Follow-up 2 email:', err.message || err);
    throw err;
  }
}


