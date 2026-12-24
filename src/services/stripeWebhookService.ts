import Stripe from 'stripe';
import { prisma } from '../utils/prisma';
import {
  sendMasterclassPaymentInvoiceEmail,
  MasterclassPaymentInvoiceEmailData,
} from './masterclassService';
import { isValidEmail, sanitizeEmail } from './emailValidation';
import { upsertContact } from './ghl';
import { incrementReferralUsage } from './masterclassReferralService';
import { handleAudiobookWebhookSession } from './audiobookService';
import { handleTextBookWebhookSession } from './bookInvoiceEmailService';
import { coursePaymentWebhookUseCase } from '../modules/courses';
import { isLiveStripeEnvironment, getEnvStripeSecretKey, createEnvStripeClient } from './stripeWebhookEnv';
import {
  extractTermsAcceptanceFromSession,
  recordCheckoutTermsAcceptance,
} from './termsAcceptanceService';

/**
 * Determine whether the current runtime environment is Production.
 */
export function isProductionEnvironment(): boolean {
  return isLiveStripeEnvironment();
}

/**
 * Resolve the environment-specific Stripe API Secret Key.
 * Never hardcodes credentials or exposes secrets.
 */
export function getStripeSecretKey(): string {
  return getEnvStripeSecretKey();
}

/**
 * Resolve the environment-specific Stripe Webhook Signing Secret.
 * Never shares secrets between staging and production.
 */
export function getStripeWebhookSecret(): string {
  const isProd = isProductionEnvironment();
  const secret = isProd
    ? process.env.STRIPE_WEBHOOK_SECRET_PRODUCTION || process.env.STRIPE_WEBHOOK_SECRET
    : process.env.STRIPE_WEBHOOK_SECRET_STAGING || process.env.STRIPE_WEBHOOK_SECRET;

  if (!secret) {
    throw new Error('STRIPE_WEBHOOK_SECRET is not configured for the active environment');
  }
  return secret;
}

/**
 * Get initialized Stripe client for the active environment.
 */
export function getStripeClient(): Stripe {
  return createEnvStripeClient();
}

/**
 * Masks sensitive emails for audit logs (e.g. as***@leadersperformance.ae).
 */
export function maskEmail(email: string): string {
  if (!email || !email.includes('@')) return '***';
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0]}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

/**
 * Masks identifier strings for secure diagnostic logging (e.g. cs_test_...YWv4fF).
 */
export function maskIdentifier(id: string | null | undefined): string {
  if (!id) return '[none]';
  if (id.length <= 8) return '***';
  return `${id.slice(0, 8)}...${id.slice(-6)}`;
}

// In-memory set for active concurrent execution locking
const activeProcessingLocks = new Set<string>();

/**
 * N8: claims the event in `stripe_events` (unique event id) before it is processed.
 * 'claimed' = this delivery processes it; 'done' = processed already; 'busy' = another delivery is processing it
 * right now; 'unavailable' = the table is not there yet (the SystemLog check alone applies).
 * A claim older than 10 minutes that never finished (a crashed run) is taken over.
 */
async function claimStripeEvent(
  eventId: string,
  eventType: string
): Promise<'claimed' | 'done' | 'busy' | 'unavailable'> {
  try {
    const inserted = await prisma.$executeRaw`INSERT INTO stripe_events (event_id, event_type) VALUES (${eventId}, ${eventType}) ON CONFLICT (event_id) DO NOTHING`;
    if (inserted > 0) return 'claimed';
    const takenOver = await prisma.$executeRaw`UPDATE stripe_events SET created_at = CURRENT_TIMESTAMP WHERE event_id = ${eventId} AND processed_at IS NULL AND created_at < CURRENT_TIMESTAMP - INTERVAL '10 minutes'`;
    if (takenOver > 0) return 'claimed';
    const rows = await prisma.$queryRaw<Array<{ processed_at: Date | null }>>`SELECT processed_at FROM stripe_events WHERE event_id = ${eventId}`;
    return rows[0]?.processed_at ? 'done' : 'busy';
  } catch (err: any) {
    console.warn('[Stripe Webhook] stripe_events claim unavailable, using SystemLog dedupe only:', err.message);
    return 'unavailable';
  }
}

/** Marks a claimed event as processed. */
async function completeStripeEvent(eventId: string): Promise<void> {
  try {
    await prisma.$executeRaw`UPDATE stripe_events SET processed_at = CURRENT_TIMESTAMP WHERE event_id = ${eventId}`;
  } catch (err: any) {
    console.warn('[Stripe Webhook] Could not mark stripe_events row processed:', err.message);
  }
}

/** Frees a claimed event after a failed run, so Stripe's retry can process it. */
async function releaseStripeEvent(eventId: string): Promise<void> {
  try {
    await prisma.$executeRaw`DELETE FROM stripe_events WHERE event_id = ${eventId}`;
  } catch (err: any) {
    console.warn('[Stripe Webhook] Could not release stripe_events claim:', err.message);
  }
}

/**
 * Check whether an event has already been processed idempotently.
 */
export async function isEventProcessed(eventId: string): Promise<boolean> {
  const existing = await prisma.systemLog.findFirst({
    where: {
      action: 'STRIPE_WEBHOOK_PROCESSED',
      details: { contains: eventId },
    },
  });
  return Boolean(existing);
}

/**
 * Mark a webhook event as successfully processed in SystemLog.
 */
export async function recordEventProcessed(
  eventId: string,
  eventType: string,
  metadata?: Record<string, any>
): Promise<void> {
  try {
    await prisma.systemLog.create({
      data: {
        level: 'info',
        action: 'STRIPE_WEBHOOK_PROCESSED',
        details: JSON.stringify({
          eventId,
          eventType,
          processedAt: new Date().toISOString(),
          ...metadata,
        }),
      },
    });
  } catch (err: any) {
    console.warn('[Stripe Webhook] Warning recording processed event:', err.message);
  }
}

// Configurable email dispatcher function (defaults to real sendMasterclassPaymentInvoiceEmail)
let invoiceEmailDispatcher = sendMasterclassPaymentInvoiceEmail;

export function setInvoiceEmailDispatcherForTesting(
  fn: ((data: MasterclassPaymentInvoiceEmailData) => Promise<boolean>) | null
): void {
  invoiceEmailDispatcher = fn || sendMasterclassPaymentInvoiceEmail;
}

/**
 * Safely dispatches the invoice email with exponential backoff retries.
 */
export async function dispatchInvoiceEmailWithRetries(
  emailData: MasterclassPaymentInvoiceEmailData,
  maxRetries = 3
): Promise<boolean> {
  let attempt = 0;
  while (attempt < maxRetries) {
    attempt++;
    try {
      const delivered = await invoiceEmailDispatcher(emailData);
      if (delivered) {
        return true;
      }
      console.warn(`[Stripe Invoice] Delivery attempt ${attempt}/${maxRetries} returned false. Retrying...`);
    } catch (err: any) {
      console.warn(`[Stripe Invoice] Delivery attempt ${attempt}/${maxRetries} error: ${err.message}`);
    }

    if (attempt < maxRetries) {
      const delayMs = attempt * 1000;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return false;
}

/**
 * Core processor for Stripe webhook events.
 */
export async function processStripeWebhookEvent(
  event: Stripe.Event
): Promise<{ success: boolean; message: string; duplicate?: boolean }> {
  const stripe = getStripeClient();
  const eventId = event.id;
  const eventType = event.type;

  console.log(`[Stripe Webhook] Ingesting event ${eventId} (${eventType}) | livemode: ${event.livemode}`);

  // 1. Event-level idempotency deduplication
  if (await isEventProcessed(eventId)) {
    console.log(`[Stripe Webhook] Idempotency: Event ${eventId} was already processed. Skipping replay.`);
    return { success: true, message: 'Event already processed', duplicate: true };
  }

  // A parallel delivery of the same event gets an error (Stripe retries it later), never a 200 that could
  // hide a failure of the first run.
  const claim = await claimStripeEvent(eventId, eventType);
  if (claim === 'done') {
    return { success: true, message: 'Event already processed', duplicate: true };
  }
  if (claim === 'busy') {
    throw new Error(`Event ${eventId} is being processed by another delivery; retry later`);
  }

  try {
    const result = await dispatchStripeWebhookEvent(stripe, event);
    if (claim === 'claimed') await completeStripeEvent(eventId);
    return result;
  } catch (err) {
    if (claim === 'claimed') await releaseStripeEvent(eventId);
    throw err;
  }
}

async function dispatchStripeWebhookEvent(
  stripe: Stripe,
  event: Stripe.Event
): Promise<{ success: boolean; message: string; duplicate?: boolean }> {
  const eventId = event.id;
  const eventType = event.type;

  // 2. Event type dispatching
  switch (eventType) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object as Stripe.Checkout.Session;
      const audiobookHandled = await handleAudiobookWebhookSession(session, eventId, eventType);
      if (audiobookHandled) {
        return { success: true, message: 'Audiobook checkout session processed' };
      }
      const textBookHandled = await handleTextBookWebhookSession(session, eventId, eventType);
      if (textBookHandled) {
        return { success: true, message: 'Text book checkout session processed' };
      }
      return await handleCheckoutSessionSuccess(stripe, session, eventId);
    }

    case 'checkout.session.async_payment_failed':
    case 'checkout.session.expired': {
      const session = event.data.object as Stripe.Checkout.Session;
      const audiobookHandled = await handleAudiobookWebhookSession(session, eventId, eventType);
      if (audiobookHandled) {
        return { success: true, message: `Audiobook session ${eventType} processed` };
      }
      const textBookHandled = await handleTextBookWebhookSession(session, eventId, eventType);
      if (textBookHandled) {
        return { success: true, message: `Text book session ${eventType} processed` };
      }
      await recordEventProcessed(eventId, eventType, { unhandled: true });
      return { success: true, message: 'Event acknowledged' };
    }

    case 'payment_intent.succeeded': {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      return await handlePaymentIntentSuccess(stripe, paymentIntent, eventId);
    }

    case 'invoice.payment_succeeded':
    case 'invoice.paid': {
      const invoice = event.data.object as Stripe.Invoice;
      return await handleInvoicePaymentSuccess(stripe, invoice, eventId);
    }

    case 'payment_intent.payment_failed': {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      const declineReason = paymentIntent.last_payment_error?.message || 'Payment declined';
      console.warn(
        `[Stripe Webhook] Payment failed for PaymentIntent ${maskIdentifier(paymentIntent.id)}: ${declineReason}`
      );
      await prisma.systemLog.create({
        data: {
          level: 'warn',
          action: 'STRIPE_PAYMENT_FAILED',
          details: JSON.stringify({
            eventId,
            paymentIntentId: paymentIntent.id,
            declineReason,
            customerEmail: paymentIntent.receipt_email ? maskEmail(paymentIntent.receipt_email) : undefined,
            failedAt: new Date().toISOString(),
          }),
        },
      });
      await recordEventProcessed(eventId, eventType, { status: 'failed', paymentIntentId: paymentIntent.id });
      return { success: true, message: 'Payment failure recorded' };
    }

    case 'invoice.payment_failed': {
      const invoice = event.data.object as Stripe.Invoice;
      console.warn(`[Stripe Webhook] Invoice payment failed for Invoice ${maskIdentifier(invoice.id)}`);
      await prisma.systemLog.create({
        data: {
          level: 'warn',
          action: 'STRIPE_INVOICE_FAILED',
          details: JSON.stringify({
            eventId,
            invoiceId: invoice.id,
            invoiceNumber: invoice.number,
            failedAt: new Date().toISOString(),
          }),
        },
      });
      await recordEventProcessed(eventId, eventType, { status: 'failed', invoiceId: invoice.id });
      return { success: true, message: 'Invoice failure recorded' };
    }

    case 'charge.refunded': {
      const charge = event.data.object as Stripe.Charge;
      return await handleChargeRefunded(charge, eventId, eventType);
    }

    case 'charge.dispute.created':
    case 'charge.dispute.closed': {
      const dispute = event.data.object as Stripe.Dispute;
      return await handleChargeDispute(dispute, eventId, eventType);
    }

    default:
      console.log(`[Stripe Webhook] Acknowledged unhandled event type: ${eventType}`);
      await recordEventProcessed(eventId, eventType, { unhandled: true });
      return { success: true, message: 'Event acknowledged' };
  }
}

/**
 * Handle successful Checkout Session (Masterclass enrollment, book purchase, etc.)
 */
async function handleCheckoutSessionSuccess(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  eventId: string
): Promise<{ success: boolean; message: string; duplicate?: boolean }> {
  const sessionId = session.id;
  const isPaid = session.payment_status === 'paid';

  if (!isPaid) {
    console.log(`[Stripe Webhook] Session ${maskIdentifier(sessionId)} is not marked as paid. Status: ${session.payment_status}`);
    await recordEventProcessed(eventId, 'checkout.session.completed', { paymentStatus: session.payment_status });
    return { success: true, message: 'Session is not paid' };
  }

  // Concurrency lock (a parallel run errors, so Stripe retries this delivery instead of counting it as done)
  if (activeProcessingLocks.has(sessionId)) {
    console.log(`[Stripe Webhook] Concurrency lock active for session ${maskIdentifier(sessionId)}. Asking Stripe to retry.`);
    throw new Error(`Session ${maskIdentifier(sessionId)} is being processed by another delivery; retry later`);
  }
  activeProcessingLocks.add(sessionId);

  try {
    // 0. Founder-Led Courses Module checkout session dispatch
    if (session.metadata?.module === 'courses') {
      const paymentIntentId =
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : session.payment_intent?.id || null;

      let receiptUrl: string | null = null;
      let receiptNumber: string | null = null;
      let chargeId: string | null = null;
      let paidAt: Date | null = null;

      try {
        if (paymentIntentId) {
          const pi = await stripe.paymentIntents.retrieve(paymentIntentId, {
            expand: ['latest_charge'],
          });
          const charge =
            pi.latest_charge && typeof pi.latest_charge !== 'string'
              ? (pi.latest_charge as Stripe.Charge)
              : null;
          if (charge) {
            chargeId = charge.id || null;
            receiptUrl = charge.receipt_url || null;
            receiptNumber = charge.receipt_number || null;
            if (charge.created) {
              paidAt = new Date(charge.created * 1000);
            }
          }
        }
        if (!receiptUrl && session.invoice) {
          const invObj =
            typeof session.invoice === 'string'
              ? await stripe.invoices.retrieve(session.invoice)
              : (session.invoice as Stripe.Invoice);
          if (invObj) {
            receiptUrl = invObj.hosted_invoice_url || null;
            receiptNumber = receiptNumber || invObj.number || null;
          }
        }
      } catch (receiptErr: any) {
        console.warn(
          `[Stripe Webhook] Could not retrieve Stripe receipt URL for course session ${maskIdentifier(sessionId)}:`,
          receiptErr?.message || receiptErr
        );
      }

      const utmAttribution: Record<string, string> = {};
      if (session.metadata) {
        for (const [k, v] of Object.entries(session.metadata)) {
          if (k.startsWith('utm_') && v) {
            utmAttribution[k] = v;
          }
        }
      }

      const coursePaidAt = paidAt || (session.created ? new Date(session.created * 1000) : new Date());
      const courseTerms = extractTermsAcceptanceFromSession(session, coursePaidAt);

      const courseRes = await coursePaymentWebhookUseCase.handleCheckoutCompleted({
        providerSessionId: sessionId,
        paymentIntentId,
        amountTotal: session.amount_total ?? null,
        currency: session.currency ?? null,
        livemode: Boolean(session.livemode),
        metadataEnrollmentId: session.metadata?.enrollmentId,
        metadataCourseId: session.metadata?.courseId,
        metadataCourseSlug: session.metadata?.courseSlug,
        metadataLocale: session.metadata?.locale === 'nl' ? 'nl' : 'en',
        metadataLeadSource: session.metadata?.source || session.metadata?.leadSource || null,
        paymentStatus: session.payment_status ?? null,
        customerEmail: session.customer_details?.email || session.customer_email || null,
        customerName: session.customer_details?.name || null,
        attribution: Object.keys(utmAttribution).length > 0 ? utmAttribution : null,
        paidAt: coursePaidAt,
        transactionId: chargeId || paymentIntentId || sessionId,
        receiptNumber,
        receiptUrl,
        termsAcceptedAt: courseTerms.termsAcceptedAt,
        termsVersion: courseTerms.termsVersion,
      });
      if (courseRes.handled) {
        await recordEventProcessed(eventId, 'checkout.session.completed', {
          sessionId,
          module: 'courses',
          courseId: session.metadata?.courseId,
          hasReceiptUrl: Boolean(receiptUrl),
        });
        return { success: true, message: courseRes.message };
      }
    }

    // 1. Locate trusted enrollment record: by the stored session id or our enrollmentId only (N3). An `id: undefined`
    // entry would match every row, and an email match would let another product's session pay for the masterclass.
    const metadataEnrollmentId = session.metadata?.enrollmentId;
    const enrollment = await prisma.masterclassEnrollment.findFirst({
      where: {
        OR: [{ stripeSessionId: sessionId }, ...(metadataEnrollmentId ? [{ id: metadataEnrollmentId }] : [])],
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!enrollment) {
      console.log(`[Stripe Webhook] No masterclass enrollment matched session ${maskIdentifier(sessionId)}. Checking other products...`);
      await recordEventProcessed(eventId, 'checkout.session.completed', { sessionId, product: session.metadata?.product });
      return { success: true, message: 'Non-masterclass session processed' };
    }

    // 2. Validate trusted customer email
    const rawEmail = enrollment.email || session.customer_details?.email || session.customer_email || '';
    const trustedEmail = sanitizeEmail(rawEmail);
    if (!isValidEmail(trustedEmail)) {
      console.error(`[Stripe Webhook] Untrusted or invalid customer email detected: '${maskEmail(rawEmail)}'`);
      return { success: false, message: 'Invalid customer email' };
    }

    // 3. Check enrollment-level deduplication for invoice email
    let parsedMetadata: Record<string, any> = {};
    try {
      parsedMetadata = enrollment.metadata ? JSON.parse(enrollment.metadata) : {};
    } catch {
      parsedMetadata = {};
    }

    const alreadySent = Boolean(parsedMetadata.invoiceEmailSent);

    // 4. Update enrollment payment status in DB
    const paymentIntentId =
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : session.payment_intent?.id;

    const actualAmountPaid = session.amount_total ?? enrollment.amount ?? 75000;
    const wasPaid = enrollment.paymentStatus === 'paid';
    // B104: test or live mode, as Stripe reported it.
    parsedMetadata.livemode = session.livemode;
    const masterclassTerms = extractTermsAcceptanceFromSession(session, enrollment.paidAt || new Date());
    if (masterclassTerms.accepted && masterclassTerms.termsAcceptedAt && masterclassTerms.termsVersion) {
      parsedMetadata.termsAcceptedAt = masterclassTerms.termsAcceptedAt.toISOString();
      parsedMetadata.termsVersion = masterclassTerms.termsVersion;
    }

    await prisma.masterclassEnrollment.update({
      where: { id: enrollment.id },
      data: {
        paymentStatus: 'paid',
        accessGranted: true,
        paidAt: enrollment.paidAt || new Date(),
        stripePaymentIntentId: paymentIntentId || enrollment.stripePaymentIntentId,
        stripeSessionId: sessionId,
        amount: actualAmountPaid,
        // D37: the currency Stripe charged in.
        currency: session.currency || enrollment.currency,
        metadata: JSON.stringify(parsedMetadata),
      },
    });

    if (masterclassTerms.accepted && masterclassTerms.termsAcceptedAt && masterclassTerms.termsVersion) {
      await recordCheckoutTermsAcceptance({
        productType: 'masterclass',
        stripeSessionId: sessionId,
        customerEmail: trustedEmail,
        termsVersion: masterclassTerms.termsVersion,
        termsAcceptedAt: masterclassTerms.termsAcceptedAt,
        productRef: enrollment.courseKey || 'founders-next-move',
        locale: session.metadata?.locale === 'nl' ? 'nl' : 'en',
      });
    }

    // Increment referral usage count once, when the enrollment first becomes paid (N9: not on every retry)
    if (session.metadata?.referralCode && !wasPaid) {
      await incrementReferralUsage(session.metadata.referralCode);
    }

    // 5. Retrieve Stripe Tax Invoice details
    let invoiceNumber: string | null = parsedMetadata.invoiceNumber || null;
    let hostedInvoiceUrl: string | null = parsedMetadata.hostedInvoiceUrl || null;
    let invoicePdf: string | null = parsedMetadata.invoicePdf || null;
    let invoiceId: string | null = parsedMetadata.invoiceId || null;

    if (session.invoice) {
      try {
        let invObj: Stripe.Invoice | null = null;
        if (typeof session.invoice === 'string') {
          invObj = await stripe.invoices.retrieve(session.invoice);
        } else {
          invObj = session.invoice as Stripe.Invoice;
        }

        if (invObj) {
          invoiceId = invObj.id;
          invoiceNumber = invObj.number || invObj.id || null;
          hostedInvoiceUrl = invObj.hosted_invoice_url ?? null;
          invoicePdf = invObj.invoice_pdf ?? null;
        }
      } catch (err: any) {
        console.warn('[Stripe Webhook] Error retrieving invoice details:', err.message);
      }
    }

    // 6. Deliver invoice email if not already delivered (Idempotency guarantee)
    let emailDelivered = alreadySent;
    if (!alreadySent) {
      console.log(
        `[Stripe Webhook] Triggering invoice email for customer ${maskEmail(trustedEmail)} (Invoice: ${invoiceNumber || 'Stripe Invoice'})`
      );

      emailDelivered = await dispatchInvoiceEmailWithRetries({
        enrollment: {
          ...enrollment,
          email: trustedEmail,
        },
        invoiceNumber,
        hostedInvoiceUrl,
        invoicePdf,
        amountPaid: actualAmountPaid,
        currency: session.currency || enrollment.currency || 'usd',
        paidAt: enrollment.paidAt || new Date(),
        stripeSessionId: sessionId,
      });

      if (emailDelivered) {
        parsedMetadata.invoiceEmailSent = true;
        parsedMetadata.invoiceEmailSentAt = new Date().toISOString();
        parsedMetadata.invoiceNumber = invoiceNumber;
        parsedMetadata.invoiceId = invoiceId;
        parsedMetadata.hostedInvoiceUrl = hostedInvoiceUrl;
        parsedMetadata.invoicePdf = invoicePdf;

        await prisma.masterclassEnrollment.update({
          where: { id: enrollment.id },
          data: { metadata: JSON.stringify(parsedMetadata) },
        });

        console.log(`[Stripe Webhook] Invoice email delivery confirmed and persisted for ${maskEmail(trustedEmail)}`);
      } else {
        // N9: the payment is recorded; a failed email no longer makes Stripe retry the whole event (which re-sent
        // staff alerts each time). The sent flag stays off, so the success page (verify-payment) or an admin
        // (/masterclass/send-invoice-email) sends it again.
        console.error(`[Stripe Webhook] Invoice email delivery failed for ${maskEmail(trustedEmail)} after retries.`);
        try {
          await prisma.systemLog.create({
            data: {
              level: 'error',
              action: 'MASTERCLASS_INVOICE_EMAIL_FAILED',
              details: JSON.stringify({ eventId, enrollmentId: enrollment.id, sessionId, failedAt: new Date().toISOString() }),
            },
          });
        } catch (logErr: any) {
          console.warn('[Stripe Webhook] Could not record the failed invoice email:', logErr.message);
        }
      }
    } else {
      console.log(`[Stripe Webhook] Idempotency: Invoice email already sent for enrollment ${enrollment.id}. Skipping duplicate.`);
    }

    // Tag contact in GHL as paid customer
    try {
      await upsertContact({
        email: enrollment.email,
        firstName: enrollment.fullName ? enrollment.fullName.split(' ')[0] : undefined,
        lastName: enrollment.fullName ? enrollment.fullName.split(' ').slice(1).join(' ') || undefined : undefined,
        tags: ['Masterclass Paid', 'The Founders Next Move Customer'],
      });
    } catch (err: any) {
      console.warn('[GHL] Non-fatal tagging error upon payment:', err.message);
    }

    // 7. Record event as fully processed
    await recordEventProcessed(eventId, 'checkout.session.completed', {
      enrollmentId: enrollment.id,
      sessionId,
      invoiceNumber,
      emailDelivered,
    });

    return { success: true, message: 'Checkout session fulfilled and invoice sent' };
  } finally {
    activeProcessingLocks.delete(sessionId);
  }
}

/**
 * Handle payment_intent.succeeded
 */
async function handlePaymentIntentSuccess(
  stripe: Stripe,
  paymentIntent: Stripe.PaymentIntent,
  eventId: string
): Promise<{ success: boolean; message: string; duplicate?: boolean }> {
  const paymentIntentId = paymentIntent.id;

  // Find enrollment by paymentIntentId or our enrollmentId only (N3/N4): a PaymentIntent of another product with the
  // same email is not a masterclass payment.
  const piEnrollmentId = paymentIntent.metadata?.enrollmentId;
  const enrollment = await prisma.masterclassEnrollment.findFirst({
    where: {
      OR: [{ stripePaymentIntentId: paymentIntentId }, ...(piEnrollmentId ? [{ id: piEnrollmentId }] : [])],
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!enrollment) {
    console.log(`[Stripe Webhook] PaymentIntent ${maskIdentifier(paymentIntentId)} has no associated Masterclass enrollment.`);
    await recordEventProcessed(eventId, 'payment_intent.succeeded', { paymentIntentId });
    return { success: true, message: 'PaymentIntent processed' };
  }

  let parsedMetadata: Record<string, any> = {};
  try {
    parsedMetadata = enrollment.metadata ? JSON.parse(enrollment.metadata) : {};
  } catch {
    parsedMetadata = {};
  }

  // If invoice email already delivered by checkout.session.completed, skip duplicate
  if (parsedMetadata.invoiceEmailSent) {
    console.log(`[Stripe Webhook] Idempotency: Invoice email already dispatched for enrollment ${enrollment.id} via session. Skipping duplicate on PaymentIntent.`);
    await recordEventProcessed(eventId, 'payment_intent.succeeded', { enrollmentId: enrollment.id, duplicate: true });
    return { success: true, message: 'Already fulfilled' };
  }

  // Update enrollment
  parsedMetadata.livemode = paymentIntent.livemode;
  await prisma.masterclassEnrollment.update({
    where: { id: enrollment.id },
    data: {
      paymentStatus: 'paid',
      accessGranted: true,
      paidAt: enrollment.paidAt || new Date(),
      stripePaymentIntentId: paymentIntentId,
      currency: paymentIntent.currency || enrollment.currency,
      metadata: JSON.stringify(parsedMetadata),
    },
  });

  // Check if invoice exists
  let invoiceNumber: string | null = null;
  let hostedInvoiceUrl: string | null = null;
  let invoicePdf: string | null = null;

  const piInvoice = (paymentIntent as any).invoice;
  if (piInvoice) {
    try {
      const invId = typeof piInvoice === 'string' ? piInvoice : piInvoice.id;
      const invObj = await stripe.invoices.retrieve(invId);
      if (invObj) {
        invoiceNumber = invObj.number || invObj.id || null;
        hostedInvoiceUrl = invObj.hosted_invoice_url ?? null;
        invoicePdf = invObj.invoice_pdf ?? null;
      }
    } catch (err: any) {
      console.warn('[Stripe Webhook] Notice retrieving invoice on PaymentIntent:', err.message);
    }
  }

  const trustedEmail = sanitizeEmail(enrollment.email);
  const delivered = await dispatchInvoiceEmailWithRetries({
    enrollment: { ...enrollment, email: trustedEmail },
    invoiceNumber,
    hostedInvoiceUrl,
    invoicePdf,
    amountPaid: enrollment.amount || paymentIntent.amount || 75000,
    currency: enrollment.currency || paymentIntent.currency || 'usd',
    paidAt: enrollment.paidAt || new Date(),
    stripeSessionId: enrollment.stripeSessionId,
  });

  if (delivered) {
    parsedMetadata.invoiceEmailSent = true;
    parsedMetadata.invoiceEmailSentAt = new Date().toISOString();
    parsedMetadata.invoiceNumber = invoiceNumber;
    await prisma.masterclassEnrollment.update({
      where: { id: enrollment.id },
      data: { metadata: JSON.stringify(parsedMetadata) },
    });
  }

  await recordEventProcessed(eventId, 'payment_intent.succeeded', {
    enrollmentId: enrollment.id,
    paymentIntentId,
    emailDelivered: delivered,
  });

  return { success: true, message: 'PaymentIntent fulfilled' };
}

/**
 * Handle invoice.payment_succeeded & invoice.paid (Stripe Billing / Subscriptions / Checkout Invoices)
 */
async function handleInvoicePaymentSuccess(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  eventId: string
): Promise<{ success: boolean; message: string; duplicate?: boolean }> {
  const invoiceId = invoice.id;
  const invoiceNumber = invoice.number || invoice.id;
  const rawEmail = invoice.customer_email || '';
  const trustedEmail = sanitizeEmail(rawEmail);

  console.log(`[Stripe Webhook] Processing invoice payment for Invoice ${invoiceNumber} (${maskEmail(trustedEmail)})`);

  // Only invoices of a masterclass checkout (they carry our enrollmentId) count (N3/N4); an audiobook or book
  // invoice with the same email is not a masterclass payment.
  const invoiceEnrollmentId = invoice.metadata?.enrollmentId;
  const enrollment = invoiceEnrollmentId
    ? await prisma.masterclassEnrollment.findFirst({ where: { id: invoiceEnrollmentId } })
    : null;

  if (enrollment) {
    let parsedMetadata: Record<string, any> = {};
    try {
      parsedMetadata = enrollment.metadata ? JSON.parse(enrollment.metadata) : {};
    } catch {
      parsedMetadata = {};
    }

    if (parsedMetadata.invoiceEmailSent) {
      console.log(`[Stripe Webhook] Idempotency: Invoice email already dispatched for enrollment ${enrollment.id}. Skipping duplicate on invoice.payment_succeeded.`);
      await recordEventProcessed(eventId, 'invoice.payment_succeeded', { invoiceId, duplicate: true });
      return { success: true, message: 'Invoice already dispatched' };
    }

    // Deliver email
    const delivered = await dispatchInvoiceEmailWithRetries({
      enrollment: { ...enrollment, email: trustedEmail || enrollment.email },
      invoiceNumber,
      hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
      invoicePdf: invoice.invoice_pdf ?? null,
      amountPaid: invoice.amount_paid || enrollment.amount || 75000,
      currency: invoice.currency || 'usd',
      paidAt: new Date(),
      stripeSessionId: enrollment.stripeSessionId,
    });

    if (delivered) {
      parsedMetadata.invoiceEmailSent = true;
      parsedMetadata.invoiceEmailSentAt = new Date().toISOString();
      parsedMetadata.invoiceNumber = invoiceNumber;
      parsedMetadata.invoiceId = invoiceId;
      await prisma.masterclassEnrollment.update({
        where: { id: enrollment.id },
        data: {
          metadata: JSON.stringify({ ...parsedMetadata, livemode: invoice.livemode }),
          paymentStatus: 'paid',
          accessGranted: true,
          currency: invoice.currency || enrollment.currency,
        },
      });
    }
  }

  await recordEventProcessed(eventId, 'invoice.payment_succeeded', { invoiceId, invoiceNumber });
  return { success: true, message: 'Invoice payment handled' };
}

/**
 * charge.refunded (D11, N5): records the refunded amount on the masterclass enrollment (metadata.amountRefunded, in
 * the charge currency's minor units) and, on a full refund, removes access to the masterclass and the audiobook.
 */
async function handleChargeRefunded(
  charge: Stripe.Charge,
  eventId: string,
  eventType: string
): Promise<{ success: boolean; message: string }> {
  const paymentIntentId =
    typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id || null;
  const fullyRefunded = Boolean(charge.refunded) || charge.amount_refunded >= charge.amount;

  if (paymentIntentId) {
    const enrollment = await prisma.masterclassEnrollment.findFirst({
      where: { stripePaymentIntentId: paymentIntentId },
    });
    if (enrollment) {
      let meta: Record<string, any> = {};
      try {
        meta = enrollment.metadata ? JSON.parse(enrollment.metadata) : {};
      } catch {
        meta = {};
      }
      meta.amountRefunded = charge.amount_refunded;
      meta.refundCurrency = charge.currency;
      meta.refundedAt = new Date().toISOString();
      await prisma.masterclassEnrollment.update({
        where: { id: enrollment.id },
        data: {
          metadata: JSON.stringify(meta),
          ...(fullyRefunded ? { paymentStatus: 'refunded', accessGranted: false } : {}),
        },
      });
    }

    if (fullyRefunded) {
      await prisma.audiobookPurchase.updateMany({
        where: { stripePaymentIntentId: paymentIntentId },
        data: { paymentStatus: 'refunded', accessGranted: false },
      });
    }
    await coursePaymentWebhookUseCase
      .handleRefundOrDispute({
        paymentIntentId,
        kind: 'REFUND',
        amountRefundedMinor: charge.amount_refunded,
        fullyRefunded,
      })
      .catch((err) => console.warn('[Stripe Webhook] Courses refund sync notice:', err?.message));
  }

  await recordEventProcessed(eventId, eventType, {
    chargeId: charge.id,
    paymentIntentId,
    amountRefunded: charge.amount_refunded,
    fullyRefunded,
  });
  return { success: true, message: fullyRefunded ? 'Refund recorded and access removed' : 'Partial refund recorded' };
}

/**
 * charge.dispute.created / closed (N5): a disputed payment loses its access; a dispute closed in our favour ('won')
 * gives it back.
 */
async function handleChargeDispute(
  dispute: Stripe.Dispute,
  eventId: string,
  eventType: string
): Promise<{ success: boolean; message: string }> {
  const paymentIntentId =
    typeof dispute.payment_intent === 'string' ? dispute.payment_intent : dispute.payment_intent?.id || null;
  const restore = eventType === 'charge.dispute.closed' && dispute.status === 'won';
  const revoke = eventType === 'charge.dispute.created';

  if (paymentIntentId && (restore || revoke)) {
    const data = restore
      ? { paymentStatus: 'paid', accessGranted: true }
      : { paymentStatus: 'disputed', accessGranted: false };
    await prisma.masterclassEnrollment.updateMany({ where: { stripePaymentIntentId: paymentIntentId }, data });
    await prisma.audiobookPurchase.updateMany({ where: { stripePaymentIntentId: paymentIntentId }, data });
    await coursePaymentWebhookUseCase
      .handleRefundOrDispute({
        paymentIntentId,
        kind: restore ? 'DISPUTE_WON' : 'DISPUTE_CREATED',
      })
      .catch((err) => console.warn('[Stripe Webhook] Courses dispute sync notice:', err?.message));
  }

  await recordEventProcessed(eventId, eventType, {
    disputeId: dispute.id,
    paymentIntentId,
    status: dispute.status,
  });
  return { success: true, message: restore ? 'Dispute won: access restored' : revoke ? 'Dispute opened: access removed' : 'Dispute recorded' };
}
