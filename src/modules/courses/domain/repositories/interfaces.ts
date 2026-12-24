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
} from '../entities/types';

export interface ICourseRepository {
  listPublic(filters: { workspaceId?: string; page: number; limit: number }): Promise<{ items: CourseEntity[]; total: number }>;
  listAllForAdmin(workspaceId?: string): Promise<CourseEntity[]>;
  findById(id: string): Promise<CourseEntity | null>;
  findBySlug(slug: string): Promise<CourseEntity | null>;
  createCourse(input: {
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
  }): Promise<CourseEntity>;
  updateCourse(
    id: string,
    patch: Partial<{
      title: string;
      subtitle: string | null;
      description: string;
      thumbnailStorageKey: string | null;
      coverStorageKey: string | null;
      priceMinor: number;
      currency: string;
      accessType: CourseAccessType;
      accessDurationDays: number | null;
      stripeProductId: string | null;
      stripePriceIdTest: string | null;
      stripePriceIdLive: string | null;
      status: CourseStatus;
      visibility: CourseVisibility;
      publishedAt: Date | null;
    }>
  ): Promise<CourseEntity>;

  listSections(courseId: string, publishedOnly?: boolean): Promise<CourseSectionEntity[]>;
  findSectionById(sectionId: string): Promise<CourseSectionEntity | null>;
  createSection(input: {
    courseId: string;
    sectionKey: string;
    title: string;
    description?: string | null;
    sortOrder: number;
    isPublished?: boolean;
  }): Promise<CourseSectionEntity>;
  updateSection(
    sectionId: string,
    patch: Partial<{ title: string; description: string | null; sortOrder: number; isPublished: boolean }>
  ): Promise<CourseSectionEntity>;

  listVideos(courseId: string, publishedOnly?: boolean): Promise<CourseVideoEntity[]>;
  findVideoById(videoId: string): Promise<CourseVideoEntity | null>;
  createVideo(input: {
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
  }): Promise<CourseVideoEntity>;
  updateVideo(
    videoId: string,
    patch: Partial<{
      sectionId: string;
      title: string;
      description: string | null;
      videoProvider: string;
      providerVideoRef: string;
      thumbnailStorageKey: string | null;
      durationSeconds: number;
      sortOrder: number;
      isPreview: boolean;
      isPublished: boolean;
    }>
  ): Promise<CourseVideoEntity>;
  deleteVideo(videoId: string): Promise<void>;

  listResources(courseId: string): Promise<CourseResourceEntity[]>;
  createResource(input: {
    courseId: string;
    videoId?: string | null;
    title: string;
    resourceType: ResourceType;
    storageKey?: string | null;
    externalUrl?: string | null;
    sortOrder: number;
  }): Promise<CourseResourceEntity>;
}

export interface IEnrollmentRepository {
  findByCourseAndEmail(courseId: string, email: string): Promise<EnrollmentEntity | null>;
  findById(enrollmentId: string): Promise<EnrollmentEntity | null>;
  listActiveByEmail(email: string): Promise<Array<{ enrollment: EnrollmentEntity; course: CourseEntity }>>;
  upsertEnrollment(input: {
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
  }): Promise<EnrollmentEntity>;
}

export interface IPaymentRepository {
  findByProviderSessionId(providerSessionId: string): Promise<PaymentEntity | null>;
  findByPaymentIntent(paymentIntentId: string): Promise<PaymentEntity[]>;
  findOtherPaidPaymentByCourseAndEmail(
    courseId: string,
    email: string,
    excludeProviderSessionId: string,
    createdBefore?: Date
  ): Promise<PaymentEntity | null>;
  createOrUpdatePending(input: {
    enrollmentId: string;
    courseId: string;
    email: string;
    provider: string;
    environment: string;
    providerSessionId: string;
    amountMinor: number;
    currency: string;
    livemode: boolean;
  }): Promise<PaymentEntity>;
  activatePaidEnrollmentTx(input: {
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
  }): Promise<void>;
  updatePaymentAndRevokeTx(input: {
    paymentId: string;
    enrollmentId: string;
    status: PaymentStatus;
    providerPaymentIntent?: string | null;
    amountRefundedMinor?: number;
    refundedAt?: Date | null;
    revokeAccess: boolean;
    restoreAccess?: boolean;
    revokedReason?: string | null;
  }): Promise<void>;
}

export interface IProgressRepository {
  getCourseProgress(enrollmentId: string): Promise<CourseProgressEntity | null>;
  listVideoProgress(enrollmentId: string): Promise<VideoProgressEntity[]>;
  getVideoProgress(enrollmentId: string, videoId: string): Promise<VideoProgressEntity | null>;
  initCourseProgress(input: {
    enrollmentId: string;
    courseId: string;
    email: string;
    totalVideosCount: number;
  }): Promise<CourseProgressEntity>;
  recordPlaybackPosition(input: {
    enrollmentId: string;
    courseId: string;
    email: string;
    videoId: string;
    positionSeconds: number;
    totalVideosCount: number;
    now: Date;
  }): Promise<VideoProgressEntity>;
  completeVideoAndRecalculate(input: {
    enrollmentId: string;
    courseId: string;
    email: string;
    videoId: string;
    publishedVideoIds: string[];
    now: Date;
  }): Promise<CourseProgressEntity>;
}

export interface IOtpRepository {
  findLatestByEmail(email: string): Promise<OtpVerificationEntity | null>;
  createAndInvalidatePrevious(input: {
    email: string;
    codeHash: string;
    expiresAt: Date;
    maxAttempts: number;
    requestedIpHash: string | null;
  }): Promise<OtpVerificationEntity>;
  incrementAttempt(otpId: string): Promise<void>;
  consumeOtpAndCreateSessionTx(input: {
    otpId: string;
    email: string;
    tokenHash: string;
    expiresAt: Date;
    ipHash: string | null;
    userAgentHash: string | null;
  }): Promise<CourseSessionEntity | null>;
}

export interface ISessionRepository {
  findByTokenHash(tokenHash: string): Promise<CourseSessionEntity | null>;
  touchLastSeen(sessionId: string, now: Date): Promise<void>;
  revokeSession(sessionId: string, reason: string, now: Date): Promise<void>;
  createSession?(input: {
    email: string;
    tokenHash: string;
    expiresAt: Date;
    ipHash: string | null;
    userAgentHash: string | null;
  }): Promise<CourseSessionEntity>;
}

export interface ResetWorkbookState {
  id: string;
  courseKey: string;
  submissionRef: string;
  email: string;
  fullName: string;
  company: string;
  status: string;
  currentStage: number;
  formData: Record<string, unknown>;
  personalNotes: Record<string, unknown>;
  lastSavedAt: Date;
  submittedAt: Date | null;
}

export interface IResetWorkbookRepository {
  findByEmail(courseKey: string, email: string): Promise<ResetWorkbookState | null>;
  upsertByEmail(input: {
    courseKey: string;
    email: string;
    fullName?: string;
    company?: string;
    status: string;
    currentStage: number;
    formData: Record<string, unknown>;
    personalNotes: Record<string, unknown>;
    submittedAt?: Date | null;
  }): Promise<ResetWorkbookState>;
}
