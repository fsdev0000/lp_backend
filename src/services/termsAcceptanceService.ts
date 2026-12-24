import { createHash } from 'crypto';
import type Stripe from 'stripe';
import { prisma } from '../utils/prisma';

/**
 * Terms of Use acceptance collection & audit recording for Stripe Hosted Checkout.
 *
 * Matches the effective date of the published Terms of Use on leadersperformance.ae
 * (23 December 2026). Override via TERMS_VERSION if Terms are revised later.
 *
 * Prerequisite: Stripe Dashboard -> Settings -> Public details must have a Terms of
 * Service URL configured in both Test and Live modes for
 * `consent_collection: { terms_of_service: 'required' }` to succeed.
 * Set STRIPE_REQUIRE_TERMS_CONSENT=false only as an emergency fallback.
 */
export const DEFAULT_TERMS_VERSION = '2026-12-23';

export type CheckoutProductType = 'course' | 'book_pdf' | 'audiobook' | 'masterclass';

export function getCurrentTermsVersion(): string {
  return (process.env.TERMS_VERSION || DEFAULT_TERMS_VERSION).trim() || DEFAULT_TERMS_VERSION;
}

export function isTermsConsentCollectionEnabled(): boolean {
  return process.env.STRIPE_REQUIRE_TERMS_CONSENT !== 'false';
}

export function buildStripeTermsConsentParams(
  locale: 'en' | 'nl' = 'en',
  frontendBaseUrl?: string
): Partial<Pick<Stripe.Checkout.SessionCreateParams, 'consent_collection' | 'custom_text'>> {
  if (!isTermsConsentCollectionEnabled()) {
    return {};
  }

  const base = (frontendBaseUrl || process.env.FRONTEND_URL || 'https://leadersperformance.ae').replace(/\/$/, '');
  const version = getCurrentTermsVersion();

  const message =
    locale === 'nl'
      ? `Ik ga akkoord met de [Gebruiksvoorwaarden](${base}/nl/terms) (versie ${version}) en het [Privacybeleid](${base}/nl/privacy).`
      : `I agree to the [Terms of Use](${base}/terms) (version ${version}) and [Privacy Policy](${base}/privacy).`;

  return {
    consent_collection: { terms_of_service: 'required' },
    custom_text: {
      terms_of_service_acceptance: {
        message,
      },
    },
  };
}

export interface TermsAcceptanceResult {
  accepted: boolean;
  termsAcceptedAt: Date | null;
  termsVersion: string | null;
}

export function extractTermsAcceptanceFromSession(
  session: Stripe.Checkout.Session,
  fallbackTimestamp?: Date | null
): TermsAcceptanceResult {
  const accepted = session.consent?.terms_of_service === 'accepted';
  if (!accepted) {
    return {
      accepted: false,
      termsAcceptedAt: null,
      termsVersion: null,
    };
  }

  const metaVersion = typeof session.metadata?.termsVersion === 'string'
    ? session.metadata.termsVersion.trim()
    : '';
  const termsVersion = metaVersion || getCurrentTermsVersion();
  const termsAcceptedAt =
    fallbackTimestamp ||
    (session.created ? new Date(session.created * 1000) : new Date());

  return {
    accepted: true,
    termsAcceptedAt,
    termsVersion,
  };
}

export interface RecordCheckoutTermsAcceptanceInput {
  productType: CheckoutProductType;
  stripeSessionId: string;
  customerEmail?: string | null;
  termsVersion: string;
  termsAcceptedAt: Date;
  productRef?: string | null;
  locale?: string | null;
}

/**
 * Records an idempotent, append-only audit entry in ConsentAuditLog when a buyer
 * accepts the Terms of Use on Stripe Hosted Checkout.
 *
 * Non-fatal by design: a transient audit-log failure logs a warning and returns null
 * so payment fulfillment is never blocked.
 */
export async function recordCheckoutTermsAcceptance(
  input: RecordCheckoutTermsAcceptanceInput
): Promise<{ id: string } | null> {
  try {
    const hashInput = (input.customerEmail || input.stripeSessionId).trim().toLowerCase();
    const subjectHash = createHash('sha256').update(hashInput).digest('hex').slice(0, 24);
    const idempotencyKey = `checkout-terms:${input.stripeSessionId}`;
    const consentId = `checkout:${input.productType}:${subjectHash}`;
    const policyVersion = `terms:${input.termsVersion}`;
    const bannerVersion = `stripe-checkout:${input.productType}:${input.productRef || 'default'}`;

    const row = await prisma.consentAuditLog.upsert({
      where: { idempotencyKey },
      create: {
        consentId,
        eventType: 'CHECKOUT_TERMS_ACCEPTED',
        strictlyNecessary: true,
        functional: false,
        analytics: false,
        marketing: false,
        personalization: false,
        policyVersion,
        bannerVersion,
        jurisdiction: input.locale || 'en',
        idempotencyKey,
        createdAt: input.termsAcceptedAt,
      },
      update: {},
      select: { id: true },
    });

    return { id: row.id };
  } catch (err: any) {
    console.warn(
      `[TermsAcceptance] Could not record checkout terms audit log for session ${input.stripeSessionId}:`,
      err?.message || err
    );
    return null;
  }
}
