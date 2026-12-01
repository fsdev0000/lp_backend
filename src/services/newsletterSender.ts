import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { prisma } from '../utils/prisma';
import { upsertContact, sendEmail } from './ghl';

import {
  getNewsletterPdfAttachmentUrl,
  getNewsletterIssueLink,
  normalizeNewsletterPdfSource,
  NEWSLETTER_MONTH_PATTERN,
} from './newsletterStorage';

const db = prisma as any;

export interface NewsletterEmailPayload {
  toEmail: string;
  firstName?: string | null;
  subject: string;
  campaignTitle: string;
  previewText?: string;
  bodyText?: string;
  pdfUrl?: string | null;
  unsubscribeUrl: string;
  /** One-click (RFC 8058) unsubscribe endpoint on the API, for the List-Unsubscribe header. */
  oneClickUnsubscribeUrl?: string;
  subscriberId: string;
  campaignKey: string;
}

export interface NewsletterSendResult {
  success: boolean;
  providerMessageId?: string;
  errorMessage?: string;
}

/**
 * Clean provider interface for newsletter email delivery
 */
export interface INewsletterEmailProvider {
  sendCampaignEmail(payload: NewsletterEmailPayload): Promise<NewsletterSendResult>;
}

/**
 * GHL / Default LP Infrastructure Provider
 */
export class GhlNewsletterEmailProvider implements INewsletterEmailProvider {
  async sendCampaignEmail(payload: NewsletterEmailPayload): Promise<NewsletterSendResult> {
    try {
      const { toEmail, firstName, subject, campaignTitle, previewText, bodyText, pdfUrl, unsubscribeUrl, oneClickUnsubscribeUrl, campaignKey } = payload;

      // 1. Resolve dynamic signed PDF attachment URL from Supabase Storage (bucket: news-letter).
      // Only this campaign's own issue: without it nothing is sent.
      const pdfAttachmentUrl = await getNewsletterPdfAttachmentUrl(normalizeNewsletterPdfSource(pdfUrl, campaignKey), {
        exactMonth: true,
      });
      if (!pdfAttachmentUrl) {
        return { success: false, errorMessage: 'Newsletter PDF could not be resolved; not sent' };
      }
      // The button links to the permanent issue link (signed URLs expire after 30 days)
      const issueLink = NEWSLETTER_MONTH_PATTERN.test(campaignKey) ? getNewsletterIssueLink(campaignKey) : pdfAttachmentUrl;

      // 2. Ensure contact exists in GHL CRM (no contact: the email can't be sent, so this is a failure)
      let contactId: string | undefined;
      try {
        contactId = await upsertContact({
          email: toEmail,
          firstName: firstName || undefined,
          source: 'The Founder Performance Newsletter Campaign',
          tags: ['The Founder Performance Newsletter', `Campaign ${campaignKey}`],
        });
      } catch (err: any) {
        console.warn(`[NewsletterSender] GHL contact upsert failed for ${maskEmail(toEmail)}:`, err?.message || err);
        return { success: false, errorMessage: `GHL contact upsert failed: ${err?.message || err}` };
      }
      if (!contactId) {
        return { success: false, errorMessage: 'GHL returned no contact ID; not sent' };
      }

      // 3. Prepare HTML content from template. Every value is escaped; the body keeps only simple formatting tags.
      const templatePath = path.join(__dirname, '../../templates/monthly-newsletter.html');
      let html = '';

      if (fs.existsSync(templatePath)) {
        const rawTemplate = fs.readFileSync(templatePath, 'utf8');
        const defaultBody = 'The latest executive edition of <strong>The Founder Performance Newsletter</strong> is now available for your review. This briefing examines high-stakes decision architecture, founder bandwidth under intense commercial pressure, and operational clarity.';
        html = fillTemplate(rawTemplate, {
          email: escapeHtml(toEmail),
          first_name: escapeHtml(firstName || 'Leader'),
          campaign_title: escapeHtml(campaignTitle),
          subject: escapeHtml(subject),
          preview_text: escapeHtml(previewText || ''),
          body_text: vetBodyHtml(bodyText || defaultBody),
          pdf_url: escapeHtml(issueLink),
          unsubscribe_url: escapeHtml(unsubscribeUrl),
        });
      } else {
        // Fallback robust executive layout if template not found
        html = `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background:#051225;font-family:system-ui,sans-serif;color:#ffffff;">
  <div style="max-width:600px;margin:0 auto;background:#081a35;padding:32px;border:1px solid rgba(215,185,120,0.3);border-radius:8px;">
    <p style="color:#D7B978;text-transform:uppercase;font-size:12px;letter-spacing:2px;font-weight:600;">The Founder Performance Newsletter</p>
    <h1 style="color:#ffffff;font-size:24px;">${escapeHtml(campaignTitle)}</h1>
    <p style="color:#CECFD2;font-size:15px;line-height:1.6;">Dear ${escapeHtml(firstName || 'Subscriber')},</p>
    <p style="color:#CECFD2;font-size:15px;line-height:1.6;">Your latest executive edition is now ready.</p>
    <p style="margin:24px 0;"><a href="${escapeHtml(issueLink)}" style="background:#D7B978;color:#051225;padding:12px 24px;text-decoration:none;font-weight:600;border-radius:4px;display:inline-block;">Access Monthly Issue</a></p>
    <hr style="border:none;border-top:1px solid rgba(215,185,120,0.2);margin:32px 0 16px 0;" />
    <p style="font-size:12px;color:#80848d;">
      You received this email because you subscribed to The Founder Performance Newsletter.<br />
      <a href="${escapeHtml(unsubscribeUrl)}" style="color:#D7B978;">Unsubscribe</a> from this list.
    </p>
  </div>
</body>
</html>
        `;
      }

      // 4. Email Headers including RFC 8058 One-Click List-Unsubscribe.
      // The header points at the API (the POST unsubscribes); the website page needs a click.
      const emailHeaders: Record<string, string> = {
        'List-Unsubscribe': `<${oneClickUnsubscribeUrl || unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      };

      // 5. Attach the Supabase Storage PDF directly to the email
      const attachments = [pdfAttachmentUrl];

      const delivery: any = await sendEmail(contactId, subject, html, emailHeaders, attachments);
      // Outside production sendEmail only logs (the DB is shared): that is not a send
      if (delivery?.mocked) {
        return { success: false, errorMessage: 'Not sent: outbound email is disabled on this backend' };
      }
      return {
        success: true,
        providerMessageId: `ghl_${contactId}_${Date.now()}`,
      };
    } catch (error: any) {
      return {
        success: false,
        errorMessage: error?.message || 'Email delivery failure',
      };
    }
  }
}

let activeProvider: INewsletterEmailProvider = new GhlNewsletterEmailProvider();

export function setNewsletterEmailProvider(provider: INewsletterEmailProvider) {
  activeProvider = provider;
}

export function getNewsletterEmailProvider(): INewsletterEmailProvider {
  return activeProvider;
}

/**
 * Mask email address for secure operational logging
 */
export function maskEmail(email: string): string {
  if (!email || !email.includes('@')) return '***';
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0]}***@${domain}`;
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Campaign body copy: everything escaped, then only attribute-free formatting tags allowed back. */
function vetBodyHtml(body: string): string {
  return escapeHtml(body).replace(/&lt;(\/?)(strong|em|b|i|p|br)\s*\/?&gt;/gi, (_m, close, tag) => `<${close}${tag.toLowerCase()}>`);
}

/** Fills {{name}} placeholders with already-escaped values (function replacement: "$&" stays literal). */
function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/{{(\w+)}}/g, (match, key) => (Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match));
}

/**
 * Server-side Query Helper: Select ONLY eligible subscribers for a campaign send
 * Rule: consent_given = true AND subscribed = true AND email IS NOT NULL AND subscribed_at <= cutoffDate
 */
export async function getEligibleSubscribersForSend(cutoffDate: Date) {
  return db.newsletterSubscriber.findMany({
    where: {
      consentGiven: true,
      subscribed: true,
      status: 'subscribed',
      unsubscribedAt: null,
      email: {
        not: '',
      },
      subscribedAt: {
        lte: cutoffDate,
      },
    },
    orderBy: {
      subscribedAt: 'asc',
    },
  });
}

/** Copy of the 2026-12 campaign, used when that campaign has none stored. */
export const DECEMBER_2026_PREVIEW_TEXT =
  'Before setting your ambitions for 2027, consider who you need to become to achieve them.';
export const DECEMBER_2026_SUBJECT_VARIANT = 'Before You Set New Goals for 2027, Reset Yourself.';
export const DEFAULT_NEWSLETTER_BODY_TEXT =
  'The latest executive edition of <strong>The Founder Performance Newsletter</strong> is now available for your review. This briefing examines high-stakes decision architecture, founder bandwidth under intense commercial pressure, and operational clarity.';

/** A send still marked 'sending' after this long (crash, restart) may be taken over by a new /send. */
const STALE_SEND_MS = 15 * 60 * 1000;

export interface CampaignSendOptions {
  /** Ignored: the copy is the campaign's own (previewText, bodyText, subjectVariant), approved with it. */
  previewText?: string;
  /** Ignored, see previewText. */
  bodyText?: string;
  /** Ignored, see previewText. */
  subjectVariant?: string;
  /** Splits recipients 50/50 between the campaign's subject and its subjectVariant. */
  enableAbTest?: boolean;
}

/**
 * Execute monthly newsletter campaign sending
 */
export async function processNewsletterCampaignSend(campaignId: string, options?: CampaignSendOptions) {
  // 1. Fetch Campaign
  const campaign = await db.newsletterCampaign.findUnique({
    where: { id: campaignId },
  });

  if (!campaign) {
    throw new Error(`Campaign ${campaignId} not found`);
  }

  if (campaign.approvalStatus !== 'approved') {
    throw new Error(`Campaign ${campaign.campaignKey} has not been approved for sending (approvalStatus: ${campaign.approvalStatus})`);
  }

  if (campaign.status === 'sent') {
    throw new Error(`Campaign ${campaign.campaignKey} has already been marked as sent`);
  }

  // The campaign's own PDF must resolve before anything is claimed or sent
  const pdfSource = normalizeNewsletterPdfSource(campaign.pdfPath, campaign.campaignKey);
  const pdfCheck = await getNewsletterPdfAttachmentUrl(pdfSource, { exactMonth: true });
  if (!pdfCheck) {
    throw new Error(`Newsletter PDF for campaign ${campaign.campaignKey} could not be resolved (${pdfSource}); nothing was sent`);
  }

  // 2. Claim the campaign atomically (status 'sending'): a second /send while one runs, such as an n8n
  // timeout retry, is refused. A run stuck in 'sending' longer than STALE_SEND_MS can be taken over.
  const sendStartedAt = campaign.sendStartedAt || new Date();

  const claim = await db.newsletterCampaign.updateMany({
    where: {
      id: campaignId,
      approvalStatus: 'approved',
      OR: [
        { status: { notIn: ['sending', 'sent'] } },
        { status: 'sending', updatedAt: { lt: new Date(Date.now() - STALE_SEND_MS) } },
      ],
    },
    data: {
      sendStartedAt,
      status: 'sending',
    },
  });
  if (claim.count === 0) {
    throw new Error(`Campaign ${campaign.campaignKey} is already being sent or was sent; not starting another run`);
  }

  console.log(`[NewsletterSend] send.started for campaign ${campaign.campaignKey} with cutoff ${sendStartedAt.toISOString()}`);

  // 3. Find eligible subscribers at or before the cutoff timestamp
  const eligibleSubscribers = await getEligibleSubscribersForSend(sendStartedAt);
  console.log(`[NewsletterSend] Identified ${eligibleSubscribers.length} eligible subscribers for campaign ${campaign.campaignKey}`);

  // 4. Create recipient snapshot in newsletter_campaign_recipients
  // Uses upsert / insert with unique constraint protection
  for (const sub of eligibleSubscribers) {
    try {
      await db.newsletterCampaignRecipient.upsert({
        where: {
          campaignId_subscriberId: {
            campaignId: campaign.id,
            subscriberId: sub.id,
          },
        },
        create: {
          campaignId: campaign.id,
          subscriberId: sub.id,
          email: sub.email,
          status: 'pending',
        },
        update: {}, // Don't alter existing status if already in snapshot
      });
    } catch (e: any) {
      console.warn(`[NewsletterSend] Recipient snapshot notice for ${maskEmail(sub.email)}:`, e?.message);
    }
  }

  // 5. Query all recipients for this campaign to process delivery
  const recipients = await db.newsletterCampaignRecipient.findMany({
    where: { campaignId: campaign.id },
    include: { subscriber: true },
  });

  const baseUrl = (process.env.FRONTEND_URL || process.env.API_URL || '').replace(/\/$/, '');
  const apiBase = (process.env.API_URL || process.env.FRONTEND_URL || '').replace(/\/$/, '');
  const provider = getNewsletterEmailProvider();

  // The copy approved with the campaign (the 2026-12 campaign falls back to its December copy)
  const isDecember2026 = campaign.campaignKey === '2026-12';
  const previewText: string | undefined = campaign.previewText || (isDecember2026 ? DECEMBER_2026_PREVIEW_TEXT : undefined);
  const bodyText: string = campaign.bodyText || DEFAULT_NEWSLETTER_BODY_TEXT;
  const subjectVariant: string | undefined =
    campaign.subjectVariant || (isDecember2026 ? DECEMBER_2026_SUBJECT_VARIANT : undefined);
  const abTest = Boolean(options?.enableAbTest && subjectVariant);

  let attempted = 0;

  for (const recipient of recipients) {
    // PREVENT DUPLICATE SENDING:
    // If status is already 'sent', NEVER send again!
    if (recipient.status === 'sent') {
      continue;
    }

    // Claim the recipient atomically: a recipient another run is sending ('sending') or has sent is skipped
    const recipientClaim = await db.newsletterCampaignRecipient.updateMany({
      where: { id: recipient.id, status: { in: ['pending', 'failed', 'suppressed'] } },
      data: { status: 'sending' },
    });
    if (recipientClaim.count === 0) {
      continue;
    }

    // STRICT UNINTERRUPTED SUPPRESSION CHECK:
    // Once a user unsubscribes, they must NEVER receive any newsletter/marketing emails.
    const freshSubscriber = await db.newsletterSubscriber.findUnique({
      where: { id: recipient.subscriberId },
    });

    if (
      !freshSubscriber ||
      !freshSubscriber.subscribed ||
      freshSubscriber.status === 'unsubscribed' ||
      freshSubscriber.unsubscribedAt !== null
    ) {
      console.log(`[NewsletterSend] Subscriber ${maskEmail(recipient.email)} is unsubscribed. Suppressing email transmission.`);
      await db.newsletterCampaignRecipient.update({
        where: { id: recipient.id },
        data: {
          status: 'suppressed',
          errorMessage: 'Subscriber unsubscribed prior to transmission',
        },
      });
      continue;
    }

    // Build unique non-guessable unsubscribe link pointing to frontend unsubscribe route
    const token = recipient.subscriber?.unsubscribeToken || crypto.randomBytes(32).toString('hex');
    const unsubscribeUrl = `${baseUrl}/unsubscribe?token=${encodeURIComponent(token)}`;
    const oneClickUnsubscribeUrl = `${apiBase}/api/v1/newsletter/unsubscribe?token=${encodeURIComponent(token)}`;

    // A/B test subject split (50/50) if enabled; the variant is stored per recipient
    const useVariant = abTest && attempted % 2 === 1;
    const recipientSubject = useVariant ? subjectVariant : campaign.subject;
    attempted++;

    const sendResult = await provider.sendCampaignEmail({
      toEmail: recipient.email,
      firstName: recipient.subscriber?.firstName,
      subject: recipientSubject,
      campaignTitle: campaign.title,
      previewText,
      bodyText,
      pdfUrl: campaign.pdfPath,
      unsubscribeUrl,
      oneClickUnsubscribeUrl,
      subscriberId: recipient.subscriberId,
      campaignKey: campaign.campaignKey,
    });

    if (sendResult.success) {
      await db.newsletterCampaignRecipient.update({
        where: { id: recipient.id },
        data: {
          status: 'sent',
          sentAt: new Date(),
          providerMessageId: sendResult.providerMessageId || null,
          errorMessage: null,
          subjectVariant: abTest ? (useVariant ? 'B' : 'A') : null,
        },
      });
      console.log(`[NewsletterSend] Delivered to recipient ${maskEmail(recipient.email)} for ${campaign.campaignKey}`);
    } else {
      await db.newsletterCampaignRecipient.update({
        where: { id: recipient.id },
        data: {
          status: 'failed',
          failedAt: new Date(),
          errorMessage: sendResult.errorMessage || 'Send failure',
        },
      });
      console.error(`[NewsletterSend] Failed delivery to recipient ${maskEmail(recipient.email)}:`, sendResult.errorMessage);
    }
  }

  // 6. Update Campaign Statistics, counted in the DB (includes recipients handled by an earlier run)
  const completedAt = new Date();
  const [sentCount, failedCount, unfinishedCount] = await Promise.all([
    db.newsletterCampaignRecipient.count({ where: { campaignId: campaign.id, status: 'sent' } }),
    db.newsletterCampaignRecipient.count({ where: { campaignId: campaign.id, status: 'failed' } }),
    db.newsletterCampaignRecipient.count({ where: { campaignId: campaign.id, status: { in: ['pending', 'sending'] } } }),
  ]);
  // Failed or unfinished recipients leave the campaign 'partial', so a new /send retries them
  const finalStatus = failedCount === 0 && unfinishedCount === 0 ? 'sent' : 'partial';

  const updatedCampaign = await db.newsletterCampaign.update({
    where: { id: campaign.id },
    data: {
      status: finalStatus,
      sendCompletedAt: completedAt,
      totalRecipients: recipients.length,
      totalSent: sentCount,
      totalFailed: failedCount,
    },
  });

  console.log(`[NewsletterSend] send.completed for ${campaign.campaignKey} (${finalStatus}): Total=${recipients.length}, Sent=${sentCount}, Failed=${failedCount}`);

  return {
    campaign: updatedCampaign,
    summary: {
      totalRecipients: recipients.length,
      sentCount,
      failedCount,
    },
  };
}
