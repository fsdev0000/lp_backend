import { PrismaClient } from '@prisma/client';
import { randomInt } from 'crypto';
import {
  CourseAccessType,
  CourseEntity,
  CourseProgressEntity,
  CourseResourceEntity,
  CourseSectionEntity,
  CourseSessionEntity,
  CourseStatus,
  CourseVideoEntity,
  CourseVisibility,
  EnrollmentEntity,
  EnrollmentSource,
  EnrollmentStatus,
  OtpVerificationEntity,
  PaymentEntity,
  PaymentStatus,
  ResourceType,
  VideoProgressEntity,
  VideoWatchStatus,
} from '../../domain/entities/types';
import {
  ICourseRepository,
  IEnrollmentRepository,
  IOtpRepository,
  IPaymentRepository,
  IProgressRepository,
  IResetWorkbookRepository,
  ISessionRepository,
  ResetWorkbookState,
} from '../../domain/repositories/interfaces';
import { calculateCompletionPercent, normalizeEmail } from '../../domain/rules/courseRules';

function mapCourse(row: any): CourseEntity {
  return {
    ...row,
    accessType: row.accessType as CourseAccessType,
    status: row.status as CourseStatus,
    visibility: row.visibility as CourseVisibility,
  };
}

function mapEnrollment(row: any): EnrollmentEntity {
  return {
    ...row,
    privacyConsent: row.privacyConsent ?? true,
    howDidYouHear: row.howDidYouHear ?? null,
    attribution:
      row.attribution && typeof row.attribution === 'object' && !Array.isArray(row.attribution)
        ? (row.attribution as Record<string, unknown>)
        : null,
    leadSource: row.leadSource ?? null,
    status: row.status as EnrollmentStatus,
    source: row.source as EnrollmentSource,
  };
}

function mapPayment(row: any): PaymentEntity {
  return {
    ...row,
    status: row.status as PaymentStatus,
  };
}

function mapVideoProgress(row: any): VideoProgressEntity {
  return {
    ...row,
    status: row.status as VideoWatchStatus,
  };
}

export class PrismaCourseRepository implements ICourseRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async listPublic(filters: { workspaceId?: string; page: number; limit: number }) {
    const where: any = {
      status: 'PUBLISHED',
      visibility: 'PUBLIC',
      ...(filters.workspaceId ? { workspaceId: filters.workspaceId } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.course.findMany({
        where,
        orderBy: { publishedAt: 'desc' },
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
      }),
      this.prisma.course.count({ where }),
    ]);
    return { items: rows.map(mapCourse), total };
  }

  async listAllForAdmin(workspaceId?: string) {
    const rows = await this.prisma.course.findMany({
      where: workspaceId ? { workspaceId } : undefined,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(mapCourse);
  }

  async findById(id: string) {
    const row = await this.prisma.course.findUnique({ where: { id } });
    return row ? mapCourse(row) : null;
  }

  async findBySlug(slug: string) {
    const row = await this.prisma.course.findUnique({ where: { slug } });
    return row ? mapCourse(row) : null;
  }

  async createCourse(input: {
    workspaceId: string;
    slug: string;
    title: string;
    subtitle?: string | null;
    description: string;
    thumbnailStorageKey?: string | null;
    coverStorageKey?: string | null;
    priceMinor: number;
    currency: string;
    accessType: CourseAccessType;
    accessDurationDays?: number | null;
    stripeProductId?: string | null;
    stripePriceIdTest?: string | null;
    stripePriceIdLive?: string | null;
    visibility: CourseVisibility;
  }) {
    const row = await this.prisma.course.create({ data: input });
    return mapCourse(row);
  }

  async updateCourse(id: string, patch: Record<string, any>) {
    const row = await this.prisma.course.update({ where: { id }, data: patch });
    return mapCourse(row);
  }

  async listSections(courseId: string, publishedOnly = false): Promise<CourseSectionEntity[]> {
    return this.prisma.courseSection.findMany({
      where: { courseId, ...(publishedOnly ? { isPublished: true } : {}) },
      orderBy: { sortOrder: 'asc' },
    });
  }

  async findSectionById(sectionId: string): Promise<CourseSectionEntity | null> {
    return this.prisma.courseSection.findUnique({ where: { id: sectionId } });
  }

  async createSection(input: {
    courseId: string;
    sectionKey: string;
    title: string;
    description?: string | null;
    sortOrder: number;
    isPublished?: boolean;
  }): Promise<CourseSectionEntity> {
    return this.prisma.courseSection.create({ data: input });
  }

  async updateSection(sectionId: string, patch: Record<string, any>): Promise<CourseSectionEntity> {
    return this.prisma.courseSection.update({ where: { id: sectionId }, data: patch });
  }

  async listVideos(courseId: string, publishedOnly = false): Promise<CourseVideoEntity[]> {
    return this.prisma.courseVideo.findMany({
      where: { courseId, ...(publishedOnly ? { isPublished: true } : {}) },
      orderBy: { sortOrder: 'asc' },
    });
  }

  async findVideoById(videoId: string): Promise<CourseVideoEntity | null> {
    return this.prisma.courseVideo.findUnique({ where: { id: videoId } });
  }

  async createVideo(input: {
    sectionId: string;
    courseId: string;
    videoKey: string;
    title: string;
    description?: string | null;
    videoProvider: string;
    providerVideoRef: string;
    thumbnailStorageKey?: string | null;
    durationSeconds: number;
    sortOrder: number;
    isPreview?: boolean;
    isPublished?: boolean;
  }): Promise<CourseVideoEntity> {
    return this.prisma.courseVideo.create({ data: input });
  }

  async updateVideo(videoId: string, patch: Record<string, any>): Promise<CourseVideoEntity> {
    return this.prisma.courseVideo.update({ where: { id: videoId }, data: patch });
  }

  async deleteVideo(videoId: string): Promise<void> {
    await this.prisma.courseVideo.delete({ where: { id: videoId } });
  }

  async listResources(courseId: string): Promise<CourseResourceEntity[]> {
    const rows = await this.prisma.courseResource.findMany({
      where: { courseId },
      orderBy: { sortOrder: 'asc' },
    });
    return rows.map((r) => ({ ...r, resourceType: r.resourceType as ResourceType }));
  }

  async createResource(input: {
    courseId: string;
    videoId?: string | null;
    title: string;
    resourceType: ResourceType;
    storageKey?: string | null;
    externalUrl?: string | null;
    sortOrder: number;
  }): Promise<CourseResourceEntity> {
    const row = await this.prisma.courseResource.create({ data: input });
    return { ...row, resourceType: row.resourceType as ResourceType };
  }
}

export class PrismaEnrollmentRepository implements IEnrollmentRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findByCourseAndEmail(courseId: string, email: string) {
    const row = await this.prisma.courseEnrollment.findUnique({
      where: { courseId_email: { courseId, email: normalizeEmail(email) } },
    });
    return row ? mapEnrollment(row) : null;
  }

  async findById(enrollmentId: string) {
    const row = await this.prisma.courseEnrollment.findUnique({ where: { id: enrollmentId } });
    return row ? mapEnrollment(row) : null;
  }

  async listActiveByEmail(email: string) {
    const rows = await this.prisma.courseEnrollment.findMany({
      where: { email: normalizeEmail(email), accessGranted: true, status: 'ACTIVE' },
      include: { course: true },
      orderBy: { enrolledAt: 'desc' },
    });
    return rows.map((r) => ({
      enrollment: mapEnrollment(r),
      course: mapCourse(r.course),
    }));
  }

  async upsertEnrollment(input: {
    courseId: string;
    email: string;
    fullName?: string | null;
    company?: string | null;
    privacyConsent?: boolean;
    howDidYouHear?: string | null;
    attribution?: Record<string, unknown> | null;
    leadSource?: string | null;
    status: EnrollmentStatus;
    source: EnrollmentSource;
    accessGranted: boolean;
    grantedByStaffId?: string | null;
    enrolledAt?: Date | null;
    expiresAt?: Date | null;
    revokedAt?: Date | null;
    revokedReason?: string | null;
  }) {
    const email = normalizeEmail(input.email);
    const row = await this.prisma.courseEnrollment.upsert({
      where: { courseId_email: { courseId: input.courseId, email } },
      create: {
        courseId: input.courseId,
        email,
        fullName: input.fullName ?? null,
        company: input.company ?? null,
        privacyConsent: input.privacyConsent ?? true,
        howDidYouHear: input.howDidYouHear ?? null,
        attribution: (input.attribution ?? undefined) as any,
        leadSource: input.leadSource ?? null,
        status: input.status,
        source: input.source,
        accessGranted: input.accessGranted,
        grantedByStaffId: input.grantedByStaffId ?? null,
        enrolledAt: input.enrolledAt ?? null,
        expiresAt: input.expiresAt ?? null,
        revokedAt: input.revokedAt ?? null,
        revokedReason: input.revokedReason ?? null,
      },
      update: {
        ...(input.fullName !== undefined ? { fullName: input.fullName } : {}),
        ...(input.company !== undefined ? { company: input.company } : {}),
        ...(input.privacyConsent !== undefined ? { privacyConsent: input.privacyConsent } : {}),
        ...(input.howDidYouHear !== undefined ? { howDidYouHear: input.howDidYouHear } : {}),
        ...(input.attribution !== undefined ? { attribution: (input.attribution ?? undefined) as any } : {}),
        ...(input.leadSource !== undefined ? { leadSource: input.leadSource } : {}),
        status: input.status,
        source: input.source,
        accessGranted: input.accessGranted,
        ...(input.grantedByStaffId !== undefined ? { grantedByStaffId: input.grantedByStaffId } : {}),
        ...(input.enrolledAt !== undefined ? { enrolledAt: input.enrolledAt } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.revokedAt !== undefined ? { revokedAt: input.revokedAt } : {}),
        ...(input.revokedReason !== undefined ? { revokedReason: input.revokedReason } : {}),
      },
    });
    return mapEnrollment(row);
  }
}

export class PrismaPaymentRepository implements IPaymentRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findByProviderSessionId(providerSessionId: string) {
    const row = await this.prisma.coursePayment.findUnique({ where: { providerSessionId } });
    return row ? mapPayment(row) : null;
  }

  async findByPaymentIntent(paymentIntentId: string) {
    const rows = await this.prisma.coursePayment.findMany({ where: { providerPaymentIntent: paymentIntentId } });
    return rows.map(mapPayment);
  }

  async findOtherPaidPaymentByCourseAndEmail(
    courseId: string,
    email: string,
    excludeProviderSessionId: string,
    createdBefore?: Date
  ) {
    const row = await this.prisma.coursePayment.findFirst({
      where: {
        courseId,
        email: normalizeEmail(email),
        status: 'PAID',
        providerSessionId: { not: excludeProviderSessionId },
        ...(createdBefore ? { createdAt: { lt: createdBefore } } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
    return row ? mapPayment(row) : null;
  }

  async createOrUpdatePending(input: {
    enrollmentId: string;
    courseId: string;
    email: string;
    provider: string;
    environment: string;
    providerSessionId: string;
    amountMinor: number;
    currency: string;
    livemode: boolean;
  }) {
    const row = await this.prisma.coursePayment.upsert({
      where: { providerSessionId: input.providerSessionId },
      create: { ...input, email: normalizeEmail(input.email), status: 'PENDING' },
      update: { amountMinor: input.amountMinor, currency: input.currency },
    });
    return mapPayment(row);
  }

  async activatePaidEnrollmentTx(input: {
    paymentId: string;
    enrollmentId: string;
    courseId: string;
    email: string;
    providerPaymentIntent: string | null;
    amountMinor: number;
    currency: string;
    livemode: boolean;
    paidAt: Date;
    expiresAt: Date | null;
    totalVideosCount: number;
    termsAcceptedAt?: Date | null;
    termsVersion?: string | null;
  }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.coursePayment.update({
        where: { id: input.paymentId },
        data: {
          status: 'PAID',
          providerPaymentIntent: input.providerPaymentIntent,
          amountMinor: input.amountMinor,
          currency: input.currency,
          livemode: input.livemode,
          paidAt: input.paidAt,
          ...(input.termsAcceptedAt ? { termsAcceptedAt: input.termsAcceptedAt } : {}),
          ...(input.termsVersion ? { termsVersion: input.termsVersion } : {}),
        },
      });
      await tx.courseEnrollment.update({
        where: { id: input.enrollmentId },
        data: {
          status: 'ACTIVE',
          accessGranted: true,
          enrolledAt: input.paidAt,
          expiresAt: input.expiresAt,
          revokedAt: null,
          revokedReason: null,
        },
      });
      await tx.courseProgress.upsert({
        where: { enrollmentId: input.enrollmentId },
        create: {
          enrollmentId: input.enrollmentId,
          courseId: input.courseId,
          email: normalizeEmail(input.email),
          totalVideosCount: input.totalVideosCount,
          completedVideosCount: 0,
          completionPercent: 0,
        },
        update: {
          totalVideosCount: input.totalVideosCount,
        },
      });
    });
  }

  async updatePaymentAndRevokeTx(input: {
    paymentId: string;
    enrollmentId: string;
    status: PaymentStatus;
    providerPaymentIntent?: string | null;
    amountRefundedMinor?: number;
    refundedAt?: Date | null;
    revokeAccess: boolean;
    restoreAccess?: boolean;
    revokedReason?: string | null;
  }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.coursePayment.update({
        where: { id: input.paymentId },
        data: {
          status: input.status,
          ...(input.providerPaymentIntent !== undefined ? { providerPaymentIntent: input.providerPaymentIntent } : {}),
          ...(input.amountRefundedMinor !== undefined ? { amountRefundedMinor: input.amountRefundedMinor } : {}),
          ...(input.refundedAt !== undefined ? { refundedAt: input.refundedAt } : {}),
        },
      });
      if (input.revokeAccess) {
        await tx.courseEnrollment.update({
          where: { id: input.enrollmentId },
          data: {
            status: 'REVOKED',
            accessGranted: false,
            revokedAt: new Date(),
            revokedReason: input.revokedReason || 'payment_revoked',
          },
        });
      } else if (input.restoreAccess) {
        await tx.courseEnrollment.update({
          where: { id: input.enrollmentId },
          data: {
            status: 'ACTIVE',
            accessGranted: true,
            revokedAt: null,
            revokedReason: null,
          },
        });
      }
    });
  }
}

export class PrismaProgressRepository implements IProgressRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async getCourseProgress(enrollmentId: string): Promise<CourseProgressEntity | null> {
    return this.prisma.courseProgress.findUnique({ where: { enrollmentId } });
  }

  async listVideoProgress(enrollmentId: string): Promise<VideoProgressEntity[]> {
    const rows = await this.prisma.courseVideoProgress.findMany({ where: { enrollmentId } });
    return rows.map(mapVideoProgress);
  }

  async getVideoProgress(enrollmentId: string, videoId: string): Promise<VideoProgressEntity | null> {
    const row = await this.prisma.courseVideoProgress.findUnique({
      where: { enrollmentId_videoId: { enrollmentId, videoId } },
    });
    return row ? mapVideoProgress(row) : null;
  }

  async initCourseProgress(input: {
    enrollmentId: string;
    courseId: string;
    email: string;
    totalVideosCount: number;
  }): Promise<CourseProgressEntity> {
    return this.prisma.courseProgress.upsert({
      where: { enrollmentId: input.enrollmentId },
      create: {
        enrollmentId: input.enrollmentId,
        courseId: input.courseId,
        email: normalizeEmail(input.email),
        totalVideosCount: input.totalVideosCount,
      },
      update: { totalVideosCount: input.totalVideosCount },
    });
  }

  async recordPlaybackPosition(input: {
    enrollmentId: string;
    courseId: string;
    email: string;
    videoId: string;
    positionSeconds: number;
    totalVideosCount: number;
    now: Date;
  }): Promise<VideoProgressEntity> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.courseVideoProgress.findUnique({
        where: { enrollmentId_videoId: { enrollmentId: input.enrollmentId, videoId: input.videoId } },
      });
      const nextStatus = existing?.status === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS';
      const vp = await tx.courseVideoProgress.upsert({
        where: { enrollmentId_videoId: { enrollmentId: input.enrollmentId, videoId: input.videoId } },
        create: {
          enrollmentId: input.enrollmentId,
          videoId: input.videoId,
          status: nextStatus,
          lastPositionSeconds: input.positionSeconds,
          lastAccessedAt: input.now,
        },
        update: {
          status: nextStatus,
          lastPositionSeconds: input.positionSeconds,
          lastAccessedAt: input.now,
        },
      });
      await tx.courseProgress.upsert({
        where: { enrollmentId: input.enrollmentId },
        create: {
          enrollmentId: input.enrollmentId,
          courseId: input.courseId,
          email: normalizeEmail(input.email),
          lastVideoId: input.videoId,
          totalVideosCount: input.totalVideosCount,
          lastAccessedAt: input.now,
        },
        update: {
          lastVideoId: input.videoId,
          totalVideosCount: input.totalVideosCount,
          lastAccessedAt: input.now,
        },
      });
      return mapVideoProgress(vp);
    });
  }

  async completeVideoAndRecalculate(input: {
    enrollmentId: string;
    courseId: string;
    email: string;
    videoId: string;
    publishedVideoIds: string[];
    now: Date;
  }): Promise<CourseProgressEntity> {
    return this.prisma.$transaction(async (tx) => {
      await tx.courseVideoProgress.upsert({
        where: { enrollmentId_videoId: { enrollmentId: input.enrollmentId, videoId: input.videoId } },
        create: {
          enrollmentId: input.enrollmentId,
          videoId: input.videoId,
          status: 'COMPLETED',
          completedAt: input.now,
          lastAccessedAt: input.now,
        },
        update: {
          status: 'COMPLETED',
          completedAt: input.now,
          lastAccessedAt: input.now,
        },
      });

      const completedCount = await tx.courseVideoProgress.count({
        where: {
          enrollmentId: input.enrollmentId,
          videoId: { in: input.publishedVideoIds },
          status: 'COMPLETED',
        },
      });
      const total = input.publishedVideoIds.length;
      const pct = calculateCompletionPercent(completedCount, total);

      return tx.courseProgress.upsert({
        where: { enrollmentId: input.enrollmentId },
        create: {
          enrollmentId: input.enrollmentId,
          courseId: input.courseId,
          email: normalizeEmail(input.email),
          lastVideoId: input.videoId,
          completedVideosCount: completedCount,
          totalVideosCount: total,
          completionPercent: pct,
          lastAccessedAt: input.now,
          completedAt: pct === 100 ? input.now : null,
        },
        update: {
          lastVideoId: input.videoId,
          completedVideosCount: completedCount,
          totalVideosCount: total,
          completionPercent: pct,
          lastAccessedAt: input.now,
          completedAt: pct === 100 ? input.now : null,
        },
      });
    });
  }
}

export class PrismaOtpRepository implements IOtpRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findLatestByEmail(email: string): Promise<OtpVerificationEntity | null> {
    return this.prisma.courseOtpVerification.findFirst({
      where: { email: normalizeEmail(email) },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createAndInvalidatePrevious(input: {
    email: string;
    codeHash: string;
    expiresAt: Date;
    maxAttempts: number;
    requestedIpHash: string | null;
  }): Promise<OtpVerificationEntity> {
    const email = normalizeEmail(input.email);
    return this.prisma.$transaction(async (tx) => {
      await tx.courseOtpVerification.updateMany({
        where: { email, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      return tx.courseOtpVerification.create({
        data: {
          email,
          codeHash: input.codeHash,
          expiresAt: input.expiresAt,
          maxAttempts: input.maxAttempts,
          requestedIpHash: input.requestedIpHash,
        },
      });
    });
  }

  async incrementAttempt(otpId: string): Promise<void> {
    await this.prisma.courseOtpVerification.update({
      where: { id: otpId },
      data: { attemptCount: { increment: 1 } },
    });
  }

  async consumeOtpAndCreateSessionTx(input: {
    otpId: string;
    email: string;
    tokenHash: string;
    expiresAt: Date;
    ipHash: string | null;
    userAgentHash: string | null;
  }): Promise<CourseSessionEntity | null> {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.courseOtpVerification.updateMany({
        where: {
          id: input.otpId,
          consumedAt: null,
          expiresAt: { gt: now },
        },
        data: { consumedAt: now },
      });
      if (updated.count === 0) return null;

      return tx.courseSession.create({
        data: {
          email: normalizeEmail(input.email),
          tokenHash: input.tokenHash,
          expiresAt: input.expiresAt,
          ipHash: input.ipHash,
          userAgentHash: input.userAgentHash,
          lastSeenAt: now,
        },
      });
    });
  }
}

export class PrismaSessionRepository implements ISessionRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findByTokenHash(tokenHash: string): Promise<CourseSessionEntity | null> {
    return this.prisma.courseSession.findUnique({ where: { tokenHash } });
  }

  async touchLastSeen(sessionId: string, now: Date): Promise<void> {
    // Only updates lastSeenAt; NEVER extends expiresAt (fixed 7-day session).
    await this.prisma.courseSession.update({
      where: { id: sessionId },
      data: { lastSeenAt: now },
    });
  }

  async revokeSession(sessionId: string, reason: string, now: Date): Promise<void> {
    await this.prisma.courseSession.update({
      where: { id: sessionId },
      data: { revokedAt: now, revokedReason: reason },
    });
  }

  async createSession(input: {
    email: string;
    tokenHash: string;
    expiresAt: Date;
    ipHash: string | null;
    userAgentHash: string | null;
  }): Promise<CourseSessionEntity> {
    const now = new Date();
    return this.prisma.courseSession.create({
      data: {
        email: normalizeEmail(input.email),
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
        ipHash: input.ipHash,
        userAgentHash: input.userAgentHash,
        lastSeenAt: now,
      },
    });
  }
}

function safeParseJsonRecord(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapResetWorkbookRow(row: any): ResetWorkbookState {
  return {
    id: row.id,
    courseKey: row.courseKey,
    submissionRef: row.submissionRef,
    email: row.email,
    fullName: row.fullName,
    company: row.company,
    status: row.status,
    currentStage: row.currentStage,
    formData: safeParseJsonRecord(row.formData),
    personalNotes: safeParseJsonRecord(row.personalNotes),
    lastSavedAt: row.lastSavedAt,
    submittedAt: row.submittedAt ?? null,
  };
}

export class PrismaResetWorkbookRepository implements IResetWorkbookRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findByEmail(courseKey: string, email: string): Promise<ResetWorkbookState | null> {
    const cleanEmail = normalizeEmail(email);
    const row = await this.prisma.masterclassWorkbookSubmission.findFirst({
      where: {
        courseKey,
        email: { equals: cleanEmail, mode: 'insensitive' },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return row ? mapResetWorkbookRow(row) : null;
  }

  async upsertByEmail(input: {
    courseKey: string;
    email: string;
    fullName?: string;
    company?: string;
    status: string;
    currentStage: number;
    formData: Record<string, unknown>;
    personalNotes: Record<string, unknown>;
    submittedAt?: Date | null;
  }): Promise<ResetWorkbookState> {
    const cleanEmail = normalizeEmail(input.email);
    const now = new Date();
    const serializedFormData = JSON.stringify(input.formData || {});
    const serializedNotes = JSON.stringify(input.personalNotes || {});

    const existing = await this.prisma.masterclassWorkbookSubmission.findFirst({
      where: {
        courseKey: input.courseKey,
        email: { equals: cleanEmail, mode: 'insensitive' },
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (existing) {
      const updated = await this.prisma.masterclassWorkbookSubmission.update({
        where: { id: existing.id },
        data: {
          fullName: input.fullName || existing.fullName,
          company: input.company || existing.company,
          status: input.status,
          currentStage: input.currentStage,
          formData: serializedFormData,
          personalNotes: serializedNotes,
          lastSavedAt: now,
          ...(input.submittedAt !== undefined ? { submittedAt: input.submittedAt } : {}),
        },
      });
      return mapResetWorkbookRow(updated);
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const ref = `RBD-${now.getUTCFullYear()}-${randomInt(1000, 9999)}`;
      try {
        const created = await this.prisma.masterclassWorkbookSubmission.create({
          data: {
            courseKey: input.courseKey,
            submissionRef: ref,
            email: cleanEmail,
            fullName: input.fullName || 'Reset Participant',
            company: input.company || 'Reset by Discipline',
            status: input.status,
            currentStage: input.currentStage,
            formData: serializedFormData,
            personalNotes: serializedNotes,
            lastSavedAt: now,
            submittedAt: input.submittedAt ?? null,
          },
        });
        return mapResetWorkbookRow(created);
      } catch (err: any) {
        if (err?.code === 'P2002' && attempt < 4) {
          continue;
        }
        throw err;
      }
    }

    throw new Error('Failed to create Reset by Discipline workbook submission.');
  }
}
