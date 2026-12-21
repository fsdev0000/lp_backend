import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { getSecret } from '../../services/secrets';
import { contactRateLimiter } from '../../middleware/rateLimiter';
import { requireCmsAdmin } from '../../middleware/cmsAuth';
import { syncLeadAttribution, TechnicalAttribution } from '../../services/attributionService';
import { inboxService } from '../../modules/automation/notifications/inbox.service';
import { createContactTask, sendEmail, upsertContact } from '../../services/ghl';
import { escapeHtml } from '../../services/email';
import { prisma } from '../../utils/prisma';
import {
  addBusinessDays,
  formatSlaDeadline,
  getGhlResponsibleUserId,
  getResponsibleOwnerEmail,
} from '../../utils/businessDays';
import { FPS_INTERNAL_REMINDER_TYPES, INTERNAL_REMINDER_STATUSES } from '../../services/fpsCommunicationService';

export const contactRouter = Router();

export interface ContactPayload {
  first_name: string;
  last_name: string;
  email: string;
  phone?: string;
  company?: string;
  role?: string;
  preferred_contact_method?: string;
  message?: string;
  locale?: 'en' | 'nl';
  howDidYouHear?: string;
  attribution?: TechnicalAttribution;
}

interface GHLConfig {
  ghlBase: string;
  ghlApiKey: string;
  ghlLocationId: string;
}

async function getGHLConfig(): Promise<GHLConfig> {
  const ghlBase =
    process.env.GHL_BASE ||
    (await getSecret('GHL_BASE')) ||
    'https://services.leadconnectorhq.com';
  const ghlApiKey =
    process.env.GHL_API_KEY ||
    (await getSecret('GHL_API_KEY'));
  const ghlLocationId =
    process.env.GHL_LOCATION_ID ||
    (await getSecret('GHL_LOCATION_ID'));

  if (!ghlApiKey) {
    throw new Error('GHL_API_KEY is not configured in .env or secrets');
  }
  if (!ghlLocationId) {
    throw new Error('GHL_LOCATION_ID is not configured in .env or secrets');
  }

  return {
    ghlBase: ghlBase.replace(/\/$/, ''),
    ghlApiKey,
    ghlLocationId,
  };
}

function getGHLHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Version: '2021-07-28',
  };
}

const NOTIFICATION_RECIPIENTS = [
  { email: 'lionel@leadersperformance.ae', firstName: 'Lionel', lastName: 'Eersteling' },
  { email: 'info@leadersperformance.ae', firstName: 'Leaders', lastName: 'Performance' },
];

function normalizePayload(body: any): ContactPayload {
  let preferredMethod = body.preferred_contact_method || body.preferredContact;
  if (preferredMethod) {
    const lower = String(preferredMethod).toLowerCase().trim();
    if (lower === 'email') preferredMethod = 'Email';
    else if (lower === 'phone') preferredMethod = 'Phone';
    else if (lower === 'whatsapp') preferredMethod = 'WhatsApp';
    else if (lower === 'phone or whatsapp' || lower === 'phone/whatsapp') preferredMethod = 'Phone or WhatsApp';
  }

  return {
    first_name: (body.first_name || body.firstName || '').trim(),
    last_name: (body.last_name || body.lastName || '').trim(),
    email: (body.email || '').trim(),
    phone: body.phone ? String(body.phone).trim() : undefined,
    company: (body.company || '').trim(),
    role: (body.role || '').trim(),
    preferred_contact_method: preferredMethod,
    message: (body.message || body.preparingFor || '').trim(),
    locale: body.locale === 'nl' ? 'nl' : body.locale === 'en' ? 'en' : undefined,
    howDidYouHear: (body.howDidYouHear || body.how_did_you_hear || '').trim() || undefined,
    attribution: body.attribution || undefined,
  };
}

function validatePayload(payload: ContactPayload): string | null {
  const nameCharRegex = /^[A-Za-zÀ-ÖØ-öø-ÿ' -]+$/;
  const companyCharRegex = /^[A-Za-z0-9À-ÖØ-öø-ÿ&.,'()\- ]+$/;
  const roleCharRegex = /^[A-Za-z0-9À-ÖØ-öø-ÿ&/.,'()\- ]+$/;
  const emailRegex = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
  const phoneCharRegex = /^\+?[0-9\s()\-]+$/;

  const firstName = payload.first_name || '';
  if (!firstName) return 'Please provide your first name.';
  if (firstName.length < 2) return 'First name must be at least 2 characters.';
  if (firstName.length > 50) return 'First name cannot exceed 50 characters.';
  if (!nameCharRegex.test(firstName)) return 'First name can only contain letters, spaces, hyphens, and apostrophes.';

  const lastName = payload.last_name || '';
  if (!lastName) return 'Please provide your last name.';
  if (lastName.length < 2) return 'Last name must be at least 2 characters.';
  if (lastName.length > 50) return 'Last name cannot exceed 50 characters.';
  if (!nameCharRegex.test(lastName)) return 'Last name can only contain letters, spaces, hyphens, and apostrophes.';

  const company = payload.company || '';
  if (!company) return 'Please provide your company or organisation.';
  if (company.length < 2) return 'Company name must be at least 2 characters.';
  if (company.length > 100) return 'Company name cannot exceed 100 characters.';
  if (!companyCharRegex.test(company)) return 'Company name contains invalid characters.';

  const role = payload.role || '';
  if (!role) return 'Please provide your role or title.';
  if (role.length < 2) return 'Role must be at least 2 characters.';
  if (role.length > 100) return 'Role cannot exceed 100 characters.';
  if (!roleCharRegex.test(role)) return 'Role contains invalid characters.';

  const email = payload.email || '';
  if (!email) return 'Please provide your email address.';
  if (email.length > 254 || !emailRegex.test(email)) return 'Please provide a valid email address (e.g. name@company.com).';

  const phone = payload.phone;
  if (phone) {
    if (phone.length < 7) return 'Phone number must be at least 7 digits.';
    if (phone.length > 20) return 'Phone number cannot exceed 20 characters.';
    if (!phoneCharRegex.test(phone)) return 'Please provide a valid phone number (e.g. +971 50 123 4567).';
  }

  const message = payload.message || '';
  if (!message) return 'Please describe what you are preparing for.';
  if (message.length < 10) return 'Description must be at least 10 characters.';
  if (message.length > 1000) return 'Description cannot exceed 1,000 characters.';

  if (payload.howDidYouHear && payload.howDidYouHear.length > 200) {
    return 'How you heard about us cannot exceed 200 characters.';
  }

  const validMethods = ['Email', 'Phone', 'WhatsApp', 'Phone or WhatsApp'];
  if (payload.preferred_contact_method && !validMethods.includes(payload.preferred_contact_method)) {
    return 'Please select a valid preferred contact method.';
  }

  return null;
}

async function upsertGHLContact(payload: ContactPayload): Promise<string | null> {
  const preferredMethod = payload.preferred_contact_method || 'email';
  const tags = [
    'Contact Us Form',
    'Website Lead',
    `Preferred: ${preferredMethod.toUpperCase()}`,
  ];

  const customFields: Array<{ key: string; field_value: string }> = [];
  if (payload.role) {
    customFields.push({ key: 'role', field_value: payload.role });
  }
  if (payload.preferred_contact_method) {
    customFields.push({ key: 'preferred_contact_method', field_value: payload.preferred_contact_method });
  }
  if (payload.message) {
    customFields.push({ key: 'message', field_value: payload.message });
  }
  if (payload.howDidYouHear) {
    customFields.push({ key: 'how_did_you_hear', field_value: payload.howDidYouHear });
    customFields.push({ name: 'Lead Source — User', value: payload.howDidYouHear } as any);
  }
  if (payload.attribution) {
    const attr = payload.attribution;
    const ft = attr.first_touch || {};
    const lt = attr.latest_touch || {};

    if (attr.utm_source) customFields.push({ name: 'UTM Source', value: attr.utm_source } as any);
    if (attr.utm_medium) customFields.push({ name: 'UTM Medium', value: attr.utm_medium } as any);
    if (attr.utm_campaign) customFields.push({ name: 'UTM Campaign', value: attr.utm_campaign } as any);
    if (attr.utm_content) customFields.push({ name: 'UTM Content', value: attr.utm_content } as any);
    if (attr.referrer) customFields.push({ name: 'Referrer', value: attr.referrer } as any);

    const ftSource = ft.utm_source || ft.referrer || attr.utm_source || '';
    const ltSource = lt.utm_source || lt.referrer || attr.utm_source || '';
    const ftLanding = ft.landing_page || attr.landing_page || '';
    const ltLanding = lt.landing_page || attr.landing_page || '';

    if (ftSource) customFields.push({ name: 'Lead Source — First Touch', value: ftSource } as any);
    if (ltSource) customFields.push({ name: 'Lead Source — Latest Touch', value: ltSource } as any);
    if (ftLanding) customFields.push({ name: 'First Landing Page', value: ftLanding } as any);
    if (ltLanding) customFields.push({ name: 'Latest Landing Page', value: ltLanding } as any);
  }

  console.log('[Contact Us] Upserting GHL Contact:', payload.email);

  // Through ghl.ts: an existing contact keeps its name, phone and company, and these tags are added to its own.
  const contactId =
    (await upsertContact({
      email: payload.email,
      firstName: payload.first_name,
      lastName: payload.last_name,
      phone: payload.phone || undefined,
      companyName: payload.company || undefined,
      source: 'Leaders Performance Website Contact Form',
      tags,
      customFields,
    })) || null;
  console.log('[Contact Us] GHL Contact upserted successfully. Contact ID:', contactId);
  return contactId;
}

async function sendInternalNotificationEmail(
  payload: ContactPayload,
  config: GHLConfig,
  sla?: { assignedTo: string; responseDueAt: Date }
): Promise<void> {
  const locationId = config.ghlLocationId;
  const headers = getGHLHeaders(config.ghlApiKey);
  const submittedAt = new Date().toUTCString();

  // Every visitor value is escaped before it goes into the staff email.
  const firstName = escapeHtml(payload.first_name);
  const lastName = escapeHtml(payload.last_name);
  const email = escapeHtml(payload.email);
  const emailHref = escapeHtml(payload.email);
  const phone = escapeHtml(payload.phone);
  const phoneHref = escapeHtml((payload.phone || '').replace(/[^0-9+]/g, ''));
  const company = escapeHtml(payload.company);
  const role = escapeHtml(payload.role);
  const preferred = escapeHtml(payload.preferred_contact_method);
  const howDidYouHear = escapeHtml(payload.howDidYouHear);
  const message = escapeHtml(payload.message);

  const html = `
    <div style="font-family: Georgia, serif, sans-serif; color: #1a1a1a; max-width: 620px; line-height: 1.6; padding: 20px;">
      <h2 style="color: #1a1a1a; border-bottom: 2px solid #C49A45; padding-bottom: 8px; margin-top: 0;">
        New Strategic Conversation Enquiry
      </h2>
      <p style="font-size: 14px; color: #666; margin-bottom: 20px;">
        Received from Leaders Performance website on <strong>${submittedAt}</strong>
      </p>

      <table cellpadding="8" cellspacing="0" style="width: 100%; border-collapse: collapse; font-size: 14px;">
        <tr style="background: #F9F7F2;">
          <td style="font-weight: bold; width: 170px; color: #8B7355; border-bottom: 1px solid #E8E2D5;">Name:</td>
          <td style="border-bottom: 1px solid #E8E2D5;"><strong>${firstName} ${lastName}</strong></td>
        </tr>
        <tr>
          <td style="font-weight: bold; color: #8B7355; border-bottom: 1px solid #E8E2D5;">Email:</td>
          <td style="border-bottom: 1px solid #E8E2D5;"><a href="mailto:${emailHref}" style="color: #2C4A7C; font-weight: bold;">${email}</a></td>
        </tr>
        <tr style="background: #F9F7F2;">
          <td style="font-weight: bold; color: #8B7355; border-bottom: 1px solid #E8E2D5;">Phone / WhatsApp:</td>
          <td style="border-bottom: 1px solid #E8E2D5;">${payload.phone ? `<a href="tel:${phoneHref}" style="color: #2C4A7C;">${phone}</a>` : 'Not provided'}</td>
        </tr>
        <tr>
          <td style="font-weight: bold; color: #8B7355; border-bottom: 1px solid #E8E2D5;">Company:</td>
          <td style="border-bottom: 1px solid #E8E2D5;">${company || 'Not provided'}</td>
        </tr>
        <tr style="background: #F9F7F2;">
          <td style="font-weight: bold; color: #8B7355; border-bottom: 1px solid #E8E2D5;">Role:</td>
          <td style="border-bottom: 1px solid #E8E2D5;">${role || 'Not provided'}</td>
        </tr>
        <tr>
          <td style="font-weight: bold; color: #8B7355; border-bottom: 1px solid #E8E2D5;">Preferred Contact:</td>
          <td style="border-bottom: 1px solid #E8E2D5; font-weight: bold; color: #C49A45; text-transform: uppercase;">
            ${preferred || 'Email'}
          </td>
        </tr>
        ${sla ? `
        <tr style="background: #F9F7F2;">
          <td style="font-weight: bold; color: #8B7355; border-bottom: 1px solid #E8E2D5;">Assigned To:</td>
          <td style="border-bottom: 1px solid #E8E2D5;">${escapeHtml(sla.assignedTo)}</td>
        </tr>
        <tr>
          <td style="font-weight: bold; color: #8B7355; border-bottom: 1px solid #E8E2D5;">Response Due (2 biz days):</td>
          <td style="border-bottom: 1px solid #E8E2D5; font-weight: bold; color: #9f6511;">${escapeHtml(formatSlaDeadline(sla.responseDueAt))}</td>
        </tr>
        ` : ''}
        ${payload.howDidYouHear ? `
        <tr style="background: #F9F7F2;">
          <td style="font-weight: bold; color: #8B7355; border-bottom: 1px solid #E8E2D5;">How Found Us:</td>
          <td style="border-bottom: 1px solid #E8E2D5; font-weight: bold; color: #1a1a1a;">
            ${howDidYouHear}
          </td>
        </tr>
        ` : ''}
      </table>

      <div style="margin-top: 24px; padding: 18px; background: #F9F7F2; border-left: 4px solid #C49A45; border-radius: 2px;">
        <h4 style="margin: 0 0 10px; color: #1a1a1a; font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em;">
          What are you preparing for?
        </h4>
        <p style="margin: 0; font-size: 14px; white-space: pre-wrap; color: #222;">${message || 'No description provided.'}</p>
      </div>

      <div style="margin-top: 24px; text-align: center;">
        <a href="mailto:${emailHref}?subject=Re:%20Strategic%20Conversation%20Enquiry" style="display: inline-block; background: #1a1a1a; color: #ffffff; padding: 12px 24px; text-decoration: none; font-weight: 600; font-size: 13px; letter-spacing: 0.05em; text-transform: uppercase;">
          Reply Directly to ${firstName} (${email})
        </a>
      </div>

      <p style="margin-top: 28px; font-size: 12px; color: #888; border-top: 1px solid #eee; padding-top: 12px;">
        Internal notification &mdash; Lionel Eersteling Strategic Consultation.
      </p>
    </div>
  `;

  const subject = `[New Consultation Enquiry] ${payload.first_name} ${payload.last_name} (${payload.company || 'Individual'})`;

  for (const recipient of NOTIFICATION_RECIPIENTS) {
    try {
      const adminUpsertRes = await fetch(`${config.ghlBase}/contacts/upsert`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          locationId,
          firstName: recipient.firstName,
          lastName: recipient.lastName,
          email: recipient.email,
          tags: ['internal-notification', 'lp-staff'],
        }),
      });

      const adminData: any = await adminUpsertRes.json();
      const adminContactId = adminData?.contact?.id;

      if (!adminContactId) {
        console.warn('[Contact Us] Could not retrieve admin contact id for', recipient.email, adminData);
        continue;
      }

      // Through ghl.ts sendEmail, so ENABLE_OUTBOUND_EMAILS keeps test and laptop backends from emailing staff.
      try {
        await sendEmail(adminContactId, subject, html, undefined, undefined, 'Lionel Eersteling <info@leadersperformance.ae>');
      } catch (emailErr: any) {
        console.warn('[Contact Us] Sending as info@leadersperformance.ae failed in GHL, retrying with the location default sender:', emailErr?.message || emailErr);
        // Fallback: GHL's default (verified) sender for the location
        await sendEmail(adminContactId, subject, html);
      }

      console.log('[Contact Us] Internal email notification sent successfully via GHL to:', recipient.email);
    } catch (err) {
      console.error('[Contact Us] Error dispatching notification to', recipient.email, err);
      throw err;
    }
  }
}

/**
 * @openapi
 * /contact:
 *   post:
 *     summary: Submit Contact Us Form
 *     description: Validates form input, creates/updates the contact in GoHighLevel, and dispatches internal email notifications.
 *     tags:
 *       - Contact
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - first_name
 *               - last_name
 *               - company
 *               - role
 *               - email
 *               - message
 *             properties:
 *               first_name:
 *                 type: string
 *                 example: John
 *               last_name:
 *                 type: string
 *                 example: Doe
 *               company:
 *                 type: string
 *                 example: Acme Corp
 *               role:
 *                 type: string
 *                 example: Chief Executive Officer
 *               email:
 *                 type: string
 *                 example: john.doe@acme.com
 *               phone:
 *                 type: string
 *                 example: "+971 50 123 4567"
 *               preferred_contact_method:
 *                 type: string
 *                 enum: [Email, Phone, WhatsApp, Phone or WhatsApp]
 *                 example: Email
 *               message:
 *                 type: string
 *                 example: Preparing for executive scale-up and strategic transitions.
 *     responses:
 *       200:
 *         description: Contact successfully submitted and processed
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 contactId:
 *                   type: string
 *       400:
 *         description: Validation error
 *       500:
 *         description: Processing error
 */
async function handleContact(req: Request, res: Response): Promise<void> {
  try {
    const payload = normalizePayload(req.body);

    // Server-side validation
    const validationError = validatePayload(payload);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }

    // Retrieve GoHighLevel credentials from environment / secrets
    const config = await getGHLConfig();

    // 1. Upsert contact in GoHighLevel
    const contactId = await upsertGHLContact(payload);

    // 1b. Compute owner assignment and 2-business-day SLA
    const now = new Date();
    const assignedTo = getResponsibleOwnerEmail();
    const responseDueAt = addBusinessDays(now, 2);
    const reminderAt = addBusinessDays(now, 1);
    const deadlineLabel = formatSlaDeadline(responseDueAt);

    // 2. Send internal email notification
    try {
      await sendInternalNotificationEmail(payload, config, { assignedTo, responseDueAt });
    } catch (notifErr) {
      console.warn('[Contact Us] Internal notification email error (contact was saved):', notifErr);
    }

    // 2b. Assign GHL follow-up task, persist DB follow-up record, and schedule 1-business-day reminder (non-fatal)
    (async () => {
      let ghlTaskId: string | null = null;
      if (contactId) {
        ghlTaskId = await createContactTask(contactId, {
          title: `Strategic Conversation Follow-Up: ${payload.first_name} ${payload.last_name}`,
          body: `Assigned to ${assignedTo}. Respond within 2 business days (due ${deadlineLabel}). Company: ${payload.company}. Preferred contact: ${payload.preferred_contact_method || 'Email'}.`,
          dueDate: responseDueAt,
          assignedToUserId: getGhlResponsibleUserId(),
        });
      }

      const requestRow = await prisma.strategicConversationRequest.create({
        data: {
          ghlContactId: contactId || null,
          ghlTaskId,
          firstName: payload.first_name,
          lastName: payload.last_name,
          email: payload.email.toLowerCase(),
          phone: payload.phone || null,
          company: payload.company || '',
          role: payload.role || '',
          preferredContactMethod: payload.preferred_contact_method || 'Email',
          message: payload.message || '',
          locale: payload.locale || null,
          assignedTo,
          responseDueAt,
          followUpStatus: 'PENDING',
        },
      });

      await prisma.scheduledEmail.upsert({
        where: { idempotencyKey: `${FPS_INTERNAL_REMINDER_TYPES.STRATEGIC_CONVERSATION_REMINDER}:${requestRow.id}` },
        create: {
          contactId: '',
          contactEmail: assignedTo,
          emailType: FPS_INTERNAL_REMINDER_TYPES.STRATEGIC_CONVERSATION_REMINDER,
          subject: `[Reminder] Strategic Conversation Follow-Up Due — ${payload.company || payload.email}`,
          htmlBody: '',
          referenceNumber: requestRow.id,
          sendAt: reminderAt,
          status: INTERNAL_REMINDER_STATUSES.PENDING,
          requiresApproval: false,
          idempotencyKey: `${FPS_INTERNAL_REMINDER_TYPES.STRATEGIC_CONVERSATION_REMINDER}:${requestRow.id}`,
        },
        update: {},
      });
    })().catch((followUpErr) =>
      console.warn('[Contact Us] Follow-up / reminder tracking warning:', followUpErr?.message || followUpErr)
    );

    // 3. Persist and link attribution record in PostgreSQL
    syncLeadAttribution(
      {
        email: payload.email,
        leadName: `${payload.first_name} ${payload.last_name}`,
        leadForm: 'contact',
        howDidYouHear: payload.howDidYouHear,
        attribution: payload.attribution,
        phone: payload.phone,
        ghlContactId: contactId || undefined,
        tags: [
          'Contact Us Form',
          'Website Lead',
          `Preferred: ${(payload.preferred_contact_method || 'email').toUpperCase()}`,
        ],
      },
      req
    ).catch((attrErr) => console.warn('[Contact Us] Attribution tracking warning:', attrErr));

    // CRM in-app notification feed
    inboxService.notify({
      category: 'LEAD',
      type: 'CONTACT_FORM_SUBMITTED',
      title: 'New Strategic Conversation Inquiry',
      message: `${payload.first_name} ${payload.last_name} (${payload.company || payload.email}) sent a message · Assigned to: ${assignedTo} · Response due: ${deadlineLabel}`,
      link: '/analytics',
      workspace: 'leaders_performance',
      entityId: contactId || payload.email,
      dedupeKey: `CONTACT_FORM_SUBMITTED:${payload.email}:${Date.now()}`,
      recipients: [assignedTo],
      roles: ['Approver', 'Advisor'],
    }).catch((err) => console.warn('[Contact Us] Inbox notify warning:', err?.message));

    // Return success response
    res.status(200).json({ success: true, contactId });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[Contact Us] Submission error:', message);
    // GHL and configuration details stay in the log.
    res.status(500).json({ error: 'Failed to process contact submission' });
  }
}

// Support both /contact and /contact-us
contactRouter.post('/contact', contactRateLimiter, handleContact);
contactRouter.post('/contact-us', contactRateLimiter, handleContact);

// CRM endpoints for Strategic Conversation follow-up tracking (Point 4)
contactRouter.get('/crm/strategic-conversations', requireCmsAdmin, async (req: Request, res: Response) => {
  try {
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : undefined;
    const assignedToFilter = typeof req.query.assignedTo === 'string' ? req.query.assignedTo.trim().toLowerCase() : undefined;
    const where: Record<string, any> = {};
    if (statusFilter) where.followUpStatus = statusFilter;
    if (assignedToFilter) where.assignedTo = assignedToFilter;

    const rows = await prisma.strategicConversationRequest.findMany({
      where: Object.keys(where).length > 0 ? where : undefined,
      orderBy: [{ responseDueAt: 'asc' }, { createdAt: 'desc' }],
      take: 100,
    });
    return res.status(200).json({ success: true, data: rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load strategic conversations.' });
  }
});

const UpdateStrategicConversationSchema = z.object({
  followUpStatus: z.enum(['PENDING', 'IN_PROGRESS', 'RESPONDED', 'CLOSED']).optional(),
  assignedTo: z.string().trim().email().max(254).optional(),
  followUpNotes: z.string().trim().max(2000).optional(),
});

contactRouter.patch('/crm/strategic-conversations/:id', requireCmsAdmin, async (req: Request, res: Response) => {
  try {
    const parsed = UpdateStrategicConversationSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: 'Invalid follow-up update.', details: parsed.error.flatten() });
    }

    const existing = await prisma.strategicConversationRequest.findUnique({
      where: { id: String(req.params.id) },
    });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Strategic conversation request not found.' });
    }

    const updateData: Record<string, any> = {};
    if (parsed.data.followUpStatus !== undefined) updateData.followUpStatus = parsed.data.followUpStatus;
    if (parsed.data.assignedTo !== undefined) updateData.assignedTo = parsed.data.assignedTo.toLowerCase();
    if (parsed.data.followUpNotes !== undefined) updateData.followUpNotes = parsed.data.followUpNotes;

    const isCompleting =
      parsed.data.followUpStatus === 'RESPONDED' || parsed.data.followUpStatus === 'CLOSED';
    if (isCompleting && !existing.respondedAt) {
      updateData.respondedAt = new Date();
    }

    const updated = await prisma.strategicConversationRequest.update({
      where: { id: existing.id },
      data: updateData,
    });

    if (isCompleting) {
      await prisma.scheduledEmail
        .updateMany({
          where: {
            emailType: FPS_INTERNAL_REMINDER_TYPES.STRATEGIC_CONVERSATION_REMINDER,
            referenceNumber: existing.id,
            status: { in: [INTERNAL_REMINDER_STATUSES.PENDING, 'pending', 'scheduled'] },
          },
          data: {
            status: 'cancelled',
            errorMessage: `Cancelled: Strategic conversation marked ${parsed.data.followUpStatus}.`,
          },
        })
        .catch(() => {});
    }

    return res.status(200).json({ success: true, data: updated });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to update strategic conversation.' });
  }
});
