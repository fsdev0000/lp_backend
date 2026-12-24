import { CoursesModuleConfig } from '../../config/courses.config';
import { NotFoundError, ValidationError } from '../../domain/errors/CourseDomainError';
import {
  ICourseRepository,
  IEnrollmentRepository,
  IPaymentRepository,
  IProgressRepository,
  ISessionRepository,
} from '../../domain/repositories/interfaces';
import {
  generateSessionToken,
  hasActiveEntitlement,
  hashAuditValue,
  normalizeEmail,
  resolveSafeCourseReturnUrl,
} from '../../domain/rules/courseRules';
import { CourseMediaCache } from '../../infrastructure/cache/courseMediaCache';
import { IEmailDeliveryAdapter, IGhlAdapter, IPaymentAdapter } from '../adapters/interfaces';
import { recordCheckoutTermsAcceptance } from '../../../../services/termsAcceptanceService';

export class CreateCourseCheckoutUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly paymentRepo: IPaymentRepository,
    private readonly progressRepo: IProgressRepository,
    private readonly paymentAdapter: IPaymentAdapter,
    private readonly emailAdapter: IEmailDeliveryAdapter,
    private readonly ghlAdapter: IGhlAdapter,
    private readonly config: CoursesModuleConfig
  ) {}

  async execute(input: {
    courseId: string;
    email?: string;
    fullName?: string;
    company?: string;
    privacyConsent?: boolean;
    how_did_you_hear?: string;
    how_did_you_hear_other?: string;
    attribution?: Record<string, unknown>;
    source?: string;
    returnUrl?: string;
    locale?: 'en' | 'nl';
  }) {
    const course =
      (await this.courseRepo.findById(input.courseId)) ??
      (await this.courseRepo.findBySlug(input.courseId));
    if (!course || course.status !== 'PUBLISHED') {
      throw new NotFoundError('Course not found or not currently published.');
    }

    const locale: 'en' | 'nl' = input.locale === 'nl' ? 'nl' : 'en';
    const defaultReturnPath =
      locale === 'nl' ? `/nl/courses/${course.slug}` : `/courses/${course.slug}`;
    const cleanReturn = resolveSafeCourseReturnUrl(
      input.returnUrl,
      this.config.frontendUrl,
      defaultReturnPath
    );

    const attribution =
      input.attribution && Object.keys(input.attribution).length > 0 ? input.attribution : null;
    const isLive = this.paymentAdapter.isLiveMode ? this.paymentAdapter.isLiveMode() : this.config.isProduction;
    const stripePriceId = isLive ? course.stripePriceIdLive : course.stripePriceIdTest;

    // Guest-first direct Stripe Checkout (no pre-payment email/enrollment form required).
    // Does NOT create unpaid PENDING enrollment or payment rows on abandoned checkouts.
    if (!input.email || !input.email.trim()) {
      if (course.accessType === 'FREE' || course.priceMinor <= 0) {
        throw new ValidationError('Email is required to enroll in a free course.');
      }

      const leadSource = input.source?.trim() || 'website';
      const checkout = await this.paymentAdapter.createCheckoutSession({
        courseId: course.id,
        courseSlug: course.slug,
        courseTitle: course.title,
        priceMinor: course.priceMinor,
        currency: course.currency,
        stripePriceId,
        locale,
        attribution,
        leadSource,
        successUrl: `${cleanReturn}?session_id={CHECKOUT_SESSION_ID}&success=true`,
        cancelUrl: `${cleanReturn}?cancelled=true`,
      });

      return {
        alreadyEnrolled: false,
        accessGranted: false,
        checkoutUrl: checkout.checkoutUrl,
      };
    }

    const email = normalizeEmail(input.email);
    const existing = await this.enrollmentRepo.findByCourseAndEmail(course.id, email);
    if (hasActiveEntitlement(existing)) {
      return {
        alreadyEnrolled: true,
        accessGranted: true,
        checkoutUrl: null,
      };
    }

    const rawHear = input.how_did_you_hear?.trim() || '';
    const otherHear = input.how_did_you_hear_other?.trim() || '';
    const howDidYouHear =
      rawHear === 'other' && otherHear
        ? `other: ${otherHear}`
        : rawHear && otherHear
          ? `${rawHear} (${otherHear})`
          : rawHear || otherHear || null;
    const privacyConsent = input.privacyConsent ?? true;
    const leadSource = input.source?.trim() || existing?.leadSource || 'website';

    if (course.accessType === 'FREE' || course.priceMinor <= 0) {
      const now = new Date();
      const expiresAt = course.accessDurationDays
        ? new Date(now.getTime() + course.accessDurationDays * 86_400_000)
        : null;
      const enrollment = await this.enrollmentRepo.upsertEnrollment({
        courseId: course.id,
        email,
        fullName: input.fullName?.trim() || null,
        company: input.company?.trim() || null,
        privacyConsent,
        howDidYouHear,
        attribution,
        leadSource,
        status: 'ACTIVE',
        source: 'FREE',
        accessGranted: true,
        enrolledAt: now,
        expiresAt,
      });
      const videos = await this.courseRepo.listVideos(course.id, true);
      await this.progressRepo.initCourseProgress({
        enrollmentId: enrollment.id,
        courseId: course.id,
        email,
        totalVideosCount: videos.length,
      });
      await this.emailAdapter.sendEnrollmentConfirmationEmail({
        to: email,
        fullName: enrollment.fullName,
        courseTitle: course.title,
        courseUrl: `${this.config.frontendUrl}${defaultReturnPath}`,
      });
      return {
        alreadyEnrolled: false,
        accessGranted: true,
        checkoutUrl: null,
      };
    }

    const pendingEnrollment = await this.enrollmentRepo.upsertEnrollment({
      courseId: course.id,
      email,
      fullName: input.fullName?.trim() || existing?.fullName || null,
      company: input.company?.trim() || existing?.company || null,
      privacyConsent,
      howDidYouHear: howDidYouHear ?? existing?.howDidYouHear ?? null,
      attribution: attribution ?? existing?.attribution ?? null,
      leadSource,
      status: 'PENDING',
      source: 'STRIPE',
      accessGranted: false,
    });

    const checkout = await this.paymentAdapter.createCheckoutSession({
      courseId: course.id,
      enrollmentId: pendingEnrollment.id,
      courseSlug: course.slug,
      courseTitle: course.title,
      priceMinor: course.priceMinor,
      currency: course.currency,
      stripePriceId,
      customerEmail: email,
      locale,
      attribution: attribution ?? existing?.attribution ?? null,
      privacyConsent,
      howDidYouHear: howDidYouHear ?? existing?.howDidYouHear ?? null,
      leadSource,
      successUrl: `${cleanReturn}?session_id={CHECKOUT_SESSION_ID}&success=true`,
      cancelUrl: `${cleanReturn}?cancelled=true`,
    });

    await this.paymentRepo.createOrUpdatePending({
      enrollmentId: pendingEnrollment.id,
      courseId: course.id,
      email,
      provider: 'stripe',
      environment: isLive ? 'production' : 'staging',
      providerSessionId: checkout.providerSessionId,
      amountMinor: course.priceMinor,
      currency: course.currency,
      livemode: checkout.livemode,
    });

    await this.ghlAdapter.tagCoursePurchaser({
      email,
      fullName: input.fullName,
      courseSlug: course.slug,
      howDidYouHear: howDidYouHear ?? existing?.howDidYouHear ?? null,
      attribution: attribution ?? existing?.attribution ?? null,
      source: leadSource,
    }).catch(() => undefined);

    return {
      alreadyEnrolled: false,
      accessGranted: false,
      checkoutUrl: checkout.checkoutUrl,
    };
  }
}

export class HandleCoursePaymentWebhookUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly paymentRepo: IPaymentRepository,
    private readonly paymentAdapter: IPaymentAdapter,
    private readonly emailAdapter: IEmailDeliveryAdapter,
    private readonly ghlAdapter: IGhlAdapter,
    private readonly config: CoursesModuleConfig,
    private readonly mediaCache?: CourseMediaCache
  ) {}

  async handleCheckoutCompleted(input: {
    providerSessionId: string;
    paymentIntentId: string | null;
    amountTotal: number | null;
    currency: string | null;
    livemode: boolean;
    metadataEnrollmentId?: string;
    metadataCourseId?: string;
    metadataCourseSlug?: string;
    metadataLocale?: 'en' | 'nl' | null;
    metadataLeadSource?: string | null;
    paymentStatus?: string | null;
    customerEmail?: string | null;
    customerName?: string | null;
    attribution?: Record<string, unknown> | null;
    paidAt?: Date | null;
    transactionId?: string | null;
    receiptNumber?: string | null;
    receiptUrl?: string | null;
    termsAcceptedAt?: Date | null;
    termsVersion?: string | null;
  }): Promise<{ handled: boolean; message: string; alreadyOwned?: boolean; refunded?: boolean }> {
    const payment = await this.paymentRepo.findByProviderSessionId(input.providerSessionId);
    if (
      !payment &&
      !input.metadataEnrollmentId &&
      !input.metadataCourseId &&
      !input.metadataCourseSlug
    ) {
      return { handled: false, message: 'Not a course checkout session' };
    }

    if (input.paymentStatus && input.paymentStatus !== 'paid') {
      return { handled: true, message: 'Checkout session payment not yet settled' };
    }

    if (!this.paymentAdapter.isPurchaseLivemodeAllowed(input.livemode, input.providerSessionId)) {
      return { handled: true, message: 'Ignored test-mode checkout in live production environment' };
    }

    // If this exact providerSessionId was already refunded, return idempotently with accurate alreadyOwned state
    if (payment && payment.status === 'REFUNDED') {
      const otherPaid = await this.paymentRepo.findOtherPaidPaymentByCourseAndEmail(
        payment.courseId,
        payment.email,
        input.providerSessionId
      );
      return {
        handled: true,
        alreadyOwned: Boolean(otherPaid),
        refunded: true,
        message: otherPaid ? 'Duplicate purchase already refunded' : 'Payment already refunded',
      };
    }

    const now = new Date();
    const paidAt = input.paidAt ?? now;

    let enrollment = payment
      ? await this.enrollmentRepo.findById(payment.enrollmentId)
      : input.metadataEnrollmentId
        ? await this.enrollmentRepo.findById(input.metadataEnrollmentId)
        : null;

    let course = enrollment
      ? await this.courseRepo.findById(enrollment.courseId)
      : (input.metadataCourseId ? await this.courseRepo.findById(input.metadataCourseId) : null) ??
        (input.metadataCourseSlug ? await this.courseRepo.findBySlug(input.metadataCourseSlug) : null);

    if (!course) {
      return { handled: false, message: 'Course not found' };
    }

    const expiresAt = course.accessDurationDays
      ? new Date(now.getTime() + course.accessDurationDays * 86_400_000)
      : null;

    // Guest-first Stripe Checkout: resolve or create enrollment using Stripe-collected customer details
    if (!enrollment) {
      const rawEmail = input.customerEmail?.trim();
      if (!rawEmail) {
        return { handled: false, message: 'Customer email missing on course checkout session' };
      }
      const normalizedEmail = normalizeEmail(rawEmail);
      const existingEnrollment = await this.enrollmentRepo.findByCourseAndEmail(
        course.id,
        normalizedEmail
      );

      if (existingEnrollment && hasActiveEntitlement(existingEnrollment)) {
        enrollment = existingEnrollment;
      } else {
        enrollment = await this.enrollmentRepo.upsertEnrollment({
          courseId: course.id,
          email: normalizedEmail,
          fullName: input.customerName?.trim() || existingEnrollment?.fullName || null,
          company: existingEnrollment?.company || null,
          privacyConsent: existingEnrollment?.privacyConsent ?? true,
          howDidYouHear: existingEnrollment?.howDidYouHear ?? null,
          attribution: existingEnrollment?.attribution ?? input.attribution ?? null,
          leadSource: existingEnrollment?.leadSource || input.metadataLeadSource?.trim() || 'website',
          status: 'ACTIVE',
          source: 'STRIPE',
          accessGranted: true,
          enrolledAt: existingEnrollment?.enrolledAt ?? paidAt,
          expiresAt: existingEnrollment?.expiresAt ?? expiresAt,
        });
      }
    }

    const videos = await this.courseRepo.listVideos(course.id, true);
    const amountMinor = input.amountTotal ?? payment?.amountMinor ?? course.priceMinor;
    const currency = input.currency || payment?.currency || course.currency;
    const activePayment =
      payment ||
      (await this.paymentRepo.createOrUpdatePending({
        enrollmentId: enrollment.id,
        courseId: course.id,
        email: enrollment.email,
        provider: 'stripe',
        environment: this.config.isProduction ? 'production' : 'staging',
        providerSessionId: input.providerSessionId,
        amountMinor,
        currency,
        livemode: input.livemode,
      }));

    // Keyed strictly to this providerSessionId payment status so retries & confirm-vs-webhook races
    // are guaranteed idempotent without blocking legitimate new purchases.
    const wasAlreadyPaid = Boolean(payment) && activePayment.status === 'PAID';

    // Race-safe duplicate purchase check:
    // Treat this checkout session as a duplicate ONLY when the same (courseId, email) already has
    // an EARLIER PAID payment (createdAt < activePayment.createdAt) with a DIFFERENT providerSessionId.
    // This guarantees:
    //  1) A concurrent /checkout/confirm + Stripe webhook race on a buyer's first purchase can NEVER falsely refund it.
    //  2) Revisiting the original (earliest) purchase S1 while a failed-refund duplicate S2 is still PAID can NEVER refund S1.
    const otherPaidPayment = await this.paymentRepo.findOtherPaidPaymentByCourseAndEmail(
      course.id,
      enrollment.email,
      input.providerSessionId,
      activePayment.createdAt
    );

    if (otherPaidPayment) {
      let refunded = false;
      if (input.paymentIntentId && this.paymentAdapter.refundPaymentIntent) {
        const res = await this.paymentAdapter.refundPaymentIntent(input.paymentIntentId, 'duplicate');
        refunded = res.refunded;
      }

      if (refunded) {
        await this.paymentRepo.updatePaymentAndRevokeTx({
          paymentId: activePayment.id,
          enrollmentId: enrollment.id,
          status: 'REFUNDED',
          providerPaymentIntent: input.paymentIntentId,
          amountRefundedMinor: amountMinor,
          refundedAt: now,
          revokeAccess: false,
        });
        return {
          handled: true,
          alreadyOwned: true,
          refunded: true,
          message: 'Duplicate purchase automatically refunded; existing course access preserved.',
        };
      }

      // Stripe refund failed: DO NOT mark as REFUNDED. Keep the payment recorded as PAID so our DB
      // accurately reflects Stripe's state, retries re-attempt the refund with the same idempotency
      // key, and ops receives an immediate manual-refund alert.
      await this.paymentRepo.updatePaymentAndRevokeTx({
        paymentId: activePayment.id,
        enrollmentId: enrollment.id,
        status: 'PAID',
        providerPaymentIntent: input.paymentIntentId,
        revokeAccess: false,
      });
      if (!wasAlreadyPaid) {
        await this.emailAdapter
          .sendDuplicateRefundFailedAlert?.({
            email: enrollment.email,
            courseTitle: course.title,
            courseSlug: course.slug,
            providerSessionId: input.providerSessionId,
            paymentIntentId: input.paymentIntentId,
            amountMinor,
            currency,
          })
          .catch(() => undefined);
      }
      return {
        handled: true,
        alreadyOwned: true,
        refunded: false,
        message: 'Duplicate purchase detected; automatic Stripe refund failed and ops was notified.',
      };
    }

    await this.paymentRepo.activatePaidEnrollmentTx({
      paymentId: activePayment.id,
      enrollmentId: enrollment.id,
      courseId: course.id,
      email: enrollment.email,
      providerPaymentIntent: input.paymentIntentId,
      amountMinor,
      currency,
      livemode: input.livemode,
      paidAt,
      expiresAt,
      totalVideosCount: videos.length,
      termsAcceptedAt: input.termsAcceptedAt ?? null,
      termsVersion: input.termsVersion ?? null,
    });

    if (input.termsAcceptedAt && input.termsVersion) {
      await recordCheckoutTermsAcceptance({
        productType: 'course',
        stripeSessionId: input.providerSessionId,
        customerEmail: enrollment.email,
        termsVersion: input.termsVersion,
        termsAcceptedAt: input.termsAcceptedAt,
        productRef: course.slug,
        locale: input.metadataLocale || 'en',
      });
    }

    if (!wasAlreadyPaid) {
      const displayName = enrollment.fullName || input.customerName || null;
      const localePrefix = input.metadataLocale === 'nl' ? '/nl' : '';
      await this.emailAdapter
        .sendEnrollmentConfirmationEmail({
          to: enrollment.email,
          fullName: displayName,
          courseTitle: course.title,
          courseSlug: course.slug,
          courseUrl: `${this.config.frontendUrl}${localePrefix}/courses/${course.slug}/learn`,
          amountMinor,
          currency,
          paidAt,
          transactionId: input.transactionId || input.paymentIntentId || input.providerSessionId,
          receiptNumber: input.receiptNumber ?? null,
          receiptUrl: input.receiptUrl ?? null,
          sendInternalCopy: true,
        })
        .catch((err: any) => {
          console.error(
            `[Courses][Email] Failed to deliver purchase confirmation/receipt for ${course.slug}:`,
            err instanceof Error ? err.message : String(err)
          );
        });

      await this.ghlAdapter
        .tagCoursePurchaser({
          email: enrollment.email,
          fullName: displayName,
          courseSlug: course.slug,
          attribution: input.attribution ?? enrollment.attribution ?? null,
          source: enrollment.leadSource || input.metadataLeadSource?.trim() || 'website',
        })
        .catch(() => undefined);
    }

    return { handled: true, alreadyOwned: false, refunded: false, message: 'Course checkout session activated' };
  }

  async handleRefundOrDispute(input: {
    paymentIntentId: string | null;
    kind: 'REFUND' | 'DISPUTE_CREATED' | 'DISPUTE_WON';
    amountRefundedMinor?: number;
    fullyRefunded?: boolean;
  }): Promise<{ handled: boolean }> {
    if (!input.paymentIntentId) return { handled: false };
    const payments = await this.paymentRepo.findByPaymentIntent(input.paymentIntentId);
    if (payments.length === 0) return { handled: false };

    for (const payment of payments) {
      if (input.kind === 'REFUND') {
        // Never revoke course access if the buyer still has another PAID payment for this course
        // (e.g. when Stripe sends charge.refunded after our automatic duplicate-purchase refund).
        const otherPaid = await this.paymentRepo.findOtherPaidPaymentByCourseAndEmail(
          payment.courseId,
          payment.email,
          payment.providerSessionId
        );
        const shouldRevoke = Boolean(input.fullyRefunded) && !otherPaid;
        await this.paymentRepo.updatePaymentAndRevokeTx({
          paymentId: payment.id,
          enrollmentId: payment.enrollmentId,
          status: input.fullyRefunded ? 'REFUNDED' : payment.status,
          amountRefundedMinor: input.amountRefundedMinor,
          refundedAt: new Date(),
          revokeAccess: shouldRevoke,
          revokedReason: shouldRevoke ? 'stripe_refund' : undefined,
        });
        if (shouldRevoke) {
          this.mediaCache?.invalidateUserAuth(payment.email);
        }
      } else if (input.kind === 'DISPUTE_CREATED') {
        await this.paymentRepo.updatePaymentAndRevokeTx({
          paymentId: payment.id,
          enrollmentId: payment.enrollmentId,
          status: 'DISPUTED',
          revokeAccess: true,
          revokedReason: 'stripe_dispute_opened',
        });
        this.mediaCache?.invalidateUserAuth(payment.email);
      } else if (input.kind === 'DISPUTE_WON') {
        await this.paymentRepo.updatePaymentAndRevokeTx({
          paymentId: payment.id,
          enrollmentId: payment.enrollmentId,
          status: 'PAID',
          revokeAccess: false,
          restoreAccess: true,
        });
      }
    }

    return { handled: true };
  }
}

export class ManualGrantEnrollmentUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly progressRepo: IProgressRepository,
    private readonly emailAdapter: IEmailDeliveryAdapter,
    private readonly config: CoursesModuleConfig
  ) {}

  async execute(input: {
    courseId: string;
    email: string;
    fullName?: string;
    company?: string;
    expiresAt?: Date | null;
    grantedByStaffId: string;
  }) {
    const email = normalizeEmail(input.email);
    const course = await this.courseRepo.findById(input.courseId);
    if (!course) {
      throw new NotFoundError('Course not found.');
    }

    if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) {
      throw new ValidationError('expiresAt must be in the future.');
    }

    const now = new Date();
    const enrollment = await this.enrollmentRepo.upsertEnrollment({
      courseId: course.id,
      email,
      fullName: input.fullName?.trim() || null,
      company: input.company?.trim() || null,
      status: 'ACTIVE',
      source: 'MANUAL_GRANT',
      accessGranted: true,
      grantedByStaffId: input.grantedByStaffId,
      enrolledAt: now,
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
      revokedReason: null,
    });

    const videos = await this.courseRepo.listVideos(course.id, true);
    await this.progressRepo.initCourseProgress({
      enrollmentId: enrollment.id,
      courseId: course.id,
      email,
      totalVideosCount: videos.length,
    });

    await this.emailAdapter.sendEnrollmentConfirmationEmail({
      to: email,
      fullName: enrollment.fullName,
      courseTitle: course.title,
      courseUrl: `${this.config.frontendUrl}/courses/${course.slug}`,
    }).catch(() => undefined);

    return enrollment;
  }
}

export class RevokeEnrollmentUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly mediaCache?: CourseMediaCache
  ) {}

  async execute(input: { courseId: string; email: string; reason: string }) {
    const email = normalizeEmail(input.email);
    const course = await this.courseRepo.findById(input.courseId);
    if (!course) throw new NotFoundError('Course not found.');

    const existing = await this.enrollmentRepo.findByCourseAndEmail(course.id, email);
    if (!existing) throw new NotFoundError('Enrollment not found for this email.');

    const updated = await this.enrollmentRepo.upsertEnrollment({
      courseId: course.id,
      email,
      status: 'REVOKED',
      source: existing.source,
      accessGranted: false,
      revokedAt: new Date(),
      revokedReason: input.reason.trim() || 'revoked_by_admin',
    });
    this.mediaCache?.invalidateUserAuth(email);
    return updated;
  }
}

const CONFIRM_AUTO_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;
const ISSUED_AUTO_SESSION_MAX = 5000;

export class ConfirmCourseCheckoutUseCase {
  private readonly issuedAutoSessionIds = new Set<string>();

  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly paymentAdapter: IPaymentAdapter,
    private readonly webhookUseCase: HandleCoursePaymentWebhookUseCase,
    private readonly sessionRepo: ISessionRepository,
    private readonly config: CoursesModuleConfig
  ) {}

  async execute(input: {
    courseId: string;
    sessionId: string;
    existingSessionEmail?: string | null;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<{
    confirmed: boolean;
    alreadyOwned: boolean;
    refunded: boolean;
    headline: string;
    productName: string;
    courseSlug: string;
    customerName: string | null;
    customerEmail: string | null;
    amountMinor: number;
    currency: string;
    paymentStatus: string;
    transactionReference: string;
    purchaseDate: string;
    receiptUrl: string | null;
    courseUrl: string;
    sessionCreated: boolean;
    autoSession?: { rawToken: string; expiresAt: Date };
  }> {
    const course =
      (await this.courseRepo.findById(input.courseId)) ??
      (await this.courseRepo.findBySlug(input.courseId));
    if (!course || course.status !== 'PUBLISHED') {
      throw new NotFoundError('Course not found or not currently published.');
    }

    if (!this.paymentAdapter.retrieveCheckoutSession) {
      throw new ValidationError('Checkout session confirmation is not configured.');
    }

    const session = await this.paymentAdapter.retrieveCheckoutSession(input.sessionId);
    if (!session) {
      throw new NotFoundError('Checkout session not found.');
    }

    if (!this.paymentAdapter.isPurchaseLivemodeAllowed(session.livemode, session.providerSessionId)) {
      throw new ValidationError('Checkout session does not match the active environment.');
    }

    const matchesCourse =
      (Boolean(session.metadataCourseId) && session.metadataCourseId === course.id) ||
      (Boolean(session.metadataCourseSlug) && session.metadataCourseSlug === course.slug);
    if (!matchesCourse) {
      throw new ValidationError('Checkout session does not belong to this course.');
    }

    const productName =
      course.slug === 'reset-by-discipline' ? 'Reset by Discipline Masterclass' : course.title;
    const localePrefix = session.metadataLocale === 'nl' ? '/nl' : '';
    const courseUrl = `${localePrefix}/courses/${course.slug}/learn`;
    const paidAt = session.paidAt ?? new Date();
    const customerEmail = session.customerEmail ? normalizeEmail(session.customerEmail) : null;

    if (session.paymentStatus !== 'paid') {
      return {
        confirmed: false,
        alreadyOwned: false,
        refunded: false,
        headline: 'Payment confirmation is still processing.',
        productName,
        courseSlug: course.slug,
        customerName: session.customerName,
        customerEmail,
        amountMinor: session.amountTotal ?? course.priceMinor,
        currency: (session.currency || course.currency || 'USD').toUpperCase(),
        paymentStatus: session.paymentStatus || 'unpaid',
        transactionReference:
          session.transactionId || session.paymentIntentId || session.providerSessionId,
        purchaseDate: paidAt.toISOString(),
        receiptUrl: session.receiptUrl,
        courseUrl,
        sessionCreated: false,
      };
    }

    // Idempotent activation (or automatic duplicate refund if buyer already owns this course)
    const webhookRes = await this.webhookUseCase.handleCheckoutCompleted({
      providerSessionId: session.providerSessionId,
      paymentIntentId: session.paymentIntentId,
      amountTotal: session.amountTotal,
      currency: session.currency,
      livemode: session.livemode,
      metadataEnrollmentId: session.metadataEnrollmentId || undefined,
      metadataCourseId: session.metadataCourseId || course.id,
      metadataCourseSlug: session.metadataCourseSlug || course.slug,
      metadataLocale: session.metadataLocale ?? 'en',
      metadataLeadSource: session.metadataLeadSource ?? null,
      paymentStatus: session.paymentStatus,
      customerEmail,
      customerName: session.customerName,
      attribution: session.attribution ?? null,
      paidAt,
      transactionId: session.transactionId,
      receiptNumber: session.receiptNumber,
      receiptUrl: session.receiptUrl,
      termsAcceptedAt: session.termsAcceptedAt ?? null,
      termsVersion: session.termsVersion ?? null,
    });

    const alreadyOwned = Boolean(webhookRes.alreadyOwned);
    const refunded = Boolean(webhookRes.refunded);

    // Issue a 7-day HttpOnly session cookie ONLY once per Stripe session within 24h,
    // and skip if the caller ALREADY has an active session cookie for this same email.
    let autoSession: { rawToken: string; expiresAt: Date } | undefined;
    const alreadySignedInAsBuyer =
      Boolean(input.existingSessionEmail) &&
      Boolean(customerEmail) &&
      normalizeEmail(input.existingSessionEmail!) === customerEmail;
    const withinAutoLoginWindow = Date.now() - paidAt.getTime() <= CONFIRM_AUTO_SESSION_WINDOW_MS;
    const alreadyIssuedForStripeSession = this.issuedAutoSessionIds.has(session.providerSessionId);

    if (
      withinAutoLoginWindow &&
      customerEmail &&
      !alreadySignedInAsBuyer &&
      !alreadyIssuedForStripeSession &&
      this.sessionRepo.createSession
    ) {
      const { rawToken, tokenHash } = generateSessionToken();
      const expiresAt = new Date(Date.now() + this.config.sessionDays * 24 * 60 * 60 * 1000);
      await this.sessionRepo.createSession({
        email: customerEmail,
        tokenHash,
        expiresAt,
        ipHash: hashAuditValue(input.ipAddress, this.config.otpSecret),
        userAgentHash: hashAuditValue(input.userAgent, this.config.otpSecret),
      });
      if (this.issuedAutoSessionIds.size >= ISSUED_AUTO_SESSION_MAX) {
        const oldest = this.issuedAutoSessionIds.values().next().value;
        if (oldest) this.issuedAutoSessionIds.delete(oldest);
      }
      this.issuedAutoSessionIds.add(session.providerSessionId);
      autoSession = { rawToken, expiresAt };
    }

    return {
      confirmed: true,
      alreadyOwned,
      refunded,
      headline: alreadyOwned
        ? refunded
          ? "You already have this course — we've automatically refunded this duplicate payment."
          : 'You already have this course — we could not process the automatic refund, so our team has been notified to refund you manually.'
        : 'Payment confirmed — your Reset by Discipline course is ready.',
      productName,
      courseSlug: course.slug,
      customerName: session.customerName,
      customerEmail,
      amountMinor: session.amountTotal ?? course.priceMinor,
      currency: (session.currency || course.currency || 'USD').toUpperCase(),
      paymentStatus: alreadyOwned && refunded ? 'refunded' : 'paid',
      transactionReference:
        session.transactionId || session.paymentIntentId || session.providerSessionId,
      purchaseDate: paidAt.toISOString(),
      receiptUrl: session.receiptUrl,
      courseUrl,
      sessionCreated: Boolean(autoSession),
      autoSession,
    };
  }
}
