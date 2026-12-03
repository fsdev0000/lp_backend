import { createHash, randomInt } from 'crypto';
import path from 'path';
import { Readable } from 'stream';
import {
  IEmailDeliveryAdapter,
  IGhlAdapter,
  IPaymentAdapter,
  IResetAfterCourseAdapter,
  IStaffAuthAdapter,
  IStorageAdapter,
  IVideoProviderAdapter,
  MediaStreamResult,
  ResetAvailableSlot,
} from '../../application/adapters/interfaces';
import { CoursesModuleConfig } from '../../config/courses.config';
import { StaffActor } from '../../domain/entities/types';
import { NotFoundError, SlotTakenError, ValidationError } from '../../domain/errors/CourseDomainError';
import { GeneratedResetPlan } from '../../domain/rules/resetPlanReviewRules';
import { prisma } from '../../../../utils/prisma';
import { escapeHtml } from '../../../../services/email';
import { addContactTags, bookAppointment, sendEmail, upsertContact } from '../../../../services/ghl';
import {
  getMasterclassNext7DaysSlots,
  invalidateMasterclassAvailabilityCache,
} from '../../../../services/masterclassService';
import {
  createEnvStripeClient,
  isLiveStripeEnvironment,
  isPurchaseModeAccepted,
} from '../../../../services/stripeWebhookEnv';
import { getSupabaseClient } from '../../../../services/supabaseStorageService';
import {
  crmUserFromSessionPayload,
  crmUserFromSupabase,
  isStaffSupabaseUser,
  refreshLiveUserState,
  verifySupabaseToken,
} from '../../../../middleware/crmRoleAuth';
import { matchesSecret, verifyCrmSessionToken } from '../../../../utils/sessionToken';

export class SmtpEmailAdapter implements IEmailDeliveryAdapter {
  async sendOtpCodeEmail(input: {
    to: string;
    code: string;
    expiresInMinutes: number;
  }): Promise<void> {
    if (process.env.ENABLE_OUTBOUND_EMAILS !== 'true') {
      // Never log raw OTP codes; log only confirmation that dev mode skipped external send.
      console.log('[Courses][Email] ENABLE_OUTBOUND_EMAILS != true: skipped OTP dispatch');
      return;
    }

    const contactId = await upsertContact({ email: input.to });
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

    await sendEmail(contactId, 'Your Courses Verification Code — Leaders Performance', html);
  }

  async sendEnrollmentConfirmationEmail(input: {
    to: string;
    fullName?: string | null;
    courseTitle: string;
    courseUrl: string;
  }): Promise<void> {
    if (process.env.ENABLE_OUTBOUND_EMAILS !== 'true') {
      console.log('[Courses][Email] ENABLE_OUTBOUND_EMAILS != true: skipped enrollment confirmation');
      return;
    }

    const contactId = await upsertContact({
      email: input.to,
      firstName: input.fullName?.split(' ')[0] || undefined,
    });
    if (!contactId) return;

    const greeting = input.fullName ? `Hi ${escapeHtml(input.fullName)},` : 'Hello,';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
        <h2 style="margin-top: 0; color: #0a1628;">Access Confirmed: ${escapeHtml(input.courseTitle)}</h2>
        <p>${greeting}</p>
        <p>Your access to <strong>${escapeHtml(input.courseTitle)}</strong> is now active.</p>
        <p style="margin: 24px 0;">
          <a href="${escapeHtml(input.courseUrl)}" style="background: #cfa25a; color: #0a1628; text-decoration: none; padding: 12px 22px; border-radius: 6px; font-weight: 700;">
            Open Course
          </a>
        </p>
        <p style="color: #4b5563; font-size: 13px;">Sign in anytime using your email and a 6-digit verification code.</p>
      </div>
    `;

    await sendEmail(contactId, `Access Confirmed — ${input.courseTitle}`, html);
  }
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
    enrollmentId: string;
    courseSlug: string;
    courseTitle: string;
    priceMinor: number;
    currency: string;
    stripePriceId?: string | null;
    customerEmail: string;
    privacyConsent?: boolean;
    howDidYouHear?: string | null;
    leadSource?: string | null;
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

    const lineItem = effectivePriceId
      ? { price: effectivePriceId, quantity: 1 }
      : {
          price_data: {
            currency: input.currency,
            unit_amount: input.priceMinor,
            product_data: { name: input.courseTitle },
          },
          quantity: 1,
        };

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: input.customerEmail,
      line_items: [lineItem],
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      allow_promotion_codes: false,
      metadata: {
        module: 'courses',
        courseId: input.courseId,
        courseSlug: input.courseSlug,
        enrollmentId: input.enrollmentId,
        ...(input.leadSource ? { source: input.leadSource } : {}),
        ...(input.howDidYouHear ? { howDidYouHear: input.howDidYouHear } : {}),
        ...(input.privacyConsent !== undefined ? { privacyConsent: String(input.privacyConsent) } : {}),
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
