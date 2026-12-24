export type CourseStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
export type CourseVisibility = 'PUBLIC' | 'UNLISTED' | 'PRIVATE';
export type CourseAccessType = 'PAID' | 'FREE';
export type EnrollmentStatus = 'PENDING' | 'ACTIVE' | 'REVOKED' | 'EXPIRED' | 'CANCELLED';
export type EnrollmentSource = 'STRIPE' | 'FREE' | 'MANUAL_GRANT';
export type PaymentStatus = 'PENDING' | 'PAID' | 'REFUNDED' | 'DISPUTED';
export type VideoWatchStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED';
export type ResourceType = 'PDF' | 'DOCUMENT' | 'LINK';

export interface StaffActor {
  id: string;
  email: string;
  name: string;
  role: 'super_admin' | 'admin' | 'manager' | 'user';
  workspaces: string[];
}

export interface CourseEntity {
  id: string;
  workspaceId: string;
  slug: string;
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
  createdAt: Date;
  updatedAt: Date;
}

export interface CourseSectionEntity {
  id: string;
  courseId: string;
  sectionKey: string;
  title: string;
  description: string | null;
  sortOrder: number;
  isPublished: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CourseVideoEntity {
  id: string;
  sectionId: string;
  courseId: string;
  videoKey: string;
  title: string;
  description: string | null;
  videoProvider: string;
  providerVideoRef: string;
  thumbnailStorageKey: string | null;
  durationSeconds: number;
  sortOrder: number;
  isPreview: boolean;
  isPublished: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CourseResourceEntity {
  id: string;
  courseId: string;
  videoId: string | null;
  title: string;
  resourceType: ResourceType;
  storageKey: string | null;
  externalUrl: string | null;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface EnrollmentEntity {
  id: string;
  courseId: string;
  email: string;
  fullName: string | null;
  company: string | null;
  privacyConsent: boolean;
  howDidYouHear: string | null;
  attribution: Record<string, unknown> | null;
  leadSource: string | null;
  status: EnrollmentStatus;
  source: EnrollmentSource;
  accessGranted: boolean;
  grantedByStaffId: string | null;
  enrolledAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  revokedReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PaymentEntity {
  id: string;
  enrollmentId: string;
  courseId: string;
  email: string;
  provider: string;
  environment: string;
  providerSessionId: string;
  providerPaymentIntent: string | null;
  status: PaymentStatus;
  amountMinor: number;
  amountRefundedMinor: number;
  currency: string;
  livemode: boolean;
  paidAt: Date | null;
  refundedAt: Date | null;
  termsAcceptedAt?: Date | null;
  termsVersion?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CourseProgressEntity {
  id: string;
  enrollmentId: string;
  courseId: string;
  email: string;
  lastVideoId: string | null;
  completedVideosCount: number;
  totalVideosCount: number;
  completionPercent: number;
  lastAccessedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VideoProgressEntity {
  id: string;
  enrollmentId: string;
  videoId: string;
  status: VideoWatchStatus;
  lastPositionSeconds: number;
  completedAt: Date | null;
  lastAccessedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface OtpVerificationEntity {
  id: string;
  email: string;
  codeHash: string;
  expiresAt: Date;
  attemptCount: number;
  maxAttempts: number;
  consumedAt: Date | null;
  requestedIpHash: string | null;
  createdAt: Date;
}

export interface CourseSessionEntity {
  id: string;
  email: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  revokedReason: string | null;
  ipHash: string | null;
  userAgentHash: string | null;
  lastSeenAt: Date | null;
  createdAt: Date;
}
