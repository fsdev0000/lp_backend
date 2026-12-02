import { StaffActor } from '../../domain/entities/types';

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
    courseUrl: string;
  }): Promise<void>;
}

export interface IVideoProviderAdapter {
  readonly providerName: string;
  getSignedPlaybackUrl(input: {
    providerVideoRef: string;
    ttlSeconds: number;
  }): Promise<{ url: string; expiresAt: Date }>;
}

export interface IStorageAdapter {
  getSignedAssetUrl(storageKey: string, ttlSeconds: number): Promise<string | null>;
  putAsset(storageKey: string, buffer: Buffer, contentType: string): Promise<void>;
}

export interface IPaymentAdapter {
  isPurchaseLivemodeAllowed(livemode: boolean, sessionId: string): boolean;
  createCheckoutSession(input: {
    courseId: string;
    enrollmentId: string;
    courseSlug: string;
    courseTitle: string;
    priceMinor: number;
    currency: string;
    stripePriceId?: string | null;
    customerEmail: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ providerSessionId: string; checkoutUrl: string; livemode: boolean }>;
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
  }): Promise<void>;
}
