import { Router, Request, Response } from 'express';
import Stripe from 'stripe';
import path from 'path';
import fs from 'fs';
import { handleStripeWebhook } from '../controllers/stripeWebhookController';
import { sendTextBookPurchaseEmailsIfPending, takeBookDownloadSlot } from '../../services/bookInvoiceEmailService';
import {
  createEnvStripeClient,
  isCheckoutSessionId,
  takeCheckoutSessionLookup,
  retrieveCheckoutSessionCached,
} from '../../services/stripeWebhookEnv';
import { maskIdentifier } from '../../services/stripeWebhookService';
import { createRateLimiter } from '../../middleware/rateLimiter';
import {
  buildStripeTermsConsentParams,
  getCurrentTermsVersion,
} from '../../services/termsAcceptanceService';

export const checkoutRouter = Router();

// Helper to get initialized Stripe instance (N12: the same key resolution as the webhook and audiobook code)
function getStripeInstance(): Stripe {
  return createEnvStripeClient();
}

// N6: every call below hits Stripe (and /download sends a large file), so each is rate-limited per IP.
const checkoutCreateLimiter = createRateLimiter({ limit: 10, max: 10, windowMs: 15 * 60 * 1000 });
const paymentLookupLimiter = createRateLimiter({ limit: 30, max: 30, windowMs: 15 * 60 * 1000 });
const bookDownloadLimiter = createRateLimiter({ limit: 10, max: 10, windowMs: 60 * 60 * 1000 });

/**
 * N6: a session id is sent to Stripe only when it is a Checkout Session id within its per-session lookup limit
 * (so one id can't be used to hammer Stripe from many IPs). Otherwise answers 400/429 and returns false.
 */
function allowSessionLookup(sessionId: string, res: Response): boolean {
  if (!isCheckoutSessionId(sessionId)) {
    res.status(400).json({ error: 'Missing or invalid session_id parameter' });
    return false;
  }
  if (!takeCheckoutSessionLookup(sessionId)) {
    res.status(429).json({ error: 'Too many requests. Please try again later.' });
    return false;
  }
  return true;
}

/**
 * Helpers for multi-language book support (English and Dutch)
 */
function getBookPriceId(version: 'nl' | 'en'): { priceId: string; envVarName: string } | null {
  if (version === 'nl') {
    const priceId = process.env.STRIPE_BOOK_PRICE_ID_NL || process.env.STRIPE_BOOK_PRICE_ID;
    return priceId ? { priceId, envVarName: 'STRIPE_BOOK_PRICE_ID_NL' } : null;
  }
  const priceId = process.env.STRIPE_BOOK_PRICE_ID_EN || process.env.STRIPE_BOOK_PRICE_ID;
  return priceId ? { priceId, envVarName: 'STRIPE_BOOK_PRICE_ID_EN' } : null;
}

function getAllBookPriceIds(): string[] {
  return [
    process.env.STRIPE_BOOK_PRICE_ID_EN,
    process.env.STRIPE_BOOK_PRICE_ID_NL,
    process.env.STRIPE_BOOK_PRICE_ID,
  ].filter(Boolean) as string[];
}

function getSessionVersion(session: Stripe.Checkout.Session): 'nl' | 'en' {
  // 1. Check metadata
  const metaVersion = (session.metadata?.version || '').toLowerCase().trim();
  if (metaVersion === 'nl' || metaVersion === 'dutch') {
    return 'nl';
  }
  if (metaVersion === 'en' || metaVersion === 'english') {
    return 'en';
  }

  // 2. Check line items for specific Dutch or English Price ID
  const nlPriceId = process.env.STRIPE_BOOK_PRICE_ID_NL;
  const enPriceId = process.env.STRIPE_BOOK_PRICE_ID_EN;
  if (session.line_items?.data) {
    if (nlPriceId && session.line_items.data.some((item) => item.price?.id === nlPriceId)) {
      return 'nl';
    }
    if (enPriceId && session.line_items.data.some((item) => item.price?.id === enPriceId)) {
      return 'en';
    }
  }

  // 3. Check metadata returnPath for version param
  const returnPath = session.metadata?.returnPath || '';
  if (returnPath.includes('version=nl') || returnPath.includes('lang=nl')) {
    return 'nl';
  }

  return 'en';
}

/**
 * Resolves the book file path strictly from environment variables (.env).
 * Security Rules:
 * 1. The book file path MUST be explicitly configured in .env (BOOK_FILE_PATH_EN / BOOK_FILE_PATH_NL / BOOK_FILE_PATH).
 * 2. NO fallback to hardcoded original books or scanning unconfigured private directories.
 * 3. Path traversal attacks are blocked: file must be a verified .pdf and resolve to a valid file.
 * 4. The download filename is derived directly from the configured file name in .env.
 */
export function getBookFilePath(version: 'nl' | 'en'): { filePath: string; fileName: string } | null {
  const isDutch = version === 'nl';

  // 1. Strictly read from .env
  const rawEnvPath = isDutch
    ? process.env.BOOK_FILE_PATH_NL
    : (process.env.BOOK_FILE_PATH_EN || process.env.BOOK_FILE_PATH);

  if (!rawEnvPath || typeof rawEnvPath !== 'string' || !rawEnvPath.trim()) {
    console.warn(`[Stripe Security] Book download blocked: No path configured in .env for ${version.toUpperCase()} (BOOK_FILE_PATH_${version.toUpperCase()} is unset).`);
    return null;
  }

  const envPath = rawEnvPath.trim().replace(/^['"]|['"]$/g, '');
  const baseName = path.basename(envPath);

  // Security: must be a PDF file
  if (!baseName.toLowerCase().endsWith('.pdf')) {
    console.error(`[Stripe Security] Invalid file type configured in .env: "${envPath}" (must end with .pdf)`);
    return null;
  }

  // 2. Resolve path across allowed application and private directories
  const candidatePaths = [
    envPath,
    path.resolve(envPath),
    path.resolve(process.cwd(), envPath),
    path.resolve(process.cwd(), 'lp_backend', envPath),
    path.resolve(__dirname, '../../..', envPath),
    path.resolve(__dirname, '../../../private', baseName),
    path.resolve(__dirname, '../../private', baseName),
    path.resolve(process.cwd(), 'private', baseName),
    path.resolve(process.cwd(), 'lp_backend/private', baseName),
  ];

  const matchedPath = candidatePaths.find((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });

  if (!matchedPath) {
    console.error(`[Stripe Security] Configured book file for ${version.toUpperCase()} not found on disk: "${envPath}"`);
    return null;
  }

  const resolved = path.resolve(matchedPath);

  // Download filename comes directly from .env configuration (or optional explicit BOOK_FILE_NAME override)
  const envCustomFileName = isDutch ? process.env.BOOK_FILE_NAME_NL : process.env.BOOK_FILE_NAME_EN;
  const fileName = envCustomFileName?.trim() || baseName;

  console.log(`[Stripe Checkout] Securely serving ${version.toUpperCase()} book from .env: ${resolved} (download filename: "${fileName}")`);

  return {
    filePath: resolved,
    fileName,
  };
}

/**
 * POST /api/create-checkout
 * Creates a one-off Stripe Checkout session for Reset by Discipline.
 * Dynamically supports English and Dutch versions via Price IDs:
 * STRIPE_BOOK_PRICE_ID_EN and STRIPE_BOOK_PRICE_ID_NL
 */
checkoutRouter.post('/create-checkout', checkoutCreateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const rawVersion = (req.body?.version || req.query?.version || 'en').toString().toLowerCase().trim();
    const version: 'nl' | 'en' = (rawVersion === 'nl' || rawVersion === 'dutch') ? 'nl' : 'en';

    const priceConfig = getBookPriceId(version);
    if (!priceConfig) {
      const missingVar = version === 'nl' ? 'STRIPE_BOOK_PRICE_ID_NL' : 'STRIPE_BOOK_PRICE_ID_EN';
      console.error(`[Stripe] ${missingVar} environment variable is not configured`);
      res.status(500).json({ error: 'Checkout is not available right now' });
      return;
    }

    const priceId = priceConfig.priceId;
    const stripe = getStripeInstance();
    const reqOrigin = req.headers.origin ? String(req.headers.origin).replace(/\/$/, '') : null;
    const frontendUrl = reqOrigin || (process.env.FRONTEND_URL || 'http://localhost:8080').replace(/\/$/, '');

    // Allow caller to pass returnPath, otherwise construct a clean query URL
    const rawReturnPath = req.body?.returnPath || req.body?.source;
    let returnPath = `/knowledge?book-name=reset-by-discipline&version=${version}`;
    if (typeof rawReturnPath === 'string' && rawReturnPath.startsWith('/')) {
      returnPath = rawReturnPath;
    }

    const productTitle = version === 'nl'
      ? 'Reset door Discipline (Dutch Edition)'
      : 'Reset by Discipline (English Edition)';

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      locale: version,
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      success_url: `${frontendUrl}/payment-success?session_id={CHECKOUT_SESSION_ID}&version=${version}&from=${encodeURIComponent(returnPath)}`,
      cancel_url: `${frontendUrl}${returnPath}`,
      ...buildStripeTermsConsentParams(version, frontendUrl),
      metadata: {
        product: productTitle,
        author: 'Lionel Eersteling',
        version,
        returnPath,
        termsVersion: getCurrentTermsVersion(),
      },
    });

    if (!session.url) {
      res.status(500).json({ error: 'Failed to generate Stripe checkout URL' });
      return;
    }

    res.status(200).json({ url: session.url });
  } catch (error: any) {
    console.error('[Stripe] Error creating checkout session:', error?.message || error);
    // N16: Stripe's text (env names, price ids, test/live mode) stays in the log.
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
});

/**
 * GET /api/payment-status?session_id=...
 * Verifies payment directly against Stripe API without any application database.
 * Returns payment status and purchased book version ('en' | 'nl').
 */
checkoutRouter.get('/payment-status', paymentLookupLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const sessionId = req.query.session_id as string | undefined;

    if (!sessionId || typeof sessionId !== 'string') {
      res.status(400).json({ error: 'Missing or invalid session_id parameter' });
      return;
    }
    if (!allowSessionLookup(sessionId, res)) return;

    const validPriceIds = getAllBookPriceIds();
    const stripe = getStripeInstance();

    const session = await retrieveCheckoutSessionCached(stripe, sessionId, ['line_items']);

    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    const isPaid = session.payment_status === 'paid';

    // Verify product price if line items are available and price IDs are configured
    if (validPriceIds.length > 0 && session.line_items?.data) {
      const containsExpectedProduct = session.line_items.data.some(
        (item) => item.price?.id && validPriceIds.includes(item.price.id)
      );
      if (!containsExpectedProduct && isPaid) {
        console.warn(`[Stripe] Session ${maskIdentifier(sessionId)} does not contain an expected price ID`);
        res.status(400).json({ status: 'unverified' });
        return;
      }
    }

    const version = getSessionVersion(session);

    if (isPaid) {
      sendTextBookPurchaseEmailsIfPending(session.id, session).catch((err: any) =>
        console.warn('[Stripe Payment Status] Non-blocking invoice dispatch notice:', err?.message || err)
      );
    }

    res.status(200).json({
      status: isPaid ? 'paid' : session.payment_status || 'pending',
      version,
      returnPath: session.metadata?.returnPath || null,
    });
  } catch (error: any) {
    console.error('[Stripe] Error checking payment status:', error?.message || error);
    res.status(500).json({ error: 'Unable to verify payment status' });
  }
});

/**
 * GET /api/v1/payments/checkout/:sessionId
 * Returns verified payment status and entitlement for the checkout success page.
 * Supports both Audiobooks and PDF books.
 */
checkoutRouter.get('/payments/checkout/:sessionId', paymentLookupLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { sessionId } = req.params;

    if (!sessionId || typeof sessionId !== 'string') {
      res.status(400).json({ error: 'Missing or invalid sessionId parameter' });
      return;
    }
    if (!allowSessionLookup(sessionId, res)) return;

    const stripe = getStripeInstance();
    const session = await retrieveCheckoutSessionCached(stripe, sessionId, ['line_items']);

    if (!session) {
      res.status(404).json({ error: 'Checkout session not found' });
      return;
    }

    const isPaid = session.payment_status === 'paid';
    const isAudiobook =
      session.metadata?.productType === 'audiobook' ||
      session.metadata?.bookId === 'reset-by-discipline';

    if (isAudiobook) {
      const {
        checkPurchaseAccess,
        sendAudiobookPurchaseEmailsIfPending,
      } = require('../../services/audiobookService');
      const accessInfo = await checkPurchaseAccess('reset-by-discipline', { sessionId });

      if (isPaid) {
        sendAudiobookPurchaseEmailsIfPending(session.id, session, accessInfo.accessToken).catch((err: any) =>
          console.warn('[Audiobook Checkout Status] Non-blocking invoice dispatch notice:', err?.message || err)
        );
      }

      res.status(200).json({
        status: isPaid ? 'paid' : session.payment_status || 'pending',
        paid: isPaid,
        sessionId: session.id,
        productType: 'audiobook',
        bookId: 'reset-by-discipline',
        hasAccess: accessInfo.hasAccess,
        accessToken: accessInfo.accessToken || null,
        customerEmail: session.customer_details?.email || session.customer_email || accessInfo.customerEmail || null,
        amount: session.amount_total,
        currency: session.currency,
        returnPath: session.metadata?.returnPath || null,
      });
      return;
    }

    // Default: Book or standard checkout
    const version = getSessionVersion(session);

    if (isPaid) {
      sendTextBookPurchaseEmailsIfPending(session.id, session).catch((err: any) =>
        console.warn('[Stripe Checkout Status] Non-blocking invoice dispatch notice:', err?.message || err)
      );
    }

    res.status(200).json({
      status: isPaid ? 'paid' : session.payment_status || 'pending',
      paid: isPaid,
      sessionId: session.id,
      version,
      customerEmail: session.customer_details?.email || session.customer_email || null,
      amount: session.amount_total,
      currency: session.currency,
      returnPath: session.metadata?.returnPath || null,
    });
  } catch (error: any) {
    console.error('[Stripe Payments] Error checking checkout status:', error?.message || error);
    res.status(500).json({ error: 'Unable to verify payment status' });
  }
});

/**
 * GET /api/download?session_id=...
 * Serves the private PDF book (English or Dutch) only after verifying payment directly with Stripe.
 */
checkoutRouter.get('/download', bookDownloadLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const sessionId = req.query.session_id as string | undefined;

    if (!sessionId || typeof sessionId !== 'string') {
      res.status(400).json({ error: 'Missing or invalid session_id' });
      return;
    }
    if (!allowSessionLookup(sessionId, res)) return;

    const validPriceIds = getAllBookPriceIds();
    const stripe = getStripeInstance();

    const session = await retrieveCheckoutSessionCached(stripe, sessionId, ['line_items', 'payment_intent.latest_charge']);

    if (!session || session.payment_status !== 'paid') {
      res.status(403).json({ error: 'Payment not completed or session unauthorized' });
      return;
    }

    // N11: the session must contain a book price; with no book price configured nothing is served (fail closed).
    const containsExpectedProduct =
      validPriceIds.length > 0 &&
      Boolean(session.line_items?.data?.some((item) => item.price?.id && validPriceIds.includes(item.price.id)));
    if (!containsExpectedProduct) {
      res.status(403).json({ error: 'Unauthorized product in session' });
      return;
    }

    // N5: a fully refunded or disputed payment no longer downloads the book.
    const paymentIntent = typeof session.payment_intent === 'object' ? session.payment_intent : null;
    const latestCharge =
      paymentIntent && typeof paymentIntent.latest_charge === 'object' ? paymentIntent.latest_charge : null;
    if (latestCharge && (latestCharge.refunded || latestCharge.disputed)) {
      res.status(403).json({ error: 'This purchase was refunded' });
      return;
    }

    // Determine version and resolve corresponding file path
    const version = getSessionVersion(session);
    const bookFile = getBookFilePath(version);

    if (!bookFile || !fs.existsSync(bookFile.filePath)) {
      console.error(`[Stripe] Private book file (${version}) not found on server`);
      res.status(404).json({ error: `Book file (${version.toUpperCase()}) not found on server` });
      return;
    }

    // N6: a paid session downloads the PDF a few times a day, not in a loop.
    if (!(await takeBookDownloadSlot(sessionId))) {
      res.status(429).json({ error: 'Download limit reached for this purchase. Please try again tomorrow.' });
      return;
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${bookFile.fileName}"`);
    res.sendFile(bookFile.filePath);
  } catch (error: any) {
    console.error('[Stripe] Error serving download:', error?.message || error);
    res.status(403).json({ error: 'Payment verification failed' });
  }
});

/**
 * POST /api/stripe/webhook
 * Universal Stripe Webhook for Production & Staging:
 * - Production: https://api.leadersperformance.ae/api/v1/stripe/webhook
 * - Staging: https://staging.leadersperformance.ae/api/v1/stripe/webhook
 * Verifies signatures using rawBody, strictly validates environment livemode,
 * guarantees idempotency, records diagnostics, and dispatches invoice emails.
 */
checkoutRouter.post('/stripe/webhook', handleStripeWebhook);
