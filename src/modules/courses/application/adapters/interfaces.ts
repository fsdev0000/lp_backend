import { StaffActor } from '../../domain/entities/types';
import { GeneratedResetPlan } from '../../domain/rules/resetPlanReviewRules';

export interface IEmailDeliveryAdapter {
  sendOtpCodeEmail(input: {
    to: string;
    code: string;
    expiresInMinutes: number;
  }): Promise<void>;

  sendEnrollmentConfirmationEmail(input: {
    to: string;
    fullName?: string | null;
    courseTitle: string;
    courseSlug?: string;
    courseUrl: string;
    amountMinor?: number | null;
    currency?: string | null;
    paidAt?: Date | null;
    transactionId?: string | null;
    receiptNumber?: string | null;
    receiptUrl?: string | null;
    sendInternalCopy?: boolean;
  }): Promise<void>;

  sendDuplicateRefundFailedAlert?(input: {
    email: string;
    courseTitle: string;
    courseSlug: string;
    providerSessionId: string;
    paymentIntentId: string | null;
    amountMinor: number;
    currency: string;
  }): Promise<void>;
}

export interface MediaStreamResult {
  status: number;
  contentType: string;
  contentLength?: string | null;
  contentRange?: string | null;
  acceptRanges?: string | null;
  etag?: string | null;
  lastModified?: string | null;
  body: NodeJS.ReadableStream | null;
}

export interface IVideoProviderAdapter {
  readonly providerName: string;
  getSignedPlaybackUrl(input: {
    providerVideoRef: string;
    ttlSeconds: number;
  }): Promise<{ url: string; expiresAt: Date }>;
  openVideoStream(input: {
    providerVideoRef: string;
    range?: string;
    method?: 'GET' | 'HEAD';
    signal?: AbortSignal;
  }): Promise<MediaStreamResult>;
}

export interface IStorageAdapter {
  getSignedAssetUrl(storageKey: string, ttlSeconds: number): Promise<string | null>;
  openAssetStream(input: {
    storageKey: string;
    range?: string;
    method?: 'GET' | 'HEAD';
    signal?: AbortSignal;
  }): Promise<MediaStreamResult>;
  putAsset(storageKey: string, buffer: Buffer, contentType: string): Promise<void>;
}

export interface RetrievedCourseCheckoutSession {
  providerSessionId: string;
  paymentStatus: string;
  paymentIntentId: string | null;
  amountTotal: number | null;
  currency: string | null;
  livemode: boolean;
  metadataCourseId?: string | null;
  metadataCourseSlug?: string | null;
  metadataEnrollmentId?: string | null;
  metadataLocale?: 'en' | 'nl' | null;
  metadataLeadSource?: string | null;
  attribution?: Record<string, string> | null;
  customerEmail: string | null;
  customerName: string | null;
  paidAt: Date | null;
  transactionId: string | null;
  receiptNumber: string | null;
  receiptUrl: string | null;
  termsAcceptedAt?: Date | null;
  termsVersion?: string | null;
}

export interface IPaymentAdapter {
  isLiveMode?(): boolean;
  isPurchaseLivemodeAllowed(livemode: boolean, sessionId: string): boolean;
  createCheckoutSession(input: {
    courseId: string;
    enrollmentId?: string | null;
    courseSlug: string;
    courseTitle: string;
    priceMinor: number;
    currency: string;
    stripePriceId?: string | null;
    customerEmail?: string | null;
    locale?: 'en' | 'nl';
    privacyConsent?: boolean;
    howDidYouHear?: string | null;
    leadSource?: string | null;
    attribution?: Record<string, unknown> | null;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ providerSessionId: string; checkoutUrl: string; livemode: boolean }>;
  retrieveCheckoutSession?(sessionId: string): Promise<RetrievedCourseCheckoutSession | null>;
  refundPaymentIntent?(
    paymentIntentId: string,
    reason?: 'duplicate' | 'requested_by_customer'
  ): Promise<{ refunded: boolean; refundId?: string | null }>;
}

export interface IStaffAuthAdapter {
  verifyAdminRequest(
    headers: Record<string, string | string[] | undefined>,
    allowedRoles: Array<'super_admin' | 'admin' | 'manager' | 'user'>
  ): Promise<StaffActor | null>;
}

export interface IGhlAdapter {
  tagCoursePurchaser(input: {
    email: string;
    fullName?: string | null;
    courseSlug: string;
    howDidYouHear?: string | null;
    attribution?: Record<string, unknown> | null;
    source?: string | null;
  }): Promise<void>;
}

export interface ResetAvailableSlot {
  slotStart: string;
  slotEnd: string;
  startIso: string;
  endIso: string;
  date: string;
  displayLabel: string;
  durationMinutes: number;
  timezone: string;
}

export interface IResetAfterCourseAdapter {
  recordPlanConsentAudit(input: {
    email: string;
    consentTextVersion: string;
    acceptedAt: Date;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ id: string }>;

  sendPlanEmailWithPdf(input: {
    email: string;
    fullName: string;
    locale: 'en' | 'nl';
    plan: GeneratedResetPlan;
    pdfBuffer: Buffer;
  }): Promise<void>;

  upsertDay30Reminder(input: {
    email: string;
    fullName: string;
    locale: 'en' | 'nl';
    generatedAt: Date;
    submissionRef?: string | null;
  }): Promise<{ scheduledEmailId: string; sendAt: Date; reviewUrl: string }>;

  cancelPendingDay30Reminders?(email: string): Promise<number>;

  getNext7DaysSlots(timezone?: string): Promise<ResetAvailableSlot[]>;

  bookBusinessSession(input: {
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
  }): Promise<{
    bookingId: string;
    bookingRef: string;
    ghlAppointmentId: string | null;
    slotStart: string;
    slotTime: string;
    meetingLink: string;
  }>;
}

export interface MyLearningSnapshot {
  fullName: string | null;
  foundersNextMove: {
    courseProgress: number;
    currentStage: number;
    submissionStatus: string | null;
  } | null;
  payments: Array<{
    id: string;
    courseSlug: string;
    status: 'PAID' | 'REFUNDED';
    amountMinor: number;
    currency: string;
    paidAt: Date;
    receiptUrl: string | null;
    invoiceUrl: string | null;
  }>;
}

export interface IMyLearningDataAdapter {
  loadParticipantLearningSnapshot(email: string): Promise<MyLearningSnapshot>;
  hasActiveMasterclassEnrollment?(email: string): Promise<boolean>;
}
