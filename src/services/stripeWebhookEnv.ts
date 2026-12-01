import Stripe from 'stripe';

/**
 * Stripe settings and helpers shared by the webhook, checkout, audiobook and masterclass code.
 * This module imports nothing from the services, so any of them can use it without an import cycle.
 */

/** True on the live backend: APP_ENV=production, or a live Stripe secret key. */
export function isLiveStripeEnvironment(): boolean {
  if (process.env.APP_ENV?.toLowerCase() === 'production') return true;
  const key = process.env.STRIPE_SECRET_KEY || '';
  return key.startsWith('sk_live_');
}

/** The Stripe secret key of this environment (STRIPE_SECRET_KEY_PRODUCTION / _STAGING, else STRIPE_SECRET_KEY). */
export function getEnvStripeSecretKey(): string {
  const key = isLiveStripeEnvironment()
    ? process.env.STRIPE_SECRET_KEY_PRODUCTION || process.env.STRIPE_SECRET_KEY
    : process.env.STRIPE_SECRET_KEY_STAGING || process.env.STRIPE_SECRET_KEY;

  if (!key) {
    throw new Error('STRIPE_SECRET_KEY is not configured for the active environment');
  }
  return key;
}

/** One Stripe client configuration for every Stripe call. */
export function createEnvStripeClient(): Stripe {
  return new Stripe(getEnvStripeSecretKey());
}

/** A Stripe Checkout Session id (cs_test_… / cs_live_…); anything else is never sent to Stripe. */
export function isCheckoutSessionId(id: unknown): id is string {
  return typeof id === 'string' && /^cs_(test|live)_[A-Za-z0-9_]{1,250}$/.test(id);
}

/**
 * N6: per-session limits for the public payment lookups (success pages, /download, verify-payment), so one session
 * id can't be used to hammer Stripe from many IPs. Process memory, like the IP rate limits.
 */
const SESSION_LOOKUP_LIMIT = 30;
const SESSION_LOOKUP_WINDOW_MS = 15 * 60 * 1000;
const SESSION_MAP_MAX_KEYS = 5000;
const sessionLookupCounts = new Map<string, { windowStart: number; count: number }>();

/** Counts one lookup of this session id; false once it had SESSION_LOOKUP_LIMIT lookups in the window. */
export function takeCheckoutSessionLookup(sessionId: string): boolean {
  const now = Date.now();
  const entry = sessionLookupCounts.get(sessionId);
  if (!entry || now - entry.windowStart >= SESSION_LOOKUP_WINDOW_MS) {
    if (!entry && sessionLookupCounts.size >= SESSION_MAP_MAX_KEYS) {
      const oldest = sessionLookupCounts.keys().next().value;
      if (oldest !== undefined) sessionLookupCounts.delete(oldest);
    }
    sessionLookupCounts.set(sessionId, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= SESSION_LOOKUP_LIMIT) return false;
  entry.count += 1;
  return true;
}

/** N6: a short cache of retrieved sessions (paid ones for 5 minutes), so reloads don't call Stripe again. */
const PAID_SESSION_CACHE_MS = 5 * 60 * 1000;
const UNPAID_SESSION_CACHE_MS = 5 * 1000;
const sessionCache = new Map<string, { expiresAt: number; session: Stripe.Checkout.Session }>();

export async function retrieveCheckoutSessionCached(
  stripe: Stripe,
  sessionId: string,
  expand: string[] = []
): Promise<Stripe.Checkout.Session> {
  const key = `${sessionId}|${expand.join(',')}`;
  const cached = sessionCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.session;

  const session = await stripe.checkout.sessions.retrieve(sessionId, expand.length > 0 ? { expand } : undefined);
  if (session) {
    sessionCache.delete(key);
    if (sessionCache.size >= SESSION_MAP_MAX_KEYS) {
      const oldest = sessionCache.keys().next().value;
      if (oldest !== undefined) sessionCache.delete(oldest);
    }
    const ttl = session.payment_status === 'paid' ? PAID_SESSION_CACHE_MS : UNPAID_SESSION_CACHE_MS;
    sessionCache.set(key, { expiresAt: Date.now() + ttl, session });
  }
  return session;
}

/**
 * Test and live purchases are written to the same database (local, staging and production share it).
 * The live backend accepts only live-mode purchases. `livemode` is what Stripe reported; rows from before it was
 * stored fall back to the Checkout Session id prefix (cs_test_ / cs_live_). Rows with neither (e.g. access granted
 * by staff) are accepted.
 */
export function isPurchaseModeAccepted(livemode: unknown, stripeSessionId?: string | null): boolean {
  if (!isLiveStripeEnvironment()) return true;
  if (livemode === true) return true;
  if (livemode === false) return false;
  return !String(stripeSessionId || '').startsWith('cs_test_');
}
