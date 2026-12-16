import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { generateCoursesWelcomeVideoSignedUrl } from '../../../../services/supabaseStorageService';
import { CoursesModuleConfig } from '../../config/courses.config';
import { IStaffAuthAdapter } from '../../application/adapters/interfaces';
import { ISessionRepository } from '../../domain/repositories/interfaces';
import { CourseMediaCache } from '../../infrastructure/cache/courseMediaCache';
import {
  CourseAdminController,
  CourseAuthController,
  CourseCatalogController,
  CourseLearningController,
} from '../controllers/coursesControllers';
import { buildCoursesOpenApiSpec } from '../docs/swagger.courses';
import {
  createCourseSessionMiddleware,
  createStaffAuthMiddleware,
  otpRequestEmailLimiter,
  otpRequestIpLimiter,
  otpVerifyEmailLimiter,
  otpVerifyIpLimiter,
} from '../middleware/courseAuthMiddleware';

export function createCoursesRouters(deps: {
  config: CoursesModuleConfig;
  sessionRepo: ISessionRepository;
  staffAuthAdapter: IStaffAuthAdapter;
  authController: CourseAuthController;
  catalogController: CourseCatalogController;
  learningController: CourseLearningController;
  adminController: CourseAdminController;
  mediaCache?: CourseMediaCache;
  getWelcomeVideo?: () => Promise<{ videoUrl: string; posterUrl: string | null }>;
}) {
  const requireCourseSession = createCourseSessionMiddleware(deps.sessionRepo, deps.config, true);
  const optionalCourseSession = createCourseSessionMiddleware(deps.sessionRepo, deps.config, false);
  const optionalCourseMediaSession = createCourseSessionMiddleware(
    deps.sessionRepo,
    deps.config,
    false,
    deps.mediaCache
  );
  const requireSuperOrAdmin = createStaffAuthMiddleware(deps.staffAuthAdapter, ['super_admin', 'admin']);
  const requireCourseEditor = createStaffAuthMiddleware(deps.staffAuthAdapter, ['super_admin', 'admin', 'manager']);

  const coursesRouter = Router();

  // Standalone OpenAPI JSON specification endpoint
  coursesRouter.get('/openapi.json', (_req, res) => {
    res.status(200).json(buildCoursesOpenApiSpec());
  });

  // 1. Email OTP Auth & Fixed 7-Day Session
  coursesRouter.post('/auth/request-otp', otpRequestIpLimiter, otpRequestEmailLimiter, deps.authController.requestOtp);
  coursesRouter.post('/auth/verify-otp', otpVerifyIpLimiter, otpVerifyEmailLimiter, deps.authController.verifyOtp);
  coursesRouter.get('/auth/session', optionalCourseSession, deps.authController.getSession);
  coursesRouter.post('/auth/logout', optionalCourseSession, deps.authController.logout);

  // 2. Public Catalog + Static-prefix Authenticated Routes (MUST precede /:slug)
  coursesRouter.get('/', deps.catalogController.list);
  coursesRouter.get('/welcome-video', async (_req, res) => {
    try {
      const resolver = deps.getWelcomeVideo ?? generateCoursesWelcomeVideoSignedUrl;
      const result = await resolver();
      res.status(200).json({
        videoUrl: result.videoUrl,
        posterUrl: result.posterUrl ?? null,
      });
    } catch (error: any) {
      const status = Number(error?.status) || 500;
      const errorCode = error?.code || 'STORAGE_ERROR';
      console.error('[Courses] Welcome video signed URL error:', error?.message || error);
      res.status(status).json({
        success: false,
        error: errorCode,
        message: 'Failed to retrieve welcome video access URL.',
      });
    }
  });
  coursesRouter.get('/my-courses', requireCourseSession, deps.learningController.myCourses);
  coursesRouter.get('/my-learning', requireCourseSession, deps.learningController.myLearning);
  coursesRouter.post('/videos/:videoId/progress', requireCourseSession, deps.learningController.updateVideoProgress);
  coursesRouter.post('/videos/:videoId/complete', requireCourseSession, deps.learningController.completeVideo);
  coursesRouter.get('/reset-by-discipline/progress', requireCourseSession, deps.learningController.getResetProgress);
  coursesRouter.put('/reset-by-discipline/progress', requireCourseSession, deps.learningController.recordResetProgress);
  coursesRouter.put('/reset-by-discipline/worksheets/:stage', requireCourseSession, deps.learningController.saveResetWorksheet);
  coursesRouter.put('/reset-by-discipline/plan/draft', requireCourseSession, deps.learningController.saveResetPlanDraft);
  coursesRouter.post('/reset-by-discipline/plan', requireCourseSession, deps.learningController.generateResetPlan);
  coursesRouter.get('/reset-by-discipline/plan', requireCourseSession, deps.learningController.getResetPlan);
  coursesRouter.get('/reset-by-discipline/plan/pdf', requireCourseSession, deps.learningController.getResetPlanPdf);
  coursesRouter.put('/reset-by-discipline/review/draft', requireCourseSession, deps.learningController.saveResetReviewDraft);
  coursesRouter.get('/reset-by-discipline/review/slots', requireCourseSession, deps.learningController.getResetReviewSlots);
  coursesRouter.post('/reset-by-discipline/review', requireCourseSession, deps.learningController.submitResetReview);

  // 3. Private Media Proxy & Course Slug Operations
  coursesRouter.get('/:slug/thumbnail', deps.catalogController.streamCourseThumbnail);
  coursesRouter.get('/:slug/cover', deps.catalogController.streamCourseCover);
  coursesRouter.get('/:slug/videos/:videoId/stream', optionalCourseMediaSession, deps.learningController.streamVideo);
  coursesRouter.get('/:slug/videos/:videoId/thumbnail', optionalCourseMediaSession, deps.learningController.streamVideoThumbnail);
  coursesRouter.get('/:slug/resources/:resourceId/download', requireCourseSession, deps.learningController.streamResource);
  coursesRouter.get('/:slug', deps.catalogController.getBySlug);
  coursesRouter.get('/:slug/videos', requireCourseSession, deps.learningController.getCourseVideos);
  const checkoutConfirmIpLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: 'RATE_LIMITED',
      message: 'Too many confirmation requests. Please try again shortly.',
    },
  });

  coursesRouter.post('/:id/checkout', deps.catalogController.checkout);
  coursesRouter.get(
    '/:id/checkout/confirm',
    checkoutConfirmIpLimiter,
    optionalCourseSession,
    deps.catalogController.confirmCheckout
  );
  coursesRouter.get('/:id/content', requireCourseSession, deps.learningController.getContent);
  coursesRouter.get('/:id/progress', requireCourseSession, deps.learningController.getProgress);
  coursesRouter.get('/:id/videos/:videoId/playback', optionalCourseSession, deps.learningController.getVideoPlayback);

  // 4. Founder / Admin Authoring Routes (/api/v1/admin/courses)
  const coursesAdminRouter = Router();
  coursesAdminRouter.get('/', requireCourseEditor, deps.adminController.listCourses);
  coursesAdminRouter.post('/', requireSuperOrAdmin, deps.adminController.createCourse);
  coursesAdminRouter.put('/:id', requireCourseEditor, deps.adminController.updateCourse);
  coursesAdminRouter.post('/:id/publish', requireSuperOrAdmin, deps.adminController.publishCourse);
  coursesAdminRouter.post('/:id/archive', requireSuperOrAdmin, deps.adminController.archiveCourse);
  coursesAdminRouter.post('/:id/sections', requireCourseEditor, deps.adminController.createSection);
  coursesAdminRouter.put('/sections/:sectionId', requireCourseEditor, deps.adminController.updateSection);
  coursesAdminRouter.post('/sections/:sectionId/videos', requireCourseEditor, deps.adminController.createVideo);
  coursesAdminRouter.put('/videos/:videoId', requireCourseEditor, deps.adminController.updateVideo);
  coursesAdminRouter.delete('/videos/:videoId', requireCourseEditor, deps.adminController.deleteVideo);
  coursesAdminRouter.post('/:id/resources', requireCourseEditor, deps.adminController.createResource);
  coursesAdminRouter.post('/:id/enrollments/grant', requireSuperOrAdmin, deps.adminController.grantEnrollment);
  coursesAdminRouter.post('/:id/enrollments/revoke', requireSuperOrAdmin, deps.adminController.revokeEnrollment);
  coursesAdminRouter.get('/reset-by-discipline/review/:ref', requireSuperOrAdmin, deps.adminController.reviewResetWorksheet);

  return { coursesRouter, coursesAdminRouter };
}
