import { prisma as defaultPrisma } from '../../utils/prisma';
import {
  IEmailDeliveryAdapter,
  IGhlAdapter,
  IMyLearningDataAdapter,
  IPaymentAdapter,
  IResetAfterCourseAdapter,
  IStaffAuthAdapter,
  IStorageAdapter,
  IVideoProviderAdapter,
} from './application/adapters/interfaces';
import {
  ArchiveCourseUseCase,
  CreateCourseUseCase,
  CreateResourceUseCase,
  CreateSectionUseCase,
  CreateVideoUseCase,
  DeleteVideoUseCase,
  ListAdminCoursesUseCase,
  PublishCourseUseCase,
  UpdateCourseUseCase,
  UpdateSectionUseCase,
  UpdateVideoUseCase,
} from './application/use-cases/adminUseCases';
import { LogoutUseCase, RequestOtpUseCase, VerifyOtpUseCase } from './application/use-cases/authUseCases';
import { GetPublicCourseBySlugUseCase, ListPublicCoursesUseCase } from './application/use-cases/catalogUseCases';
import {
  ConfirmCourseCheckoutUseCase,
  CreateCourseCheckoutUseCase,
  HandleCoursePaymentWebhookUseCase,
  ManualGrantEnrollmentUseCase,
  RevokeEnrollmentUseCase,
} from './application/use-cases/enrollmentUseCases';
import {
  CompleteVideoUseCase,
  GetCourseContentUseCase,
  GetCourseProgressUseCase,
  GetCourseVideosUseCase,
  GetMyCoursesUseCase,
  GetVideoPlaybackUseCase,
  StreamCourseImageUseCase,
  StreamCourseResourceUseCase,
  StreamCourseVideoThumbnailUseCase,
  StreamCourseVideoUseCase,
  UpdateVideoProgressUseCase,
} from './application/use-cases/learningUseCases';
import { GetMyLearningUseCase } from './application/use-cases/myLearningUseCase';
import {
  GetResetProgressUseCase,
  RecordResetProgressUseCase,
  SaveResetWorksheetUseCase,
} from './application/use-cases/resetProgressUseCases';
import {
  GenerateResetPlanUseCase,
  GetResetPlanPdfUseCase,
  GetResetPlanUseCase,
  GetResetReviewSlotsUseCase,
  SaveResetPlanDraftUseCase,
  SaveResetReviewDraftUseCase,
  SubmitResetReviewUseCase,
} from './application/use-cases/resetPlanReviewUseCases';
import { CoursesModuleConfig, loadCoursesConfig } from './config/courses.config';
import {
  ICourseRepository,
  IEnrollmentRepository,
  IOtpRepository,
  IPaymentRepository,
  IProgressRepository,
  IResetWorkbookRepository,
  ISessionRepository,
} from './domain/repositories/interfaces';
import {
  HostMyLearningDataAdapter,
  HostResetAfterCourseAdapter,
  HostStaffAuthAdapter,
  OptionalGhlAdapter,
  SmtpEmailAdapter,
  StripePaymentAdapter,
  SupabaseStorageAdapter,
  SupabaseVideoAdapter,
} from './infrastructure/adapters/hostAdapters';
import {
  PrismaCourseRepository,
  PrismaEnrollmentRepository,
  PrismaOtpRepository,
  PrismaPaymentRepository,
  PrismaProgressRepository,
  PrismaResetWorkbookRepository,
  PrismaSessionRepository,
} from './infrastructure/persistence/prismaCourseRepositories';
import { CourseMediaCache } from './infrastructure/cache/courseMediaCache';
import {
  CourseAdminController,
  CourseAuthController,
  CourseCatalogController,
  CourseLearningController,
} from './presentation/controllers/coursesControllers';
import { createCoursesRouters } from './presentation/routes/courses.routes';

export interface CoursesModuleDependencies {
  config?: CoursesModuleConfig;
  courseRepo?: ICourseRepository;
  enrollmentRepo?: IEnrollmentRepository;
  paymentRepo?: IPaymentRepository;
  progressRepo?: IProgressRepository;
  resetWorkbookRepo?: IResetWorkbookRepository;
  otpRepo?: IOtpRepository;
  sessionRepo?: ISessionRepository;
  emailAdapter?: IEmailDeliveryAdapter;
  videoAdapter?: IVideoProviderAdapter;
  storageAdapter?: IStorageAdapter;
  paymentAdapter?: IPaymentAdapter;
  staffAuthAdapter?: IStaffAuthAdapter;
  ghlAdapter?: IGhlAdapter;
  resetAfterCourseAdapter?: IResetAfterCourseAdapter;
  myLearningAdapter?: IMyLearningDataAdapter;
  getWelcomeVideo?: () => Promise<{ videoUrl: string; posterUrl: string | null }>;
}

export function createCoursesModule(overrides: CoursesModuleDependencies = {}) {
  const config = overrides.config ?? loadCoursesConfig();

  const courseRepo = overrides.courseRepo ?? new PrismaCourseRepository(defaultPrisma);
  const enrollmentRepo = overrides.enrollmentRepo ?? new PrismaEnrollmentRepository(defaultPrisma);
  const paymentRepo = overrides.paymentRepo ?? new PrismaPaymentRepository(defaultPrisma);
  const progressRepo = overrides.progressRepo ?? new PrismaProgressRepository(defaultPrisma);
  const resetWorkbookRepo =
    overrides.resetWorkbookRepo ?? new PrismaResetWorkbookRepository(defaultPrisma);
  const otpRepo = overrides.otpRepo ?? new PrismaOtpRepository(defaultPrisma);
  const sessionRepo = overrides.sessionRepo ?? new PrismaSessionRepository(defaultPrisma);
  const mediaCache = new CourseMediaCache();

  const emailAdapter = overrides.emailAdapter ?? new SmtpEmailAdapter();
  const videoAdapter = overrides.videoAdapter ?? new SupabaseVideoAdapter(config);
  const storageAdapter = overrides.storageAdapter ?? new SupabaseStorageAdapter(config);
  const paymentAdapter = overrides.paymentAdapter ?? new StripePaymentAdapter();
  const staffAuthAdapter = overrides.staffAuthAdapter ?? new HostStaffAuthAdapter();
  const ghlAdapter = overrides.ghlAdapter ?? new OptionalGhlAdapter(config);
  const resetAfterCourseAdapter =
    overrides.resetAfterCourseAdapter ?? new HostResetAfterCourseAdapter(storageAdapter, config);
  const myLearningAdapter = overrides.myLearningAdapter ?? new HostMyLearningDataAdapter();

  const authController = new CourseAuthController(
    new RequestOtpUseCase(otpRepo, emailAdapter, config, enrollmentRepo, myLearningAdapter),
    new VerifyOtpUseCase(otpRepo, config, enrollmentRepo, myLearningAdapter),
    new LogoutUseCase(sessionRepo, mediaCache),
    config
  );

  const webhookUseCase = new HandleCoursePaymentWebhookUseCase(
    courseRepo,
    enrollmentRepo,
    paymentRepo,
    paymentAdapter,
    emailAdapter,
    ghlAdapter,
    config,
    mediaCache
  );

  const confirmCheckoutUseCase = new ConfirmCourseCheckoutUseCase(
    courseRepo,
    paymentAdapter,
    webhookUseCase,
    sessionRepo,
    config
  );

  const catalogController = new CourseCatalogController(
    new ListPublicCoursesUseCase(courseRepo, storageAdapter, config),
    new GetPublicCourseBySlugUseCase(courseRepo, storageAdapter, config),
    new CreateCourseCheckoutUseCase(
      courseRepo,
      enrollmentRepo,
      paymentRepo,
      progressRepo,
      paymentAdapter,
      emailAdapter,
      ghlAdapter,
      config
    ),
    confirmCheckoutUseCase,
    new StreamCourseImageUseCase(courseRepo, storageAdapter),
    config
  );

  const learningController = new CourseLearningController(
    new GetMyCoursesUseCase(enrollmentRepo, progressRepo, storageAdapter, config),
    new GetCourseContentUseCase(courseRepo, enrollmentRepo, progressRepo, storageAdapter, config, resetWorkbookRepo),
    new GetVideoPlaybackUseCase(courseRepo, enrollmentRepo, progressRepo, videoAdapter, config, resetWorkbookRepo),
    new GetCourseProgressUseCase(courseRepo, enrollmentRepo, progressRepo),
    new UpdateVideoProgressUseCase(courseRepo, enrollmentRepo, progressRepo),
    new CompleteVideoUseCase(courseRepo, enrollmentRepo, progressRepo),
    new GetCourseVideosUseCase(courseRepo, enrollmentRepo, videoAdapter, storageAdapter, config, resetWorkbookRepo),
    new StreamCourseVideoUseCase(
      courseRepo,
      enrollmentRepo,
      videoAdapter,
      resetWorkbookRepo,
      mediaCache,
      config.mediaAuthCacheTtlMs
    ),
    new StreamCourseVideoThumbnailUseCase(
      courseRepo,
      enrollmentRepo,
      storageAdapter,
      resetWorkbookRepo,
      mediaCache,
      config.mediaAuthCacheTtlMs
    ),
    new StreamCourseResourceUseCase(courseRepo, enrollmentRepo, storageAdapter),
    new GetResetProgressUseCase(courseRepo, enrollmentRepo, resetWorkbookRepo),
    new RecordResetProgressUseCase(courseRepo, enrollmentRepo, resetWorkbookRepo),
    new SaveResetWorksheetUseCase(courseRepo, enrollmentRepo, resetWorkbookRepo),
    new SaveResetPlanDraftUseCase(courseRepo, enrollmentRepo, resetWorkbookRepo),
    new GenerateResetPlanUseCase(courseRepo, enrollmentRepo, resetWorkbookRepo, resetAfterCourseAdapter),
    new GetResetPlanUseCase(courseRepo, enrollmentRepo, resetWorkbookRepo),
    new GetResetPlanPdfUseCase(courseRepo, enrollmentRepo, resetWorkbookRepo),
    new SaveResetReviewDraftUseCase(courseRepo, enrollmentRepo, resetWorkbookRepo),
    new GetResetReviewSlotsUseCase(courseRepo, enrollmentRepo, resetAfterCourseAdapter),
    new SubmitResetReviewUseCase(courseRepo, enrollmentRepo, resetWorkbookRepo, resetAfterCourseAdapter),
    new GetMyLearningUseCase(myLearningAdapter)
  );

  const adminController = new CourseAdminController(
    new ListAdminCoursesUseCase(courseRepo),
    new CreateCourseUseCase(courseRepo),
    new UpdateCourseUseCase(courseRepo),
    new PublishCourseUseCase(courseRepo),
    new ArchiveCourseUseCase(courseRepo),
    new CreateSectionUseCase(courseRepo),
    new UpdateSectionUseCase(courseRepo),
    new CreateVideoUseCase(courseRepo),
    new UpdateVideoUseCase(courseRepo),
    new DeleteVideoUseCase(courseRepo),
    new CreateResourceUseCase(courseRepo),
    new ManualGrantEnrollmentUseCase(courseRepo, enrollmentRepo, progressRepo, emailAdapter, config),
    new RevokeEnrollmentUseCase(courseRepo, enrollmentRepo, mediaCache)
  );

  const { coursesRouter, coursesAdminRouter } = createCoursesRouters({
    config,
    sessionRepo,
    staffAuthAdapter,
    authController,
    catalogController,
    learningController,
    adminController,
    mediaCache,
    getWelcomeVideo: overrides.getWelcomeVideo,
  });

  return {
    config,
    coursesRouter,
    coursesAdminRouter,
    webhookUseCase,
  };
}
