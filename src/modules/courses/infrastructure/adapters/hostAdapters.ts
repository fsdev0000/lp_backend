import {
  IEmailDeliveryAdapter,
  IGhlAdapter,
  IPaymentAdapter,
  IStaffAuthAdapter,
  IStorageAdapter,
  IVideoProviderAdapter,
} from '../../application/adapters/interfaces';
import { CoursesModuleConfig } from '../../config/courses.config';
import { StaffActor } from '../../domain/entities/types';
import { NotFoundError } from '../../domain/errors/CourseDomainError';
import { escapeHtml } from '../../../../services/email';
import { addContactTags, sendEmail, upsertContact } from '../../../../services/ghl';
import {
  createEnvStripeClient,
  isLiveStripeEnvironment,
  isPurchaseModeAccepted,
} from '../../../../services/stripeWebhookEnv';
import { getSupabaseClient } from '../../../../services/supabaseStorageService';
import {
  crmUserFromSessionPayload,
  crmUserFromSupabase,
  isStaffSupabaseUser,
  refreshLiveUserState,
  verifySupabaseToken,
} from '../../../../middleware/crmRoleAuth';
import { matchesSecret, verifyCrmSessionToken } from '../../../../utils/sessionToken';

export class SmtpEmailAdapter implements IEmailDeliveryAdapter {
  async sendOtpCodeEmail(input: {
    to: string;
    code: string;
    expiresInMinutes: number;
  }): Promise<void> {
    if (process.env.ENABLE_OUTBOUND_EMAILS !== 'true') {
      // Never log raw OTP codes; log only confirmation that dev mode skipped external send.
      console.log('[Courses][Email] ENABLE_OUTBOUND_EMAILS != true: skipped OTP dispatch');
      return;
    }

    const contactId = await upsertContact({ email: input.to });
    if (!contactId) {
      throw new Error('Could not resolve CRM contact for OTP email delivery');
    }

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
        <h2 style="margin-top: 0; color: #0a1628;">Your Leaders Performance Verification Code</h2>
        <p>Enter the 6-digit code below to access your courses:</p>
        <div style="font-size: 32px; font-weight: 700; letter-spacing: 6px; padding: 16px 24px; background: #f3f4f6; border-radius: 8px; display: inline-block; margin: 12px 0;">
          ${escapeHtml(input.code)}
        </div>
        <p style="color: #4b5563; font-size: 14px;">
          This code expires in ${input.expiresInMinutes} minutes and can be used once. Your session will remain active for 7 days.
        </p>
      </div>
    `;

    await sendEmail(contactId, 'Your Courses Verification Code — Leaders Performance', html);
  }

  async sendEnrollmentConfirmationEmail(input: {
    to: string;
    fullName?: string | null;
    courseTitle: string;
    courseUrl: string;
  }): Promise<void> {
    if (process.env.ENABLE_OUTBOUND_EMAILS !== 'true') {
      console.log('[Courses][Email] ENABLE_OUTBOUND_EMAILS != true: skipped enrollment confirmation');
      return;
    }

    const contactId = await upsertContact({
      email: input.to,
      firstName: input.fullName?.split(' ')[0] || undefined,
    });
    if (!contactId) return;

    const greeting = input.fullName ? `Hi ${escapeHtml(input.fullName)},` : 'Hello,';
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
        <h2 style="margin-top: 0; color: #0a1628;">Access Confirmed: ${escapeHtml(input.courseTitle)}</h2>
        <p>${greeting}</p>
        <p>Your access to <strong>${escapeHtml(input.courseTitle)}</strong> is now active.</p>
        <p style="margin: 24px 0;">
          <a href="${escapeHtml(input.courseUrl)}" style="background: #cfa25a; color: #0a1628; text-decoration: none; padding: 12px 22px; border-radius: 6px; font-weight: 700;">
            Open Course
          </a>
        </p>
        <p style="color: #4b5563; font-size: 13px;">Sign in anytime using your email and a 6-digit verification code.</p>
      </div>
    `;

    await sendEmail(contactId, `Access Confirmed — ${input.courseTitle}`, html);
  }
}

export class SupabaseVideoAdapter implements IVideoProviderAdapter {
  public readonly providerName = 'supabase';

  constructor(private readonly config: CoursesModuleConfig) {}

  async getSignedPlaybackUrl(input: {
    providerVideoRef: string;
    ttlSeconds: number;
  }): Promise<{ url: string; expiresAt: Date }> {
    const ttl = Math.min(Math.max(60, input.ttlSeconds), 21600);
    const supabase = await getSupabaseClient();
    const { data, error } = await supabase.storage
      .from(this.config.storageBucket)
      .createSignedUrl(input.providerVideoRef, ttl);

    if (error || !data?.signedUrl) {
      throw new NotFoundError('Course video asset is currently unavailable.');
    }

    return {
      url: data.signedUrl,
      expiresAt: new Date(Date.now() + ttl * 1000),
    };
  }
}

export class SupabaseStorageAdapter implements IStorageAdapter {
  constructor(private readonly config: CoursesModuleConfig) {}

  async getSignedAssetUrl(storageKey: string, ttlSeconds: number): Promise<string | null> {
    if (!storageKey) return null;
    if (/^https?:\/\//i.test(storageKey)) return storageKey;

    try {
      const ttl = Math.min(Math.max(60, ttlSeconds), 21600);
      const supabase = await getSupabaseClient();
      const { data, error } = await supabase.storage
        .from(this.config.storageBucket)
        .createSignedUrl(storageKey, ttl);
      return error ? null : data?.signedUrl || null;
    } catch {
      return null;
    }
  }

  async putAsset(storageKey: string, buffer: Buffer, contentType: string): Promise<void> {
    const supabase = await getSupabaseClient();
    const { error } = await supabase.storage
      .from(this.config.storageBucket)
      .upload(storageKey, buffer, { contentType, upsert: true });
    if (error) {
      throw new Error(`Failed to upload course asset: ${error.message}`);
    }
  }
}

export class StripePaymentAdapter implements IPaymentAdapter {
  isPurchaseLivemodeAllowed(livemode: boolean, sessionId: string): boolean {
    return isPurchaseModeAccepted(livemode, sessionId);
  }

  async createCheckoutSession(input: {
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
  }): Promise<{ providerSessionId: string; checkoutUrl: string; livemode: boolean }> {
    const stripe = createEnvStripeClient();
    const lineItem = input.stripePriceId
      ? { price: input.stripePriceId, quantity: 1 }
      : {
          price_data: {
            currency: input.currency,
            unit_amount: input.priceMinor,
            product_data: { name: input.courseTitle },
          },
          quantity: 1,
        };

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: input.customerEmail,
      line_items: [lineItem],
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      allow_promotion_codes: false,
      metadata: {
        module: 'courses',
        courseId: input.courseId,
        courseSlug: input.courseSlug,
        enrollmentId: input.enrollmentId,
      },
    });

    if (!session.url) {
      throw new Error('Stripe checkout session did not return a redirect URL');
    }

    return {
      providerSessionId: session.id,
      checkoutUrl: session.url,
      livemode: Boolean(session.livemode ?? isLiveStripeEnvironment()),
    };
  }
}

export class HostStaffAuthAdapter implements IStaffAuthAdapter {
  async verifyAdminRequest(
    headers: Record<string, string | string[] | undefined>,
    allowedRoles: Array<'super_admin' | 'admin' | 'manager' | 'user'>
  ): Promise<StaffActor | null> {
    const authHeader = String(headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (token) {
      if (token.startsWith('lp_sess.')) {
        const verified = verifyCrmSessionToken(token);
        if (!verified) return null;
        await refreshLiveUserState(verified.id, verified.email);
        const crmUser = crmUserFromSessionPayload(verified);
        if (!crmUser || !allowedRoles.includes(crmUser.role)) return null;
        return crmUser;
      }

      const supaUser = await verifySupabaseToken(token);
      if (!supaUser || !isStaffSupabaseUser(supaUser)) return null;
      const crmUser = crmUserFromSupabase(supaUser);
      if (!allowedRoles.includes(crmUser.role)) return null;
      return crmUser;
    }

    const apiKey = String(headers['x-api-key'] || headers['x-api-token'] || '').trim();
    const adminKeys = [process.env.ADMIN_API_KEY, process.env.CRM_API_KEY]
      .map((k) => k?.trim())
      .filter(Boolean) as string[];
    if (apiKey && matchesSecret(apiKey, adminKeys) && allowedRoles.includes('super_admin')) {
      return {
        id: 'api-key-admin',
        email: 'api@leadersperformance.ae',
        name: 'API Admin',
        role: 'super_admin',
        workspaces: ['leaders_performance', 'lionel_eersteling'],
      };
    }

    return null;
  }
}

export class OptionalGhlAdapter implements IGhlAdapter {
  constructor(private readonly config: CoursesModuleConfig) {}

  async tagCoursePurchaser(input: {
    email: string;
    fullName?: string | null;
    courseSlug: string;
  }): Promise<void> {
    if (!this.config.ghlSyncEnabled) return;
    const contactId = await upsertContact({
      email: input.email,
      firstName: input.fullName?.split(' ')[0] || undefined,
    });
    if (contactId) {
      await addContactTags(contactId, ['course-buyer', `course-${input.courseSlug}`]);
    }
  }
}
