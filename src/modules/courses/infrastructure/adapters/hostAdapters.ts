import { createHash, randomInt } from 'crypto';
import path from 'path';
import { Readable } from 'stream';
import Stripe from 'stripe';
import {
  IEmailDeliveryAdapter,
  IGhlAdapter,
  IMyLearningDataAdapter,
  IPaymentAdapter,
  IResetAfterCourseAdapter,
  IStaffAuthAdapter,
  IStorageAdapter,
  IVideoProviderAdapter,
  MediaStreamResult,
  MyLearningSnapshot,
  ResetAvailableSlot,
} from '../../application/adapters/interfaces';
import { CoursesModuleConfig } from '../../config/courses.config';
import { StaffActor } from '../../domain/entities/types';
import { NotFoundError, SlotTakenError, ValidationError } from '../../domain/errors/CourseDomainError';
import { GeneratedResetPlan } from '../../domain/rules/resetPlanReviewRules';
import { prisma } from '../../../../utils/prisma';
import { isLiveProduction } from '../../../../config/appEnv';
import { escapeHtml, formatOperationalSubmissionDate } from '../../../../services/email';
import { addContactTags, bookAppointment, sendEmail, upsertContact } from '../../../../services/ghl';
import {
  getMasterclassNext7DaysSlots,
  invalidateMasterclassAvailabilityCache,
} from '../../../../services/masterclassService';
import {
  createEnvStripeClient,
  isLiveStripeEnvironment,
  isPurchaseModeAccepted,
  retrieveCheckoutSessionCached,
} from '../../../../services/stripeWebhookEnv';
import {
  buildStripeTermsConsentParams,
  extractTermsAcceptanceFromSession,
  getCurrentTermsVersion,
} from '../../../../services/termsAcceptanceService';
import { getSupabaseClient } from '../../../../services/supabaseStorageService';
import {
  crmUserFromSessionPayload,
  crmUserFromSupabase,
  isStaffSupabaseUser,
  refreshLiveUserState,
  verifySupabaseToken,
} from '../../../../middleware/crmRoleAuth';
import { matchesSecret, verifyCrmSessionToken } from '../../../../utils/sessionToken';

const LP_BRAND_LOGO_URL =
  'https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png';
const INTERNAL_RECEIPT_EMAIL = 'info@leadersperformance.ae';

export function formatCoursePaymentAmount(amountMinor?: number | null, currency?: string | null): string | null {
  if (typeof amountMinor !== 'number' || !Number.isFinite(amountMinor)) return null;
  const code = (currency || 'usd').trim().toUpperCase();
  const value = (amountMinor / 100).toFixed(2);
  if (code === 'USD') return `US $${value}`;
  if (code === 'EUR') return `EUR €${value}`;
  if (code === 'GBP') return `GBP £${value}`;
  return `${code} ${value}`;
}

export function isOfficialStripeReceiptUrl(rawUrl?: string | null): rawUrl is string {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'stripe.com' || host.endsWith('.stripe.com');
  } catch {
    return false;
  }
}

export function resolveCourseProductDisplayName(courseTitle: string, courseSlug?: string): string {
  if (courseSlug === 'reset-by-discipline') {
    return 'Reset by Discipline Masterclass';
  }
  const clean = (courseTitle || '').trim();
  if (/^reset by discipline$/i.test(clean)) {
    return 'Reset by Discipline Masterclass';
  }
  return clean || 'Reset by Discipline Masterclass';
}

export function buildCoursePurchaseReceiptEmailHtml(input: {
  to: string;
  fullName?: string | null;
  courseTitle: string;
  courseSlug?: string;
  courseUrl: string;
  amountMinor?: number | null;
  currency?: string | null;
  paidAt?: Date | null;
  transactionId?: string | null;
  receiptNumber?: string | null;
  receiptUrl?: string | null;
}): string {
  const productName = resolveCourseProductDisplayName(input.courseTitle, input.courseSlug);
  const safeProductName = escapeHtml(productName);
  const cleanName = (input.fullName || '').trim();
  const greeting = cleanName ? `Dear ${escapeHtml(cleanName)},` : 'Hello,';
  const amountFormatted = formatCoursePaymentAmount(input.amountMinor, input.currency);
  const purchaseDateFormatted = formatOperationalSubmissionDate(input.paidAt || new Date());
  const safeReceiptUrl = isOfficialStripeReceiptUrl(input.receiptUrl)
    ? escapeHtml(input.receiptUrl.trim())
    : null;
  const safeCourseUrl = escapeHtml(input.courseUrl);
  const transactionRef = (input.receiptNumber || input.transactionId || '').trim();

  const detailRows: string[] = [
    `<tr>
      <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 13px; color: #6b7280; width: 42%;">Product</td>
      <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 14px; font-weight: 600; color: #010d20; text-align: right;">${safeProductName}</td>
    </tr>`,
  ];

  if (cleanName) {
    detailRows.push(
      `<tr>
        <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 13px; color: #6b7280;">Customer</td>
        <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 14px; color: #1b2637; text-align: right;">${escapeHtml(cleanName)}</td>
      </tr>`
    );
  }

  detailRows.push(
    `<tr>
      <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 13px; color: #6b7280;">Email</td>
      <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 14px; color: #1b2637; text-align: right;">${escapeHtml(input.to)}</td>
    </tr>`
  );

  if (amountFormatted) {
    detailRows.push(
      `<tr>
        <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 13px; color: #6b7280;">Amount Paid</td>
        <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 15px; font-weight: 700; color: #010d20; text-align: right;">${escapeHtml(amountFormatted)}</td>
      </tr>`
    );
  }

  detailRows.push(
    `<tr>
      <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 13px; color: #6b7280;">Payment Status</td>
      <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 13px; font-weight: 600; color: #15803d; text-align: right;">Confirmed &amp; Paid</td>
    </tr>`
  );

  if (transactionRef) {
    detailRows.push(
      `<tr>
        <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 13px; color: #6b7280;">Transaction Reference</td>
        <td style="padding: 10px 0; border-bottom: 1px solid #ebe4db; font-size: 12.5px; font-family: monospace; color: #1b2637; text-align: right;">${escapeHtml(transactionRef)}</td>
      </tr>`
    );
  }

  detailRows.push(
    `<tr>
      <td style="padding: 10px 0; font-size: 13px; color: #6b7280;">Purchase Date</td>
      <td style="padding: 10px 0; font-size: 13.5px; color: #1b2637; text-align: right;">${escapeHtml(purchaseDateFormatted)}</td>
    </tr>`
  );

  const ctaSectionHtml = safeReceiptUrl
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 28px 0 18px 0;">
        <tr>
          <td style="padding-right: 12px; padding-bottom: 10px;">
            <a href="${safeReceiptUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #d0a35a; border: 1px solid #d0a35a; color: #010d20; text-decoration: none; font-family: 'Inter', Arial, sans-serif; font-size: 14px; font-weight: 600; line-height: 20px; padding: 12px 24px; text-align: center; border-radius: 2px;">
              Download Receipt&nbsp;&nbsp;&rarr;
            </a>
          </td>
          <td style="padding-bottom: 10px;">
            <a href="${safeCourseUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #021329; border: 1px solid #d0a35a; color: #d0a35a; text-decoration: none; font-family: 'Inter', Arial, sans-serif; font-size: 14px; font-weight: 500; line-height: 20px; padding: 12px 22px; text-align: center; border-radius: 2px;">
              Open Masterclass
            </a>
          </td>
        </tr>
      </table>`
    : `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 28px 0 18px 0;">
        <tr>
          <td>
            <a href="${safeCourseUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #d0a35a; border: 1px solid #d0a35a; color: #010d20; text-decoration: none; font-family: 'Inter', Arial, sans-serif; font-size: 14px; font-weight: 600; line-height: 20px; padding: 12px 24px; text-align: center; border-radius: 2px;">
              Open Masterclass&nbsp;&nbsp;&rarr;
            </a>
          </td>
        </tr>
      </table>
      <p style="margin: 0 0 16px 0; font-size: 13px; line-height: 20px; color: #6b7280;">
        Need a copy of your official Stripe payment receipt? Reply to <a href="mailto:${INTERNAL_RECEIPT_EMAIL}" style="color: #9f6511; text-decoration: underline;">${INTERNAL_RECEIPT_EMAIL}</a> with your transaction reference.
      </p>`;

  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8">
  <title>Payment Confirmed — ${safeProductName}</title>
  <style type="text/css">
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Playfair+Display:wght@400;500&display=swap');
    body { margin: 0; padding: 0; background-color: #f2ede3; font-family: 'Inter', Arial, sans-serif; -webkit-font-smoothing: antialiased; }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: #f2ede3; font-family: 'Inter', Arial, sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f2ede3; width: 100%; margin: 0; padding: 32px 0;">
    <tr>
      <td align="center" style="padding: 0 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width: 600px; width: 100%; background-color: #fbf8f2; border: 1px solid #ebe4db; border-collapse: separate; margin: 0 auto; text-align: left;">
          <tr>
            <td style="background-color: #021329; border-bottom: 1px solid #d0a35a; padding: 28px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="left" style="vertical-align: middle;">
                    <a href="https://leadersperformance.ae" target="_blank" style="text-decoration: none; display: inline-block;">
                      <img src="${LP_BRAND_LOGO_URL}" alt="Leaders Performance" width="146" height="58" style="display: block; width: 146px; height: auto; border: 0; outline: none;" />
                    </a>
                  </td>
                  <td align="right" style="vertical-align: middle; font-family: 'Inter', Arial, sans-serif; font-size: 11px; font-weight: 600; letter-spacing: 1px; text-transform: uppercase; color: #d0a35a;">
                    PAYMENT RECEIPT
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding: 36px 40px;">
              <div style="font-family: 'Inter', Arial, sans-serif; font-size: 12px; font-weight: 600; line-height: 17px; letter-spacing: 1.44px; text-transform: uppercase; color: #9f6511; padding-bottom: 10px;">
                PURCHASE CONFIRMED · OFFICIAL RECEIPT
              </div>
              <h1 style="margin: 0 0 16px 0; font-family: 'Playfair Display', Georgia, serif; font-size: 28px; font-weight: 400; line-height: 34px; color: #010d20;">
                Thank You for Your Purchase
              </h1>
              <p style="margin: 0 0 14px 0; font-size: 15px; line-height: 24px; color: #1b2637;">
                ${greeting}
              </p>
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 24px; color: #4a5568;">
                Your payment for <strong>${safeProductName}</strong> has been confirmed by Stripe, and your access is now active. Below is a summary of your transaction for your records.
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #ffffff; border: 1px solid #ebe4db; padding: 18px 22px; margin-bottom: 8px;">
                ${detailRows.join('\n')}
              </table>
              ${ctaSectionHtml}
              <p style="margin: 16px 0 0 0; font-size: 13px; line-height: 20px; color: #6b7280;">
                You can sign in to your course anytime using your email address and a 6-digit verification code.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background-color: #f2ede3; border-top: 1px solid #ebe4db; padding: 20px 40px; font-family: 'Inter', Arial, sans-serif; font-size: 12px; line-height: 18px; color: #6b7280;">
              <strong>Leaders Performance</strong> · Executive Advisory &amp; Leadership Programs<br />
              Questions about your order? Contact <a href="mailto:${INTERNAL_RECEIPT_EMAIL}" style="color: #9f6511; text-decoration: none;">${INTERNAL_RECEIPT_EMAIL}</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export class SmtpEmailAdapter implements IEmailDeliveryAdapter {
  constructor(
    private readonly ghlDeps: {
      upsertContact: typeof upsertContact;
      sendEmail: typeof sendEmail;
    } = { upsertContact, sendEmail }
  ) {}

  async sendOtpCodeEmail(input: {
    to: string;
    code: string;
    expiresInMinutes: number;
  }): Promise<void> {
    const canSend = isLiveProduction() || process.env.ENABLE_OUTBOUND_EMAILS === 'true';
    if (!canSend) {
      // Never log raw OTP codes; log only confirmation that dev mode skipped external send.
      console.log('[Courses][Email] ENABLE_OUTBOUND_EMAILS != true: skipped OTP dispatch');
      return;
    }

    const contactId = await this.ghlDeps.upsertContact({ email: input.to });
    if (!contactId) {
      throw new Error('Could not resolve CRM contact for OTP email delivery');
    }

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
        <h2 style="margin-top: 0; color: #0a1628;">Your Leaders Performance Verification Code</h2>
        <p>Enter the 6-digit code below to access your courses:</p>
        <div style="font-size: 32px; font-weight: 700; letter-spacing: 6px; padding: 16px 24px; background: #f3f4f6; border-radius: 8px; display: inline-block; margin: 12px 0;">
          ${escapeHtml(input.code)}
        </div>
        <p style="color: #4b5563; font-size: 14px;">
          This code expires in ${input.expiresInMinutes} minutes and can be used once. Your session will remain active for 7 days.
        </p>
      </div>
    `;

    await this.ghlDeps.sendEmail(contactId, 'Your Courses Verification Code — Leaders Performance', html);
  }

  async sendEnrollmentConfirmationEmail(input: {
    to: string;
    fullName?: string | null;
    courseTitle: string;
    courseSlug?: string;
    courseUrl: string;
    amountMinor?: number | null;
    currency?: string | null;
    paidAt?: Date | null;
    transactionId?: string | null;
    receiptNumber?: string | null;
    receiptUrl?: string | null;
    sendInternalCopy?: boolean;
  }): Promise<void> {
    const canSend = isLiveProduction() || process.env.ENABLE_OUTBOUND_EMAILS === 'true';
    if (!canSend) {
      console.log('[Courses][Email] ENABLE_OUTBOUND_EMAILS != true: skipped enrollment confirmation & receipt');
      return;
    }

    const productName = resolveCourseProductDisplayName(input.courseTitle, input.courseSlug);
    const amountFormatted = formatCoursePaymentAmount(input.amountMinor, input.currency);
    const html = buildCoursePurchaseReceiptEmailHtml(input);
    const customerSubject = amountFormatted
      ? `${productName} — Purchase Confirmation & Receipt (${amountFormatted})`
      : `Access Confirmed — ${productName}`;

    // 1. Customer purchase confirmation & receipt email
    try {
      const nameParts = (input.fullName || '').trim().split(/\s+/).filter(Boolean);
      const contactId = await this.ghlDeps.upsertContact({
        email: input.to,
        firstName: nameParts[0] || undefined,
        lastName: nameParts.slice(1).join(' ') || undefined,
        tags: ['Course Customer', productName, 'Receipt Sent'],
      });
      if (!contactId) {
        console.error(`[Courses][Email] Could not resolve CRM contact for customer receipt (${input.to})`);
      } else {
        await this.ghlDeps.sendEmail(contactId, customerSubject, html);
        console.log(`[Courses][Email] Purchase receipt email delivered to customer for ${productName}`);
      }
    } catch (err: any) {
      console.error(
        `[Courses][Email] Failed to send customer purchase receipt email (${input.to}):`,
        err instanceof Error ? err.message : String(err)
      );
    }

    // 2. Internal Operations Notification ONLY to info@leadersperformance.ae
    // (Never forward buyer's full Stripe receipt, receipt_url, or unnecessary payment/personal details)
    if (input.sendInternalCopy && input.to.trim().toLowerCase() !== INTERNAL_RECEIPT_EMAIL) {
      try {
        const staffContactId = await this.ghlDeps.upsertContact({
          email: INTERNAL_RECEIPT_EMAIL,
          firstName: 'Leaders',
          lastName: 'Performance',
          tags: ['lp-staff', 'internal-notification', 'course-purchase-ops'],
        });
        if (!staffContactId) {
          console.error(`[Courses][Email] Could not resolve CRM contact for internal ops notice (${INTERNAL_RECEIPT_EMAIL})`);
        } else {
          const customerLabel = (input.fullName || '').trim() || input.to;
          const internalSubject = amountFormatted
            ? `[Internal Purchase Notice] ${productName} — ${customerLabel} — ${amountFormatted}`
            : `[Internal Purchase Notice] ${productName} — ${customerLabel}`;
          const internalHtml = buildInternalCoursePurchaseNotificationHtml(input);
          await this.ghlDeps.sendEmail(staffContactId, internalSubject, internalHtml);
          console.log(`[Courses][Email] Internal operations notification delivered to ${INTERNAL_RECEIPT_EMAIL}`);
        }
      } catch (err: any) {
        console.error(
          `[Courses][Email] Failed to send internal ops notice to ${INTERNAL_RECEIPT_EMAIL}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  async sendDuplicateRefundFailedAlert(input: {
    email: string;
    courseTitle: string;
    courseSlug: string;
    providerSessionId: string;
    paymentIntentId: string | null;
    amountMinor: number;
    currency: string;
  }): Promise<void> {
    try {
      const staffContactId = await this.ghlDeps.upsertContact({
        email: INTERNAL_RECEIPT_EMAIL,
        firstName: 'Leaders',
        lastName: 'Performance',
        tags: ['lp-staff', 'internal-notification', 'course-manual-refund-needed'],
      });
      if (!staffContactId) return;
      const productName = resolveCourseProductDisplayName(input.courseTitle, input.courseSlug);
      const amountFormatted = formatCoursePaymentAmount(input.amountMinor, input.currency) || `${input.amountMinor} ${input.currency}`;
      const subject = `[Action Required: Manual Refund Needed] Duplicate ${productName} payment — ${input.email}`;
      const html = `<div style="font-family:Inter,Arial,sans-serif;color:#111827;line-height:1.6;">
        <h2 style="margin:0 0 12px;color:#b91c1c;">Automatic Duplicate Refund Failed — Manual Refund Required</h2>
        <p>A duplicate Stripe payment was detected for a buyer who already owns <strong>${escapeHtml(productName)}</strong>, but the automatic Stripe refund did not succeed.</p>
        <ul>
          <li><strong>Buyer Email:</strong> ${escapeHtml(input.email)}</li>
          <li><strong>Amount:</strong> ${escapeHtml(amountFormatted)}</li>
          <li><strong>Stripe Session ID:</strong> ${escapeHtml(input.providerSessionId)}</li>
          <li><strong>Stripe PaymentIntent ID:</strong> ${escapeHtml(input.paymentIntentId || 'N/A')}</li>
        </ul>
        <p>Please issue a manual refund in Stripe Dashboard for this PaymentIntent. The buyer's existing course access remains active.</p>
      </div>`;
      await this.ghlDeps.sendEmail(staffContactId, subject, html);
      console.warn(`[Courses][Email] Manual-refund alert sent to ${INTERNAL_RECEIPT_EMAIL} for ${input.providerSessionId}`);
    } catch (err: any) {
      console.error(
        `[Courses][Email] Failed to send manual-refund alert for ${input.providerSessionId}:`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }
}

/**
 * Lean Internal Operations Notification for info@leadersperformance.ae (Lionel's 15 Dec 2026 adjustment).
 * Contains ONLY operational fields needed for support/accounting — never forwards the buyer's
 * full Stripe receipt, receipt_url, or unnecessary personal/payment details.
 */
export function buildInternalCoursePurchaseNotificationHtml(input: {
  to: string;
  fullName?: string | null;
  courseTitle: string;
  courseSlug?: string;
  amountMinor?: number | null;
  currency?: string | null;
  paidAt?: Date | null;
  transactionId?: string | null;
}): string {
  const productName = resolveCourseProductDisplayName(input.courseTitle, input.courseSlug);
  const amountFormatted = formatCoursePaymentAmount(input.amountMinor, input.currency) || 'Confirmed';
  const purchaseDate = (input.paidAt || new Date()).toLocaleString('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Dubai',
  }) + ' (Dubai GST)';
  const safeName = (input.fullName || '').trim() || 'Not provided';
  const safeRef = (input.transactionId || '').trim() || 'Recorded in Stripe';

  return `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f8f4ed;font-family:Inter,Segoe UI,Arial,sans-serif;color:#010d20;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid rgba(1,13,32,0.12);">
    <tr>
      <td style="background:#010d20;padding:18px 24px;border-bottom:2px solid #cfa25a;">
        <p style="margin:0;font-size:11px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#cfa25a;">
          LEADERS PERFORMANCE · INTERNAL OPERATIONS NOTICE
        </p>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;">
        <h2 style="margin:0 0 12px;font-family:Georgia,serif;font-size:20px;color:#010d20;">
          Course Purchase Confirmed
        </h2>
        <p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#334155;">
          A new course enrollment has been automatically activated via Stripe webhook.
        </p>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="6" style="font-size:13px;border-collapse:collapse;border-top:1px solid #e2e8f0;">
          <tr><td style="color:#64748b;width:40%;">Product</td><td style="font-weight:600;">${productName}</td></tr>
          <tr><td style="color:#64748b;">Participant</td><td>${safeName} (${input.to})</td></tr>
          <tr><td style="color:#64748b;">Amount</td><td style="font-weight:600;">${amountFormatted}</td></tr>
          <tr><td style="color:#64748b;">Payment Status</td><td style="color:#166534;font-weight:600;">Paid</td></tr>
          <tr><td style="color:#64748b;">Transaction Ref</td><td style="font-family:monospace;font-size:12px;">${safeRef}</td></tr>
          <tr><td style="color:#64748b;">Purchase Date</td><td>${purchaseDate}</td></tr>
          <tr><td style="color:#64748b;">Course Access</td><td>Active (Granted automatically)</td></tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function inferMediaContentType(objectKey: string, upstreamType: string | null): string {
  const cleanUpstream = (upstreamType || '').split(';')[0].trim().toLowerCase();
  if (cleanUpstream && cleanUpstream !== 'application/octet-stream') {
    return cleanUpstream;
  }
  const ext = path.extname(objectKey).toLowerCase();
  switch (ext) {
    case '.mp4':
      return 'video/mp4';
    case '.webm':
      return 'video/webm';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.png':
      return 'image/png';
    case '.pdf':
      return 'application/pdf';
    default:
      return cleanUpstream || 'application/octet-stream';
  }
}

const SIGNED_URL_CACHE_MAX = 200;
const SIGNED_URL_TTL_SECONDS = 180;
const SIGNED_URL_CACHE_MS = 90_000;
const signedUrlCache = new Map<string, { signedUrl: string; expiresAtMs: number }>();

async function resolveCachedSignedUrl(bucket: string, objectKey: string): Promise<string> {
  const key = `${bucket}:${objectKey}`;
  const cached = signedUrlCache.get(key);
  if (cached && Date.now() < cached.expiresAtMs) {
    return cached.signedUrl;
  }

  const supabase = await getSupabaseClient();
  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(objectKey, SIGNED_URL_TTL_SECONDS);

  if (error || !data?.signedUrl) {
    throw new NotFoundError('Course media asset is currently unavailable.');
  }

  if (signedUrlCache.has(key)) {
    signedUrlCache.delete(key);
  } else if (signedUrlCache.size >= SIGNED_URL_CACHE_MAX) {
    const oldestKey = signedUrlCache.keys().next().value;
    if (oldestKey !== undefined) {
      signedUrlCache.delete(oldestKey);
    }
  }
  signedUrlCache.set(key, {
    signedUrl: data.signedUrl,
    expiresAtMs: Date.now() + SIGNED_URL_CACHE_MS,
  });

  return data.signedUrl;
}

async function openSupabaseStorageStream(
  bucket: string,
  objectKey: string,
  opts: { range?: string; method?: 'GET' | 'HEAD'; signal?: AbortSignal }
): Promise<MediaStreamResult> {
  const cacheKey = `${bucket}:${objectKey}`;
  const method = opts.method || 'GET';

  let signedUrl = await resolveCachedSignedUrl(bucket, objectKey);
  let upstream = await fetch(signedUrl, {
    method,
    headers: opts.range ? { Range: opts.range } : undefined,
    signal: opts.signal,
  });

  // If a cached signed URL expired or rotated early upstream, evict and retry once cleanly.
  if (upstream.status === 401 || upstream.status === 403) {
    signedUrlCache.delete(cacheKey);
    signedUrl = await resolveCachedSignedUrl(bucket, objectKey);
    upstream = await fetch(signedUrl, {
      method,
      headers: opts.range ? { Range: opts.range } : undefined,
      signal: opts.signal,
    });
  }

  if (upstream.status === 404) {
    signedUrlCache.delete(cacheKey);
    throw new NotFoundError('Course media asset is currently unavailable.');
  }

  if (upstream.status === 416) {
    return {
      status: 416,
      contentType: 'application/octet-stream',
      contentRange: upstream.headers.get('content-range'),
      acceptRanges: 'bytes',
      body: null,
    };
  }

  if (!upstream.ok) {
    throw new Error(`Storage stream failed with status ${upstream.status}`);
  }

  const contentType = inferMediaContentType(objectKey, upstream.headers.get('content-type'));
  const body =
    method === 'HEAD' || !upstream.body
      ? null
      : (Readable.fromWeb(upstream.body as any) as unknown as NodeJS.ReadableStream);

  return {
    status: upstream.status,
    contentType,
    contentLength: upstream.headers.get('content-length'),
    contentRange: upstream.headers.get('content-range'),
    acceptRanges: upstream.headers.get('accept-ranges') || 'bytes',
    etag: upstream.headers.get('etag'),
    lastModified: upstream.headers.get('last-modified'),
    body,
  };
}

export class SupabaseVideoAdapter implements IVideoProviderAdapter {
  public readonly providerName = 'supabase';

  constructor(private readonly config: CoursesModuleConfig) {}

  async getSignedPlaybackUrl(input: {
    providerVideoRef: string;
    ttlSeconds: number;
  }): Promise<{ url: string; expiresAt: Date }> {
    const ttl = Math.min(Math.max(60, input.ttlSeconds), 21600);
    const supabase = await getSupabaseClient();
    const { data, error } = await supabase.storage
      .from(this.config.storageBucket)
      .createSignedUrl(input.providerVideoRef, ttl);

    if (error || !data?.signedUrl) {
      throw new NotFoundError('Course video asset is currently unavailable.');
    }

    return {
      url: data.signedUrl,
      expiresAt: new Date(Date.now() + ttl * 1000),
    };
  }

  async openVideoStream(input: {
    providerVideoRef: string;
    range?: string;
    method?: 'GET' | 'HEAD';
    signal?: AbortSignal;
  }): Promise<MediaStreamResult> {
    return openSupabaseStorageStream(this.config.storageBucket, input.providerVideoRef, input);
  }
}

export class SupabaseStorageAdapter implements IStorageAdapter {
  constructor(private readonly config: CoursesModuleConfig) {}

  async getSignedAssetUrl(storageKey: string, ttlSeconds: number): Promise<string | null> {
    if (!storageKey) return null;
    if (/^https?:\/\//i.test(storageKey)) return storageKey;

    try {
      const ttl = Math.min(Math.max(60, ttlSeconds), 21600);
      const supabase = await getSupabaseClient();
      const { data, error } = await supabase.storage
        .from(this.config.storageBucket)
        .createSignedUrl(storageKey, ttl);
      return error ? null : data?.signedUrl || null;
    } catch {
      return null;
    }
  }

  async openAssetStream(input: {
    storageKey: string;
    range?: string;
    method?: 'GET' | 'HEAD';
    signal?: AbortSignal;
  }): Promise<MediaStreamResult> {
    if (!input.storageKey) {
      throw new NotFoundError('Course asset is unavailable.');
    }
    return openSupabaseStorageStream(this.config.storageBucket, input.storageKey, input);
  }

  async putAsset(storageKey: string, buffer: Buffer, contentType: string): Promise<void> {
    const supabase = await getSupabaseClient();
    const { error } = await supabase.storage
      .from(this.config.storageBucket)
      .upload(storageKey, buffer, { contentType, upsert: true });
    if (error) {
      throw new Error(`Failed to upload course asset: ${error.message}`);
    }
  }
}

export class StripePaymentAdapter implements IPaymentAdapter {
  isLiveMode(): boolean {
    return isLiveStripeEnvironment();
  }

  isPurchaseLivemodeAllowed(livemode: boolean, sessionId: string): boolean {
    return isPurchaseModeAccepted(livemode, sessionId);
  }

  async createCheckoutSession(input: {
    courseId: string;
    enrollmentId?: string | null;
    courseSlug: string;
    courseTitle: string;
    priceMinor: number;
    currency: string;
    stripePriceId?: string | null;
    customerEmail?: string | null;
    locale?: 'en' | 'nl';
    privacyConsent?: boolean;
    howDidYouHear?: string | null;
    leadSource?: string | null;
    attribution?: Record<string, unknown> | null;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ providerSessionId: string; checkoutUrl: string; livemode: boolean }> {
    const stripe = createEnvStripeClient();
    const isLive = isLiveStripeEnvironment();
    const fallbackPriceId =
      input.courseSlug === 'reset-by-discipline'
        ? (isLive ? process.env.STRIPE_RESET_PRICE_ID_LIVE : process.env.STRIPE_RESET_PRICE_ID_TEST)
        : null;
    const effectivePriceId = input.stripePriceId || fallbackPriceId || null;
    const displayProductName = resolveCourseProductDisplayName(input.courseTitle, input.courseSlug);

    const lineItem = effectivePriceId
      ? { price: effectivePriceId, quantity: 1 }
      : {
          price_data: {
            currency: input.currency,
            unit_amount: input.priceMinor,
            product_data: { name: displayProductName },
          },
          quantity: 1,
        };

    // Safely pack attribution strings into Stripe metadata (max 500 chars per value)
    const attributionMeta: Record<string, string> = {};
    if (input.attribution && typeof input.attribution === 'object') {
      for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'referrer']) {
        const val = input.attribution[key];
        if (typeof val === 'string' && val.trim()) {
          attributionMeta[key] = val.trim().slice(0, 450);
        }
      }
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      ...(input.customerEmail ? { customer_email: input.customerEmail } : { customer_creation: 'always' }),
      locale: input.locale === 'nl' ? 'nl' : 'en',
      line_items: [lineItem],
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      allow_promotion_codes: false,
      ...buildStripeTermsConsentParams(input.locale === 'nl' ? 'nl' : 'en'),
      metadata: {
        module: 'courses',
        courseId: input.courseId,
        courseSlug: input.courseSlug,
        locale: input.locale === 'nl' ? 'nl' : 'en',
        termsVersion: getCurrentTermsVersion(),
        ...(input.enrollmentId ? { enrollmentId: input.enrollmentId } : {}),
        ...(input.leadSource ? { source: input.leadSource } : {}),
        ...(input.howDidYouHear ? { howDidYouHear: input.howDidYouHear } : {}),
        ...(input.privacyConsent !== undefined ? { privacyConsent: String(input.privacyConsent) } : {}),
        ...attributionMeta,
      },
    });

    if (!session.url) {
      throw new Error('Stripe checkout session did not return a redirect URL');
    }

    return {
      providerSessionId: session.id,
      checkoutUrl: session.url,
      livemode: Boolean(session.livemode ?? isLiveStripeEnvironment()),
    };
  }

  async retrieveCheckoutSession(sessionId: string) {
    const stripe = createEnvStripeClient();
    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ['payment_intent.latest_charge', 'line_items'],
      });
    } catch (err: any) {
      const code = err?.code || err?.raw?.code;
      const statusCode = err?.statusCode || err?.raw?.statusCode;
      const msg = String(err?.message || '');
      if (
        code === 'resource_missing' ||
        statusCode === 404 ||
        msg.toLowerCase().includes('no such checkout.session')
      ) {
        return null;
      }
      throw err;
    }

    let paymentIntentId: string | null = null;
    let chargeId: string | null = null;
    let receiptUrl: string | null = null;
    let receiptNumber: string | null = null;
    let paidAt: Date | null = session.created ? new Date(session.created * 1000) : null;

    if (session.payment_intent) {
      if (typeof session.payment_intent === 'string') {
        paymentIntentId = session.payment_intent;
      } else {
        paymentIntentId = session.payment_intent.id;
        const charge =
          session.payment_intent.latest_charge && typeof session.payment_intent.latest_charge !== 'string'
            ? session.payment_intent.latest_charge
            : null;
        if (charge) {
          chargeId = charge.id || null;
          receiptUrl = charge.receipt_url || null;
          receiptNumber = charge.receipt_number || null;
          if (charge.created) {
            paidAt = new Date(charge.created * 1000);
          }
        }
      }
    }

    const utmAttribution: Record<string, string> = {};
    if (session.metadata) {
      for (const [k, v] of Object.entries(session.metadata)) {
        if (k.startsWith('utm_') && v) {
          utmAttribution[k] = v;
        }
      }
    }

    const termsAcceptance = extractTermsAcceptanceFromSession(session, paidAt);

    return {
      providerSessionId: session.id,
      paymentStatus: session.payment_status || 'unpaid',
      paymentIntentId,
      amountTotal: session.amount_total ?? null,
      currency: session.currency ?? null,
      livemode: Boolean(session.livemode),
      metadataCourseId: session.metadata?.courseId || null,
      metadataCourseSlug: session.metadata?.courseSlug || null,
      metadataEnrollmentId: session.metadata?.enrollmentId || null,
      metadataLocale: (session.metadata?.locale === 'nl' ? 'nl' : 'en') as 'en' | 'nl',
      metadataLeadSource: session.metadata?.source || session.metadata?.leadSource || null,
      attribution: Object.keys(utmAttribution).length > 0 ? utmAttribution : null,
      customerEmail: session.customer_details?.email || session.customer_email || null,
      customerName: session.customer_details?.name || null,
      paidAt,
      transactionId: chargeId || paymentIntentId || session.id,
      receiptNumber,
      receiptUrl,
      termsAcceptedAt: termsAcceptance.termsAcceptedAt,
      termsVersion: termsAcceptance.termsVersion,
    };
  }

  async refundPaymentIntent(
    paymentIntentId: string,
    reason: 'duplicate' | 'requested_by_customer' = 'duplicate'
  ): Promise<{ refunded: boolean; refundId?: string | null }> {
    const stripe = createEnvStripeClient();
    try {
      const refund = await stripe.refunds.create(
        {
          payment_intent: paymentIntentId,
          reason,
        },
        { idempotencyKey: `course_dup_refund_${paymentIntentId}` }
      );
      return { refunded: true, refundId: refund.id };
    } catch (err: any) {
      const code = err?.code || err?.raw?.code;
      if (code === 'charge_already_refunded') {
        return { refunded: true, refundId: null };
      }
      console.error(
        `[Courses][Stripe] Automatic duplicate refund failed for ${paymentIntentId}:`,
        err instanceof Error ? err.message : String(err)
      );
      return { refunded: false, refundId: null };
    }
  }
}

export class HostStaffAuthAdapter implements IStaffAuthAdapter {
  async verifyAdminRequest(
    headers: Record<string, string | string[] | undefined>,
    allowedRoles: Array<'super_admin' | 'admin' | 'manager' | 'user'>
  ): Promise<StaffActor | null> {
    const authHeader = String(headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (token) {
      if (token.startsWith('lp_sess.')) {
        const verified = verifyCrmSessionToken(token);
        if (!verified) return null;
        await refreshLiveUserState(verified.id, verified.email);
        const crmUser = crmUserFromSessionPayload(verified);
        if (!crmUser || !allowedRoles.includes(crmUser.role)) return null;
        return crmUser;
      }

      const supaUser = await verifySupabaseToken(token);
      if (!supaUser || !isStaffSupabaseUser(supaUser)) return null;
      const crmUser = crmUserFromSupabase(supaUser);
      if (!allowedRoles.includes(crmUser.role)) return null;
      return crmUser;
    }

    const apiKey = String(headers['x-api-key'] || headers['x-api-token'] || '').trim();
    const adminKeys = [process.env.ADMIN_API_KEY, process.env.CRM_API_KEY]
      .map((k) => k?.trim())
      .filter(Boolean) as string[];
    if (apiKey && matchesSecret(apiKey, adminKeys) && allowedRoles.includes('super_admin')) {
      return {
        id: 'api-key-admin',
        email: 'api@leadersperformance.ae',
        name: 'API Admin',
        role: 'super_admin',
        workspaces: ['leaders_performance', 'lionel_eersteling'],
      };
    }

    return null;
  }
}

export class OptionalGhlAdapter implements IGhlAdapter {
  constructor(private readonly config: CoursesModuleConfig) {}

  async tagCoursePurchaser(input: {
    email: string;
    fullName?: string | null;
    courseSlug: string;
    howDidYouHear?: string | null;
    attribution?: Record<string, unknown> | null;
    source?: string | null;
  }): Promise<void> {
    if (!this.config.ghlSyncEnabled) return;
    const contactId = await upsertContact({
      email: input.email,
      firstName: input.fullName?.split(' ')[0] || undefined,
      source: input.source ? `Course Enrollment (${input.source})` : undefined,
      howDidYouHear: input.howDidYouHear ?? undefined,
      attribution: input.attribution ?? undefined,
    });
    if (contactId) {
      await addContactTags(contactId, ['course-buyer', `course-${input.courseSlug}`]);
    }
  }
}

export class HostResetAfterCourseAdapter implements IResetAfterCourseAdapter {
  private static readonly DEFAULT_MEETING_URL =
    process.env.REVIEW_MEETING_URL || 'https://zoom.us/j/7114427991?pwd=leadersperformance';

  constructor(
    private readonly storageAdapter: IStorageAdapter,
    private readonly config: CoursesModuleConfig
  ) {}

  async recordPlanConsentAudit(input: {
    email: string;
    consentTextVersion: string;
    acceptedAt: Date;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ id: string }> {
    const emailHash = createHash('sha256').update(input.email.toLowerCase()).digest('hex').slice(0, 24);
    const idempotencyKey = `reset-plan-consent:${emailHash}:${input.acceptedAt.getTime()}`;
    const row = await prisma.consentAuditLog.upsert({
      where: { idempotencyKey },
      create: {
        consentId: `reset-plan:${emailHash}`,
        eventType: 'RESET_30_DAY_PLAN_CONSENT',
        strictlyNecessary: true,
        functional: true,
        analytics: false,
        marketing: false,
        personalization: false,
        policyVersion: input.consentTextVersion,
        bannerVersion: 'reset-plan-form-v1',
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        idempotencyKey,
        createdAt: input.acceptedAt,
      },
      update: {},
      select: { id: true },
    });
    return { id: row.id };
  }

  async sendPlanEmailWithPdf(input: {
    email: string;
    fullName: string;
    locale: 'en' | 'nl';
    plan: GeneratedResetPlan;
    pdfBuffer: Buffer;
  }): Promise<void> {
    if (process.env.ENABLE_OUTBOUND_EMAILS !== 'true' && process.env.NODE_ENV !== 'production') {
      console.log('[Courses][ResetPlan] Outbound email suppressed in dev/test');
      return;
    }

    const emailHash = createHash('sha256').update(input.email.toLowerCase()).digest('hex').slice(0, 16);
    const storageKey = `reset-by-discipline/plans/${emailHash}-30-day-plan.pdf`;
    let pdfUrl: string | null = null;
    try {
      await this.storageAdapter.putAsset(storageKey, input.pdfBuffer, 'application/pdf');
      pdfUrl = await this.storageAdapter.getSignedAssetUrl(storageKey, 21600);
    } catch (err: any) {
      console.warn('[Courses][ResetPlan] PDF upload warning:', err?.message || err);
    }

    const contactId = await upsertContact({
      email: input.email,
      firstName: input.fullName.split(' ')[0] || undefined,
      lastName: input.fullName.split(' ').slice(1).join(' ') || undefined,
      tags: ['reset-by-discipline', '30-day-plan-generated'],
    });
    if (!contactId) return;

    const isNl = input.locale === 'nl';
    const subject = isNl
      ? 'Reset by Discipline — Jouw Persoonlijke 30-Dagenplan (PDF)'
      : 'Reset by Discipline — Your Personal 30-Day Plan (PDF)';
    const greeting = input.fullName ? `${isNl ? 'Beste' : 'Hi'} ${escapeHtml(input.fullName)},` : isNl ? 'Hallo,' : 'Hello,';
    const downloadLink = pdfUrl
      ? `<p style="margin:20px 0;"><a href="${escapeHtml(pdfUrl)}" style="background:#cfa25a;color:#0a1628;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:700;">${isNl ? 'Download 30-Dagenplan (PDF)' : 'Download 30-Day Plan (PDF)'}</a></p>`
      : '';

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1b2637;background:#fbf8f2;">
        <div style="background:#021329;color:#d0a35a;padding:18px 24px;border-bottom:2px solid #d0a35a;">
          <strong>LEADERS PERFORMANCE · RESET BY DISCIPLINE</strong>
        </div>
        <div style="background:#ffffff;padding:24px;border:1px solid #ebe4db;">
          <p>${greeting}</p>
          <p>${isNl ? 'Hier is jouw persoonlijke 30-Dagenplan op basis van jouw antwoorden:' : 'Here is your personal 30-Day Plan built directly from your answers:'}</p>
          <p><strong>${isNl ? 'Commitment' : 'Commitment'}:</strong> ${escapeHtml(input.plan.commitment)}</p>
          <p><strong>${isNl ? 'Dagelijkse routine' : 'Routine'}:</strong> ${escapeHtml(input.plan.routine)}</p>
          <p><strong>${isNl ? 'Minimale versie' : 'Minimum version'}:</strong> ${escapeHtml(input.plan.minimumVersion)}</p>
          ${input.plan.ifThen ? `<p><strong>${isNl ? 'Als-dan plan' : 'If-then'}:</strong> ${escapeHtml(input.plan.ifThen)}</p>` : ''}
          <p><strong>${isNl ? 'Toepassing' : 'Where applied'}:</strong> ${escapeHtml(input.plan.whereApplied)}</p>
          ${downloadLink}
        </div>
      </div>`;

    await sendEmail(contactId, subject, html, undefined, pdfUrl ? [pdfUrl] : undefined);
  }

  async upsertDay30Reminder(input: {
    email: string;
    fullName: string;
    locale: 'en' | 'nl';
    generatedAt: Date;
    submissionRef?: string | null;
  }): Promise<{ scheduledEmailId: string; sendAt: Date; reviewUrl: string }> {
    const cleanEmail = input.email.trim().toLowerCase();
    const isNl = input.locale === 'nl';
    const baseUrl = this.config.frontendUrl.replace(/\/+$/, '');
    const reviewUrl = `${baseUrl}${isNl ? '/nl' : ''}/courses/reset-by-discipline/30-day-plan/day-30-review`;
    const sendAt = new Date(input.generatedAt.getTime() + 30 * 24 * 60 * 60 * 1000);

    const subject = isNl
      ? 'Reset by Discipline — Tijd voor je Dag 30 Evaluatie'
      : 'Reset by Discipline — Time for Your Day 30 Review';
    const greeting = input.fullName ? `${isNl ? 'Beste' : 'Hi'} ${escapeHtml(input.fullName)},` : isNl ? 'Hallo,' : 'Hello,';
    const htmlBody = `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1b2637;background:#fbf8f2;">
        <div style="background:#021329;color:#d0a35a;padding:18px 24px;border-bottom:2px solid #d0a35a;">
          <strong>LEADERS PERFORMANCE · RESET BY DISCIPLINE</strong>
        </div>
        <div style="background:#ffffff;padding:24px;border:1px solid #ebe4db;">
          <p>${greeting}</p>
          <p>${
            isNl
              ? 'Je bent 30 dagen geleden gestart met jouw 30-Dagenplan. Rond nu je Dag 30 evaluatie af.'
              : 'You generated your 30-Day Plan 30 days ago. Complete your Day 30 review now.'
          }</p>
          <p style="margin:24px 0;">
            <a href="${escapeHtml(reviewUrl)}" style="background:#cfa25a;color:#0a1628;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:700;">
              ${isNl ? 'Open Dag 30 Evaluatie' : 'Complete Day 30 Review'}
            </a>
          </p>
        </div>
      </div>`;

    const existingPending = await prisma.scheduledEmail.findMany({
      where: {
        contactEmail: cleanEmail,
        emailType: 'reset_day30_reminder',
        status: 'pending',
      },
      orderBy: { createdAt: 'desc' },
    });

    if (existingPending.length > 0) {
      const [primary, ...duplicates] = existingPending;
      if (duplicates.length > 0) {
        await prisma.scheduledEmail.updateMany({
          where: { id: { in: duplicates.map((d) => d.id) } },
          data: { status: 'cancelled', errorMessage: 'Superseded by regenerated 30-Day Plan reminder.' },
        });
      }
      const updated = await prisma.scheduledEmail.update({
        where: { id: primary.id },
        data: {
          sendAt,
          subject,
          htmlBody,
          referenceNumber: input.submissionRef ?? primary.referenceNumber,
        },
        select: { id: true, sendAt: true },
      });
      return { scheduledEmailId: updated.id, sendAt: updated.sendAt, reviewUrl };
    }

    let contactId = '';
    try {
      contactId =
        (await upsertContact({
          email: cleanEmail,
          firstName: input.fullName.split(' ')[0] || undefined,
        })) || '';
    } catch {
      contactId = '';
    }

    const emailHash = createHash('sha256').update(cleanEmail).digest('hex').slice(0, 16);
    const created = await prisma.scheduledEmail.create({
      data: {
        contactId,
        contactEmail: cleanEmail,
        emailType: 'reset_day30_reminder',
        scanType: 'reset_by_discipline',
        subject,
        htmlBody,
        sendAt,
        status: 'pending',
        referenceNumber: input.submissionRef ?? undefined,
        idempotencyKey: `reset-day30:${emailHash}:${input.generatedAt.getTime()}`,
      },
      select: { id: true, sendAt: true },
    });

    return { scheduledEmailId: created.id, sendAt: created.sendAt, reviewUrl };
  }

  async cancelPendingDay30Reminders(email: string): Promise<number> {
    const cleanEmail = email.trim().toLowerCase();
    const res = await prisma.scheduledEmail.updateMany({
      where: {
        contactEmail: cleanEmail,
        emailType: 'reset_day30_reminder',
        status: 'pending',
      },
      data: {
        status: 'cancelled',
        errorMessage: 'Day 30 review already submitted by participant.',
      },
    });
    return res.count;
  }

  async getNext7DaysSlots(timezone?: string): Promise<ResetAvailableSlot[]> {
    return getMasterclassNext7DaysSlots(timezone);
  }

  async bookBusinessSession(input: {
    email: string;
    fullName: string;
    company: string;
    locale: 'en' | 'nl';
    slotStart: string;
    timezone?: string;
    topic: string;
    goal: string;
    reviewAnswers: Record<string, string>;
    submissionId?: string | null;
  }) {
    const startDate = new Date(input.slotStart);
    if (Number.isNaN(startDate.getTime())) {
      throw new ValidationError('Invalid slotStart date/time.');
    }
    if (startDate.getTime() <= Date.now()) {
      throw new ValidationError('Selected slot has already passed.');
    }

    const cleanEmail = input.email.trim().toLowerCase();
    const tz = input.timezone || 'GST (UTC+4)';
    const windowStart = new Date(startDate.getTime() - 44 * 60 * 1000);
    const windowEnd = new Date(startDate.getTime() + 44 * 60 * 1000);

    const conflict = await prisma.masterclassBooking.findFirst({
      where: {
        status: 'confirmed',
        scheduledAt: { gte: windowStart, lte: windowEnd },
      },
    });
    if (conflict) {
      throw new SlotTakenError();
    }

    const dubaiDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(startDate);
    const dubaiTimeStr = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Dubai',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(startDate);
    const slotTime = `${dubaiDateStr} at ${dubaiTimeStr} (Dubai Time)`;
    const meetingLink = HostResetAfterCourseAdapter.DEFAULT_MEETING_URL;

    let bookingRow: any = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const ref = `RBD-BK-${new Date().getUTCFullYear()}-${randomInt(1000, 9999)}`;
      try {
        bookingRow = await prisma.masterclassBooking.create({
          data: {
            courseKey: 'reset-by-discipline',
            sessionType: 'business_session',
            bookingRef: ref,
            submissionId: input.submissionId ?? null,
            email: cleanEmail,
            fullName: input.fullName || 'Reset Participant',
            company: input.company || 'Reset by Discipline',
            slotTime,
            scheduledAt: startDate,
            timezone: tz,
            status: 'confirmed',
            meetingLink,
            notes: `Topic: ${input.topic}\nGoal: ${input.goal}`,
          },
        });
        break;
      } catch (err: any) {
        if (err?.code === 'P2002' && attempt < 4) continue;
        throw err;
      }
    }

    invalidateMasterclassAvailabilityCache();

    let ghlAppointmentId: string | null = null;
    try {
      const contactId = await upsertContact({
        email: cleanEmail,
        firstName: input.fullName.split(' ')[0] || undefined,
        lastName: input.fullName.split(' ').slice(1).join(' ') || undefined,
        companyName: input.company || undefined,
        tags: ['reset-by-discipline', 'business-session-booked'],
      });
      if (contactId) {
        const appt: any = await bookAppointment(
          contactId,
          input.slotStart,
          `Reset by Discipline — Business Session: ${input.fullName} (${input.company || 'Founder'})`,
          45
        );
        ghlAppointmentId = appt?.id || appt?.calendarEvent?.id || null;
        if (ghlAppointmentId) {
          await prisma.masterclassBooking.update({
            where: { id: bookingRow.id },
            data: { ghlAppointmentId },
          });
        }
        const isNl = input.locale === 'nl';
        const participantSubject = isNl
          ? `Reset by Discipline — Bevestiging Business Sessie (${bookingRow.bookingRef})`
          : `Reset by Discipline — Business Session Confirmed (${bookingRow.bookingRef})`;
        const participantHtml = `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1b2637;">
            <h2 style="color:#021329;">Reset by Discipline — ${isNl ? '1-op-1 Business Sessie (45 min)' : '45-Minute Business Session'}</h2>
            <p>${isNl ? 'Beste' : 'Hi'} ${escapeHtml(input.fullName)},</p>
            <p><strong>${isNl ? 'Referentie' : 'Booking Ref'}:</strong> ${escapeHtml(bookingRow.bookingRef)}</p>
            <p><strong>${isNl ? 'Tijdstip' : 'Slot'}:</strong> ${escapeHtml(slotTime)}</p>
            <p><strong>${isNl ? 'Onderwerp' : 'Topic'}:</strong> ${escapeHtml(input.topic)}</p>
            <p><strong>Meeting Link:</strong> <a href="${escapeHtml(meetingLink)}">${escapeHtml(meetingLink)}</a></p>
          </div>`;
        await sendEmail(contactId, participantSubject, participantHtml);
      }

      const staffContactId = await upsertContact({
        email: 'info@leadersperformance.ae',
        firstName: 'Lionel',
        lastName: 'Eersteling',
        tags: ['lp-staff', 'internal-notification'],
      });
      if (staffContactId) {
        const answerRows = Object.entries(input.reviewAnswers)
          .map(([k, v]) => `<li><strong>${escapeHtml(k)}:</strong> ${escapeHtml(v)}</li>`)
          .join('');
        const lionelSubject = `[Reset by Discipline — Day 30 Review & Business Session] ${input.fullName} (${bookingRow.bookingRef})`;
        const lionelHtml = `
          <div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#1b2637;">
            <h2 style="color:#021329;">Reset by Discipline — Full Day 30 Review</h2>
            <p><strong>Participant:</strong> ${escapeHtml(input.fullName)} (${escapeHtml(cleanEmail)})</p>
            <p><strong>Company:</strong> ${escapeHtml(input.company || 'Not specified')}</p>
            <p><strong>Booking Ref:</strong> ${escapeHtml(bookingRow.bookingRef)} · <strong>Slot:</strong> ${escapeHtml(slotTime)}</p>
            <p><strong>Topic:</strong> ${escapeHtml(input.topic)}</p>
            <p><strong>Goal:</strong> ${escapeHtml(input.goal)}</p>
            <h3>Day 30 Review Answers (q1–q9)</h3>
            <ul>${answerRows}</ul>
          </div>`;
        await sendEmail(staffContactId, lionelSubject, lionelHtml);
      }
    } catch (err: any) {
      console.warn('[Courses][Booking] GHL/email dispatch notice:', err?.message || err);
    }

    return {
      bookingId: bookingRow.id,
      bookingRef: bookingRow.bookingRef,
      ghlAppointmentId,
      slotStart: startDate.toISOString(),
      slotTime,
      meetingLink,
    };
  }
}

async function resolveStripeReceiptAndInvoiceCached(
  stripeSessionId: string | null | undefined
): Promise<{ receiptUrl: string | null; invoiceUrl: string | null }> {
  if (!stripeSessionId || !/^cs_(test|live)_/.test(stripeSessionId)) {
    return { receiptUrl: null, invoiceUrl: null };
  }
  try {
    const stripe = createEnvStripeClient();
    const session = await Promise.race([
      retrieveCheckoutSessionCached(stripe, stripeSessionId, ['payment_intent.latest_charge', 'invoice']),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
    ]);
    if (!session) return { receiptUrl: null, invoiceUrl: null };

    let receiptUrl: string | null = null;
    let invoiceUrl: string | null = null;
    if (session.payment_intent && typeof session.payment_intent !== 'string') {
      const pi = session.payment_intent as Stripe.PaymentIntent;
      if (pi.latest_charge && typeof pi.latest_charge !== 'string') {
        receiptUrl = (pi.latest_charge as Stripe.Charge).receipt_url || null;
      }
    }
    if (session.invoice && typeof session.invoice !== 'string') {
      invoiceUrl = (session.invoice as Stripe.Invoice).hosted_invoice_url || null;
    }
    return { receiptUrl, invoiceUrl };
  } catch {
    return { receiptUrl: null, invoiceUrl: null };
  }
}

export class HostMyLearningDataAdapter implements IMyLearningDataAdapter {
  async hasActiveMasterclassEnrollment(email: string): Promise<boolean> {
    const cleanEmail = email.trim().toLowerCase();
    const rows = await prisma.masterclassEnrollment.findMany({
      where: {
        email: { equals: cleanEmail, mode: 'insensitive' },
        courseKey: 'founders-next-move',
        accessGranted: true,
        paymentStatus: { equals: 'paid', mode: 'insensitive' },
      },
      select: { id: true, metadata: true, stripeSessionId: true },
      take: 5,
    });
    return rows.some((m) => {
      let livemode: unknown = undefined;
      if (m.metadata) {
        try {
          livemode = JSON.parse(m.metadata)?.livemode;
        } catch {
          livemode = undefined;
        }
      }
      return isPurchaseModeAccepted(livemode, m.stripeSessionId);
    });
  }

  async loadParticipantLearningSnapshot(email: string): Promise<MyLearningSnapshot> {
    const cleanEmail = email.trim().toLowerCase();

    const [courseEnrollments, coursePayments, masterclassEnrollments, fnmSubmission] = await Promise.all([
      prisma.courseEnrollment.findMany({
        where: { email: { equals: cleanEmail, mode: 'insensitive' } },
        orderBy: { updatedAt: 'desc' },
        select: { fullName: true },
      }),
      prisma.coursePayment.findMany({
        where: {
          email: { equals: cleanEmail, mode: 'insensitive' },
          status: { in: ['PAID', 'REFUNDED'] },
        },
        include: { course: { select: { slug: true } } },
        orderBy: { paidAt: 'desc' },
      }),
      prisma.masterclassEnrollment.findMany({
        where: {
          email: { equals: cleanEmail, mode: 'insensitive' },
          courseKey: 'founders-next-move',
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.masterclassWorkbookSubmission.findFirst({
        where: {
          email: { equals: cleanEmail, mode: 'insensitive' },
          courseKey: 'founders-next-move',
        },
        orderBy: { updatedAt: 'desc' },
        select: { status: true, currentStage: true },
      }),
    ]);

    const acceptedCoursePayments = coursePayments.filter((p) =>
      isPurchaseModeAccepted(p.livemode, p.providerSessionId)
    );

    const acceptedMasterclass = masterclassEnrollments.filter((m) => {
      let livemode: unknown = undefined;
      if (m.metadata) {
        try {
          livemode = JSON.parse(m.metadata)?.livemode;
        } catch {
          livemode = undefined;
        }
      }
      return isPurchaseModeAccepted(livemode, m.stripeSessionId);
    });

    const fullName =
      courseEnrollments.find((e) => e.fullName && e.fullName.trim())?.fullName?.trim() ||
      acceptedMasterclass.find((m) => m.fullName && m.fullName.trim())?.fullName?.trim() ||
      null;

    const activeFnm = acceptedMasterclass.find(
      (m) => m.accessGranted && m.paymentStatus?.toLowerCase() === 'paid'
    );

    const foundersNextMove = activeFnm
      ? {
          courseProgress: activeFnm.courseProgress ?? 0,
          currentStage: activeFnm.currentStage ?? 1,
          submissionStatus: fnmSubmission?.status ?? null,
        }
      : null;

    const coursePaymentItems = await Promise.all(
      acceptedCoursePayments.map(async (p) => {
        const { receiptUrl, invoiceUrl } = await resolveStripeReceiptAndInvoiceCached(
          p.providerSessionId
        );
        return {
          id: p.id,
          courseSlug: p.course?.slug || 'reset-by-discipline',
          status: (p.status === 'REFUNDED' ? 'REFUNDED' : 'PAID') as 'PAID' | 'REFUNDED',
          amountMinor: p.amountMinor,
          currency: (p.currency || 'usd').toLowerCase(),
          paidAt: p.paidAt || p.createdAt,
          receiptUrl,
          invoiceUrl,
        };
      })
    );

    const masterclassPaymentItems = await Promise.all(
      acceptedMasterclass
        .filter((m) => {
          const st = (m.paymentStatus || '').toLowerCase();
          return st === 'paid' || st === 'refunded';
        })
        .map(async (m) => {
          const { receiptUrl, invoiceUrl } = await resolveStripeReceiptAndInvoiceCached(
            m.stripeSessionId
          );
          const isRefunded = (m.paymentStatus || '').toLowerCase() === 'refunded';
          return {
            id: m.id,
            courseSlug: 'founders-next-move',
            status: (isRefunded ? 'REFUNDED' : 'PAID') as 'PAID' | 'REFUNDED',
            amountMinor: m.amount,
            currency: (m.currency || 'usd').toLowerCase(),
            paidAt: m.paidAt || m.createdAt,
            receiptUrl,
            invoiceUrl,
          };
        })
    );

    return {
      fullName,
      foundersNextMove,
      payments: [...coursePaymentItems, ...masterclassPaymentItems],
    };
  }
}
