import { Router, Request, Response } from 'express';
import { z } from 'zod';
import {
  HOW_DID_YOU_HEAR_OPTIONS,
  recordVisitorAttribution,
  VisitorAttributionPayload,
  extractClientLocation,
  hasAnalyticsConsent,
} from '../../services/attributionService';
import { createRateLimiter } from '../../middleware/rateLimiter';

export const attributionRouter = Router();

// The website reports an external arrival once per arrival: 60 per IP per hour is plenty.
const visitRateLimiter = createRateLimiter({ limit: 60 });

const VisitSchema = z.object({
  anonymousId: z.string().trim().max(100).optional(),
  module: z.string().trim().max(100).optional(),
  landingPage: z.string().trim().min(1, 'landingPage is required').max(2000),
  referrer: z.string().trim().max(2000).optional(),
  utm_source: z.string().trim().max(300).optional(),
  utm_medium: z.string().trim().max(300).optional(),
  utm_campaign: z.string().trim().max(300).optional(),
  utm_term: z.string().trim().max(300).optional(),
  utm_content: z.string().trim().max(300).optional(),
  timezone: z.string().trim().max(100).optional(),
  device: z.string().trim().max(200).optional(),
  // The consent log's id for this visitor's consent: with it, the visit is stored only under analytics consent.
  consentId: z.string().trim().uuid().optional(),
  // Not stored.
  first_touch: z.unknown().optional(),
  latest_touch: z.unknown().optional(),
});

/**
 * @openapi
 * /attribution/visit:
 *   post:
 *     summary: Capture External Visitor Arrival Attribution
 *     description: Ingests technical attribution (UTMs, referrer, landing page, module) and automatically derives client IP and geographic location, saving the record directly into PostgreSQL.
 *     tags:
 *       - Attribution
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - landingPage
 *             properties:
 *               anonymousId:
 *                 type: string
 *               module:
 *                 type: string
 *                 example: masterclass
 *               landingPage:
 *                 type: string
 *                 example: /masterclass?utm_source=linkedin
 *               referrer:
 *                 type: string
 *                 example: https://www.linkedin.com/
 *               utm_source:
 *                 type: string
 *                 example: linkedin
 *               utm_medium:
 *                 type: string
 *                 example: social
 *               utm_campaign:
 *                 type: string
 *                 example: q4_founder
 *               utm_term:
 *                 type: string
 *               utm_content:
 *                 type: string
 *               timezone:
 *                 type: string
 *                 example: Asia/Dubai
 *               consentId:
 *                 type: string
 *                 description: Consent log id; the visit is stored only if that consent allows analytics.
 *     responses:
 *       200:
 *         description: External visit recorded successfully (stored false when the consent doesn't allow analytics)
 */
attributionRouter.post('/visit', visitRateLimiter, async (req: Request, res: Response) => {
  try {
    const parseResult = VisitSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: 'VALIDATION_ERROR',
        details: parseResult.error.format(),
      });
    }

    const payload: VisitorAttributionPayload = parseResult.data;
    if (payload.consentId && !(await hasAnalyticsConsent(payload.consentId))) {
      return res.status(200).json({ success: true, visitId: null, stored: false });
    }
    const visitId = await recordVisitorAttribution(req, payload);
    const loc = extractClientLocation(req);

    // The visitor's IP is not echoed back (it is stored only pseudonymised, if at all).
    return res.status(200).json({
      success: true,
      visitId,
      tracked: {
        module: payload.module || 'general',
        landingPage: payload.landingPage,
        country: loc.country || null,
        city: loc.city || null,
      },
    });
  } catch (err: any) {
    console.error('[Attribution Route] Error logging visitor arrival:', err);
    return res.status(500).json({
      success: false,
      error: 'INTERNAL_ERROR',
      message: 'Could not record visitor attribution',
    });
  }
});

/**
 * @openapi
 * /attribution/options:
 *   get:
 *     summary: Retrieve Lead Source Options
 *     description: Returns the standardized list of "How did you hear about us?" options for lead-generation forms.
 *     tags:
 *       - Attribution
 *     responses:
 *       200:
 *         description: List of source options
 */
attributionRouter.get('/options', (_req: Request, res: Response) => {
  return res.status(200).json({
    success: true,
    options: HOW_DID_YOU_HEAR_OPTIONS,
  });
});
