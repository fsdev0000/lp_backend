import { CoursesModuleConfig } from '../../config/courses.config';
import { NotFoundError, ValidationError } from '../../domain/errors/CourseDomainError';
import {
  ICourseRepository,
  IEnrollmentRepository,
  IPaymentRepository,
  IProgressRepository,
} from '../../domain/repositories/interfaces';
import { hasActiveEntitlement, normalizeEmail, resolveSafeCourseReturnUrl } from '../../domain/rules/courseRules';
import { CourseMediaCache } from '../../infrastructure/cache/courseMediaCache';
import { IEmailDeliveryAdapter, IGhlAdapter, IPaymentAdapter } from '../adapters/interfaces';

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
    email: string;
    fullName?: string;
    company?: string;
    privacyConsent?: boolean;
    how_did_you_hear?: string;
    how_did_you_hear_other?: string;
    attribution?: Record<string, unknown>;
    source?: string;
    returnUrl?: string;
  }) {
    const email = normalizeEmail(input.email);
    const course =
      (await this.courseRepo.findById(input.courseId)) ??
      (await this.courseRepo.findBySlug(input.courseId));
    if (!course || course.status !== 'PUBLISHED') {
      throw new NotFoundError('Course not found or not currently published.');
    }

    const existing = await this.enrollmentRepo.findByCourseAndEmail(course.id, email);
    if (hasActiveEntitlement(existing)) {
      return {
        alreadyEnrolled: true,
        accessGranted: true,
        checkoutUrl: null,
      };
    }

    const cleanReturn = resolveSafeCourseReturnUrl(
      input.returnUrl,
      this.config.frontendUrl,
      `/courses/${course.slug}`
    );

    const rawHear = input.how_did_you_hear?.trim() || '';
    const otherHear = input.how_did_you_hear_other?.trim() || '';
    const howDidYouHear =
      rawHear === 'other' && otherHear
        ? `other: ${otherHear}`
        : rawHear && otherHear
          ? `${rawHear} (${otherHear})`
          : rawHear || otherHear || null;
    const privacyConsent = input.privacyConsent ?? true;
    const attribution =
      input.attribution && Object.keys(input.attribution).length > 0 ? input.attribution : null;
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
        courseUrl: `${this.config.frontendUrl}/courses/${course.slug}`,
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

    const isLive = this.paymentAdapter.isLiveMode ? this.paymentAdapter.isLiveMode() : this.config.isProduction;
    const stripePriceId = isLive ? course.stripePriceIdLive : course.stripePriceIdTest;

    const checkout = await this.paymentAdapter.createCheckoutSession({
      courseId: course.id,
      enrollmentId: pendingEnrollment.id,
      courseSlug: course.slug,
      courseTitle: course.title,
      priceMinor: course.priceMinor,
      currency: course.currency,
      stripePriceId,
      customerEmail: email,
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
    customerEmail?: string | null;
    customerName?: string | null;
    paidAt?: Date | null;
    transactionId?: string | null;
    receiptNumber?: string | null;
    receiptUrl?: string | null;
  }): Promise<{ handled: boolean; message: string }> {
    const payment = await this.paymentRepo.findByProviderSessionId(input.providerSessionId);
    if (!payment && !input.metadataEnrollmentId) {
      return { handled: false, message: 'Not a course checkout session' };
    }

    if (!this.paymentAdapter.isPurchaseLivemodeAllowed(input.livemode, input.providerSessionId)) {
      return { handled: true, message: 'Ignored test-mode checkout in live production environment' };
    }

    const enrollment = payment
      ? await this.enrollmentRepo.findById(payment.enrollmentId)
      : await this.enrollmentRepo.findById(input.metadataEnrollmentId!);

    if (!enrollment) {
      return { handled: false, message: 'Course enrollment record not found' };
    }

    const course = await this.courseRepo.findById(enrollment.courseId);
    if (!course) {
      return { handled: false, message: 'Course not found' };
    }

    const now = new Date();
    const paidAt = input.paidAt ?? now;
    const expiresAt = course.accessDurationDays
      ? new Date(now.getTime() + course.accessDurationDays * 86_400_000)
      : null;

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

    const wasAlreadyPaid = activePayment.status === 'PAID' && enrollment.accessGranted;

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
    });

    if (!wasAlreadyPaid) {
      const displayName = enrollment.fullName || input.customerName || null;
      await this.emailAdapter
        .sendEnrollmentConfirmationEmail({
          to: enrollment.email,
          fullName: displayName,
          courseTitle: course.title,
          courseSlug: course.slug,
          courseUrl: `${this.config.frontendUrl}/courses/${course.slug}`,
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
        })
        .catch(() => undefined);
    }

    return { handled: true, message: 'Course checkout session activated' };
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
        await this.paymentRepo.updatePaymentAndRevokeTx({
          paymentId: payment.id,
          enrollmentId: payment.enrollmentId,
          status: input.fullyRefunded ? 'REFUNDED' : payment.status,
          amountRefundedMinor: input.amountRefundedMinor,
          refundedAt: new Date(),
          revokeAccess: Boolean(input.fullyRefunded),
          revokedReason: input.fullyRefunded ? 'stripe_refund' : undefined,
        });
        if (input.fullyRefunded) {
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
