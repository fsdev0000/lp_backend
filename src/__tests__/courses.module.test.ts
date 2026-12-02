import express from 'express';
import request from 'supertest';
import { randomUUID } from 'crypto';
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
  ISessionRepository,
} from '../modules/courses/domain/repositories/interfaces';
import {
  IEmailDeliveryAdapter,
  IGhlAdapter,
  IPaymentAdapter,
  IStaffAuthAdapter,
  IStorageAdapter,
  IVideoProviderAdapter,
} from '../modules/courses/application/adapters/interfaces';
import { CoursesModuleConfig } from '../modules/courses/config/courses.config';
import { NotFoundError } from '../modules/courses/domain/errors/CourseDomainError';
import { calculateCompletionPercent, normalizeEmail } from '../modules/courses/domain/rules/courseRules';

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
  const sentOtpCodes: Array<{ to: string; code: string }> = [];
  const sentConfirmations: Array<{ to: string; courseTitle: string }> = [];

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
            updatedAt: now,
          }
        : {
            id: randomUUID(),
            courseId: input.courseId,
            email: clean,
            fullName: input.fullName ?? null,
            company: input.company ?? null,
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

  const paymentRepo: IPaymentRepository = {
    async findByProviderSessionId(sid) {
      return [...payments.values()].find((p) => p.providerSessionId === sid) ?? null;
    },
    async findByPaymentIntent(pi) {
      return [...payments.values()].filter((p) => p.providerPaymentIntent === pi);
    },
    async createOrUpdatePending(input) {
      const existing = [...payments.values()].find((p) => p.providerSessionId === input.providerSessionId);
      const now = new Date();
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
      payments.set(pay.id, { ...pay, status: input.status });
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

  const sessionRepo: ISessionRepository = {
    async findByTokenHash(tokenHash) {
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
  };

  const emailAdapter: IEmailDeliveryAdapter = {
    async sendOtpCodeEmail({ to, code }) {
      sentOtpCodes.push({ to, code });
    },
    async sendEnrollmentConfirmationEmail({ to, courseTitle }) {
      sentConfirmations.push({ to, courseTitle });
    },
  };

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
  };

  const storageAdapter: IStorageAdapter = {
    async getSignedAssetUrl(key, ttlSeconds) {
      return `https://signed.example.com/asset/${key}?ttl=${ttlSeconds}`;
    },
    async putAsset() {},
  };

  const paymentAdapter: IPaymentAdapter = {
    isPurchaseLivemodeAllowed: () => true,
    async createCheckoutSession({ enrollmentId }) {
      return {
        providerSessionId: `cs_test_${enrollmentId}`,
        checkoutUrl: `https://checkout.stripe.com/pay/cs_test_${enrollmentId}`,
        livemode: false,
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
    async tagCoursePurchaser() {},
  };

  const mod = createCoursesModule({
    config,
    courseRepo,
    enrollmentRepo,
    paymentRepo,
    progressRepo,
    otpRepo,
    sessionRepo,
    emailAdapter,
    videoAdapter,
    storageAdapter,
    paymentAdapter,
    staffAuthAdapter,
    ghlAdapter,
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
    sentOtpCodes,
    sentConfirmations,
    enrollments,
  };
}

describe('Founder-Led Courses Module — Full End-to-End & Security Verification', () => {
  it('enforces Swagger OpenAPI documentation availability at /api/v1/courses/openapi.json', async () => {
    const { app } = createInMemoryHarness();
    const res = await request(app).get('/api/v1/courses/openapi.json').expect(200);
    expect(res.body.openapi).toBe('3.0.0');
    expect(res.body.paths['/courses/auth/request-otp']).toBeDefined();
    expect(res.body.paths['/courses/auth/verify-otp']).toBeDefined();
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

    // 3. Anti-enumeration & OTP security
    const email = 'buyer@company.com';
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

    // 4. Auth alone does NOT unlock unpaid course (strict separation)
    const myUnpaid = await request(app).get('/api/v1/courses/my-courses').set('Cookie', cookieHeader).expect(200);
    expect(myUnpaid.body.data).toEqual([]);
    await request(app).get(`/api/v1/courses/${courseId}/content`).set('Cookie', cookieHeader).expect(403);

    // 5. Stripe checkout + webhook activates entitlement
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
    expect(playRes.body.data.playbackUrl).toContain('ttl=21600');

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

    // 3. Authenticate buyer via OTP (not enrolled yet) -> 403 COURSE_NOT_ENTITLED
    const buyerEmail = 'paid-reset@company.com';
    await request(app).post('/api/courses/auth/request-otp').send({ email: buyerEmail }).expect(200);
    const otpCode = sentOtpCodes[sentOtpCodes.length - 1].code;
    const verifyRes = await request(app)
      .post('/api/courses/auth/verify-otp')
      .send({ email: buyerEmail, code: otpCode })
      .expect(200);
    const sessionToken = verifyRes.body.sessionToken as string;
    const cookieHeader = verifyRes.headers['set-cookie'][0].split(';')[0];

    const unpaidRes = await request(app)
      .get('/api/courses/reset-by-discipline/videos')
      .set('Authorization', `Bearer ${sessionToken}`)
      .expect(403);
    expect(unpaidRes.body.error).toBe('COURSE_NOT_ENTITLED');
    expect(unpaidRes.body.videos).toBeUndefined();

    // 4. Grant paid access -> returns 200 with Cache-Control: private, no-store, 6 steps in order, signed <= 6h
    await request(app)
      .post(`/api/v1/admin/courses/${courseId}/enrollments/grant`)
      .set('x-staff-token', 'lionel-admin')
      .send({ email: buyerEmail, fullName: 'Paid Participant' })
      .expect(201);

    const clampedRes = await request(app)
      .get('/api/courses/reset-by-discipline/videos?expiresIn=99999')
      .set('Authorization', `Bearer ${sessionToken}`)
      .expect(200);

    expect(clampedRes.headers['cache-control']).toBe('private, no-store');
    expect(clampedRes.body.courseSlug).toBe('reset-by-discipline');
    expect(clampedRes.body.expiresInSeconds).toBe(21600);
    expect(clampedRes.body.totalVideos).toBe(6);
    expect(clampedRes.body.videos.map((v: any) => v.step)).toEqual([
      'orientation',
      'stage-1',
      'stage-2',
      'stage-3',
      'stage-4',
      'closing',
    ]);
    for (const v of clampedRes.body.videos) {
      expect(typeof v.title).toBe('string');
      expect(typeof v.durationSeconds).toBe('number');
      expect(v.videoUrl).toContain(`reset-by-discipline/${v.step}.mp4?ttl=21600`);
      expect(v.thumbnailUrl).toContain(`asset/reset-by-discipline/${v.step}.webp?ttl=21600`);
    }

    // 5. Cookie auth also works & smaller expiresIn query parameter is respected
    const customTtlRes = await request(app)
      .get('/api/courses/reset-by-discipline/videos?expiresIn=600')
      .set('Cookie', cookieHeader)
      .expect(200);
    expect(customTtlRes.body.expiresInSeconds).toBe(600);
    expect(customTtlRes.body.videos[0].videoUrl).toContain('ttl=600');
    expect(customTtlRes.body.videos[0].thumbnailUrl).toContain('ttl=600');

    // 6. Missing asset on one step gracefully sets videoUrl: null without failing the list
    await request(app)
      .put(`/api/v1/admin/courses/videos/${createdVideoIds[5]}`)
      .set('x-staff-token', 'lionel-admin')
      .send({ providerVideoRef: 'reset-by-discipline/__missing__.mp4', sortOrder: 6 })
      .expect(200);
    const partialRes = await request(app)
      .get('/api/courses/reset-by-discipline/videos')
      .set('Authorization', `Bearer ${sessionToken}`)
      .expect(200);
    expect(partialRes.body.videos).toHaveLength(6);
    expect(partialRes.body.videos[5].step).toBe('closing');
    expect(partialRes.body.videos[5].videoUrl).toBeNull();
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
});
