import { Router, Request, Response, NextFunction } from 'express';
import { isLiveProduction } from '../../config/appEnv';
import { prisma } from '../../utils/prisma';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { upsertContact, sendEmail } from '../../services/ghl';
import { escapeHtml, renderTemplate } from '../../services/email';
import { getSecret } from '../../services/secrets';
import {
  processNewsletterCampaignSend,
  getEligibleSubscribersForSend,
  maskEmail,
  DECEMBER_2026_PREVIEW_TEXT,
  DECEMBER_2026_SUBJECT_VARIANT,
} from '../../services/newsletterSender';
import {
  getNewsletterPdfAttachmentUrl,
  getNewsletterIssueLink,
  getWelcomeIssueMonth,
  normalizeNewsletterPdfSource,
  NEWSLETTER_MONTH_PATTERN,
} from '../../services/newsletterStorage';

const db = prisma as any;

export const newsletterRouter = Router();

// Public PDF link: 60 requests per IP per 15 minutes (each miss can list storage folders)
const newsletterPdfRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please try again later.' },
});

const PDF_LINK_CACHE_MS = 5 * 60 * 1000;
const pdfLinkCache = new Map<string, { url: string; expires: number }>();

function utcMonthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Signed URL of a public issue: the requested month, or the latest one. Public are earlier months, and the
 * current month once its campaign has started sending; an issue uploaded early stays private until then.
 */
async function resolvePublicNewsletterPdf(requestedMonth: string | null): Promise<string | null> {
  const now = new Date();
  const currentMonth = utcMonthKey(now);
  if (requestedMonth && requestedMonth > currentMonth) {
    return null;
  }

  const months: string[] = [];
  if (requestedMonth) {
    months.push(requestedMonth);
  } else {
    for (let i = 0; i < 12; i++) {
      months.push(utcMonthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
    }
  }

  const campaigns = await db.newsletterCampaign.findMany({
    where: { campaignKey: { in: months } },
    select: { campaignKey: true, status: true, pdfPath: true },
  });
  const byMonth = new Map<string, any>(campaigns.map((c: any) => [c.campaignKey, c]));

  for (const month of months) {
    const campaign = byMonth.get(month);
    const sendStarted = campaign && ['sending', 'sent', 'partial'].includes(campaign.status);
    if (month === currentMonth && !sendStarted) {
      continue;
    }
    const url = await getNewsletterPdfAttachmentUrl(normalizeNewsletterPdfSource(campaign?.pdfPath, month), {
      exactMonth: true,
    });
    if (url) {
      return url;
    }
  }
  return null;
}

// Public: resolves the newsletter PDF to a fresh signed URL (cached for a few minutes).
// ?month=YYYY-MM is that month's issue (the permanent link in emails); without it, the latest public issue.
// '/pdf' is the path under the single /api/v1/newsletter mount (B117); '/newsletter/pdf' is kept for old links.
newsletterRouter.get(['/pdf', '/newsletter/pdf'], newsletterPdfRateLimiter, async (req: Request, res: Response) => {
  try {
    const queryKey = typeof req.query.month === 'string' && NEWSLETTER_MONTH_PATTERN.test(req.query.month)
      ? req.query.month
      : typeof req.query.key === 'string' && NEWSLETTER_MONTH_PATTERN.test(req.query.key)
      ? req.query.key
      : null;
    const cacheKey = queryKey || 'latest';
    const cached = pdfLinkCache.get(cacheKey);
    let signedUrl: string | null;
    if (cached && cached.expires > Date.now()) {
      signedUrl = cached.url;
    } else {
      signedUrl = await resolvePublicNewsletterPdf(queryKey);
      // Only hits are cached, so an issue becomes available as soon as its send starts
      if (signedUrl) {
        if (pdfLinkCache.size > 100) pdfLinkCache.clear();
        pdfLinkCache.set(cacheKey, { url: signedUrl, expires: Date.now() + PDF_LINK_CACHE_MS });
      }
    }
    if (!signedUrl) {
      return res.status(404).json({ success: false, message: 'Newsletter PDF not available' });
    }
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, signedUrl);
  } catch (error: any) {
    console.error('[Newsletter] Failed to resolve current PDF:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Failed to resolve newsletter PDF' });
  }
});
// Public Rate Limiter: Max 10 newsletter subscriptions per IP per hour
const newsletterRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  statusCode: 429,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many subscription attempts from this IP address. Please try again later.',
  },
  skip: (req) => {
    if (process.env.NODE_ENV === 'test' && !req.headers['x-forwarded-for'] && !req.headers['x-test-rate-limit']) {
      return true;
    }
    return false;
  },
  handler: (_req, res, _next, options) => {
    res.status(options.statusCode).json(options.message);
  },
});

// Failed key attempts on the internal newsletter endpoints: 20 per IP per 15 minutes (successful calls don't count).
const newsletterKeyRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  statusCode: 429,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'Too many attempts. Please try again later.' },
  skip: () => process.env.NODE_ENV === 'test',
  handler: (_req, res, _next, options) => {
    res.status(options.statusCode).json(options.message);
  },
});

/**
 * Authentication middleware for internal / n8n campaign endpoints.
 * Only the newsletter's own key (NEWSLETTER_SEND_API_KEY, else NEWSLETTER_API_KEY) is accepted: the admin and
 * articles keys can no longer send the newsletter (B117).
 */
export async function authenticateInternalApiKey(req: Request, res: Response, next: NextFunction) {
  newsletterKeyRateLimiter(req, res, (limiterErr?: unknown) => {
    if (limiterErr) return next(limiterErr);

    const apiKey = (req.headers['x-api-key'] || req.headers['authorization']) as string | undefined;
    const cleanKey = apiKey?.replace(/^Bearer\s+/i, '').trim();

    if (!cleanKey) {
      return res.status(401).json({ error: 'Unauthorized: Missing API key' });
    }

    const expectedKey = (process.env.NEWSLETTER_SEND_API_KEY || process.env.NEWSLETTER_API_KEY || '').trim();
    if (!expectedKey) {
      return res.status(503).json({ error: 'Newsletter API key is not configured on the server.' });
    }

    const provided = Buffer.from(cleanKey, 'utf8');
    const expected = Buffer.from(expectedKey, 'utf8');
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      return res.status(401).json({ error: 'Unauthorized: Invalid API key' });
    }

    next();
  });
}

import { validateNewsletterEmailStrict, validateEmailBasic } from '../../services/emailValidation';

export function validateNewsletterEmail(emailStr: string | undefined | null): { valid: boolean; error?: string; email?: string; suggestion?: string } {
  return validateEmailBasic(emailStr);
}

export function getEmailUnsubscribeUrl(tokenOrEmail: string): string {
  const base = (process.env.FRONTEND_URL || process.env.API_URL || '').replace(/\/$/, '');
  return `${base}/unsubscribe?token=${encodeURIComponent(tokenOrEmail)}`;
}


export function getDirectApiUnsubscribeUrl(tokenOrEmail: string): string {
  const apiBase = (process.env.API_URL || process.env.FRONTEND_URL || '').replace(/\/$/, '');
  return `${apiBase}/api/v1/newsletter/unsubscribe?token=${encodeURIComponent(tokenOrEmail)}`;
}


function getEmailUnsubscribeHeaders(tokenOrEmail: string): Record<string, string> {
  const oneClickUrl = getDirectApiUnsubscribeUrl(tokenOrEmail);
  const mailtoDomain = process.env.MAIL_DOMAIN || 'leadersperformance.ae';
  const mailtoUrl = `mailto:unsubscribe@${mailtoDomain}?subject=unsubscribe`;

  return {
    'List-Unsubscribe': `<${oneClickUrl}>, <${mailtoUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

/**
 * Send welcome email to subscriber via GoHighLevel
 */
export async function sendNewsletterWelcomeEmail(email: string, contactId?: string, unsubscribeToken?: string, firstNameInput?: string | null): Promise<void> {
  // STRICT SUPPRESSION CHECK:
  // If subscriber is unsubscribed, abort immediately
  const sub = await db.newsletterSubscriber.findUnique({ where: { email } });
  if (sub && (!sub.subscribed || sub.status === 'unsubscribed' || sub.unsubscribedAt !== null)) {
    console.log(`[Newsletter] Suppression active for ${maskEmail(email)}. Aborting welcome email.`);
    return;
  }

  const templatePath = path.join(__dirname, '../../../templates/welcome-newsletter.html');

  if (!fs.existsSync(templatePath)) {
    console.warn(`[Newsletter] Welcome email template not found at ${templatePath}`);
    return;
  }

  const rawTemplate = fs.readFileSync(templatePath, 'utf8');
  const token = unsubscribeToken || sub?.unsubscribeToken || email;
  const unsubscribeUrl = getEmailUnsubscribeUrl(token);

  const frontendBase = (process.env.FRONTEND_URL || 'https://leadersperformance.ae').replace(/\/$/, '');
  const privacyUrl = `${frontendBase}/privacy`;
  // Permanent link to the welcome issue (NEWSLETTER_WELCOME_ISSUE); a signed URL would expire after 30 days
  const octoberIssueUrl = getNewsletterIssueLink(getWelcomeIssueMonth());

  const firstName = (sub?.firstName || firstNameInput || '').trim();
  const displayName = firstName ? firstName : 'Founder';

  // Public-form input goes into HTML: escape it (B131).
  const html = renderTemplate(rawTemplate, {
    first_name: escapeHtml(displayName),
    name: escapeHtml(displayName),
    unsubscribe_url: unsubscribeUrl,
    privacy_url: privacyUrl,
    october_issue_url: octoberIssueUrl,
    email: escapeHtml(email),
  });

  const subject = 'Welcome to The Founder Performance Newsletter';
  const emailHeaders = getEmailUnsubscribeHeaders(token);

  let targetContactId = contactId || sub?.ghlContactId;

  if (!targetContactId) {
    targetContactId = await upsertContact({
      email,
      firstName: firstName || undefined,
      source: 'Leaders Performance Website Footer',
      tags: ['The Founder Performance Newsletter', 'Newsletter Subscriber'],
    });
  }

  if (targetContactId) {
    await sendEmail(targetContactId, subject, html, emailHeaders);
    console.log(`[Newsletter] Welcome email dispatched to ${maskEmail(email)}`);
  }
}

/**
 * Send Issue #1 (Edition 01 - PDF) to subscriber via GoHighLevel
 */
export async function sendFirstNewsletterIssue(email: string, contactId?: string, unsubscribeToken?: string): Promise<void> {
  try {
    // STRICT SUPPRESSION CHECK:
    // If user unsubscribed at any time, NEVER send any email
    const sub = await db.newsletterSubscriber.findUnique({ where: { email } });
    if (!sub || !sub.subscribed || sub.status === 'unsubscribed' || sub.unsubscribedAt !== null) {
      console.log(`[Newsletter] Suppression active for ${maskEmail(email)}. Aborting Issue #1 dispatch.`);
      return;
    }

    if (sub.firstIssueSent) {
      return;
    }

    const templatePath = path.join(__dirname, '../../../templates/first-newsletter-issue.html');
    if (!fs.existsSync(templatePath)) {
      console.warn(`[Newsletter] Issue #1 template not found at ${templatePath}`);
      return;
    }

    const rawTemplate = fs.readFileSync(templatePath, 'utf8');
    const token = unsubscribeToken || sub.unsubscribeToken || email;
    const unsubscribeUrl = getEmailUnsubscribeUrl(token);

    // Resolve PDF dynamically from private Supabase Storage bucket news-letter: the welcome issue
    // (NEWSLETTER_WELCOME_ISSUE) is attached, and the button gets its permanent link (signed URLs expire after 30 days)
    const welcomeIssue = getWelcomeIssueMonth();
    const pdfAttachmentUrl = await getNewsletterPdfAttachmentUrl(welcomeIssue, { exactMonth: true });

    const html = renderTemplate(rawTemplate, {
      unsubscribe_url: unsubscribeUrl,
      pdf_url: getNewsletterIssueLink(welcomeIssue),
      email: escapeHtml(email),
    });

    const subject = 'The Founder Performance Newsletter — Issue #1: Performance Under Pressure';
    const emailHeaders = getEmailUnsubscribeHeaders(token);
    const attachments = pdfAttachmentUrl ? [pdfAttachmentUrl] : undefined;

    let targetContactId = contactId || sub.ghlContactId;

    if (!targetContactId) {
      targetContactId = await upsertContact({
        email,
        source: 'Leaders Performance Website Footer',
        tags: ['The Founder Performance Newsletter', 'Newsletter Subscriber', 'Issue #1 Sent'],
      });
    }

    if (targetContactId) {
      await sendEmail(targetContactId, subject, html, emailHeaders, attachments);
      await db.newsletterSubscriber.update({
        where: { email },
        data: {
          firstIssueSent: true,
          firstIssueSentAt: new Date(),
        },
      }).catch(() => null);
    }
  } catch (err) {
    console.error(`[Newsletter] Error sending Issue #1 to ${maskEmail(email)}:`, err);
  }
}

/**
 * Async background handler to sync subscriber to GHL and send welcome email
 */
async function processBackgroundSubscription(email: string, firstName?: string | null, token?: string): Promise<void> {
  try {
    // Suppression check
    const current = await db.newsletterSubscriber.findUnique({ where: { email } });
    if (!current || !current.subscribed || current.status === 'unsubscribed') {
      return;
    }

    const ghlContactId = await upsertContact({
      email,
      firstName: firstName || undefined,
      source: 'Leaders Performance Website Footer',
      tags: ['The Founder Performance Newsletter', 'Newsletter Subscriber'],
    });

    if (ghlContactId) {
      await db.newsletterSubscriber.update({
        where: { email },
        data: { ghlContactId },
      }).catch(() => null);

      // Send Welcome Email immediately
      await sendNewsletterWelcomeEmail(email, ghlContactId, token, firstName);
    }
  } catch (err) {
    console.error('[Newsletter] Background processing error:', err);
  }
}

/**
 * @openapi
 * /newsletter/subscribe:
 *   post:
 *     summary: Subscribe to The Founder Performance Newsletter
 *     description: Validates email, requires explicit consent, records subscription in Supabase PostgreSQL (source of truth), syncs CRM contact, and sends welcome email.
 *     tags:
 *       - Newsletter
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - consent
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: founder@company.com
 *               firstName:
 *                 type: string
 *                 example: Alexander
 *               consent:
 *                 type: boolean
 *                 example: true
 *     responses:
 *       200:
 *         description: Successfully subscribed, resubscribed, or already subscribed
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 subscribed:
 *                   type: boolean
 *                   example: true
 *                 alreadySubscribed:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: Thank you for subscribing to The Founder Performance Newsletter.
 *       400:
 *         description: Invalid email format or missing explicit consent
 *       429:
 *         description: Rate limit exceeded (Max 10 per hour per IP)
 *       500:
 *         description: Internal server error
 */
newsletterRouter.post('/subscribe', newsletterRateLimiter, async (req: Request, res: Response) => {
  try {
    const emailInput = req.body?.email;
    const firstNameInput = typeof req.body?.firstName === 'string' ? req.body.firstName.trim() : null;
    const consentInput = req.body?.consent;

    // 1. Server-side validation (Syntax, Disposable blocklist, Typo detector, DNS MX check)
    const validation = await validateNewsletterEmailStrict(emailInput);
    if (!validation.valid || !validation.email) {
      return res.status(400).json({
        error: validation.error,
        suggestion: validation.suggestion,
      });
    }

    // Explicit consent requirement
    if (consentInput !== true && consentInput !== 'true') {
      return res.status(400).json({
        error: 'Explicit consent is required to subscribe to The Founder Performance Newsletter.',
      });
    }

    const email = validation.email;

    // 2. Query existing record
    const existing = await db.newsletterSubscriber.findUnique({
      where: { email },
    });

    if (existing) {
      // Check if already actively subscribed
      if (existing.subscribed && existing.status === 'subscribed') {
        console.log(`[Newsletter] newsletter.subscribe duplicate attempt for ${maskEmail(email)}`);
        return res.status(200).json({
          success: true,
          subscribed: true,
          alreadySubscribed: true,
          message: 'This email address is already subscribed to The Founder Performance Newsletter.',
        });
      }

      // Double opt-in for an address that unsubscribed: the form alone doesn't reactivate it. It stays
      // suppressed (subscribed: false) until the link sent to the address is confirmed (POST /newsletter/confirm).
      // The new token also replaces the old unsubscribe token.
      const confirmToken = crypto.randomBytes(32).toString('hex');
      await db.newsletterSubscriber.update({
        where: { email },
        data: {
          subscribed: false,
          status: 'pending_confirmation',
          firstName: firstNameInput || existing.firstName,
          unsubscribeToken: confirmToken,
        },
      });

      console.log(`[Newsletter] newsletter.resubscribe confirmation requested for ${maskEmail(email)}`);
      sendResubscribeConfirmationEmail(email, confirmToken, firstNameInput || existing.firstName, existing.ghlContactId).catch(
        (err) => console.error('[Newsletter] Resubscribe confirmation email error:', err?.message || err)
      );

      return res.status(200).json({
        success: true,
        subscribed: false,
        alreadySubscribed: false,
        confirmationRequired: true,
        message: 'Please confirm your subscription with the link we sent to your inbox.',
      });
    }

    // 3. Create new subscriber
    const unsubscribeToken = crypto.randomBytes(32).toString('hex');
    await db.newsletterSubscriber.create({
      data: {
        email,
        firstName: firstNameInput || null,
        consentGiven: true,
        consentDate: new Date(),
        consentSource: 'website',
        privacyPolicyVersion: 'v2026.3',
        subscribed: true,
        status: 'subscribed',
        unsubscribeToken,
        source: 'Website Footer',
        subscribedAt: new Date(),
      },
    });

    console.log(`[Newsletter] newsletter.subscribe recorded for ${maskEmail(email)}`);
    processBackgroundSubscription(email, firstNameInput, unsubscribeToken);

    return res.status(200).json({
      success: true,
      subscribed: true,
      alreadySubscribed: false,
      message: 'Thank you for subscribing to The Founder Performance Newsletter. A welcome email has been sent to your inbox.',
    });
  } catch (error) {
    console.error('[Newsletter] Subscription error:', error);
    return res.status(500).json({
      error: 'An unexpected error occurred while processing your subscription. Please try again.',
    });
  }
});

const RESUBSCRIBE_CONFIRM_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function escapeConfirmHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function getResubscribeConfirmUrl(token: string): string {
  const apiBase = (process.env.API_URL || process.env.FRONTEND_URL || '').replace(/\/$/, '');
  return `${apiBase}/api/v1/newsletter/confirm?token=${encodeURIComponent(token)}`;
}

/**
 * Sends the double opt-in link to an address that unsubscribed and asked to subscribe again.
 */
async function sendResubscribeConfirmationEmail(
  email: string,
  token: string,
  firstName?: string | null,
  ghlContactId?: string | null
): Promise<void> {
  const confirmUrl = escapeConfirmHtml(getResubscribeConfirmUrl(token));
  const name = escapeConfirmHtml((firstName || '').trim() || 'Founder');
  const html = `
<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px;background:#051225;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#ffffff;">
  <div style="max-width:560px;margin:0 auto;background:#081a35;padding:36px 32px;border:1px solid rgba(215,185,120,0.3);border-radius:12px;">
    <p style="color:#D7B978;text-transform:uppercase;font-size:11px;letter-spacing:2.5px;font-weight:600;margin:0 0 16px;">The Founder Performance Newsletter</p>
    <p style="color:#ffffff;font-size:15px;">Dear ${name},</p>
    <p style="color:#CECFD2;font-size:15px;line-height:1.6;">We received a request to subscribe this address to The Founder Performance Newsletter again. Please confirm it with the button below; the link is valid for 7 days.</p>
    <p style="margin:28px 0;"><a href="${confirmUrl}" style="background:#D7B978;color:#051225;padding:12px 24px;text-decoration:none;font-weight:600;border-radius:6px;display:inline-block;">Confirm my subscription</a></p>
    <p style="color:#80848d;font-size:12px;line-height:1.6;">If you didn't ask for this, ignore this email: you stay unsubscribed.</p>
  </div>
</body>
</html>`;

  const contactId =
    ghlContactId ||
    (await upsertContact({
      email,
      firstName: firstName || undefined,
      source: 'Leaders Performance Website Footer',
      tags: ['The Founder Performance Newsletter'],
    }));
  if (contactId) {
    await sendEmail(contactId, 'Confirm your subscription to The Founder Performance Newsletter', html);
    console.log(`[Newsletter] Resubscribe confirmation sent to ${maskEmail(email)}`);
  }
}

function renderConfirmPage(title: string, text: string, form?: { token: string }): string {
  const returnUrl = escapeConfirmHtml((process.env.FRONTEND_URL || 'https://leadersperformance.ae').replace(/\/$/, ''));
  const action = form
    ? `<form method="POST" action="?token=${escapeConfirmHtml(encodeURIComponent(form.token))}" style="margin:0;">
        <button type="submit" style="background:#D7B978;color:#051225;padding:14px 28px;border:0;font-size:14px;font-weight:600;border-radius:6px;cursor:pointer;">Confirm my subscription</button>
      </form>`
    : `<a href="${returnUrl}" style="display:inline-block;background:#D7B978;color:#051225;padding:14px 28px;text-decoration:none;font-size:14px;font-weight:600;border-radius:6px;">Return to Leaders Performance</a>`;
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeConfirmHtml(title)} — Leaders Performance</title>
</head>
<body style="margin:0;padding:20px;background:#051225;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#ffffff;display:flex;align-items:center;justify-content:center;min-height:100vh;box-sizing:border-box;">
  <div style="max-width:540px;width:100%;background:#081a35;border:1px solid rgba(215,185,120,0.3);border-radius:12px;padding:44px 36px;text-align:center;">
    <h1 style="font-family:Georgia,serif;font-size:24px;color:#ffffff;margin:0 0 14px 0;font-weight:600;">${escapeConfirmHtml(title)}</h1>
    <p style="font-size:14px;line-height:1.6;color:#CECFD2;margin:0 0 28px 0;">${escapeConfirmHtml(text)}</p>
    ${action}
  </div>
</body>
</html>`;
}

/**
 * Double opt-in confirmation for a returning subscriber. GET only shows a button (email link scanners
 * open links with GET); the POST from that button resubscribes.
 */
newsletterRouter.get(['/confirm', '/newsletter/confirm'], (req: Request, res: Response) => {
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  if (!token) {
    return res.status(400).send(renderConfirmPage('Invalid Link', 'This confirmation link is invalid or has expired.'));
  }
  return res
    .status(200)
    .send(renderConfirmPage('Confirm Your Subscription', 'Confirm that you want to receive The Founder Performance Newsletter again.', { token }));
});

newsletterRouter.post(['/confirm', '/newsletter/confirm'], newsletterRateLimiter, async (req: Request, res: Response) => {
  const wantsHtml = Boolean(req.headers.accept?.includes('text/html'));
  try {
    const tokenParam = (req.query.token || req.body?.token) as string | undefined;
    const token = typeof tokenParam === 'string' ? tokenParam.trim() : '';
    const subscriber = token.length >= 32
      ? await db.newsletterSubscriber.findUnique({ where: { unsubscribeToken: token } })
      : null;

    const valid =
      subscriber &&
      subscriber.status === 'pending_confirmation' &&
      new Date(subscriber.updatedAt).getTime() > Date.now() - RESUBSCRIBE_CONFIRM_WINDOW_MS;
    if (!valid) {
      const message = 'This confirmation link is invalid or has expired. Subscribe again on the website to get a new one.';
      return wantsHtml
        ? res.status(400).send(renderConfirmPage('Invalid Link', message))
        : res.status(400).json({ error: message });
    }

    await db.newsletterSubscriber.update({
      where: { id: subscriber.id },
      data: {
        subscribed: true,
        status: 'subscribed',
        consentGiven: true,
        consentDate: new Date(),
        consentSource: 'website',
        privacyPolicyVersion: 'v2026.3',
        unsubscribedAt: null,
        subscribedAt: new Date(),
      },
    });

    console.log(`[Newsletter] newsletter.resubscribe confirmed for ${maskEmail(subscriber.email)}`);
    processBackgroundSubscription(subscriber.email, subscriber.firstName, token);

    const message = 'Welcome back! Your subscription to The Founder Performance Newsletter has been reactivated.';
    return wantsHtml
      ? res.status(200).send(renderConfirmPage('Subscription Confirmed', message))
      : res.status(200).json({ success: true, subscribed: true, resubscribed: true, message });
  } catch (error) {
    console.error('[Newsletter] Resubscribe confirmation error:', error);
    return wantsHtml
      ? res.status(500).send(renderConfirmPage('Something Went Wrong', 'Please try again later.'))
      : res.status(500).json({ error: 'Failed to confirm the subscription.' });
  }
});

/**
 * @openapi
 * /newsletter/unsubscribe:
 *   get:
 *     summary: Unsubscribe from newsletter via token
 *     description: Token-based suppression unsubscribe. Sets subscribed to false and populates unsubscribed_at in Supabase PostgreSQL without deleting the record.
 *     tags:
 *       - Newsletter
 *     parameters:
 *       - in: query
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *         description: Cryptographically secure non-guessable unsubscribe token
 *     responses:
 *       200:
 *         description: Successfully unsubscribed (renders HTML confirmation or returns JSON)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 subscribed:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: You have been successfully unsubscribed from The Founder Performance Newsletter.
 *       400:
 *         description: Invalid or missing unsubscribe token
 *   post:
 *     summary: Unsubscribe via POST body
 *     description: Accepts unsubscribe token or email to unsubscribe and suppress future newsletter sending.
 *     tags:
 *       - Newsletter
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               token:
 *                 type: string
 *               email:
 *                 type: string
 *     responses:
 *       200:
 *         description: Successfully unsubscribed
 *       400:
 *         description: Invalid parameters
 */
newsletterRouter.all(['/unsubscribe', '/newsletter/unsubscribe', '/api/newsletter/unsubscribe', '/api/v1/newsletter/unsubscribe'], async (req: Request, res: Response) => {
  try {
    const tokenParam = (req.query.token || req.body?.token) as string | undefined;

    let subscriber = null;

    // Only the per-subscriber token unsubscribes: a bare email no longer does (anyone could unsubscribe anyone).
    if (tokenParam && typeof tokenParam === 'string' && tokenParam.trim().length > 8) {
      subscriber = await db.newsletterSubscriber.findUnique({
        where: { unsubscribeToken: tokenParam.trim() },
      });
    }

    if (!subscriber) {
      if (req.method === 'GET' && req.headers.accept?.includes('text/html')) {
        return res.status(400).send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Unsubscribe — Leaders Performance</title>
</head>
<body style="margin:0;padding:0;background:#051225;font-family:system-ui,-apple-system,sans-serif;color:#ffffff;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;box-sizing:border-box;">
  <div style="max-width:500px;width:100%;background:#081a35;border:1px solid rgba(215,185,120,0.3);border-radius:12px;padding:40px 32px;text-align:center;">
    <h1 style="color:#ffffff;font-size:22px;margin-bottom:12px;">Invalid Unsubscribe Request</h1>
    <p style="color:#CECFD2;font-size:14px;margin-bottom:24px;">The unsubscribe link is invalid or has expired.</p>
    <a href="https://leadersperformance.ae" style="display:inline-block;background:#D7B978;color:#051225;padding:12px 24px;text-decoration:none;font-weight:600;border-radius:6px;">Return to Website</a>
  </div>
</body>
</html>
        `);
      }
      return res.status(400).json({ error: 'Invalid or missing unsubscribe token.' });
    }

    // Mark as unsubscribed in Supabase PostgreSQL (suppression record preserved)
    await db.newsletterSubscriber.update({
      where: { id: subscriber.id },
      data: {
        subscribed: false,
        status: 'unsubscribed',
        unsubscribedAt: new Date(),
      },
    });

    console.log(`[Newsletter] newsletter.unsubscribe processed for ${maskEmail(subscriber.email)}`);

    // Sync unsubscribe tag to GHL in background
    upsertContact({
      email: subscriber.email,
      tags: ['Unsubscribed - Founder Performance Newsletter'],
    }).catch((e) => console.warn('[Newsletter] Failed to update GHL unsubscribe tags:', e));

    const returnUrl = (process.env.FRONTEND_URL || 'https://leadersperformance.ae').replace(/\/$/, '');
    if (req.method === 'GET' && req.headers.accept?.includes('text/html')) {
      return res.status(200).send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>You Have Been Unsubscribed — Leaders Performance</title>
</head>
<body style="margin:0;padding:0;background:#051225;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#ffffff;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;box-sizing:border-box;">
  <div style="max-width:540px;width:100%;background:#081a35;border:1px solid rgba(215,185,120,0.3);border-radius:12px;padding:44px 36px;text-align:center;box-shadow:0 20px 40px rgba(0,0,0,0.5);position:relative;">
    <div style="height:3px;width:100%;background:linear-gradient(90deg,transparent,#D7B978,transparent);position:absolute;top:0;left:0;border-radius:12px 12px 0 0;"></div>
    <div style="margin-bottom:24px;">
      <a href="${returnUrl}" target="_blank" style="display:inline-block;text-decoration:none;">
        <img src="${returnUrl}/assets/home/logo-gold.png" alt="Leaders Performance" width="150" style="display:block;margin:0 auto;width:150px;height:auto;border:0;" />
      </a>
    </div>
    <div style="display:inline-block;padding:4px 14px;background:rgba(215,185,120,0.12);border:1px solid rgba(215,185,120,0.3);border-radius:20px;font-size:11px;font-weight:600;letter-spacing:2px;color:#D7B978;text-transform:uppercase;margin-bottom:20px;">
      THE FOUNDER PERFORMANCE NEWSLETTER
    </div>
    <h1 style="font-family:Georgia,serif;font-size:26px;color:#ffffff;margin:0 0 14px 0;font-weight:600;">You Have Been Unsubscribed</h1>
    <p style="font-size:14px;line-height:1.6;color:#CECFD2;margin:0 0 28px 0;">
      Your email address has been successfully unsubscribed from The Founder Performance Newsletter mailing list. You will no longer receive marketing communications or future issues.
    </p>
    <div>
      <a href="${returnUrl}" style="display:inline-block;background:#D7B978;color:#051225;padding:14px 28px;text-decoration:none;font-size:14px;font-weight:600;border-radius:6px;">
        Return to Leaders Performance
      </a>
    </div>
  </div>
</body>
</html>
      `);
    }

    return res.status(200).json({
      success: true,
      subscribed: false,
      email: subscriber.email,
      message: `Your email address (${subscriber.email}) has been successfully unsubscribed from The Founder Performance Newsletter.`,
    });
  } catch (error) {
    console.error('[Newsletter] Unsubscribe error:', error);
    return res.status(500).json({ error: 'Failed to process unsubscribe request.' });
  }
});

/**
 * @openapi
 * /newsletter/send:
 *   post:
 *     summary: Dispatch approved monthly newsletter campaign
 *     description: Authenticated endpoint called by n8n. Verifies human approval, applies cutoff eligibility rule, snapshots recipients, attaches newsletter PDF from private Supabase Storage bucket, and dispatches emails with duplicate prevention.
 *     tags:
 *       - Newsletter
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: x-api-key
 *         required: true
 *         schema:
 *           type: string
 *         description: Management API key
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               campaignKey:
 *                 type: string
 *                 example: 2026-10
 *                 description: Optional (YYYY-MM). Defaults to current month (e.g. 2026-10) automatically.
 *               campaignId:
 *                 type: string
 *                 description: Optional. Specific campaign UUID if desired.
 *     responses:
 *       200:
 *         description: Monthly newsletter campaign processed successfully
 *       400:
 *         description: Campaign error or already sent
 *       401:
 *         description: Unauthorized
 *       409:
 *         description: Campaign not approved (new, or changed by this request); approve it, then send again
 */
function isValidUuid(val: any): boolean {
  return typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val.trim());
}

newsletterRouter.post('/send', authenticateInternalApiKey, async (req: Request, res: Response) => {
  // The subscriber list is in the database every environment shares: only the live backend mails it, unless a
  // non-production send is allowed on purpose (NEWSLETTER_ALLOW_NON_PRODUCTION_SEND=true).
  if (!isLiveProduction() && process.env.NEWSLETTER_ALLOW_NON_PRODUCTION_SEND !== 'true') {
    return res.status(403).json({
      success: false,
      code: 'SEND_PRODUCTION_ONLY',
      error: 'Newsletters can only be sent from the live backend.',
    });
  }
  try {
    const { campaignId, campaignKey, title, subject, subjectVariant, previewText, bodyText, enableAbTest, pdfPath } = req.body || {};

    const now = new Date();
    const year = now.getFullYear();
    const monthNum = String(now.getMonth() + 1).padStart(2, '0');
    const defaultKey = `${year}-${monthNum}`;
    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];

    let currentCamp: any = null;

    // 1. Resolve if explicit ID or key provided (safely ignoring placeholder 'string' from Swagger)
    const cleanCampaignId = typeof campaignId === 'string' ? campaignId.trim() : '';
    const cleanCampaignKey = typeof campaignKey === 'string' ? campaignKey.trim() : '';
    const requestedKey = cleanCampaignKey && cleanCampaignKey !== 'string' ? cleanCampaignKey : '';

    // Campaign keys are months: the PDF folder and the permanent issue link are derived from them
    if (requestedKey && !NEWSLETTER_MONTH_PATTERN.test(requestedKey)) {
      return res.status(400).json({ error: 'Invalid campaignKey. Use YYYY-MM, e.g. 2026-12.' });
    }

    if (cleanCampaignId && cleanCampaignId !== 'string') {
      if (isValidUuid(cleanCampaignId)) {
        currentCamp = await db.newsletterCampaign.findUnique({ where: { id: cleanCampaignId } });
      } else {
        // If user entered campaign key in campaignId input
        currentCamp = await db.newsletterCampaign.findUnique({ where: { campaignKey: cleanCampaignId } });
      }
    }

    // Otherwise the requested month, or the current month
    if (!currentCamp) {
      currentCamp = await db.newsletterCampaign.findUnique({ where: { campaignKey: requestedKey || defaultKey } });
    }

    // Copy given in the request becomes the campaign's own, on every path, and is approved with it
    const textOrUndefined = (value: any): string | undefined =>
      typeof value === 'string' && value.trim() && value.trim() !== 'string' ? value : undefined;
    const overrides: Record<string, string> = {};
    for (const [field, value] of Object.entries({ title, subject, pdfPath, previewText, bodyText, subjectVariant })) {
      const text = textOrUndefined(value);
      if (text !== undefined) overrides[field] = text;
    }

    // 2. No campaign yet: create it for the target month, pending approval (never approved here)
    if (!currentCamp) {
      const targetKey = requestedKey || defaultKey;
      const [tYear, tMonthNum] = targetKey.split('-');
      const targetMonthName = monthNames[parseInt(tMonthNum, 10) - 1];
      const isDecember = targetKey === '2026-12';
      const defaultTitle = isDecember
        ? 'Your Business Has a Growth Plan. Do You?'
        : `The Founder Performance Newsletter — ${targetMonthName} ${tYear}`;

      currentCamp = await db.newsletterCampaign.create({
        data: {
          campaignKey: targetKey,
          campaignMonth: targetKey,
          title: overrides.title || defaultTitle,
          subject: overrides.subject || defaultTitle,
          // The month key resolves to that month's PDF at send time (a bare folder path can't be signed)
          pdfPath: overrides.pdfPath || (isDecember ? '2026/12/NEWSLETTER DECEMBER.pdf' : targetKey),
          previewText: overrides.previewText || (isDecember ? DECEMBER_2026_PREVIEW_TEXT : null),
          bodyText: overrides.bodyText || null,
          subjectVariant: overrides.subjectVariant || (isDecember ? DECEMBER_2026_SUBJECT_VARIANT : null),
          status: 'draft',
          approvalStatus: 'pending',
        },
      });
      console.log(`[NewsletterSend] Created campaign ${targetKey} (${currentCamp.title}); it must be approved before sending.`);
    } else if (currentCamp.status !== 'sent' && currentCamp.status !== 'sending') {
      // Changed copy needs a new approval: the approver approves what is sent
      const changes: Record<string, string> = {};
      for (const [field, value] of Object.entries(overrides)) {
        if (currentCamp[field] !== value) changes[field] = value;
      }
      if (Object.keys(changes).length > 0) {
        currentCamp = await db.newsletterCampaign.update({
          where: { id: currentCamp.id },
          data: { ...changes, approvalStatus: 'pending', approvedAt: null },
        });
        console.log(
          `[NewsletterSend] Campaign ${currentCamp.campaignKey} changed (${Object.keys(changes).join(', ')}); it must be approved again.`
        );
      }
    }

    // 3. Send only a campaign approved separately (POST /newsletter/campaigns/:id/approve)
    if (currentCamp.approvalStatus !== 'approved') {
      return res.status(409).json({
        error: `Campaign ${currentCamp.campaignKey} is not approved (approvalStatus: ${currentCamp.approvalStatus}). Approve it with POST /newsletter/campaigns/${currentCamp.id}/approve, then send again.`,
        campaign: {
          id: currentCamp.id,
          campaignKey: currentCamp.campaignKey,
          approvalStatus: currentCamp.approvalStatus,
        },
      });
    }

    const result = await processNewsletterCampaignSend(currentCamp.id, {
      enableAbTest: Boolean(enableAbTest),
    });
    return res.status(200).json({
      success: true,
      message: 'Monthly newsletter campaign processed successfully',
      data: result,
    });
  } catch (error: any) {
    console.error('[Newsletter] Campaign send execution error:', error?.message || error);
    return res.status(400).json({
      error: error?.message || 'Failed to execute campaign send',
    });
  }
});

/**
 * @openapi
 * /newsletter/campaigns:
 *   post:
 *     summary: Create or update monthly newsletter campaign
 *     tags:
 *       - Newsletter
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: x-api-key
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - campaignKey
 *               - campaignMonth
 *               - title
 *               - subject
 *             properties:
 *               campaignKey:
 *                 type: string
 *                 example: 2026-10
 *               campaignMonth:
 *                 type: string
 *                 example: 2026-10
 *               title:
 *                 type: string
 *                 example: Executive Focus Under Commercial Pressure
 *               subject:
 *                 type: string
 *                 example: The Founder Performance Newsletter — Issue #2
 *               pdfPath:
 *                 type: string
 *                 example: 2026/10/NEWSLETTER_DESKTOP_FINAL_REVISED.pdf
 *               previewText:
 *                 type: string
 *               bodyText:
 *                 type: string
 *                 description: Email body; only <strong>, <em>, <b>, <i>, <p> and <br> are kept as HTML.
 *               subjectVariant:
 *                 type: string
 *                 description: Second subject for an A/B test (POST /send with enableAbTest).
 *               scheduledAt:
 *                 type: string
 *                 format: date-time
 *     responses:
 *       200:
 *         description: Campaign created or updated successfully
 *       400:
 *         description: Missing required fields
 *       401:
 *         description: Unauthorized
 */
newsletterRouter.post('/campaigns', authenticateInternalApiKey, async (req: Request, res: Response) => {
  try {
    const { campaignKey, campaignMonth, title, subject, pdfPath, scheduledAt, previewText, bodyText, subjectVariant } = req.body || {};

    if (!campaignKey || !campaignMonth || !title || !subject) {
      return res.status(400).json({
        error: 'Missing required fields: campaignKey, campaignMonth, title, subject',
      });
    }

    // The copy sent with the campaign (left out: unchanged)
    const copy: Record<string, string | null> = {};
    if (previewText !== undefined) copy.previewText = previewText || null;
    if (bodyText !== undefined) copy.bodyText = bodyText || null;
    if (subjectVariant !== undefined) copy.subjectVariant = subjectVariant || null;

    // An approved campaign whose content changes must be approved again before it is sent
    const existing = await db.newsletterCampaign.findUnique({ where: { campaignKey } });
    const content: Record<string, any> = { campaignMonth, title, subject, pdfPath: pdfPath || null, ...copy };
    const edited = Boolean(existing) && Object.entries(content).some(([field, value]) => (existing[field] ?? null) !== (value ?? null));
    const reapproval =
      edited && existing.approvalStatus === 'approved' && existing.status !== 'sent'
        ? { approvalStatus: 'pending', approvedAt: null }
        : {};

    const campaign = await db.newsletterCampaign.upsert({
      where: { campaignKey },
      create: {
        campaignKey,
        campaignMonth,
        title,
        subject,
        pdfPath: pdfPath || null,
        ...copy,
        scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
        status: 'draft',
        approvalStatus: 'pending',
      },
      update: {
        campaignMonth,
        title,
        subject,
        pdfPath: pdfPath || null,
        ...copy,
        scheduledAt: scheduledAt ? new Date(scheduledAt) : undefined,
        ...reapproval,
      },
    });

    return res.status(200).json({ success: true, campaign });
  } catch (error: any) {
    console.error('[Newsletter] Create campaign error:', error);
    return res.status(500).json({ error: error?.message || 'Failed to create/update campaign' });
  }
});

/**
 * @openapi
 * /newsletter/campaigns/{id}/approve:
 *   post:
 *     summary: Human approval gate for monthly campaign
 *     tags:
 *       - Newsletter
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: x-api-key
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Campaign approved
 *       400:
 *         description: Failed to approve campaign
 *       401:
 *         description: Unauthorized
 */
newsletterRouter.post('/campaigns/:id/approve', authenticateInternalApiKey, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const cleanId = (typeof id === 'string' ? id : Array.isArray(id) ? id[0] : '').trim();
    let target = null;
    if (isValidUuid(cleanId)) {
      target = await db.newsletterCampaign.findUnique({ where: { id: cleanId } }).catch(() => null);
    }
    if (!target) {
      target = await db.newsletterCampaign.findUnique({ where: { campaignKey: cleanId } }).catch(() => null);
    }

    if (!target) {
      return res.status(404).json({ error: `Campaign with id or key "${cleanId}" not found` });
    }

    const campaign = await db.newsletterCampaign.update({
      where: { id: target.id },
      data: {
        approvalStatus: 'approved',
        approvedAt: new Date(),
      },
    });

    return res.status(200).json({
      success: true,
      message: `Campaign ${campaign.campaignKey} has been approved`,
      campaign,
    });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || 'Failed to approve campaign' });
  }
});

/**
 * @openapi
 * /newsletter/campaigns/{id}:
 *   get:
 *     summary: Get newsletter campaign details and delivery statistics
 *     tags:
 *       - Newsletter
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: x-api-key
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Campaign details retrieved
 *       404:
 *         description: Campaign not found
 *       401:
 *         description: Unauthorized
 */
newsletterRouter.get('/campaigns/:id', authenticateInternalApiKey, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const cleanId = (typeof id === 'string' ? id : Array.isArray(id) ? id[0] : '').trim();
    let campaign = null;
    if (isValidUuid(cleanId)) {
      campaign = await db.newsletterCampaign.findUnique({
        where: { id: cleanId },
        include: {
          _count: {
            select: { recipients: true },
          },
        },
      }).catch(() => null);
    }
    if (!campaign) {
      campaign = await db.newsletterCampaign.findUnique({
        where: { campaignKey: cleanId },
        include: {
          _count: {
            select: { recipients: true },
          },
        },
      }).catch(() => null);
    }

    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found' });
    }

    return res.status(200).json({ success: true, campaign });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || 'Failed to fetch campaign' });
  }
});

/**
 * @openapi
 * /newsletter/eligible-subscribers:
 *   get:
 *     summary: Preview eligible subscriber count prior to send
 *     tags:
 *       - Newsletter
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: x-api-key
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: cutoff
 *         schema:
 *           type: string
 *           format: date-time
 *     responses:
 *       200:
 *         description: Count and sample of eligible subscribers
 *       401:
 *         description: Unauthorized
 */
newsletterRouter.get('/eligible-subscribers', authenticateInternalApiKey, async (req: Request, res: Response) => {
  try {
    const cutoff = req.query.cutoff ? new Date(String(req.query.cutoff)) : new Date();
    const eligible = await getEligibleSubscribersForSend(cutoff);

    return res.status(200).json({
      success: true,
      cutoff: cutoff.toISOString(),
      count: eligible.length,
      sample: eligible.slice(0, 5).map((s: any) => ({
        id: s.id,
        email: maskEmail(s.email),
        subscribedAt: s.subscribedAt,
        consentGiven: s.consentGiven,
      })),
    });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || 'Failed to query eligible subscribers' });
  }
});
