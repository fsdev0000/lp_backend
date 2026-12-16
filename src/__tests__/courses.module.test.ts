import express from 'express';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { createCoursesModule } from '../modules/courses/container';
import {
  CourseEntity,
  CourseProgressEntity,
  CourseResourceEntity,
  CourseSectionEntity,
  CourseSessionEntity,
  CourseVideoEntity,
  EnrollmentEntity,
  OtpVerificationEntity,
  PaymentEntity,
  StaffActor,
  VideoProgressEntity,
} from '../modules/courses/domain/entities/types';
import {
  ICourseRepository,
  IEnrollmentRepository,
  IOtpRepository,
  IPaymentRepository,
  IProgressRepository,
  IResetWorkbookRepository,
  ISessionRepository,
  ResetWorkbookState,
} from '../modules/courses/domain/repositories/interfaces';
import {
  IEmailDeliveryAdapter,
  IGhlAdapter,
  IPaymentAdapter,
  IResetAfterCourseAdapter,
  IStaffAuthAdapter,
  IStorageAdapter,
  IVideoProviderAdapter,
  MediaStreamResult,
} from '../modules/courses/application/adapters/interfaces';
import { CoursesModuleConfig } from '../modules/courses/config/courses.config';
import { NotFoundError, SlotTakenError } from '../modules/courses/domain/errors/CourseDomainError';
import { calculateCompletionPercent, normalizeEmail } from '../modules/courses/domain/rules/courseRules';
import { renderWorksheetReviewHtml } from '../services/masterclassService';
import { generateMasterclassWorksheetPdf } from '../services/masterclassPdfService';
import {
  buildCoursePurchaseReceiptEmailHtml,
  formatCoursePaymentAmount,
  isOfficialStripeReceiptUrl,
  SmtpEmailAdapter,
} from '../modules/courses/infrastructure/adapters/hostAdapters';

function createInMemoryHarness() {
  const courses = new Map<string, CourseEntity>();
  const sections = new Map<string, CourseSectionEntity>();
  const videos = new Map<string, CourseVideoEntity>();
  const resources = new Map<string, CourseResourceEntity>();
  const enrollments = new Map<string, EnrollmentEntity>();
  const payments = new Map<string, PaymentEntity>();
  const courseProgress = new Map<string, CourseProgressEntity>();
  const videoProgress = new Map<string, VideoProgressEntity>();
  const otps: OtpVerificationEntity[] = [];
  const sessions = new Map<string, CourseSessionEntity>();
  const resetWorkbooks = new Map<string, ResetWorkbookState>();
  const consentAuditLogs: Array<{ id: string; email: string; consentTextVersion: string; acceptedAt: Date }> = [];
  const scheduledReminders: Array<{
    id: string;
    email: string;
    locale: 'en' | 'nl';
    sendAt: Date;
    reviewUrl: string;
    status: 'pending' | 'cancelled';
  }> = [];
  const planEmails: Array<{ email: string; locale: 'en' | 'nl'; pdfSize: number }> = [];
  const resetBookings: Array<{
    bookingId: string;
    bookingRef: string;
    courseKey: string;
    sessionType: string;
    email: string;
    slotStart: string;
    topic: string;
    goal: string;
  }> = [];
  const bookingEmails: Array<{ kind: 'participant' | 'lionel'; to: string; bookingRef: string; payload: any }> = [];
  const sentOtpCodes: Array<{ to: string; code: string }> = [];
  const sentConfirmations: Array<{
    to: string;
    fullName?: string | null;
    courseTitle: string;
    courseSlug?: string;
    courseUrl?: string;
    amountMinor?: number | null;
    currency?: string | null;
    paidAt?: Date | null;
    transactionId?: string | null;
    receiptNumber?: string | null;
    receiptUrl?: string | null;
    sendInternalCopy?: boolean;
  }> = [];

  const courseRepo: ICourseRepository = {
    async listPublic({ workspaceId, page, limit }) {
      const filtered = [...courses.values()].filter(
        (c) => c.status === 'PUBLISHED' && c.visibility === 'PUBLIC' && (!workspaceId || c.workspaceId === workspaceId)
      );
      return {
        items: filtered.slice((page - 1) * limit, page * limit),
        total: filtered.length,
      };
    },
    async listAllForAdmin(workspaceId) {
      return [...courses.values()].filter((c) => !workspaceId || c.workspaceId === workspaceId);
    },
    async findById(id) {
      return courses.get(id) ?? null;
    },
    async findBySlug(slug) {
      return [...courses.values()].find((c) => c.slug === slug) ?? null;
    },
    async createCourse(input) {
      const now = new Date();
      const row: CourseEntity = {
        id: randomUUID(),
        workspaceId: input.workspaceId,
        slug: input.slug,
        title: input.title,
        subtitle: input.subtitle ?? null,
        description: input.description,
        thumbnailStorageKey: input.thumbnailStorageKey ?? null,
        coverStorageKey: input.coverStorageKey ?? null,
        priceMinor: input.priceMinor,
        currency: input.currency,
        accessType: input.accessType,
        accessDurationDays: input.accessDurationDays ?? null,
        stripeProductId: input.stripeProductId ?? null,
        stripePriceIdTest: input.stripePriceIdTest ?? null,
        stripePriceIdLive: input.stripePriceIdLive ?? null,
        status: 'DRAFT',
        visibility: input.visibility,
        publishedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      courses.set(row.id, row);
      return row;
    },
    async updateCourse(id, patch) {
      const cur = courses.get(id)!;
      const updated = { ...cur, ...patch, updatedAt: new Date() };
      courses.set(id, updated);
      return updated;
    },
    async listSections(courseId, publishedOnly = false) {
      return [...sections.values()]
        .filter((s) => s.courseId === courseId && (!publishedOnly || s.isPublished))
        .sort((a, b) => a.sortOrder - b.sortOrder);
    },
    async findSectionById(id) {
      return sections.get(id) ?? null;
    },
    async createSection(input) {
      const now = new Date();
      const row: CourseSectionEntity = {
        id: randomUUID(),
        courseId: input.courseId,
        sectionKey: input.sectionKey,
        title: input.title,
        description: input.description ?? null,
        sortOrder: input.sortOrder,
        isPublished: input.isPublished ?? true,
        createdAt: now,
        updatedAt: now,
      };
      sections.set(row.id, row);
      return row;
    },
    async updateSection(id, patch) {
      const cur = sections.get(id)!;
      const updated = { ...cur, ...patch, updatedAt: new Date() };
      sections.set(id, updated);
      return updated;
    },
    async listVideos(courseId, publishedOnly = false) {
      return [...videos.values()]
        .filter((v) => v.courseId === courseId && (!publishedOnly || v.isPublished))
        .sort((a, b) => a.sortOrder - b.sortOrder);
    },
    async findVideoById(id) {
      return videos.get(id) ?? null;
    },
    async createVideo(input) {
      const now = new Date();
      const row: CourseVideoEntity = {
        id: randomUUID(),
        sectionId: input.sectionId,
        courseId: input.courseId,
        videoKey: input.videoKey,
        title: input.title,
        description: input.description ?? null,
        videoProvider: input.videoProvider,
        providerVideoRef: input.providerVideoRef,
        thumbnailStorageKey: input.thumbnailStorageKey ?? null,
        durationSeconds: input.durationSeconds,
        sortOrder: input.sortOrder,
        isPreview: input.isPreview ?? false,
        isPublished: input.isPublished ?? true,
        createdAt: now,
        updatedAt: now,
      };
      videos.set(row.id, row);
      return row;
    },
    async updateVideo(id, patch) {
      const cur = videos.get(id)!;
      const updated = { ...cur, ...patch, updatedAt: new Date() };
      videos.set(id, updated);
      return updated;
    },
    async deleteVideo(id) {
      videos.delete(id);
    },
    async listResources(courseId) {
      return [...resources.values()].filter((r) => r.courseId === courseId);
    },
    async createResource(input) {
      const now = new Date();
      const row: CourseResourceEntity = {
        id: randomUUID(),
        courseId: input.courseId,
        videoId: input.videoId ?? null,
        title: input.title,
        resourceType: input.resourceType,
        storageKey: input.storageKey ?? null,
        externalUrl: input.externalUrl ?? null,
        sortOrder: input.sortOrder,
        createdAt: now,
        updatedAt: now,
      };
      resources.set(row.id, row);
      return row;
    },
  };

  const enrollmentRepo: IEnrollmentRepository = {
    async findByCourseAndEmail(courseId, email) {
      const clean = normalizeEmail(email);
      return [...enrollments.values()].find((e) => e.courseId === courseId && e.email === clean) ?? null;
    },
    async findById(id) {
      return enrollments.get(id) ?? null;
    },
    async listActiveByEmail(email) {
      const clean = normalizeEmail(email);
      return [...enrollments.values()]
        .filter((e) => e.email === clean && e.accessGranted && e.status === 'ACTIVE')
        .map((enrollment) => ({ enrollment, course: courses.get(enrollment.courseId)! }));
    },
    async upsertEnrollment(input) {
      const clean = normalizeEmail(input.email);
      const existing = [...enrollments.values()].find(
        (e) => e.courseId === input.courseId && e.email === clean
      );
      const now = new Date();
      const row: EnrollmentEntity = existing
        ? {
            ...existing,
            ...input,
            email: clean,
            privacyConsent: input.privacyConsent ?? existing.privacyConsent,
            howDidYouHear: input.howDidYouHear ?? existing.howDidYouHear,
            attribution: input.attribution ?? existing.attribution,
            leadSource: input.leadSource ?? existing.leadSource,
            updatedAt: now,
          }
        : {
            id: randomUUID(),
            courseId: input.courseId,
            email: clean,
            fullName: input.fullName ?? null,
            company: input.company ?? null,
            privacyConsent: input.privacyConsent ?? true,
            howDidYouHear: input.howDidYouHear ?? null,
            attribution: input.attribution ?? null,
            leadSource: input.leadSource ?? null,
            status: input.status,
            source: input.source,
            accessGranted: input.accessGranted,
            grantedByStaffId: input.grantedByStaffId ?? null,
            enrolledAt: input.enrolledAt ?? null,
            expiresAt: input.expiresAt ?? null,
            revokedAt: input.revokedAt ?? null,
            revokedReason: input.revokedReason ?? null,
            createdAt: now,
            updatedAt: now,
          };
      enrollments.set(row.id, row);
      return row;
    },
  };

  let lastPaymentCreatedAtMs = 0;
  const paymentRepo: IPaymentRepository = {
    async findByProviderSessionId(sid) {
      return [...payments.values()].find((p) => p.providerSessionId === sid) ?? null;
    },
    async findByPaymentIntent(pi) {
      return [...payments.values()].filter((p) => p.providerPaymentIntent === pi);
    },
    async findOtherPaidPaymentByCourseAndEmail(courseId, email, excludeProviderSessionId, createdBefore) {
      const clean = normalizeEmail(email);
      return (
        [...payments.values()].find(
          (p) =>
            p.courseId === courseId &&
            normalizeEmail(p.email) === clean &&
            p.status === 'PAID' &&
            p.providerSessionId !== excludeProviderSessionId &&
            (!createdBefore || p.createdAt.getTime() < createdBefore.getTime())
        ) ?? null
      );
    },
    async createOrUpdatePending(input) {
      const existing = [...payments.values()].find((p) => p.providerSessionId === input.providerSessionId);
      const nowMs = Math.max(Date.now(), lastPaymentCreatedAtMs + 1);
      lastPaymentCreatedAtMs = nowMs;
      const now = new Date(nowMs);
      const row: PaymentEntity = existing
        ? { ...existing, amountMinor: input.amountMinor, currency: input.currency, updatedAt: now }
        : {
            id: randomUUID(),
            enrollmentId: input.enrollmentId,
            courseId: input.courseId,
            email: normalizeEmail(input.email),
            provider: input.provider,
            environment: input.environment,
            providerSessionId: input.providerSessionId,
            providerPaymentIntent: null,
            status: 'PENDING',
            amountMinor: input.amountMinor,
            amountRefundedMinor: 0,
            currency: input.currency,
            livemode: input.livemode,
            paidAt: null,
            refundedAt: null,
            createdAt: now,
            updatedAt: now,
          };
      payments.set(row.id, row);
      return row;
    },
    async activatePaidEnrollmentTx(input) {
      const pay = payments.get(input.paymentId)!;
      payments.set(pay.id, {
        ...pay,
        status: 'PAID',
        providerPaymentIntent: input.providerPaymentIntent,
        paidAt: input.paidAt,
      });
      const enr = enrollments.get(input.enrollmentId)!;
      enrollments.set(enr.id, {
        ...enr,
        status: 'ACTIVE',
        accessGranted: true,
        enrolledAt: input.paidAt,
        expiresAt: input.expiresAt,
      });
      if (!courseProgress.has(enr.id)) {
        const now = new Date();
        courseProgress.set(enr.id, {
          id: randomUUID(),
          enrollmentId: enr.id,
          courseId: input.courseId,
          email: input.email,
          lastVideoId: null,
          completedVideosCount: 0,
          totalVideosCount: input.totalVideosCount,
          completionPercent: 0,
          lastAccessedAt: null,
          completedAt: null,
          createdAt: now,
          updatedAt: now,
        });
      }
    },
    async updatePaymentAndRevokeTx(input) {
      const pay = payments.get(input.paymentId)!;
      payments.set(pay.id, {
        ...pay,
        status: input.status,
        ...(input.providerPaymentIntent !== undefined ? { providerPaymentIntent: input.providerPaymentIntent } : {}),
      });
      const enr = enrollments.get(input.enrollmentId)!;
      if (input.revokeAccess) {
        enrollments.set(enr.id, {
          ...enr,
          status: 'REVOKED',
          accessGranted: false,
          revokedAt: new Date(),
          revokedReason: input.revokedReason ?? 'revoked',
        });
      } else if (input.restoreAccess) {
        enrollments.set(enr.id, {
          ...enr,
          status: 'ACTIVE',
          accessGranted: true,
          revokedAt: null,
          revokedReason: null,
        });
      }
    },
  };

  const progressRepo: IProgressRepository = {
    async getCourseProgress(enrollmentId) {
      return courseProgress.get(enrollmentId) ?? null;
    },
    async listVideoProgress(enrollmentId) {
      return [...videoProgress.values()].filter((v) => v.enrollmentId === enrollmentId);
    },
    async getVideoProgress(enrollmentId, videoId) {
      return videoProgress.get(`${enrollmentId}:${videoId}`) ?? null;
    },
    async initCourseProgress(input) {
      const now = new Date();
      const row: CourseProgressEntity = {
        id: randomUUID(),
        enrollmentId: input.enrollmentId,
        courseId: input.courseId,
        email: input.email,
        lastVideoId: null,
        completedVideosCount: 0,
        totalVideosCount: input.totalVideosCount,
        completionPercent: 0,
        lastAccessedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      courseProgress.set(input.enrollmentId, row);
      return row;
    },
    async recordPlaybackPosition(input) {
      const key = `${input.enrollmentId}:${input.videoId}`;
      const existing = videoProgress.get(key);
      const row: VideoProgressEntity = {
        id: existing?.id ?? randomUUID(),
        enrollmentId: input.enrollmentId,
        videoId: input.videoId,
        status: existing?.status === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS',
        lastPositionSeconds: input.positionSeconds,
        completedAt: existing?.completedAt ?? null,
        lastAccessedAt: input.now,
        createdAt: existing?.createdAt ?? input.now,
        updatedAt: input.now,
      };
      videoProgress.set(key, row);
      const cp = courseProgress.get(input.enrollmentId);
      if (cp) {
        courseProgress.set(input.enrollmentId, {
          ...cp,
          lastVideoId: input.videoId,
          totalVideosCount: input.totalVideosCount,
          lastAccessedAt: input.now,
        });
      }
      return row;
    },
    async completeVideoAndRecalculate(input) {
      const key = `${input.enrollmentId}:${input.videoId}`;
      const existing = videoProgress.get(key);
      videoProgress.set(key, {
        id: existing?.id ?? randomUUID(),
        enrollmentId: input.enrollmentId,
        videoId: input.videoId,
        status: 'COMPLETED',
        lastPositionSeconds: existing?.lastPositionSeconds ?? 0,
        completedAt: input.now,
        lastAccessedAt: input.now,
        createdAt: existing?.createdAt ?? input.now,
        updatedAt: input.now,
      });

      const completedCount = [...videoProgress.values()].filter(
        (vp) =>
          vp.enrollmentId === input.enrollmentId &&
          input.publishedVideoIds.includes(vp.videoId) &&
          vp.status === 'COMPLETED'
      ).length;
      const total = input.publishedVideoIds.length;
      const pct = calculateCompletionPercent(completedCount, total);
      const cp = courseProgress.get(input.enrollmentId)!;
      const updated: CourseProgressEntity = {
        ...cp,
        lastVideoId: input.videoId,
        completedVideosCount: completedCount,
        totalVideosCount: total,
        completionPercent: pct,
        lastAccessedAt: input.now,
        completedAt: pct === 100 ? input.now : null,
      };
      courseProgress.set(input.enrollmentId, updated);
      return updated;
    },
  };

  const otpRepo: IOtpRepository = {
    async findLatestByEmail(email) {
      const clean = normalizeEmail(email);
      const matching = otps.filter((o) => o.email === clean);
      return matching[matching.length - 1] ?? null;
    },
    async createAndInvalidatePrevious(input) {
      const clean = normalizeEmail(input.email);
      otps.forEach((o) => {
        if (o.email === clean && !o.consumedAt) o.consumedAt = new Date();
      });
      const row: OtpVerificationEntity = {
        id: randomUUID(),
        email: clean,
        codeHash: input.codeHash,
        expiresAt: input.expiresAt,
        attemptCount: 0,
        maxAttempts: input.maxAttempts,
        consumedAt: null,
        requestedIpHash: input.requestedIpHash,
        createdAt: new Date(),
      };
      otps.push(row);
      return row;
    },
    async incrementAttempt(otpId) {
      const row = otps.find((o) => o.id === otpId);
      if (row) row.attemptCount += 1;
    },
    async consumeOtpAndCreateSessionTx(input) {
      const row = otps.find((o) => o.id === input.otpId && !o.consumedAt && o.expiresAt.getTime() > Date.now());
      if (!row) return null;
      row.consumedAt = new Date();
      const sess: CourseSessionEntity = {
        id: randomUUID(),
        email: normalizeEmail(input.email),
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
        revokedAt: null,
        revokedReason: null,
        ipHash: input.ipHash,
        userAgentHash: input.userAgentHash,
        lastSeenAt: new Date(),
        createdAt: new Date(),
      };
      sessions.set(sess.tokenHash, sess);
      return sess;
    },
  };

  const repoCalls = {
    sessionFindByTokenHash: 0,
    courseFindVideoById: 0,
    enrollmentFindByCourseAndEmail: 0,
  };
  const baseCourseRepoFindVideoById = courseRepo.findVideoById.bind(courseRepo);
  courseRepo.findVideoById = async (videoId: string) => {
    repoCalls.courseFindVideoById += 1;
    return baseCourseRepoFindVideoById(videoId);
  };
  const baseEnrollmentFindByCourseAndEmail = enrollmentRepo.findByCourseAndEmail.bind(enrollmentRepo);
  enrollmentRepo.findByCourseAndEmail = async (courseId: string, email: string) => {
    repoCalls.enrollmentFindByCourseAndEmail += 1;
    return baseEnrollmentFindByCourseAndEmail(courseId, email);
  };

  const sessionRepo: ISessionRepository = {
    async findByTokenHash(tokenHash) {
      repoCalls.sessionFindByTokenHash += 1;
      return sessions.get(tokenHash) ?? null;
    },
    async touchLastSeen(sessionId, now) {
      for (const s of sessions.values()) {
        if (s.id === sessionId) s.lastSeenAt = now;
      }
    },
    async revokeSession(sessionId, reason, now) {
      for (const s of sessions.values()) {
        if (s.id === sessionId) {
          s.revokedAt = now;
          s.revokedReason = reason;
        }
      }
    },
    async createSession(input) {
      const sess: CourseSessionEntity = {
        id: randomUUID(),
        email: normalizeEmail(input.email),
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
        revokedAt: null,
        revokedReason: null,
        ipHash: input.ipHash,
        userAgentHash: input.userAgentHash,
        lastSeenAt: new Date(),
        createdAt: new Date(),
      };
      sessions.set(sess.tokenHash, sess);
      return sess;
    },
  };

  const config: CoursesModuleConfig = {
    otpSecret: 'test-otp-secret-key',
    otpTtlSeconds: 300,
    otpMaxAttempts: 5,
    otpResendCooldownSeconds: 60,
    sessionDays: 7,
    cookieName: 'lp_course_session',
    videoUrlTtlSeconds: 21600,
    storageBucket: 'masterclass',
    ghlSyncEnabled: false,
    frontendUrl: 'https://leadersperformance.ae',
    isProduction: false,
    mediaAuthCacheTtlMs: 60_000,
  };

  const refundFailedAlerts: Array<Record<string, unknown>> = [];
  const emailAdapter: IEmailDeliveryAdapter = {
    async sendOtpCodeEmail({ to, code }) {
      sentOtpCodes.push({ to, code });
    },
    async sendEnrollmentConfirmationEmail(payload) {
      sentConfirmations.push(payload);
    },
    async sendDuplicateRefundFailedAlert(payload) {
      refundFailedAlerts.push(payload as unknown as Record<string, unknown>);
    },
  };

  const MOCK_VIDEO_BYTES = Buffer.from('0123456789ABCDEF');
  const MOCK_IMAGE_BYTES = Buffer.from('FAKEJPEGDATA1234');

  function streamMockBuffer(
    buf: Buffer,
    contentType: string,
    range?: string,
    method?: 'GET' | 'HEAD'
  ): MediaStreamResult {
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
        if (start >= buf.length || start > end) {
          return {
            status: 416,
            contentType: 'application/octet-stream',
            contentRange: `bytes */${buf.length}`,
            acceptRanges: 'bytes',
            body: null,
          };
        }
        const slice = buf.subarray(start, end + 1);
        return {
          status: 206,
          contentType,
          contentLength: String(slice.length),
          contentRange: `bytes ${start}-${end}/${buf.length}`,
          acceptRanges: 'bytes',
          body: method === 'HEAD' ? null : Readable.from(slice),
        };
      }
    }
    return {
      status: 200,
      contentType,
      contentLength: String(buf.length),
      acceptRanges: 'bytes',
      body: method === 'HEAD' ? null : Readable.from(buf),
    };
  }

  const videoAdapter: IVideoProviderAdapter = {
    providerName: 'mock',
    async getSignedPlaybackUrl({ providerVideoRef, ttlSeconds }) {
      if (providerVideoRef.includes('__missing__')) {
        throw new NotFoundError('Course video asset is currently unavailable.');
      }
      return {
        url: `https://signed.example.com/${providerVideoRef}?ttl=${ttlSeconds}`,
        expiresAt: new Date(Date.now() + ttlSeconds * 1000),
      };
    },
    async openVideoStream({ providerVideoRef, range, method }) {
      if (providerVideoRef.includes('__missing__')) {
        throw new NotFoundError('Course video asset is currently unavailable.');
      }
      return streamMockBuffer(MOCK_VIDEO_BYTES, 'video/mp4', range, method);
    },
  };

  const storageAdapter: IStorageAdapter = {
    async getSignedAssetUrl(key, ttlSeconds) {
      return `https://signed.example.com/asset/${key}?ttl=${ttlSeconds}`;
    },
    async openAssetStream({ storageKey, range, method }) {
      if (!storageKey || storageKey.includes('__missing__')) {
        throw new NotFoundError('Course asset is currently unavailable.');
      }
      const contentType = storageKey.toLowerCase().endsWith('.jpg') ? 'image/jpeg' : 'image/webp';
      return streamMockBuffer(MOCK_IMAGE_BYTES, contentType, range, method);
    },
    async putAsset() {},
  };

  const checkoutCalls: Array<Record<string, unknown>> = [];
  const refundCalls: Array<{ paymentIntentId: string; reason?: string }> = [];
  let shouldFailRefund = false;
  const ghlTagCalls: Array<Record<string, unknown>> = [];
  const mockRetrievedSessions = new Map<string, any>();

  const paymentAdapter: IPaymentAdapter = {
    isLiveMode: () => false,
    isPurchaseLivemodeAllowed: () => true,
    async createCheckoutSession(input) {
      checkoutCalls.push(input as unknown as Record<string, unknown>);
      const suffix = input.enrollmentId || `guest_${checkoutCalls.length}`;
      return {
        providerSessionId: `cs_test_${suffix}`,
        checkoutUrl: `https://checkout.stripe.com/pay/cs_test_${suffix}`,
        livemode: false,
      };
    },
    async retrieveCheckoutSession(sessionId) {
      return mockRetrievedSessions.get(sessionId) ?? null;
    },
    async refundPaymentIntent(paymentIntentId, reason) {
      refundCalls.push({ paymentIntentId, reason });
      if (shouldFailRefund) {
        return { refunded: false, refundId: null, status: null };
      }
      return {
        refunded: true,
        refundId: `re_mock_${refundCalls.length}`,
        status: 'succeeded',
      };
    },
  };

  const staffAuthAdapter: IStaffAuthAdapter = {
    async verifyAdminRequest(headers) {
      if (headers['x-staff-token'] === 'lionel-admin') {
        const actor: StaffActor = {
          id: 'staff-lionel',
          email: 'lionel@leadersperformance.ae',
          name: 'Lionel Eersteling',
          role: 'super_admin',
          workspaces: ['leaders_performance', 'lionel_eersteling'],
        };
        return actor;
      }
      return null;
    },
  };

  const ghlAdapter: IGhlAdapter = {
    async tagCoursePurchaser(input) {
      ghlTagCalls.push(input as unknown as Record<string, unknown>);
    },
  };

  const resetAfterCourseAdapter: IResetAfterCourseAdapter = {
    async recordPlanConsentAudit(input) {
      const id = randomUUID();
      consentAuditLogs.push({
        id,
        email: normalizeEmail(input.email),
        consentTextVersion: input.consentTextVersion,
        acceptedAt: input.acceptedAt,
      });
      return { id };
    },
    async sendPlanEmailWithPdf(input) {
      planEmails.push({
        email: normalizeEmail(input.email),
        locale: input.locale,
        pdfSize: input.pdfBuffer.length,
      });
    },
    async upsertDay30Reminder(input) {
      const email = normalizeEmail(input.email);
      const sendAt = new Date(input.generatedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
      const reviewUrl = `https://leadersperformance.ae${input.locale === 'nl' ? '/nl' : ''}/courses/reset-by-discipline/30-day-plan/day-30-review`;
      const pending = scheduledReminders.find((r) => r.email === email && r.status === 'pending');
      if (pending) {
        pending.sendAt = sendAt;
        pending.locale = input.locale;
        pending.reviewUrl = reviewUrl;
        return { scheduledEmailId: pending.id, sendAt, reviewUrl };
      }
      const id = randomUUID();
      scheduledReminders.push({
        id,
        email,
        locale: input.locale,
        sendAt,
        reviewUrl,
        status: 'pending',
      });
      return { scheduledEmailId: id, sendAt, reviewUrl };
    },
    async cancelPendingDay30Reminders(email) {
      const clean = normalizeEmail(email);
      let count = 0;
      for (const r of scheduledReminders) {
        if (r.email === clean && r.status === 'pending') {
          r.status = 'cancelled';
          count += 1;
        }
      }
      return count;
    },
    async getNext7DaysSlots() {
      const tomorrow = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
      const ymd = tomorrow.toISOString().slice(0, 10);
      return [
        {
          slotStart: `${ymd}T13:30:00+04:00`,
          slotEnd: `${ymd}T14:15:00+04:00`,
          startIso: `${ymd}T09:30:00.000Z`,
          endIso: `${ymd}T10:15:00.000Z`,
          date: ymd,
          displayLabel: `${ymd} • 1:30 PM – 2:15 PM GST`,
          durationMinutes: 45,
          timezone: 'Asia/Dubai',
        },
      ].filter((slot) => !resetBookings.some((b) => b.slotStart === slot.slotStart));
    },
    async bookBusinessSession(input) {
      if (resetBookings.some((b) => b.slotStart === input.slotStart)) {
        throw new SlotTakenError();
      }
      const bookingId = randomUUID();
      const bookingRef = `RBD-BK-2026-${1000 + resetBookings.length}`;
      resetBookings.push({
        bookingId,
        bookingRef,
        courseKey: 'reset-by-discipline',
        sessionType: 'business_session',
        email: normalizeEmail(input.email),
        slotStart: input.slotStart,
        topic: input.topic,
        goal: input.goal,
      });
      bookingEmails.push({
        kind: 'participant',
        to: normalizeEmail(input.email),
        bookingRef,
        payload: { slotStart: input.slotStart, courseName: 'Reset by Discipline' },
      });
      bookingEmails.push({
        kind: 'lionel',
        to: 'info@leadersperformance.ae',
        bookingRef,
        payload: {
          fullName: input.fullName,
          company: input.company,
          topic: input.topic,
          goal: input.goal,
          reviewAnswers: input.reviewAnswers,
        },
      });
      return {
        bookingId,
        bookingRef,
        ghlAppointmentId: `ghl_appt_${bookingRef}`,
        slotStart: input.slotStart,
        slotTime: `${input.slotStart.slice(0, 10)} at 1:30 PM – 2:15 PM (Dubai Time)`,
        meetingLink: 'https://zoom.us/j/7114427991',
      };
    },
  };

  const resetWorkbookRepo: IResetWorkbookRepository = {
    async findByEmail(courseKey, email) {
      const clean = normalizeEmail(email);
      return resetWorkbooks.get(`${courseKey}:${clean}`) ?? null;
    },
    async upsertByEmail(input) {
      const clean = normalizeEmail(input.email);
      const key = `${input.courseKey}:${clean}`;
      const existing = resetWorkbooks.get(key);
      const now = new Date();
      const row: ResetWorkbookState = {
        id: existing?.id ?? randomUUID(),
        courseKey: input.courseKey,
        submissionRef: existing?.submissionRef ?? `RBD-2026-${Math.floor(1000 + Math.random() * 8999)}`,
        email: clean,
        fullName: input.fullName || existing?.fullName || 'Reset Participant',
        company: input.company || existing?.company || 'Reset by Discipline',
        status: input.status,
        currentStage: input.currentStage,
        formData: JSON.parse(JSON.stringify(input.formData)),
        personalNotes: JSON.parse(JSON.stringify(input.personalNotes)),
        lastSavedAt: now,
        submittedAt: input.submittedAt !== undefined ? input.submittedAt : existing?.submittedAt ?? null,
      };
      resetWorkbooks.set(key, row);
      return row;
    },
  };

  const mockMyLearningSnapshots = new Map<string, any>();
  const myLearningAdapterCalls = { snapshot: 0, fastCheck: 0 };

  const mod = createCoursesModule({
    config,
    courseRepo,
    enrollmentRepo,
    paymentRepo,
    progressRepo,
    resetWorkbookRepo,
    otpRepo,
    sessionRepo,
    emailAdapter,
    videoAdapter,
    storageAdapter,
    paymentAdapter,
    staffAuthAdapter,
    ghlAdapter,
    resetAfterCourseAdapter,
    myLearningAdapter: {
      async hasActiveMasterclassEnrollment(email) {
        myLearningAdapterCalls.fastCheck += 1;
        const snap = mockMyLearningSnapshots.get(normalizeEmail(email));
        return Boolean(snap?.foundersNextMove);
      },
      async loadParticipantLearningSnapshot(email) {
        myLearningAdapterCalls.snapshot += 1;
        return (
          mockMyLearningSnapshots.get(normalizeEmail(email)) ?? {
            fullName: null,
            foundersNextMove: null,
            payments: [],
          }
        );
      },
    },
    getWelcomeVideo: async () => ({
      videoUrl:
        'https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/sign/masterclass/courses-landinding-page/LIONEL%20EERSTELING%20WEBSITE.mp4?token=mock',
      posterUrl: null,
    }),
  });

  const app = express();
  app.use(express.json());
  app.use('/api/courses', mod.coursesRouter);
  app.use('/api/v1/courses', mod.coursesRouter);
  app.use('/api/v1/admin/courses', mod.coursesAdminRouter);

  return {
    app,
    mod,
    otps,
    sessions,
    resetWorkbooks,
    consentAuditLogs,
    scheduledReminders,
    planEmails,
    resetBookings,
    repoCalls,
    bookingEmails,
    checkoutCalls,
    refundCalls,
    refundFailedAlerts,
    setShouldFailRefund: (v: boolean) => {
      shouldFailRefund = v;
    },
    ghlTagCalls,
    sentOtpCodes,
    sentConfirmations,
    enrollments,
    payments,
    enrollmentRepo,
    mockRetrievedSessions,
    mockMyLearningSnapshots,
    myLearningAdapterCalls,
  };
}

describe('Founder-Led Courses Module — Full End-to-End & Security Verification', () => {
  it('enforces Swagger OpenAPI documentation availability at /api/v1/courses/openapi.json', async () => {
    const { app } = createInMemoryHarness();
    const res = await request(app).get('/api/v1/courses/openapi.json').expect(200);
    expect(res.body.openapi).toBe('3.0.0');
    expect(res.body.paths['/courses/auth/request-otp']).toBeDefined();
    expect(res.body.paths['/courses/welcome-video']).toBeDefined();
    expect(res.body.paths['/courses/auth/verify-otp']).toBeDefined();
    expect(res.body.paths['/courses/my-learning']).toBeDefined();
    expect(res.body.paths['/courses/{id}/checkout/confirm']).toBeDefined();
    expect(res.body.paths['/courses/{id}/videos/{videoId}/playback']).toBeDefined();
    expect(res.body.paths['/admin/courses/{id}/publish']).toBeDefined();
  });

  it('enforces Founder authoring, publish invariant, Email OTP (5m/single-use/5-attempts), 7-day session, entitlement, video playback, resume & refund revocation', async () => {
    const { app, mod, otps, sessions, sentOtpCodes } = createInMemoryHarness();

    // 1. Founder creates draft course, adds section & two videos, validates publish gate
    const createCourseRes = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline Masterclass',
        description: 'Recorded masterclass by Mr. Lionel Eersteling',
        priceMinor: 25000,
        currency: 'usd',
        accessType: 'PAID',
      })
      .expect(201);
    const courseId = createCourseRes.body.data.id;

    // Publish before sections/videos fails 422
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(422);

    const secRes = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'module-1', title: 'Module 1', sortOrder: 1 })
      .expect(201);

    const vid1Res = await request(app)
      .post(`/api/v1/admin/courses/sections/${secRes.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'video-1',
        title: 'Recorded Video 1',
        providerVideoRef: 'reset/video-1.mp4',
        durationSeconds: 300,
        sortOrder: 1,
        isPreview: false,
      })
      .expect(201);
    const video1Id = vid1Res.body.data.id;

    const vid2Res = await request(app)
      .post(`/api/v1/admin/courses/sections/${secRes.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'video-2-preview',
        title: 'Preview Video',
        providerVideoRef: 'reset/preview.mp4',
        durationSeconds: 90,
        sortOrder: 0,
        isPreview: true,
      })
      .expect(201);
    const previewVideoId = vid2Res.body.data.id;

    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    // 2. Public catalog & preview playback work; non-preview playback denied
    const listRes = await request(app).get('/api/v1/courses').expect(200);
    expect(listRes.body.data).toHaveLength(1);

    await request(app).get(`/api/v1/courses/${courseId}/videos/${previewVideoId}/playback`).expect(200);
    await request(app).get(`/api/v1/courses/${courseId}/videos/${video1Id}/playback`).expect(403);

    // 3. OTP entitlement guard: un-enrolled email gets 403 COURSE_NOT_ENTITLED and zero emails sent
    const email = 'buyer@company.com';
    const unentitledOtpRes = await request(app)
      .post('/api/v1/courses/auth/request-otp')
      .send({ email })
      .expect(403);
    expect(unentitledOtpRes.body.error).toBe('COURSE_NOT_ENTITLED');
    expect(sentOtpCodes).toHaveLength(0);

    // 4. Stripe checkout + webhook activates entitlement
    const checkoutRes = await request(app)
      .post(`/api/v1/courses/${courseId}/checkout`)
      .send({ email, fullName: 'Buyer Name', returnUrl: 'https://leadersperformance.ae/courses/reset-by-discipline' })
      .expect(200);
    const providerSessionId = checkoutRes.body.checkoutUrl.split('/').pop()!;

    await mod.webhookUseCase.handleCheckoutCompleted({
      providerSessionId,
      paymentIntentId: 'pi_test_123',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
    });

    // 5. Now entitled buyer can request OTP, cooldown & single-use enforced
    const otpReqRes = await request(app)
      .post('/api/v1/courses/auth/request-otp')
      .send({ email })
      .expect(200);
    expect(otpReqRes.body.expiresInSeconds).toBe(300);
    expect(sentOtpCodes).toHaveLength(1);
    const realCode = sentOtpCodes[0].code;
    expect(realCode).toMatch(/^\d{6}$/);
    expect(JSON.stringify(otpReqRes.body)).not.toContain(realCode);

    // Resend within 60s blocked by cooldown
    await request(app).post('/api/v1/courses/auth/request-otp').send({ email }).expect(429);

    // Wrong OTP fails 401 and increments attemptCount
    await request(app)
      .post('/api/v1/courses/auth/verify-otp')
      .send({ email, code: realCode === '000000' ? '111111' : '000000' })
      .expect(401);
    expect(otps[0].attemptCount).toBe(1);

    // Correct OTP succeeds & issues HttpOnly cookie valid 7 days
    const verifyRes = await request(app)
      .post('/api/v1/courses/auth/verify-otp')
      .send({ email, code: realCode })
      .expect(200);
    const cookies = verifyRes.headers['set-cookie'];
    expect(Array.isArray(cookies) && cookies[0]).toContain('HttpOnly');
    const cookieHeader = cookies[0].split(';')[0];

    // Single-use: reusing the same OTP fails 401
    await request(app)
      .post('/api/v1/courses/auth/verify-otp')
      .send({ email, code: realCode })
      .expect(401);

    // Now entitled customer views content, gets signed playback URL, saves position & completes video
    await request(app).get(`/api/v1/courses/${courseId}/content`).set('Cookie', cookieHeader).expect(200);

    await request(app)
      .post(`/api/v1/courses/videos/${video1Id}/progress`)
      .set('Cookie', cookieHeader)
      .send({ positionSeconds: 145 })
      .expect(200);

    const playRes = await request(app)
      .get(`/api/v1/courses/${courseId}/videos/${video1Id}/playback`)
      .set('Cookie', cookieHeader)
      .expect(200);
    expect(playRes.body.data.resumePositionSeconds).toBe(145);
    expect(playRes.body.data.playbackUrl).toBe(`/api/v1/courses/reset-by-discipline/videos/${video1Id}/stream`);
    expect(playRes.body.data.playbackUrl).not.toContain('supabase.co');
    expect(playRes.body.data.playbackUrl).not.toContain('signed.example.com');

    const compRes = await request(app)
      .post(`/api/v1/courses/videos/${video1Id}/complete`)
      .set('Cookie', cookieHeader)
      .expect(200);
    expect(compRes.body.data.completedVideosCount).toBe(1);
    expect(compRes.body.data.completionPercent).toBe(50);

    // 6. Fixed 7-day expiry check (never extended silently) & Logout revocation
    const sessionRecord = [...sessions.values()][0];
    const initialExpiry = sessionRecord.expiresAt.getTime();
    await request(app).get('/api/v1/courses/auth/session').set('Cookie', cookieHeader).expect(200);
    expect(sessionRecord.expiresAt.getTime()).toBe(initialExpiry);

    // Simulate Day 8 expiration
    sessionRecord.expiresAt = new Date(Date.now() - 1000);
    await request(app).get(`/api/v1/courses/${courseId}/content`).set('Cookie', cookieHeader).expect(401);

    // Restore expiry to test explicit logout revocation
    sessionRecord.expiresAt = new Date(Date.now() + 86_400_000);
    await request(app).post('/api/v1/courses/auth/logout').set('Cookie', cookieHeader).expect(200);
    await request(app).get(`/api/v1/courses/${courseId}/content`).set('Cookie', cookieHeader).expect(401);

    // 7. Stripe full refund immediately revokes entitlement
    await mod.webhookUseCase.handleRefundOrDispute({
      paymentIntentId: 'pi_test_123',
      kind: 'REFUND',
      amountRefundedMinor: 25000,
      fullyRefunded: true,
    });
    sessionRecord.revokedAt = null;
    await request(app).get(`/api/v1/courses/${courseId}/content`).set('Cookie', cookieHeader).expect(403);
  });

  it('serves signed Reset by Discipline 6-step video & thumbnail list only to paid participants and enforces 401/403 and 6h TTL cap', async () => {
    const { app, sessions, sentOtpCodes } = createInMemoryHarness();

    // Verify OpenAPI documents /courses/{slug}/videos
    const specRes = await request(app).get('/api/courses/openapi.json').expect(200);
    expect(specRes.body.paths['/courses/{slug}/videos']).toBeDefined();

    // 1. Create and publish Reset by Discipline with 6 steps
    const courseRes = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline',
        description: 'Recorded masterclass by Mr. Lionel Eersteling',
        priceMinor: 25000,
        currency: 'usd',
        accessType: 'PAID',
      })
      .expect(201);
    const courseId = courseRes.body.data.id;

    const secRes = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'course-steps', title: 'Steps', sortOrder: 1 })
      .expect(201);
    const sectionId = secRes.body.data.id;

    const stepDefs = [
      { key: 'orientation', title: 'Orientation', durationSeconds: 143, sortOrder: 1 },
      { key: 'stage-1', title: 'Stage 1', durationSeconds: 228, sortOrder: 2 },
      { key: 'stage-2', title: 'Stage 2', durationSeconds: 191, sortOrder: 3 },
      { key: 'stage-3', title: 'Stage 3', durationSeconds: 173, sortOrder: 4 },
      { key: 'stage-4', title: 'Stage 4', durationSeconds: 152, sortOrder: 5 },
      { key: 'closing', title: 'Closing', durationSeconds: 139, sortOrder: 6 },
    ];

    const createdVideoIds: string[] = [];
    for (const s of stepDefs) {
      const vRes = await request(app)
        .post(`/api/v1/admin/courses/sections/${sectionId}/videos`)
        .set('x-staff-token', 'lionel-admin')
        .send({
          videoKey: s.key,
          title: s.title,
          providerVideoRef: `reset-by-discipline/${s.key}.mp4`,
          thumbnailStorageKey: `reset-by-discipline/${s.key}.webp`,
          durationSeconds: s.durationSeconds,
          sortOrder: s.sortOrder,
          isPublished: true,
        })
        .expect(201);
      createdVideoIds.push(vRes.body.data.id);
    }

    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    // 2. Unauthenticated request -> 401 SESSION_REQUIRED and no URLs
    const unauthRes = await request(app).get('/api/courses/reset-by-discipline/videos').expect(401);
    expect(unauthRes.body.error).toBe('SESSION_REQUIRED');
    expect(unauthRes.body.videos).toBeUndefined();

    // 3. Un-enrolled buyer rejected 403 COURSE_NOT_ENTITLED at request-otp (zero OTP emails sent)
    const buyerEmail = 'paid-reset@company.com';
    const unpaidOtpRes = await request(app)
      .post('/api/courses/auth/request-otp')
      .send({ email: buyerEmail })
      .expect(403);
    expect(unpaidOtpRes.body.error).toBe('COURSE_NOT_ENTITLED');

    // 4. Grant paid access -> authenticate via OTP -> returns 200 with Cache-Control: private, no-store, 6 steps in order
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/enrollments/grant`)
      .set('x-staff-token', 'lionel-admin')
      .send({ email: buyerEmail, fullName: 'Paid Participant' })
      .expect(201);

    await request(app).post('/api/courses/auth/request-otp').send({ email: buyerEmail }).expect(200);
    const otpCode = sentOtpCodes[sentOtpCodes.length - 1].code;
    const verifyRes = await request(app)
      .post('/api/courses/auth/verify-otp')
      .send({ email: buyerEmail, code: otpCode })
      .expect(200);
    const sessionToken = verifyRes.body.sessionToken as string;
    const cookieHeader = verifyRes.headers['set-cookie'][0].split(';')[0];

    const clampedRes = await request(app)
      .get('/api/courses/reset-by-discipline/videos?expiresIn=99999')
      .set('Authorization', `Bearer ${sessionToken}`)
      .expect(200);

    expect(clampedRes.headers['cache-control']).toBe('private, no-store');
    expect(clampedRes.body.courseSlug).toBe('reset-by-discipline');
    expect(clampedRes.body.expiresInSeconds).toBe(21600);
    expect(clampedRes.body.openSteps).toEqual(['orientation']);
    expect(clampedRes.body.totalVideos).toBe(6);
    expect(clampedRes.body.videos.map((v: any) => v.step)).toEqual([
      'orientation',
      'stage-1',
      'stage-2',
      'stage-3',
      'stage-4',
      'closing',
    ]);
    // Initially ONLY orientation is open; locked steps must not expose video/thumbnail URLs, and open steps return backend proxy paths only
    expect(clampedRes.body.videos[0].locked).toBe(false);
    expect(clampedRes.body.videos[0].videoUrl).toBe(`/api/courses/reset-by-discipline/videos/${createdVideoIds[0]}/stream`);
    expect(clampedRes.body.videos[0].thumbnailUrl).toBe(`/api/courses/reset-by-discipline/videos/${createdVideoIds[0]}/thumbnail`);
    expect(clampedRes.body.videos[0].videoUrl).not.toContain('supabase.co');
    expect(clampedRes.body.videos[0].videoUrl).not.toContain('signed.example.com');
    expect(clampedRes.body.videos[0].thumbnailUrl).not.toContain('supabase.co');
    expect(clampedRes.body.videos[0].thumbnailUrl).not.toContain('signed.example.com');
    for (const lockedVideo of clampedRes.body.videos.slice(1)) {
      expect(lockedVideo.locked).toBe(true);
      expect(lockedVideo.videoUrl).toBeNull();
      expect(lockedVideo.thumbnailUrl).toBeNull();
      expect(lockedVideo.expiresAt).toBeNull();
    }

    // Single-video playback for locked stage-1 also returns 403 STEP_LOCKED
    const lockedPlaybackRes = await request(app)
      .get(`/api/courses/${courseId}/videos/${createdVideoIds[1]}/playback`)
      .set('Authorization', `Bearer ${sessionToken}`)
      .expect(403);
    expect(lockedPlaybackRes.body.error).toBe('STEP_LOCKED');

    // Completing orientation unlocks stage-1 and returns backend proxy URLs for orientation + stage-1 only
    await request(app)
      .put('/api/courses/reset-by-discipline/progress')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ step: 'orientation', event: 'completed' })
      .expect(200);

    // 5. Cookie auth also works & smaller expiresIn query parameter is respected on open steps
    const customTtlRes = await request(app)
      .get('/api/courses/reset-by-discipline/videos?expiresIn=600')
      .set('Cookie', cookieHeader)
      .expect(200);
    expect(customTtlRes.body.openSteps).toEqual(['orientation', 'stage-1']);
    expect(customTtlRes.body.expiresInSeconds).toBe(600);
    expect(customTtlRes.body.videos[0].videoUrl).toBe(`/api/courses/reset-by-discipline/videos/${createdVideoIds[0]}/stream`);
    expect(customTtlRes.body.videos[0].thumbnailUrl).toBe(`/api/courses/reset-by-discipline/videos/${createdVideoIds[0]}/thumbnail`);
    expect(customTtlRes.body.videos[1].locked).toBe(false);
    expect(customTtlRes.body.videos[1].videoUrl).toBe(`/api/courses/reset-by-discipline/videos/${createdVideoIds[1]}/stream`);
    expect(customTtlRes.body.videos[2].locked).toBe(true);
    expect(customTtlRes.body.videos[2].videoUrl).toBeNull();

    // 6. Missing asset on an open step gracefully sets videoUrl: null without failing the list
    await request(app)
      .put(`/api/v1/admin/courses/videos/${createdVideoIds[1]}`)
      .set('x-staff-token', 'lionel-admin')
      .send({ providerVideoRef: 'reset-by-discipline/__missing__.mp4', sortOrder: 2 })
      .expect(200);
    const partialRes = await request(app)
      .get('/api/courses/reset-by-discipline/videos')
      .set('Authorization', `Bearer ${sessionToken}`)
      .expect(200);
    expect(partialRes.body.videos).toHaveLength(6);
    expect(partialRes.body.videos[1].step).toBe('stage-1');
    expect(partialRes.body.videos[1].locked).toBe(false);
    expect(partialRes.body.videos[1].videoUrl).toBeNull();
    expect(partialRes.body.videos[0].videoUrl).toBeTruthy();

    // 7. Expired session -> 401 SESSION_EXPIRED with no URLs
    const sessionRecord = [...sessions.values()][0];
    sessionRecord.expiresAt = new Date(Date.now() - 1000);
    const expiredRes = await request(app)
      .get('/api/courses/reset-by-discipline/videos')
      .set('Authorization', `Bearer ${sessionToken}`)
      .expect(401);
    expect(expiredRes.body.error).toBe('SESSION_EXPIRED');
    expect(expiredRes.body.videos).toBeUndefined();
  });

  it('enforces BE-3 ordered progress, worksheet autosave, 400 missing keys, cross-browser resume, plain-text limits & review PDF rendering', async () => {
    const { app, resetWorkbooks, sentOtpCodes } = createInMemoryHarness();

    // OpenAPI includes BE-3 progress, worksheet & review paths
    const specRes = await request(app).get('/api/courses/openapi.json').expect(200);
    expect(specRes.body.paths['/courses/reset-by-discipline/progress']).toBeDefined();
    expect(specRes.body.paths['/courses/reset-by-discipline/worksheets/{stage}']).toBeDefined();
    expect(specRes.body.paths['/admin/courses/reset-by-discipline/review/{ref}']).toBeDefined();

    // Create & publish reset-by-discipline
    const courseRes = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline',
        description: 'Recorded masterclass by Mr. Lionel Eersteling',
        priceMinor: 25000,
        currency: 'usd',
        accessType: 'PAID',
      })
      .expect(201);
    const courseId = courseRes.body.data.id;

    const secRes = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'course-steps', title: 'Steps', sortOrder: 1 })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/sections/${secRes.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'orientation',
        title: 'Orientation',
        providerVideoRef: 'reset-by-discipline/orientation.mp4',
        durationSeconds: 143,
        sortOrder: 1,
      })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    // 1. Unauthenticated -> 401; Un-enrolled OTP -> 403 COURSE_NOT_ENTITLED; Grant access -> OTP succeeds
    await request(app).get('/api/courses/reset-by-discipline/progress').expect(401);

    const email = 'reset-learner@company.com';
    await request(app).post('/api/courses/auth/request-otp').send({ email }).expect(403);

    // Grant access
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/enrollments/grant`)
      .set('x-staff-token', 'lionel-admin')
      .send({ email, fullName: 'Sander Founder', company: 'Founder Co' })
      .expect(201);

    await request(app).post('/api/courses/auth/request-otp').send({ email }).expect(200);
    const verify1 = await request(app)
      .post('/api/courses/auth/verify-otp')
      .send({ email, code: sentOtpCodes[sentOtpCodes.length - 1].code })
      .expect(200);
    const tokenBrowserA = verify1.body.sessionToken as string;

    // 2. Initial progress: orientation open only, percent 0
    const initProg = await request(app)
      .get('/api/courses/reset-by-discipline/progress')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .expect(200);
    expect(initProg.body.lastStep).toBe('orientation');
    expect(initProg.body.completedSteps).toEqual([]);
    expect(initProg.body.openSteps).toEqual(['orientation']);
    expect(initProg.body.percent).toBe(0);

    // 3. Stage 1 is locked before orientation is completed -> 403 STEP_LOCKED
    const lockedStage1 = await request(app)
      .put('/api/courses/reset-by-discipline/progress')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .send({ step: 'stage-1', event: 'opened' })
      .expect(403);
    expect(lockedStage1.body.error).toBe('STEP_LOCKED');

    const lockedWs = await request(app)
      .put('/api/courses/reset-by-discipline/worksheets/1')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .send({ answers: { focusArea: 'Health' }, final: false })
      .expect(403);
    expect(lockedWs.body.error).toBe('STEP_LOCKED');

    // 4. Complete orientation ("Let's Begin") -> unlocks stage-1, percent = round(1/6 * 100) = 17
    const afterOrientation = await request(app)
      .put('/api/courses/reset-by-discipline/progress')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .send({ step: 'orientation', event: 'completed' })
      .expect(200);
    expect(afterOrientation.body.completedSteps).toEqual(['orientation']);
    expect(afterOrientation.body.openSteps).toEqual(['orientation', 'stage-1']);
    expect(afterOrientation.body.percent).toBe(17);

    // 5. Stage 1 autosave draft (final: false) + HTML stripped + persists across reload
    await request(app)
      .put('/api/courses/reset-by-discipline/worksheets/1')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .send({
        answers: {
          focusArea: '<p>Morning execution discipline</p>',
          currentPattern: 'Checking email before deep work',
        },
        notes: '<b>Need a firmer boundary</b>',
        final: false,
      })
      .expect(200);

    const reloadProg = await request(app)
      .get('/api/courses/reset-by-discipline/progress')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .expect(200);
    expect(reloadProg.body.worksheets['stage-1'].answers.focusArea).toBe('Morning execution discipline');
    expect(reloadProg.body.worksheets['stage-1'].notes).toBe('Need a firmer boundary');
    expect(reloadProg.body.completedSteps).toEqual(['orientation']);

    // 6. Plain-text length limits enforced (2,000 field / 5,000 notes)
    await request(app)
      .put('/api/courses/reset-by-discipline/worksheets/1')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .send({ answers: { focusArea: 'x'.repeat(2001) }, final: false })
      .expect(400);
    await request(app)
      .put('/api/courses/reset-by-discipline/worksheets/1')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .send({ answers: {}, notes: 'n'.repeat(5001), final: false })
      .expect(400);

    // 7. Save & Continue (final: true) with empty sevenDayAction -> 400 with missingKeys
    const missingRes = await request(app)
      .put('/api/courses/reset-by-discipline/worksheets/1')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .send({
        answers: {
          focusArea: 'Morning execution discipline',
          currentPattern: 'Checking email before deep work',
        },
        final: true,
      })
      .expect(400);
    expect(missingRes.body.error).toBe('MISSING_REQUIRED_FIELDS');
    expect(missingRes.body.missingKeys).toEqual(['sevenDayAction']);

    // 8. Complete stage-1 -> appears in completedSteps, unlocks stage-2, percent = 33
    const stage1Done = await request(app)
      .put('/api/courses/reset-by-discipline/worksheets/1')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .send({
        answers: {
          focusArea: 'Morning execution discipline',
          currentPattern: 'Checking email before deep work',
          sevenDayAction: 'No inbox before 10:00 AM',
        },
        notes: 'Stage 1 reflection',
        final: true,
      })
      .expect(200);
    expect(stage1Done.body.completedSteps).toEqual(['orientation', 'stage-1']);
    expect(stage1Done.body.openSteps).toEqual(['orientation', 'stage-1', 'stage-2']);
    expect(stage1Done.body.percent).toBe(33);

    // Open stage-2 on Browser A
    await request(app)
      .put('/api/courses/reset-by-discipline/progress')
      .set('Authorization', `Bearer ${tokenBrowserA}`)
      .send({ step: 'stage-2', event: 'opened' })
      .expect(200);

    // 9. Cross-browser resume: fresh login (Browser B) lands on stage-2 with stage-1 answers
    await request(app).post('/api/courses/auth/request-otp').send({ email }).expect(200);
    const verify2 = await request(app)
      .post('/api/courses/auth/verify-otp')
      .send({ email, code: sentOtpCodes[sentOtpCodes.length - 1].code })
      .expect(200);
    const tokenBrowserB = verify2.body.sessionToken as string;

    const resumeB = await request(app)
      .get('/api/courses/reset-by-discipline/progress')
      .set('Authorization', `Bearer ${tokenBrowserB}`)
      .expect(200);
    expect(resumeB.body.lastStep).toBe('stage-2');
    expect(resumeB.body.completedSteps).toEqual(['orientation', 'stage-1']);
    expect(resumeB.body.worksheets['stage-1'].answers).toEqual({
      focusArea: 'Morning execution discipline',
      currentPattern: 'Checking email before deep work',
      sevenDayAction: 'No inbox before 10:00 AM',
    });

    // 10. Complete stages 2, 3, 4 & closing -> percent = 100
    await request(app)
      .put('/api/courses/reset-by-discipline/worksheets/2')
      .set('Authorization', `Bearer ${tokenBrowserB}`)
      .send({
        answers: {
          chosenAction: 'No inbox before 10:00 AM',
          routineWhen: '07:30 daily',
          routineWhere: 'Home office',
          minimumVersion: 'Phone outside office for 45 mins',
          reviewPoint: 'Friday 16:00',
          likelyObstacle: 'Urgent Slack pings',
          obstacleResponse: 'Batch reply at 10:00',
        },
        final: true,
      })
      .expect(200);

    await request(app)
      .put('/api/courses/reset-by-discipline/worksheets/3')
      .set('Authorization', `Bearer ${tokenBrowserB}`)
      .send({
        answers: {
          timeLeaks: 'Ad-hoc calls',
          priority1: 'Product roadmap',
          priority2: 'Key hiring',
          priority3: 'Daily movement',
          trigger: 'Fatigue after lunch',
          alternativeResponse: '10-minute walk',
          futureDirection: 'Calm, focused executive health and output',
        },
        final: true,
      })
      .expect(200);

    await request(app)
      .put('/api/courses/reset-by-discipline/worksheets/4')
      .set('Authorization', `Bearer ${tokenBrowserB}`)
      .send({
        answers: {
          setback: 'Missed Q3 target week',
          betterResponse: 'Reset same day instead of next Monday',
          standard: 'Keep promises to myself first',
          demonstratingAction: 'Complete weekly review every Friday',
        },
        final: true,
      })
      .expect(200);

    const allComplete = await request(app)
      .put('/api/courses/reset-by-discipline/progress')
      .set('Authorization', `Bearer ${tokenBrowserB}`)
      .send({ step: 'closing', event: 'completed' })
      .expect(200);
    expect(allComplete.body.percent).toBe(100);
    expect(allComplete.body.completedSteps).toEqual([
      'orientation',
      'stage-1',
      'stage-2',
      'stage-3',
      'stage-4',
      'closing',
    ]);

    // 11. Stored row uses courseKey='reset-by-discipline' and renders clean Lionel HTML & PDF without _progress leak
    const storedRow = resetWorkbooks.get(`reset-by-discipline:${email}`)!;
    expect(storedRow.courseKey).toBe('reset-by-discipline');
    expect(storedRow.status).toBe('submitted');

    const html = renderWorksheetReviewHtml(storedRow.submissionRef, {
      submission: storedRow,
      booking: null,
      enrollment: null,
      recentSubmissions: [storedRow],
      searchRef: storedRow.submissionRef,
      found: true,
    });
    expect(html).toContain('The life or work area I want to focus on');
    expect(html).toContain('Morning execution discipline');
    expect(html).not.toContain('_progress');

    const pdfBuffer = generateMasterclassWorksheetPdf({
      courseKey: storedRow.courseKey,
      submissionRef: storedRow.submissionRef,
      fullName: storedRow.fullName,
      email: storedRow.email,
      company: storedRow.company,
      formData: storedRow.formData,
      personalNotes: storedRow.personalNotes,
    });
    const pdfText = pdfBuffer.toString('utf8');
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText).toContain('Reset by Discipline');
    expect(pdfText).not.toContain('_progress');
  });

  it('implements BE-4 rule-based 30-Day Plan, PDF/email, single Day 30 reminder, Day 30 Review read-only flow & 409 SLOT_TAKEN booking', async () => {
    const {
      app,
      resetWorkbooks,
      consentAuditLogs,
      scheduledReminders,
      planEmails,
      resetBookings,
      bookingEmails,
      sentOtpCodes,
    } = createInMemoryHarness();

    // OpenAPI documents all 7 BE-4 endpoints
    const specRes = await request(app).get('/api/courses/openapi.json').expect(200);
    expect(specRes.body.paths['/courses/reset-by-discipline/plan/draft']).toBeDefined();
    expect(specRes.body.paths['/courses/reset-by-discipline/plan']).toBeDefined();
    expect(specRes.body.paths['/courses/reset-by-discipline/plan/pdf']).toBeDefined();
    expect(specRes.body.paths['/courses/reset-by-discipline/review/draft']).toBeDefined();
    expect(specRes.body.paths['/courses/reset-by-discipline/review/slots']).toBeDefined();
    expect(specRes.body.paths['/courses/reset-by-discipline/review']).toBeDefined();

    // Setup published reset-by-discipline + 2 enrolled participants (Alice books No, Bob & Alice test booking conflict)
    const courseRes = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline',
        description: 'Recorded masterclass',
        priceMinor: 25000,
        currency: 'usd',
      })
      .expect(201);
    const courseId = courseRes.body.data.id;
    const secRes = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'steps', title: 'Steps', sortOrder: 1 })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/sections/${secRes.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({ videoKey: 'orientation', title: 'Orientation', providerVideoRef: 'reset/o.mp4', durationSeconds: 143, sortOrder: 1 })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    const aliceEmail = 'alice-plan@company.com';
    const bobEmail = 'bob-plan@company.com';
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/enrollments/grant`)
      .set('x-staff-token', 'lionel-admin')
      .send({ email: aliceEmail, fullName: 'Alice Founder', company: 'Alice BV' })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/enrollments/grant`)
      .set('x-staff-token', 'lionel-admin')
      .send({ email: bobEmail, fullName: 'Bob CEO', company: 'Bob BV' })
      .expect(201);

    await request(app).post('/api/courses/auth/request-otp').send({ email: aliceEmail }).expect(200);
    const aliceToken = (
      await request(app)
        .post('/api/courses/auth/verify-otp')
        .send({ email: aliceEmail, code: sentOtpCodes[sentOtpCodes.length - 1].code })
        .expect(200)
    ).body.sessionToken as string;

    await request(app).post('/api/courses/auth/request-otp').send({ email: bobEmail }).expect(200);
    const bobToken = (
      await request(app)
        .post('/api/courses/auth/verify-otp')
        .send({ email: bobEmail, code: sentOtpCodes[sentOtpCodes.length - 1].code })
        .expect(200)
    ).body.sessionToken as string;

    // 0. Before completing 'closing', both PUT /plan/draft and POST /plan MUST return 403 COURSE_NOT_COMPLETED
    const draftBlocked = await request(app)
      .put('/api/courses/reset-by-discipline/plan/draft')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ locale: 'en', answers: { q1: 'Too early' } })
      .expect(403);
    expect(draftBlocked.body.error).toBe('COURSE_NOT_COMPLETED');

    const genBlocked = await request(app)
      .post('/api/courses/reset-by-discipline/plan')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ locale: 'en', consent: true, answers: {} })
      .expect(403);
    expect(genBlocked.body.error).toBe('COURSE_NOT_COMPLETED');

    // Mark masterclass steps (including 'closing') completed for Alice
    resetWorkbooks.set(`reset-by-discipline:${aliceEmail}`, {
      id: randomUUID(),
      courseKey: 'reset-by-discipline',
      submissionRef: 'RBD-2026-9999',
      email: aliceEmail,
      fullName: 'Alice Reset',
      company: 'Alice Co',
      status: 'draft',
      currentStage: 4,
      formData: {
        _progress: {
          lastStep: 'closing',
          completedSteps: ['orientation', 'stage-1', 'stage-2', 'stage-3', 'stage-4', 'closing'],
        },
      },
      personalNotes: {},
      lastSavedAt: new Date(),
      submittedAt: null,
    });

    // 1. Autosave partial plan draft q1-q10
    await request(app)
      .put('/api/courses/reset-by-discipline/plan/draft')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        locale: 'nl',
        answers: {
          q1: 'Protect morning deep work every weekday',
          q6: { obstacle: 'Urgent Slack pings', response: 'Keep Slack closed until 10:00' },
          q7: 'notApplicable',
          q8: 'notApplicable',
        },
      })
      .expect(200);

    // 2. POST /plan without consent & missing q2-q5, q9-q10 -> 400 MISSING_REQUIRED_FIELDS with exact keys
    const badPlanRes = await request(app)
      .post('/api/courses/reset-by-discipline/plan')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ consent: false, answers: {} })
      .expect(400);
    expect(badPlanRes.body.error).toBe('MISSING_REQUIRED_FIELDS');
    expect(badPlanRes.body.missingKeys).toEqual(['consent', 'q2', 'q3', 'q4', 'q5', 'q9', 'q10']);

    // 3. Valid POST /plan (EN) -> rule-based mapping, q7=notApplicable -> "Daily life", consent logged, PDF emailed, 1 reminder queued at +30d
    const validPlanRes = await request(app)
      .post('/api/courses/reset-by-discipline/plan')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        locale: 'en',
        consent: true,
        consentTextVersion: 'Not reviewed by Lionel v1',
        answers: {
          q2: 'Focus on top priority',
          q3: 'Morning clarity',
          q4: '07:30 desk routine',
          q5: '25 minutes phone-free',
          q6: { obstacle: 'Tiredness', response: 'Do the 25-minute version' },
          q7: 'notApplicable',
          q8: 'notApplicable',
          q9: 'Friday self-check',
          q10: 'Share milestone with COO',
        },
      })
      .expect(200);

    expect(validPlanRes.body.plan.commitment).toBe('Protect morning deep work every weekday');
    expect(validPlanRes.body.plan.routine).toBe('07:30 desk routine');
    expect(validPlanRes.body.plan.minimumVersion).toBe('25 minutes phone-free');
    expect(validPlanRes.body.plan.ifThen).toBe('If Tiredness happens, I will Do the 25-minute version.');
    expect(validPlanRes.body.plan.whereApplied).toBe('Daily life');
    expect(validPlanRes.body.plan.fourWeekRhythm).toHaveLength(4);
    expect(validPlanRes.body.plan.fourWeekRhythm.map((w: any) => w.title)).toEqual([
      'Start',
      'Repeat',
      'Stay consistent',
      'Review',
    ]);
    expect(validPlanRes.body.plan.tracker).toHaveLength(30);
    expect(consentAuditLogs).toHaveLength(1);
    expect(consentAuditLogs[0].consentTextVersion).toBe('Not reviewed by Lionel v1');
    expect(planEmails).toHaveLength(1);
    expect(planEmails[0].locale).toBe('en');
    expect(scheduledReminders).toHaveLength(1);
    expect(scheduledReminders[0].reviewUrl).toContain('/courses/reset-by-discipline/30-day-plan/day-30-review');

    // 4. Re-generating plan in NL moves the SAME reminder (still only 1 pending) and uses NL path
    const nlPlanRes = await request(app)
      .post('/api/courses/reset-by-discipline/plan')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        locale: 'nl',
        consent: true,
        answers: { q1: 'Nieuw commitment' },
      })
      .expect(200);
    expect(nlPlanRes.body.plan.fourWeekRhythm.map((w: any) => w.title)).toEqual([
      'Begin',
      'Herhaal',
      'Blijf consequent',
      'Evalueer',
    ]);
    expect(scheduledReminders.filter((r) => r.status === 'pending')).toHaveLength(1);
    expect(scheduledReminders[0].reviewUrl).toContain('/nl/courses/reset-by-discipline/30-day-plan/day-30-review');
    expect(planEmails[1].locale).toBe('nl');

    // 5. GET /plan & GET /plan/pdf return plan & valid PDF; admin review HTML/PDF still hides plan answers
    const getPlanRes = await request(app)
      .get('/api/courses/reset-by-discipline/plan')
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);
    expect(getPlanRes.body.plan.commitment).toBe('Nieuw commitment');

    const pdfRes = await request(app)
      .get('/api/courses/reset-by-discipline/plan/pdf')
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    const pdfText = pdfRes.body.toString('utf8');
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText).toContain('Reset by Discipline');
    expect(pdfText).not.toContain("The Founder's Next Move");

    const aliceRow = resetWorkbooks.get(`reset-by-discipline:${aliceEmail}`)!;
    const lionelHtml = renderWorksheetReviewHtml(aliceRow.submissionRef, {
      submission: aliceRow,
      booking: null,
      enrollment: null,
      recentSubmissions: [aliceRow],
      searchRef: aliceRow.submissionRef,
      found: true,
    });
    expect(lionelHtml).not.toContain('Nieuw commitment');

    // 6. Review draft autosave + q9 = 'no' submit (read-only, nothing booked, shows submitted in GET /progress)
    await request(app)
      .put('/api/courses/reset-by-discipline/review/draft')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ q1: 'Stayed consistent on weekdays', q2: 'most' })
      .expect(200);

    const incompleteRev = await request(app)
      .post('/api/courses/reset-by-discipline/review')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ q9: 'no' })
      .expect(400);
    expect(incompleteRev.body.missingKeys).toEqual(['q3', 'q4', 'q5', 'q6', 'q7', 'q8']);

    const noBookRes = await request(app)
      .post('/api/courses/reset-by-discipline/review')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        q3: 'Morning routine',
        q4: 'Weekly review worked best',
        q5: 'Travel disrupted rhythm',
        q6: 'Pre-pack travel checklist',
        q7: 'Keep 07:30 standard',
        q8: 'continue',
        q9: 'no',
      })
      .expect(200);
    expect(noBookRes.body.booked).toBe(false);
    // Submitting Day 30 review cancels the pending Day 30 reminder
    expect(scheduledReminders.filter((r) => r.email === aliceEmail && r.status === 'pending')).toHaveLength(0);
    expect(resetBookings).toHaveLength(0);

    // Read-only after submission
    await request(app)
      .put('/api/courses/reset-by-discipline/review/draft')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ q1: 'Attempted edit' })
      .expect(409);

    const progAfterReview = await request(app)
      .get('/api/courses/reset-by-discipline/progress')
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);
    expect(progAfterReview.body.review.status).toBe('submitted');

    // 7. Bob: GET /review/slots + POST /review q9 = 'yes' missing topic/goal/slotStart -> 400; valid -> books + emails Lionel; duplicate slot -> 409 SLOT_TAKEN
    const slotsRes = await request(app)
      .get('/api/courses/reset-by-discipline/review/slots')
      .set('Authorization', `Bearer ${bobToken}`)
      .expect(200);
    expect(slotsRes.body.durationMinutes).toBe(45);
    expect(slotsRes.body.slots.length).toBeGreaterThan(0);
    const chosenSlotStart = slotsRes.body.slots[0].slotStart as string;

    const missingBookMeta = await request(app)
      .post('/api/courses/reset-by-discipline/review')
      .set('Authorization', `Bearer ${bobToken}`)
      .send({
        q1: 'Built daily discipline',
        q2: 'almostEvery',
        q3: 'Focus blocks',
        q4: 'Higher output',
        q5: 'Client emergencies',
        q6: 'Delegate triage',
        q7: 'Next 90 days',
        q8: 'applyElsewhere',
        q9: 'yes',
      })
      .expect(400);
    expect(missingBookMeta.body.missingKeys).toEqual(['topic', 'goal', 'slotStart']);

    const bobBooked = await request(app)
      .post('/api/courses/reset-by-discipline/review')
      .set('Authorization', `Bearer ${bobToken}`)
      .send({
        q1: 'Built daily discipline',
        q2: 'almostEvery',
        q3: 'Focus blocks',
        q4: 'Higher output',
        q5: 'Client emergencies',
        q6: 'Delegate triage',
        q7: 'Next 90 days',
        q8: 'applyElsewhere',
        q9: 'yes',
        topic: 'teamDiscipline',
        goal: 'Roll out weekly execution discipline to leadership team',
        slotStart: chosenSlotStart,
      })
      .expect(200);
    expect(bobBooked.body.booked).toBe(true);
    expect(bobBooked.body.booking.bookingRef).toContain('RBD-BK-');
    expect(resetBookings[0].courseKey).toBe('reset-by-discipline');
    expect(resetBookings[0].sessionType).toBe('business_session');
    expect(bookingEmails.some((e) => e.kind === 'participant' && e.to === bobEmail)).toBe(true);
    const lionelEmail = bookingEmails.find((e) => e.kind === 'lionel')!;
    expect(lionelEmail.payload.topic).toBe('teamDiscipline');
    expect(lionelEmail.payload.reviewAnswers.q1).toBe('Built daily discipline');

    // Second participant trying to book the already taken slot -> 409 SLOT_TAKEN
    const carolEmail = 'carol-plan@company.com';
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/enrollments/grant`)
      .set('x-staff-token', 'lionel-admin')
      .send({ email: carolEmail, fullName: 'Carol COO' })
      .expect(201);
    await request(app).post('/api/courses/auth/request-otp').send({ email: carolEmail }).expect(200);
    const carolToken = (
      await request(app)
        .post('/api/courses/auth/verify-otp')
        .send({ email: carolEmail, code: sentOtpCodes[sentOtpCodes.length - 1].code })
        .expect(200)
    ).body.sessionToken as string;

    const conflictRes = await request(app)
      .post('/api/courses/reset-by-discipline/review')
      .set('Authorization', `Bearer ${carolToken}`)
      .send({
        q1: 'A',
        q2: 'most',
        q3: 'B',
        q4: 'C',
        q5: 'D',
        q6: 'E',
        q7: 'F',
        q8: 'continue',
        q9: 'yes',
        topic: 'businessExecution',
        goal: 'Double booking test',
        slotStart: chosenSlotStart,
      })
      .expect(409);
    expect(conflictRes.body.error).toBe('SLOT_TAKEN');
  });

  it('enforces safe returnUrl, saves privacyConsent/how_did_you_hear/attribution/source & supports slug checkout', async () => {
    const { app, enrollments, checkoutCalls, ghlTagCalls } = createInMemoryHarness();

    const courseRes = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline',
        description: 'Recorded masterclass',
        priceMinor: 25000,
        currency: 'usd',
      })
      .expect(201);
    const courseId = courseRes.body.data.id;
    const secRes = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'steps', title: 'Steps', sortOrder: 1 })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/sections/${secRes.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({ videoKey: 'orientation', title: 'Orientation', providerVideoRef: 'reset/o.mp4', durationSeconds: 143, sortOrder: 1 })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    // 1. External / protocol-relative / unsafe returnUrl rejected 400
    for (const badUrl of ['https://evil.com/steal', '//evil.com/steal', 'javascript:alert(1)']) {
      const bad = await request(app)
        .post('/api/courses/reset-by-discipline/checkout')
        .send({ email: 'sec@company.com', returnUrl: badUrl })
        .expect(400);
      expect(bad.body.error).toBe('VALIDATION_ERROR');
    }

    // 2. Relative returnUrl + full attribution/consent saved via slug endpoint
    await request(app)
      .post('/api/courses/reset-by-discipline/checkout')
      .send({
        email: 'attr-buyer@company.com',
        fullName: 'Dana Founder',
        company: 'Dana BV',
        privacyConsent: true,
        how_did_you_hear: 'other',
        how_did_you_hear_other: 'Founder friend',
        attribution: { utm_source: 'linkedin', utm_campaign: 'reset-launch' },
        source: 'website-reset',
        returnUrl: '/courses/reset-by-discipline?ignored=query',
      })
      .expect(200);

    expect(checkoutCalls).toHaveLength(1);
    expect(checkoutCalls[0].successUrl).toBe(
      'https://leadersperformance.ae/courses/reset-by-discipline?session_id={CHECKOUT_SESSION_ID}&success=true'
    );
    expect(checkoutCalls[0].cancelUrl).toBe(
      'https://leadersperformance.ae/courses/reset-by-discipline?cancelled=true'
    );
    expect(checkoutCalls[0].howDidYouHear).toBe('other: Founder friend');
    expect(checkoutCalls[0].leadSource).toBe('website-reset');
    expect(checkoutCalls[0].privacyConsent).toBe(true);

    const saved = [...enrollments.values()].find((e) => e.email === 'attr-buyer@company.com')!;
    expect(saved.privacyConsent).toBe(true);
    expect(saved.howDidYouHear).toBe('other: Founder friend');
    expect(saved.attribution).toEqual({ utm_source: 'linkedin', utm_campaign: 'reset-launch' });
    expect(saved.leadSource).toBe('website-reset');

    expect(ghlTagCalls).toHaveLength(1);
    expect(ghlTagCalls[0].source).toBe('website-reset');
    expect(ghlTagCalls[0].howDidYouHear).toBe('other: Founder friend');

    // 3. Same-origin full URL accepted & strips external query cleanly
    await request(app)
      .post(`/api/courses/${courseId}/checkout`)
      .send({
        email: 'same-origin@company.com',
        returnUrl: 'https://leadersperformance.ae/courses/reset-by-discipline/learn/',
      })
      .expect(200);
    expect(checkoutCalls[1].successUrl).toBe(
      'https://leadersperformance.ae/courses/reset-by-discipline/learn?session_id={CHECKOUT_SESSION_ID}&success=true'
    );
  });

  it('streams private videos with Range 206, thumbnails, and course images via backend proxy without exposing Supabase URLs', async () => {
    const { app, sentOtpCodes } = createInMemoryHarness();

    const courseRes = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline',
        description: 'Recorded masterclass by Mr. Lionel Eersteling',
        thumbnailStorageKey: 'reset_by_discipline/thumbnails/Welcome.jpg',
        coverStorageKey: 'reset_by_discipline/thumbnails/Welcome.jpg',
        priceMinor: 25000,
        currency: 'usd',
      })
      .expect(201);
    const courseId = courseRes.body.data.id;

    const secRes = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'course-steps', title: 'Steps', sortOrder: 1 })
      .expect(201);

    const v0Res = await request(app)
      .post(`/api/v1/admin/courses/sections/${secRes.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'orientation',
        title: 'Orientation',
        providerVideoRef: 'reset_by_discipline/WELCOME VIDEO.mp4',
        thumbnailStorageKey: 'reset_by_discipline/thumbnails/Welcome.jpg',
        durationSeconds: 143,
        sortOrder: 1,
      })
      .expect(201);
    const v0Id = v0Res.body.data.id;

    const v1Res = await request(app)
      .post(`/api/v1/admin/courses/sections/${secRes.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'stage-1',
        title: 'Stage 1',
        providerVideoRef: 'reset_by_discipline/STAGE-01.mp4',
        thumbnailStorageKey: 'reset_by_discipline/thumbnails/Stage- 01.jpg',
        durationSeconds: 228,
        sortOrder: 2,
      })
      .expect(201);
    const v1Id = v1Res.body.data.id;

    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    // Public catalog details return proxy URLs and stream course thumbnail directly
    const detailRes = await request(app).get('/api/v1/courses/reset-by-discipline').expect(200);
    expect(detailRes.body.data.thumbnailUrl).toBe('/api/v1/courses/reset-by-discipline/thumbnail');
    expect(detailRes.body.data.coverUrl).toBe('/api/v1/courses/reset-by-discipline/cover');
    expect(JSON.stringify(detailRes.body)).not.toContain('supabase.co');

    const pubThumb = await request(app).get('/api/v1/courses/reset-by-discipline/thumbnail').expect(200);
    expect(pubThumb.headers['content-type']).toContain('image/jpeg');

    // Unauthenticated stream/thumbnail requests rejected 401
    await request(app).get(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/stream`).expect(401);
    await request(app).get(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/thumbnail`).expect(401);

    // Unenrolled user rejected 403 COURSE_NOT_ENTITLED at request-otp
    const outsiderEmail = 'outsider@company.com';
    const outOtpRes = await request(app)
      .post('/api/v1/courses/auth/request-otp')
      .send({ email: outsiderEmail })
      .expect(403);
    expect(outOtpRes.body.error).toBe('COURSE_NOT_ENTITLED');

    // Enrolled participant streams open step video (200 & 206 Range) and thumbnail, while locked stage-1 is 403 STEP_LOCKED
    const buyerEmail = 'stream-buyer@company.com';
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/enrollments/grant`)
      .set('x-staff-token', 'lionel-admin')
      .send({ email: buyerEmail, fullName: 'Stream Tester' })
      .expect(201);

    await request(app).post('/api/v1/courses/auth/request-otp').send({ email: buyerEmail }).expect(200);
    const buyerVerify = await request(app)
      .post('/api/v1/courses/auth/verify-otp')
      .send({ email: buyerEmail, code: sentOtpCodes[sentOtpCodes.length - 1].code })
      .expect(200);
    const bearer = buyerVerify.body.sessionToken as string;
    const cookieHeader = buyerVerify.headers['set-cookie'][0].split(';')[0];

    const listVideosRes = await request(app)
      .get('/api/v1/courses/reset-by-discipline/videos')
      .set('Cookie', cookieHeader)
      .expect(200);
    expect(listVideosRes.body.videos[0].videoUrl).toBe(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/stream`);
    expect(listVideosRes.body.videos[0].thumbnailUrl).toBe(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/thumbnail`);
    expect(listVideosRes.body.videos[1].videoUrl).toBeNull();
    expect(JSON.stringify(listVideosRes.body)).not.toContain('supabase.co');

    const contentRes = await request(app)
      .get('/api/v1/courses/reset-by-discipline/content')
      .set('Authorization', `Bearer ${bearer}`)
      .expect(200);
    expect(contentRes.body.data.sections[0].videos[0].thumbnailUrl).toBe(
      `/api/v1/courses/reset-by-discipline/videos/${v0Id}/thumbnail`
    );
    expect(contentRes.body.data.sections[0].videos[1].thumbnailUrl).toBeNull();

    const fullStreamRes = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/stream`)
      .set('Cookie', cookieHeader)
      .expect(200);
    expect(fullStreamRes.headers['cache-control']).toBe('private, no-store');
    expect(fullStreamRes.headers['accept-ranges']).toBe('bytes');
    expect(fullStreamRes.headers['content-type']).toContain('video/mp4');

    const rangeStreamRes = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/stream`)
      .set('Authorization', `Bearer ${bearer}`)
      .set('Range', 'bytes=0-7')
      .expect(206);
    expect(rangeStreamRes.headers['content-range']).toBe('bytes 0-7/16');
    expect(rangeStreamRes.headers['accept-ranges']).toBe('bytes');
    expect(rangeStreamRes.body.toString('utf8')).toBe('01234567');

    const stepThumbRes = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/thumbnail`)
      .set('Cookie', cookieHeader)
      .expect(200);
    expect(stepThumbRes.headers['content-type']).toContain('image/jpeg');
    expect(stepThumbRes.headers['cache-control']).toBe('private, max-age=300');
    expect(stepThumbRes.headers['vary']).toContain('Cookie');
    expect(stepThumbRes.headers['vary']).toContain('Authorization');

    const lockedStreamRes = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/videos/${v1Id}/stream`)
      .set('Authorization', `Bearer ${bearer}`)
      .expect(403);
    expect(lockedStreamRes.body.error).toBe('STEP_LOCKED');

    const lockedThumbRes = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/videos/${v1Id}/thumbnail`)
      .set('Authorization', `Bearer ${bearer}`)
      .expect(403);
    expect(lockedThumbRes.body.error).toBe('STEP_LOCKED');
  });

  it('caches positive media session and entitlement across HTTP Range seeks and invalidates on logout/revoke/step-unlock', async () => {
    const { app, sessions, sentOtpCodes, repoCalls } = createInMemoryHarness();

    const courseRes = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline',
        description: 'Recorded masterclass by Mr. Lionel Eersteling',
        thumbnailStorageKey: 'reset_by_discipline/thumbnails/Welcome.jpg',
        priceMinor: 25000,
        currency: 'usd',
      })
      .expect(201);
    const courseId = courseRes.body.data.id;

    const secRes = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'course-steps', title: 'Steps', sortOrder: 1 })
      .expect(201);

    const v0Res = await request(app)
      .post(`/api/v1/admin/courses/sections/${secRes.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'orientation',
        title: 'Orientation',
        providerVideoRef: 'reset_by_discipline/WELCOME VIDEO.mp4',
        thumbnailStorageKey: 'reset_by_discipline/thumbnails/Welcome.jpg',
        durationSeconds: 143,
        sortOrder: 1,
      })
      .expect(201);
    const v0Id = v0Res.body.data.id;

    const v1Res = await request(app)
      .post(`/api/v1/admin/courses/sections/${secRes.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'stage-1',
        title: 'Stage 1',
        providerVideoRef: 'reset_by_discipline/STAGE-01.mp4',
        thumbnailStorageKey: 'reset_by_discipline/thumbnails/Stage- 01.jpg',
        durationSeconds: 228,
        sortOrder: 2,
      })
      .expect(201);
    const v1Id = v1Res.body.data.id;

    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    const buyerEmail = 'cache-tester@company.com';
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/enrollments/grant`)
      .set('x-staff-token', 'lionel-admin')
      .send({ email: buyerEmail, fullName: 'Cache Tester' })
      .expect(201);

    await request(app).post('/api/v1/courses/auth/request-otp').send({ email: buyerEmail }).expect(200);
    const verifyRes = await request(app)
      .post('/api/v1/courses/auth/verify-otp')
      .send({ email: buyerEmail, code: sentOtpCodes[sentOtpCodes.length - 1].code })
      .expect(200);
    const bearer = verifyRes.body.sessionToken as string;

    // 1. Three consecutive Range seeks on v0 hit session/video/enrollment DB only once (requests 2 & 3 = 0 DB lookups)
    repoCalls.sessionFindByTokenHash = 0;
    repoCalls.courseFindVideoById = 0;
    repoCalls.enrollmentFindByCourseAndEmail = 0;

    for (const [range, expectedBody] of [
      ['bytes=0-3', '0123'],
      ['bytes=4-7', '4567'],
      ['bytes=8-11', '89AB'],
    ] as const) {
      const r = await request(app)
        .get(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/stream`)
        .set('Authorization', `Bearer ${bearer}`)
        .set('Range', range)
        .expect(206);
      expect(r.body.toString('utf8')).toBe(expectedBody);
    }

    expect(repoCalls.sessionFindByTokenHash).toBe(1);
    expect(repoCalls.courseFindVideoById).toBe(1);
    expect(repoCalls.enrollmentFindByCourseAndEmail).toBe(1);

    // 2. Denied locked step (403 STEP_LOCKED) is NEVER cached: completing orientation immediately unlocks stage-1
    await request(app)
      .get(`/api/v1/courses/reset-by-discipline/videos/${v1Id}/stream`)
      .set('Authorization', `Bearer ${bearer}`)
      .expect(403);

    await request(app)
      .put('/api/v1/courses/reset-by-discipline/progress')
      .set('Authorization', `Bearer ${bearer}`)
      .send({ step: 'orientation', event: 'completed' })
      .expect(200);

    await request(app)
      .get(`/api/v1/courses/reset-by-discipline/videos/${v1Id}/stream`)
      .set('Authorization', `Bearer ${bearer}`)
      .set('Range', 'bytes=0-3')
      .expect(206);

    // 3. Logout immediately invalidates cached session
    await request(app)
      .post('/api/v1/courses/auth/logout')
      .set('Authorization', `Bearer ${bearer}`)
      .expect(200);
    await request(app)
      .get(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/stream`)
      .set('Authorization', `Bearer ${bearer}`)
      .expect(401);

    // Restore session cleanly via unrevoking & test enrollment revocation invalidation
    for (const s of sessions.values()) {
      s.revokedAt = null;
    }
    await request(app)
      .get(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/stream`)
      .set('Authorization', `Bearer ${bearer}`)
      .set('Range', 'bytes=0-3')
      .expect(206);

    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/enrollments/revoke`)
      .set('x-staff-token', 'lionel-admin')
      .send({ email: buyerEmail, reason: 'chargeback' })
      .expect(200);

    await request(app)
      .get(`/api/v1/courses/reset-by-discipline/videos/${v0Id}/stream`)
      .set('Authorization', `Bearer ${bearer}`)
      .expect(403);
  });

  it('sends branded LP Stripe receipt email to customer and lean internal ops notice (without receipt_url) to info@leadersperformance.ae with strict webhook idempotency', async () => {
    const { app, mod, sentConfirmations } = createInMemoryHarness();

    const courseRes = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline',
        description: 'Recorded masterclass',
        priceMinor: 25000,
        currency: 'usd',
      })
      .expect(201);
    const courseId = courseRes.body.data.id;

    const secRes = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'steps', title: 'Steps', sortOrder: 1 })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/sections/${secRes.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'orientation',
        title: 'Orientation',
        providerVideoRef: 'reset_by_discipline/WELCOME VIDEO.mp4',
        durationSeconds: 143,
        sortOrder: 1,
      })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    // Checkout creates pending enrollment
    const checkoutRes = await request(app)
      .post('/api/v1/courses/reset-by-discipline/checkout')
      .send({
        email: 'receipt-buyer@company.com',
        fullName: 'Alex Leader',
      })
      .expect(200);
    const providerSessionId = checkoutRes.body.checkoutUrl.split('/').pop()!;
    const stripeReceiptUrl = 'https://pay.stripe.com/receipts/payment/rcpt_test_abc123';

    // 1. First webhook confirmation sends receipt payload with sendInternalCopy: true
    await mod.webhookUseCase.handleCheckoutCompleted({
      providerSessionId,
      paymentIntentId: 'pi_test_receipt_1',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      customerName: 'Alex Leader',
      paidAt: new Date('2026-12-04T11:30:00.000Z'),
      transactionId: 'ch_test_receipt_1',
      receiptNumber: '2041-8891',
      receiptUrl: stripeReceiptUrl,
    });

    expect(sentConfirmations).toHaveLength(1);
    expect(sentConfirmations[0]).toMatchObject({
      to: 'receipt-buyer@company.com',
      fullName: 'Alex Leader',
      courseSlug: 'reset-by-discipline',
      amountMinor: 25000,
      currency: 'usd',
      transactionId: 'ch_test_receipt_1',
      receiptNumber: '2041-8891',
      receiptUrl: stripeReceiptUrl,
      sendInternalCopy: true,
    });

    // 2. Webhook retry for the same paid session MUST NOT send duplicate emails
    await mod.webhookUseCase.handleCheckoutCompleted({
      providerSessionId,
      paymentIntentId: 'pi_test_receipt_1',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      customerName: 'Alex Leader',
      paidAt: new Date('2026-12-04T11:30:00.000Z'),
      transactionId: 'ch_test_receipt_1',
      receiptNumber: '2041-8891',
      receiptUrl: stripeReceiptUrl,
    });
    expect(sentConfirmations).toHaveLength(1);

    // 3. Branded HTML includes LP logo, product name, amount, date, transaction ref, and official Stripe receipt link
    expect(formatCoursePaymentAmount(25000, 'usd')).toBe('US $250.00');
    expect(isOfficialStripeReceiptUrl(stripeReceiptUrl)).toBe(true);
    expect(isOfficialStripeReceiptUrl('https://evil.example.com/fake-receipt')).toBe(false);
    expect(isOfficialStripeReceiptUrl('http://pay.stripe.com/insecure')).toBe(false);

    const htmlWithReceipt = buildCoursePurchaseReceiptEmailHtml({
      to: 'receipt-buyer@company.com',
      fullName: 'Alex Leader',
      courseTitle: 'Reset by Discipline',
      courseSlug: 'reset-by-discipline',
      courseUrl: 'https://leadersperformance.ae/courses/reset-by-discipline',
      amountMinor: 25000,
      currency: 'usd',
      paidAt: new Date('2026-12-04T11:30:00.000Z'),
      transactionId: 'ch_test_receipt_1',
      receiptNumber: '2041-8891',
      receiptUrl: stripeReceiptUrl,
    });
    expect(htmlWithReceipt).toContain('logo-gold.png');
    expect(htmlWithReceipt).toContain('Reset by Discipline Masterclass');
    expect(htmlWithReceipt).toContain('Dear Alex Leader,');
    expect(htmlWithReceipt).toContain('US $250.00');
    expect(htmlWithReceipt).toContain('2041-8891');
    expect(htmlWithReceipt).toContain('Download Receipt');
    expect(htmlWithReceipt).toContain(stripeReceiptUrl);

    // 4. Graceful degradation when customer name or receiptUrl is missing (or non-Stripe)
    const htmlMissingDetails = buildCoursePurchaseReceiptEmailHtml({
      to: 'anon-buyer@company.com',
      fullName: null,
      courseTitle: 'Reset by Discipline',
      courseSlug: 'reset-by-discipline',
      courseUrl: 'https://leadersperformance.ae/courses/reset-by-discipline',
      amountMinor: 25000,
      currency: 'usd',
      paidAt: new Date('2026-12-04T11:30:00.000Z'),
      transactionId: 'pi_test_no_receipt',
      receiptUrl: 'https://not-stripe.example.com/fake',
    });
    expect(htmlMissingDetails).toContain('Hello,');
    expect(htmlMissingDetails).not.toContain('null');
    expect(htmlMissingDetails).not.toContain('Download Receipt');
    expect(htmlMissingDetails).not.toContain('not-stripe.example.com');

    // 5. SmtpEmailAdapter sends identical HTML to customer AND info@leadersperformance.ae (and isolates failures)
    const prevOutbound = process.env.ENABLE_OUTBOUND_EMAILS;
    process.env.ENABLE_OUTBOUND_EMAILS = 'true';
    const sentCalls: Array<{ contactId: string; subject: string; html: string }> = [];
    try {
      const adapter = new SmtpEmailAdapter({
        upsertContact: async (p) => `cid_${p.email}`,
        sendEmail: async (contactId, subject, html) => {
          sentCalls.push({ contactId, subject, html });
          return { success: true } as any;
        },
      });
      await adapter.sendEnrollmentConfirmationEmail({
        to: 'receipt-buyer@company.com',
        fullName: 'Alex Leader',
        courseTitle: 'Reset by Discipline',
        courseSlug: 'reset-by-discipline',
        courseUrl: 'https://leadersperformance.ae/courses/reset-by-discipline',
        amountMinor: 25000,
        currency: 'usd',
        paidAt: new Date('2026-12-04T11:30:00.000Z'),
        transactionId: 'ch_test_receipt_1',
        receiptNumber: '2041-8891',
        receiptUrl: stripeReceiptUrl,
        sendInternalCopy: true,
      });

      expect(sentCalls).toHaveLength(2);
      expect(sentCalls[0].contactId).toBe('cid_receipt-buyer@company.com');
      expect(sentCalls[0].subject).toContain('Reset by Discipline Masterclass');
      expect(sentCalls[0].html).toContain(stripeReceiptUrl);
      expect(sentCalls[1].contactId).toBe('cid_info@leadersperformance.ae');
      expect(sentCalls[1].subject).toContain('[Internal Purchase Notice]');
      // Lionel's 15 Dec 2026 privacy adjustment: info@leadersperformance.ae gets ONLY an internal ops notice,
      // NEVER the buyer's full Stripe receipt or receipt_url.
      expect(sentCalls[1].html).toContain('INTERNAL OPERATIONS NOTICE');
      expect(sentCalls[1].html).toContain('Reset by Discipline Masterclass');
      expect(sentCalls[1].html).toContain('Alex Leader (receipt-buyer@company.com)');
      expect(sentCalls[1].html).toContain('US $250.00');
      expect(sentCalls[1].html).toContain('ch_test_receipt_1');
      expect(sentCalls[1].html).not.toContain(stripeReceiptUrl);
      expect(sentCalls[1].html).not.toContain('Download Receipt');

      // Failure on customer delivery must not block internal copy to info@leadersperformance.ae
      const isolatedCalls: string[] = [];
      const failingCustomerAdapter = new SmtpEmailAdapter({
        upsertContact: async (p) => `cid_${p.email}`,
        sendEmail: async (contactId) => {
          if (contactId === 'cid_receipt-buyer@company.com') {
            throw new Error('Transient SMTP error');
          }
          isolatedCalls.push(contactId);
          return { success: true } as any;
        },
      });
      await failingCustomerAdapter.sendEnrollmentConfirmationEmail({
        to: 'receipt-buyer@company.com',
        fullName: 'Alex Leader',
        courseTitle: 'Reset by Discipline',
        courseSlug: 'reset-by-discipline',
        courseUrl: 'https://leadersperformance.ae/courses/reset-by-discipline',
        amountMinor: 25000,
        currency: 'usd',
        receiptUrl: stripeReceiptUrl,
        sendInternalCopy: true,
      });
      expect(isolatedCalls).toEqual(['cid_info@leadersperformance.ae']);
    } finally {
      if (prevOutbound === undefined) {
        delete process.env.ENABLE_OUTBOUND_EMAILS;
      } else {
        process.env.ENABLE_OUTBOUND_EMAILS = prevOutbound;
      }
    }
  });

  it('serves GET /api/v1/courses/welcome-video publicly before /:slug with { videoUrl, posterUrl }', async () => {
    const { app } = createInMemoryHarness();

    const resV1 = await request(app).get('/api/v1/courses/welcome-video').expect(200);
    expect(resV1.body).toEqual({
      videoUrl:
        'https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/sign/masterclass/courses-landinding-page/LIONEL%20EERSTELING%20WEBSITE.mp4?token=mock',
      posterUrl: null,
    });

    const resLegacy = await request(app).get('/api/courses/welcome-video').expect(200);
    expect(resLegacy.body.videoUrl).toContain('LIONEL%20EERSTELING%20WEBSITE.mp4');
    expect(resLegacy.body.posterUrl).toBeNull();
  });

  it('supports guest-first direct Stripe Checkout, race-safe /checkout/confirm with 24h auto-session cookie, wrong-product rejection & webhook idempotency', async () => {
    const { app, mod, checkoutCalls, enrollments, sentConfirmations, mockRetrievedSessions } =
      createInMemoryHarness();

    // Publish Reset by Discipline Masterclass at US$250
    const created = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline Masterclass',
        description: 'Recorded executive masterclass by Lionel Eersteling',
        priceMinor: 25000,
        currency: 'usd',
        accessType: 'PAID',
      })
      .expect(201);
    const courseId = created.body.data.id;
    const sec = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'orientation', title: 'Orientation', sortOrder: 1 })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/sections/${sec.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'welcome',
        title: 'Welcome',
        providerVideoRef: 'courses/reset/welcome.mp4',
        durationSeconds: 180,
        sortOrder: 1,
        isPreview: false,
      })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    // 1. Guest-first checkout (NO email, NO pre-payment form, Dutch locale + UTM attribution)
    const guestCheckout = await request(app)
      .post('/api/v1/courses/reset-by-discipline/checkout')
      .send({
        locale: 'nl',
        attribution: { utm_source: 'linkedin', utm_campaign: 'q4_launch' },
      })
      .expect(200);

    expect(guestCheckout.body.checkoutUrl).toContain('https://checkout.stripe.com/pay/cs_test_guest_');
    expect(enrollments.size).toBe(0); // Zero unpaid PENDING rows created on abandoned checkout!
    expect(checkoutCalls[0].locale).toBe('nl');
    expect(checkoutCalls[0].successUrl).toContain('/nl/courses/reset-by-discipline?session_id={CHECKOUT_SESSION_ID}&success=true');
    expect(checkoutCalls[0].cancelUrl).toContain('/nl/courses/reset-by-discipline?cancelled=true');

    // 2. Reject invalid session_id format
    await request(app)
      .get('/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=not_a_stripe_session')
      .expect(400);

    // 3. Reject wrong-product session_id (e.g. a book purchase)
    mockRetrievedSessions.set('cs_test_book_order_1', {
      providerSessionId: 'cs_test_book_order_1',
      paymentStatus: 'paid',
      paymentIntentId: 'pi_book_1',
      amountTotal: 4900,
      currency: 'usd',
      livemode: false,
      metadataCourseId: null,
      metadataCourseSlug: 'the-founders-next-move-book',
      metadataEnrollmentId: null,
      metadataLocale: 'en',
      attribution: null,
      customerEmail: 'bookbuyer@example.com',
      customerName: 'Book Buyer',
      paidAt: new Date(),
      transactionId: 'ch_book_1',
      receiptNumber: null,
      receiptUrl: 'https://pay.stripe.com/receipts/book_1',
    });
    await request(app)
      .get('/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=cs_test_book_order_1')
      .expect(400);

    // 4. Paid guest session arrives at /checkout/confirm BEFORE Stripe webhook (race condition)
    const freshSessionId = 'cs_test_reset_guest_paid_1';
    const stripeReceiptUrl = 'https://pay.stripe.com/receipts/payment/CAcaFwoTEST_GUEST';
    mockRetrievedSessions.set(freshSessionId, {
      providerSessionId: freshSessionId,
      paymentStatus: 'paid',
      paymentIntentId: 'pi_reset_guest_1',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      metadataCourseId: courseId,
      metadataCourseSlug: 'reset-by-discipline',
      metadataEnrollmentId: null,
      metadataLocale: 'en',
      attribution: { utm_source: 'linkedin' },
      customerEmail: 'Founder.Guest@Example.com',
      customerName: 'Guest Founder',
      paidAt: new Date(),
      transactionId: 'ch_reset_guest_1',
      receiptNumber: '5511-2233',
      receiptUrl: stripeReceiptUrl,
    });

    const confirmRes = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=${freshSessionId}`)
      .expect(200);

    expect(confirmRes.body.confirmed).toBe(true);
    expect(confirmRes.body.headline).toBe('Payment confirmed — your Reset by Discipline course is ready.');
    expect(confirmRes.body.productName).toBe('Reset by Discipline Masterclass');
    expect(confirmRes.body.customerEmail).toBe('founder.guest@example.com');
    expect(confirmRes.body.amountMinor).toBe(25000);
    expect(confirmRes.body.currency).toBe('USD');
    expect(confirmRes.body.receiptUrl).toBe(stripeReceiptUrl);
    expect(confirmRes.body.courseUrl).toBe('/courses/reset-by-discipline/learn');
    expect(confirmRes.body.sessionCreated).toBe(true);
    expect(confirmRes.body.autoSession).toBeUndefined(); // Never leak raw token in JSON

    const setCookieHeader = String(confirmRes.headers['set-cookie'] || '');
    expect(setCookieHeader).toContain('lp_course_session=');
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('SameSite=Lax');

    expect(enrollments.size).toBe(1);
    expect(sentConfirmations).toHaveLength(1);

    // 5. Refreshing /checkout/confirm AND receiving Stripe webhook afterwards must be strictly idempotent
    await request(app)
      .get(`/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=${freshSessionId}`)
      .expect(200);
    await mod.webhookUseCase.handleCheckoutCompleted({
      providerSessionId: freshSessionId,
      paymentIntentId: 'pi_reset_guest_1',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      metadataCourseId: courseId,
      metadataCourseSlug: 'reset-by-discipline',
      paymentStatus: 'paid',
      customerEmail: 'Founder.Guest@Example.com',
      customerName: 'Guest Founder',
      paidAt: new Date(),
      transactionId: 'ch_reset_guest_1',
      receiptUrl: stripeReceiptUrl,
    });
    expect(sentConfirmations).toHaveLength(1); // Exactly-once email!

    // 6. Stale (>24h) paid session returns receipt details WITHOUT issuing a new auto-session cookie
    const staleSessionId = 'cs_test_reset_guest_stale_48h';
    mockRetrievedSessions.set(staleSessionId, {
      providerSessionId: staleSessionId,
      paymentStatus: 'paid',
      paymentIntentId: 'pi_reset_stale_1',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      metadataCourseId: courseId,
      metadataCourseSlug: 'reset-by-discipline',
      metadataEnrollmentId: null,
      metadataLocale: 'en',
      attribution: null,
      customerEmail: 'stale.buyer@example.com',
      customerName: 'Stale Buyer',
      paidAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
      transactionId: 'ch_reset_stale_1',
      receiptNumber: null,
      receiptUrl: stripeReceiptUrl,
    });
    const staleRes = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=${staleSessionId}`)
      .expect(200);
    expect(staleRes.body.confirmed).toBe(true);
    expect(staleRes.body.sessionCreated).toBe(false);
    expect(staleRes.headers['set-cookie']).toBeUndefined();
  });

  it('serves GET /api/v1/courses/my-learning with strict 401 guard, Founder’s Next Move progress, PAID/REFUNDED payments & per-currency totalPaid', async () => {
    const { app, sentOtpCodes, mockMyLearningSnapshots } = createInMemoryHarness();

    // 1. 401 without session cookie/token
    await request(app).get('/api/v1/courses/my-learning').expect(401);

    const johnEmail = 'john@example.com';
    // Buyer of ONLY The Founder's Next Move is still entitled to request & verify OTP
    mockMyLearningSnapshots.set(johnEmail, {
      fullName: 'John Doe',
      foundersNextMove: {
        courseProgress: 50,
        currentStage: 3,
        submissionStatus: 'draft',
      },
      payments: [
        {
          id: 'pay_reset_1',
          courseSlug: 'reset-by-discipline',
          status: 'PAID',
          amountMinor: 25000,
          currency: 'usd',
          paidAt: new Date('2026-12-01T10:15:00.000Z'),
          receiptUrl: 'https://pay.stripe.com/receipts/reset_1',
          invoiceUrl: null,
        },
        {
          id: 'pay_fnm_1',
          courseSlug: 'founders-next-move',
          status: 'PAID',
          amountMinor: 75000,
          currency: 'USD',
          paidAt: new Date('2026-12-10T12:00:00.000Z'),
          receiptUrl: 'https://pay.stripe.com/receipts/fnm_1',
          invoiceUrl: null,
        },
        {
          id: 'pay_refunded_1',
          courseSlug: 'reset-by-discipline',
          status: 'REFUNDED',
          amountMinor: 25000,
          currency: 'usd',
          paidAt: new Date('2026-11-20T09:00:00.000Z'),
          receiptUrl: null,
          invoiceUrl: null,
        },
      ],
    });

    await request(app).post('/api/v1/courses/auth/request-otp').send({ email: johnEmail }).expect(200);
    const johnToken = (
      await request(app)
        .post('/api/v1/courses/auth/verify-otp')
        .send({ email: johnEmail, code: sentOtpCodes[sentOtpCodes.length - 1].code })
        .expect(200)
    ).body.sessionToken as string;

    const res = await request(app)
      .get('/api/v1/courses/my-learning')
      .set('Authorization', `Bearer ${johnToken}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data.participant).toEqual({
      email: 'john@example.com',
      fullName: 'John Doe',
    });
    expect(res.body.data.courses).toEqual([
      {
        slug: 'founders-next-move',
        lessonsCompleted: 2,
        lessonsTotal: 4,
        percent: 50,
        nextLesson: { key: 'stage-3', title: 'Prepare for Performance' },
        continueUrl: '/masterclass',
      },
    ]);
    // Sorted newest-first; includes PAID & REFUNDED
    expect(res.body.data.payments).toHaveLength(3);
    expect(res.body.data.payments[0].id).toBe('pay_fnm_1');
    expect(res.body.data.payments[1].id).toBe('pay_reset_1');
    expect(res.body.data.payments[2].status).toBe('REFUNDED');
    // totalPaid excludes REFUNDED (25000 + 75000 = 100000)
    expect(res.body.data.totalPaid).toEqual([{ currency: 'usd', amountMinor: 100000 }]);

    // Completed Founder's Next Move -> nextLesson is null & empty fullName -> null
    mockMyLearningSnapshots.set(johnEmail, {
      fullName: '   ',
      foundersNextMove: {
        courseProgress: 100,
        currentStage: 4,
        submissionStatus: 'submitted',
      },
      payments: [],
    });
    const doneRes = await request(app)
      .get('/api/v1/courses/my-learning')
      .set('Authorization', `Bearer ${johnToken}`)
      .expect(200);
    expect(doneRes.body.data.participant.fullName).toBeNull();
    expect(doneRes.body.data.courses[0].lessonsCompleted).toBe(4);
    expect(doneRes.body.data.courses[0].percent).toBe(100);
    expect(doneRes.body.data.courses[0].nextLesson).toBeNull();
    expect(doneRes.body.data.totalPaid).toEqual([]);
  });

  it('auto-refunds duplicate purchases, deduplicates confirmation sessions, returns 404 for unknown session_id, preserves leadSource & NL email links, returns 503 on DB timeout, and uses fast OTP check', async () => {
    const {
      app,
      mod,
      sessions,
      enrollments,
      payments,
      enrollmentRepo,
      refundCalls,
      sentConfirmations,
      ghlTagCalls,
      mockRetrievedSessions,
      mockMyLearningSnapshots,
      myLearningAdapterCalls,
    } = createInMemoryHarness();

    const created = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline Masterclass',
        description: 'Recorded executive masterclass by Lionel Eersteling',
        priceMinor: 25000,
        currency: 'usd',
        accessType: 'PAID',
      })
      .expect(201);
    const courseId = created.body.data.id;
    const sec = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'orientation', title: 'Orientation', sortOrder: 1 })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/sections/${sec.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'welcome',
        title: 'Welcome',
        providerVideoRef: 'courses/reset/welcome.mp4',
        durationSeconds: 180,
        sortOrder: 1,
        isPreview: false,
      })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    // 1. Unknown Stripe session_id returns 404 NOT_FOUND (never 500)
    const missingRes = await request(app)
      .get('/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=cs_test_doesnotexist123')
      .expect(404);
    expect(missingRes.body.error).toBe('NOT_FOUND');

    // 2. First guest purchase in Dutch with custom leadSource ('linkedin_ad')
    const firstSessionId = 'cs_test_nl_first_1';
    mockRetrievedSessions.set(firstSessionId, {
      providerSessionId: firstSessionId,
      paymentStatus: 'paid',
      paymentIntentId: 'pi_nl_first_1',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      metadataCourseId: courseId,
      metadataCourseSlug: 'reset-by-discipline',
      metadataEnrollmentId: null,
      metadataLocale: 'nl',
      metadataLeadSource: 'linkedin_ad',
      attribution: { utm_source: 'linkedin' },
      customerEmail: 'dutch.buyer@example.com',
      customerName: 'Jan de Vries',
      paidAt: new Date(),
      transactionId: 'ch_nl_first_1',
      receiptNumber: 'NL-1001',
      receiptUrl: 'https://pay.stripe.com/receipts/nl_1',
    });

    const firstConfirm = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=${firstSessionId}`)
      .expect(200);
    expect(firstConfirm.body.confirmed).toBe(true);
    expect(firstConfirm.body.alreadyOwned).toBe(false);
    expect(firstConfirm.body.refunded).toBe(false);
    expect(firstConfirm.body.sessionCreated).toBe(true);
    expect(firstConfirm.body.courseUrl).toBe('/nl/courses/reset-by-discipline/learn');

    // Verify leadSource preserved & Dutch courseUrl in purchase confirmation email
    const savedEnrollment = Array.from(enrollments.values()).find((e) => e.email === 'dutch.buyer@example.com');
    expect(savedEnrollment?.leadSource).toBe('linkedin_ad');
    expect(sentConfirmations).toHaveLength(1);
    expect(sentConfirmations[0].courseUrl).toBe('https://leadersperformance.ae/nl/courses/reset-by-discipline/learn');

    // 3. Refreshing /checkout/confirm multiple times must NOT create extra course_sessions rows
    const sessionCountAfterFirst = sessions.size;
    expect(sessionCountAfterFirst).toBe(1);
    const refresh1 = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=${firstSessionId}`)
      .expect(200);
    expect(refresh1.body.sessionCreated).toBe(false);
    expect(sessions.size).toBe(1);
    const refresh2 = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=${firstSessionId}`)
      .expect(200);
    expect(refresh2.body.sessionCreated).toBe(false);
    expect(sessions.size).toBe(1);

    // 4. Same email pays again in a second Stripe Checkout session (e.g. logged out on another device)
    const duplicateSessionId = 'cs_test_nl_dup_2';
    mockRetrievedSessions.set(duplicateSessionId, {
      providerSessionId: duplicateSessionId,
      paymentStatus: 'paid',
      paymentIntentId: 'pi_nl_dup_2',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      metadataCourseId: courseId,
      metadataCourseSlug: 'reset-by-discipline',
      metadataEnrollmentId: null,
      metadataLocale: 'nl',
      metadataLeadSource: 'website',
      attribution: null,
      customerEmail: 'DUTCH.BUYER@example.com',
      customerName: 'Jan de Vries',
      paidAt: new Date(),
      transactionId: 'ch_nl_dup_2',
      receiptNumber: 'NL-1002',
      receiptUrl: 'https://pay.stripe.com/receipts/nl_2',
    });

    const dupConfirm = await request(app)
      .get(`/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=${duplicateSessionId}`)
      .expect(200);

    expect(dupConfirm.body.confirmed).toBe(true);
    expect(dupConfirm.body.alreadyOwned).toBe(true);
    expect(dupConfirm.body.refunded).toBe(true);
    expect(dupConfirm.body.paymentStatus).toBe('refunded');
    expect(refundCalls).toHaveLength(1);
    expect(refundCalls[0]).toEqual({ paymentIntentId: 'pi_nl_dup_2', reason: 'duplicate' });
    // Existing enrollment stays ACTIVE & no duplicate purchase email / GHL tag was sent
    expect(savedEnrollment?.status).toBe('ACTIVE');
    expect(savedEnrollment?.accessGranted).toBe(true);
    expect(sentConfirmations).toHaveLength(1);
    expect(ghlTagCalls).toHaveLength(1); // Only from the first purchase, none from duplicate
    const dupPaymentRow = Array.from(payments.values()).find((p) => p.providerSessionId === duplicateSessionId);
    expect(dupPaymentRow?.status).toBe('REFUNDED');

    // Webhook arriving afterwards for the same duplicate session is idempotent (no second refund!)
    const dupWebhook = await mod.webhookUseCase.handleCheckoutCompleted({
      providerSessionId: duplicateSessionId,
      paymentIntentId: 'pi_nl_dup_2',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      metadataCourseId: courseId,
      metadataCourseSlug: 'reset-by-discipline',
      paymentStatus: 'paid',
      customerEmail: 'dutch.buyer@example.com',
      customerName: 'Jan de Vries',
      paidAt: new Date(),
    });
    expect(dupWebhook.alreadyOwned).toBe(true);
    expect(refundCalls).toHaveLength(1);

    // 5. Fast DB-only OTP entitlement check for Founder's Next Move buyer (0 snapshot/Stripe calls)
    mockMyLearningSnapshots.set('fnm.fast@example.com', {
      fullName: 'Fast Buyer',
      foundersNextMove: { courseProgress: 25, currentStage: 2, submissionStatus: 'draft' },
      payments: [],
    });
    const snapsBefore = myLearningAdapterCalls.snapshot;
    const fastBefore = myLearningAdapterCalls.fastCheck;
    await request(app)
      .post('/api/v1/courses/auth/request-otp')
      .send({ email: 'fnm.fast@example.com' })
      .expect(200);
    expect(myLearningAdapterCalls.fastCheck).toBe(fastBefore + 1);
    expect(myLearningAdapterCalls.snapshot).toBe(snapsBefore);

    // 6. Transient Prisma DB timeout returns 503 SERVICE_UNAVAILABLE (not 500)
    const origListActive = enrollmentRepo.listActiveByEmail.bind(enrollmentRepo);
    enrollmentRepo.listActiveByEmail = async () => {
      const err = new Error('Timed out fetching a new connection from the connection pool');
      (err as any).code = 'P2024';
      throw err;
    };
    try {
      const busyRes = await request(app)
        .post('/api/v1/courses/auth/request-otp')
        .send({ email: 'fnm.fast@example.com' })
        .expect(503);
      expect(busyRes.body.error).toBe('SERVICE_UNAVAILABLE');
      expect(busyRes.body.message).toContain('try again');
    } finally {
      enrollmentRepo.listActiveByEmail = origListActive;
    }

    // 7. Race-condition safety (Issue 1): if enrollment is already ACTIVE before payment row exists
    // (simulating confirm A + webhook B racing on a buyer's FIRST purchase), first payment is NEVER refunded!
    await enrollmentRepo.upsertEnrollment({
      courseId,
      email: 'race.buyer@example.com',
      fullName: 'Race Buyer',
      status: 'ACTIVE',
      source: 'STRIPE',
      accessGranted: true,
      enrolledAt: new Date(),
    });
    const raceRefundsBefore = refundCalls.length;
    const raceRes = await mod.webhookUseCase.handleCheckoutCompleted({
      providerSessionId: 'cs_test_race_first_1',
      paymentIntentId: 'pi_race_first_1',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      metadataCourseId: courseId,
      metadataCourseSlug: 'reset-by-discipline',
      paymentStatus: 'paid',
      customerEmail: 'race.buyer@example.com',
      customerName: 'Race Buyer',
      paidAt: new Date(),
    });
    expect(raceRes.alreadyOwned).toBe(false);
    expect(raceRes.refunded).toBe(false);
    expect(refundCalls).toHaveLength(raceRefundsBefore);

    // 8. Stripe charge.refunded webhook for the earlier duplicate refund must NOT revoke existing ACTIVE access
    await mod.webhookUseCase.handleRefundOrDispute({
      paymentIntentId: 'pi_nl_dup_2',
      kind: 'REFUND',
      amountRefundedMinor: 25000,
      fullyRefunded: true,
    });
    const dutchEnrAfterChargeWebhook = await enrollmentRepo.findByCourseAndEmail(courseId, 'dutch.buyer@example.com');
    expect(dutchEnrAfterChargeWebhook?.status).toBe('ACTIVE');
    expect(dutchEnrAfterChargeWebhook?.accessGranted).toBe(true);
  });

  it('keeps failed duplicate Stripe refunds as PAID, alerts ops, preserves refunded=false across refreshes, and succeeds on retry', async () => {
    const {
      app,
      payments,
      refundCalls,
      refundFailedAlerts,
      setShouldFailRefund,
      mockRetrievedSessions,
    } = createInMemoryHarness();

    const created = await request(app)
      .post('/api/v1/admin/courses')
      .set('x-staff-token', 'lionel-admin')
      .send({
        slug: 'reset-by-discipline',
        title: 'Reset by Discipline Masterclass',
        description: 'Recorded executive masterclass by Lionel Eersteling',
        priceMinor: 25000,
        currency: 'usd',
        accessType: 'PAID',
      })
      .expect(201);
    const courseId = created.body.data.id;
    const sec = await request(app)
      .post(`/api/v1/admin/courses/${courseId}/sections`)
      .set('x-staff-token', 'lionel-admin')
      .send({ sectionKey: 'orientation', title: 'Orientation', sortOrder: 1 })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/sections/${sec.body.data.id}/videos`)
      .set('x-staff-token', 'lionel-admin')
      .send({
        videoKey: 'welcome',
        title: 'Welcome',
        providerVideoRef: 'courses/reset/welcome.mp4',
        durationSeconds: 180,
        sortOrder: 1,
        isPreview: false,
      })
      .expect(201);
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/publish`)
      .set('x-staff-token', 'lionel-admin')
      .expect(200);

    // First legitimate purchase
    mockRetrievedSessions.set('cs_test_failref_1', {
      providerSessionId: 'cs_test_failref_1',
      paymentStatus: 'paid',
      paymentIntentId: 'pi_failref_1',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      metadataCourseId: courseId,
      metadataCourseSlug: 'reset-by-discipline',
      metadataEnrollmentId: null,
      metadataLocale: 'en',
      metadataLeadSource: 'website',
      attribution: null,
      customerEmail: 'retry.buyer@example.com',
      customerName: 'Retry Buyer',
      paidAt: new Date(),
      transactionId: 'ch_failref_1',
      receiptNumber: null,
      receiptUrl: null,
    });
    await request(app)
      .get('/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=cs_test_failref_1')
      .expect(200);

    // Second duplicate purchase while Stripe refund API fails
    setShouldFailRefund(true);
    mockRetrievedSessions.set('cs_test_failref_2', {
      providerSessionId: 'cs_test_failref_2',
      paymentStatus: 'paid',
      paymentIntentId: 'pi_failref_2',
      amountTotal: 25000,
      currency: 'usd',
      livemode: false,
      metadataCourseId: courseId,
      metadataCourseSlug: 'reset-by-discipline',
      metadataEnrollmentId: null,
      metadataLocale: 'en',
      metadataLeadSource: 'website',
      attribution: null,
      customerEmail: 'retry.buyer@example.com',
      customerName: 'Retry Buyer',
      paidAt: new Date(),
      transactionId: 'ch_failref_2',
      receiptNumber: null,
      receiptUrl: null,
    });

    const fail1 = await request(app)
      .get('/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=cs_test_failref_2')
      .expect(200);
    expect(fail1.body.alreadyOwned).toBe(true);
    expect(fail1.body.refunded).toBe(false);
    expect(fail1.body.paymentStatus).toBe('paid');
    expect(refundFailedAlerts).toHaveLength(1);

    // DB row MUST remain PAID (not falsely marked REFUNDED)
    const pay2Row = [...payments.values()].find((p) => p.providerSessionId === 'cs_test_failref_2');
    expect(pay2Row?.status).toBe('PAID');

    // Refreshing while Stripe refund still fails MUST still report refunded: false (never flips to true!)
    const fail2 = await request(app)
      .get('/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=cs_test_failref_2')
      .expect(200);
    expect(fail2.body.alreadyOwned).toBe(true);
    expect(fail2.body.refunded).toBe(false);
    expect(fail2.body.paymentStatus).toBe('paid');
    expect(refundFailedAlerts).toHaveLength(1); // No duplicate ops alert spam on refresh

    // Revisiting the FIRST purchase (S1) while failed-refund duplicate S2 is still PAID must NEVER refund S1!
    const refundCallsBeforeS1Revisit = refundCalls.length;
    const revisitS1 = await request(app)
      .get('/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=cs_test_failref_1')
      .expect(200);
    expect(revisitS1.body.alreadyOwned).toBe(false);
    expect(revisitS1.body.refunded).toBe(false);
    expect(revisitS1.body.paymentStatus).toBe('paid');
    expect(refundCalls).toHaveLength(refundCallsBeforeS1Revisit);
    const pay1Row = [...payments.values()].find((p) => p.providerSessionId === 'cs_test_failref_1');
    expect(pay1Row?.status).toBe('PAID');

    // When Stripe recovers on next retry, same PaymentIntent is refunded and DB row updates to REFUNDED
    setShouldFailRefund(false);
    const recovered = await request(app)
      .get('/api/v1/courses/reset-by-discipline/checkout/confirm?session_id=cs_test_failref_2')
      .expect(200);
    expect(recovered.body.alreadyOwned).toBe(true);
    expect(recovered.body.refunded).toBe(true);
    expect(recovered.body.paymentStatus).toBe('refunded');
    expect(refundCalls[refundCalls.length - 1]).toEqual({ paymentIntentId: 'pi_failref_2', reason: 'duplicate' });
    const pay2After = [...payments.values()].find((p) => p.providerSessionId === 'cs_test_failref_2');
    expect(pay2After?.status).toBe('REFUNDED');
  });
});
