import { Request } from 'express';
import { prisma } from '../utils/prisma';
import { randomUUID, createHmac } from 'crypto';
import { upsertContact } from './ghl';

export const HOW_DID_YOU_HEAR_OPTIONS = [
  'Google / Search',
  'LinkedIn',
  'YouTube',
  'Instagram',
  'Referral / Someone recommended me',
  'Event / Conference',
  'Other',
] as const;

export type HowDidYouHearOption = typeof HOW_DID_YOU_HEAR_OPTIONS[number];

export interface TechnicalAttribution {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  referrer?: string;
  landing_page?: string;
  anonymous_id?: string;
  first_touch?: {
    utm_source?: string;
    utm_medium?: string;
    utm_campaign?: string;
    utm_content?: string;
    referrer?: string;
    landing_page?: string;
    timestamp?: string;
  };
  latest_touch?: {
    utm_source?: string;
    utm_medium?: string;
    utm_campaign?: string;
    utm_content?: string;
    referrer?: string;
    landing_page?: string;
    timestamp?: string;
  };
}

export interface VisitorAttributionPayload {
  anonymousId?: string;
  module?: string;
  landingPage: string;
  referrer?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  timezone?: string;
  device?: string;
  first_touch?: any;
  latest_touch?: any;
  // The website's consent record (consent log); when given, the visit is stored only with analytics consent.
  consentId?: string;
}

export interface LeadConversionAttributionPayload {
  email: string;
  leadName?: string;
  leadForm: string; // 'contact' | 'unmasked_private' | 'founder_pressure_scan' | 'masterclass' | 'newsletter'
  howDidYouHear?: string;
  attribution?: TechnicalAttribution;
  anonymousId?: string;
  ghlContactId?: string;
  phone?: string;
  tags?: string[];
  customFields?: { id?: string; key?: string; name?: string; value: any }[];
}

let tableInitPromise: Promise<void> | null = null;

export async function ensureAttributionTable(): Promise<void> {
  if (tableInitPromise) return tableInitPromise;

  tableInitPromise = (async () => {
    try {
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS attribution_visits (
          id TEXT PRIMARY KEY,
          anonymous_id TEXT,
          module TEXT,
          landing_page TEXT NOT NULL,
          referrer TEXT,
          utm_source TEXT,
          utm_medium TEXT,
          utm_campaign TEXT,
          utm_term TEXT,
          utm_content TEXT,
          ip_address TEXT,
          country TEXT,
          city TEXT,
          region TEXT,
          timezone TEXT,
          user_agent TEXT,
          device TEXT,
          email TEXT,
          lead_name TEXT,
          lead_form TEXT,
          how_did_you_hear TEXT,
          ghl_contact_id TEXT,
          host TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        )
      `);

      await prisma.$executeRawUnsafe(
        `CREATE INDEX IF NOT EXISTS idx_attribution_visits_anon ON attribution_visits(anonymous_id)`
      ).catch(() => {});
      await prisma.$executeRawUnsafe(
        `CREATE INDEX IF NOT EXISTS idx_attribution_visits_email ON attribution_visits(email)`
      ).catch(() => {});
      await prisma.$executeRawUnsafe(
        `CREATE INDEX IF NOT EXISTS idx_attribution_visits_utm ON attribution_visits(utm_source)`
      ).catch(() => {});
      await prisma.$executeRawUnsafe(
        `CREATE INDEX IF NOT EXISTS idx_attribution_visits_created ON attribution_visits(created_at)`
      ).catch(() => {});
    } catch (err: any) {
      console.warn('[Attribution] Notice initializing attribution_visits table:', err?.message || err);
    }
  })();

  return tableInitPromise;
}

export function extractClientIp(req: Request): string {
  const cfIp = req.headers['cf-connecting-ip'] as string;
  const forwarded = req.headers['x-forwarded-for'] as string;
  const realIp = req.headers['x-real-ip'] as string;

  if (cfIp) return cfIp.trim();
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  if (realIp) return realIp.trim();
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

/**
 * Pseudonymous IP for storage: HMAC-SHA256 with IP_HASH_SECRET, first 16 hex characters. Without the secret no
 * IP is stored at all (an unsalted hash of an IPv4 address can be reversed by trying them all).
 */
export function pseudonymizeIp(ip?: string | null): string | null {
  const secret = (process.env.IP_HASH_SECRET || '').trim();
  const clean = (ip || '').trim();
  if (!secret || !clean || clean === 'unknown') return null;
  return createHmac('sha256', secret).update(clean).digest('hex').substring(0, 16);
}

/**
 * The website host a request came from (Origin, else Referer), for example 'leadersperformance.ae' or
 * 'staging.leadersperformance.ae'. Null without either header (server-side posts and syncs).
 */
export function siteHostFromRequest(req?: Request): string | null {
  if (!req) return null;
  for (const name of ['origin', 'referer']) {
    const raw = req.headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value || value === 'null') continue;
    try {
      const host = new URL(value).host.toLowerCase();
      if (host && host.length <= 255) return host;
    } catch {
      // not a URL: try the next header
    }
  }
  return null;
}

/**
 * Whether a consent record allows analytics now. `consentRef` is the website's consent id, or the id the consent
 * log returned for one of its entries; the latest logged choice decides, so a later withdrawal wins.
 */
export async function hasAnalyticsConsent(consentRef: string): Promise<boolean> {
  try {
    const entry = await prisma.consentAuditLog.findUnique({ where: { id: consentRef }, select: { consentId: true } });
    const latest = await prisma.consentAuditLog.findFirst({
      where: { consentId: entry?.consentId || consentRef },
      orderBy: { createdAt: 'desc' },
      select: { analytics: true, eventType: true },
    });
    return Boolean(latest?.analytics) && latest?.eventType !== 'WITHDRAW';
  } catch (err: any) {
    console.warn('[Attribution] Consent lookup notice:', err?.message || err);
    return false;
  }
}

export function extractClientLocation(req: Request): {
  country?: string;
  city?: string;
  region?: string;
} {
  const country =
    (req.headers['cf-ipcountry'] as string) ||
    (req.headers['x-country'] as string) ||
    (req.headers['geoip-country-code'] as string) ||
    undefined;

  const city =
    (req.headers['cf-ipcity'] as string) ||
    (req.headers['x-city'] as string) ||
    undefined;

  const region =
    (req.headers['cf-region'] as string) ||
    (req.headers['x-region'] as string) ||
    undefined;

  return { country, city, region };
}

export function isBotUserAgent(ua?: string): boolean {
  if (!ua) return false;
  const lower = ua.toLowerCase();
  const botSignatures = [
    'bot',
    'crawl',
    'spider',
    'slurp',
    'facebookexternalhit',
    'google-safety',
    'google-read-aloud',
    'mediapartners-google',
    'adsbot-google',
    'appengine-google',
    'feedfetcher',
    'curl',
    'wget',
    'python-requests',
    'go-http-client',
    'postmanruntime',
    'headlesschrome',
    'preview',
    'link-checker',
    'linkcheck',
    'bytespider',
    'yandex',
    'bingbot',
    'twitterbot',
    'linkedinbot',
    'whatsapp',
    'telegrambot',
    'discordbot',
    'slackbot',
  ];
  return botSignatures.some((sig) => lower.includes(sig));
}

/**
 * Capture an incoming visit from external sources (UTMs, Referrer, Landing Page, IP, Geo).
 */
export async function recordVisitorAttribution(
  req: Request,
  payload: VisitorAttributionPayload
): Promise<string> {
  await ensureAttributionTable();

  const id = randomUUID();
  // Only a visit with a consent record (checked by the route) keeps a pseudonymised IP; others are stored without one.
  const ipAddress = payload.consentId ? pseudonymizeIp(extractClientIp(req)) || undefined : undefined;
  const location = extractClientLocation(req);
  const userAgent = (req.headers['user-agent'] as string) || undefined;
  const host = siteHostFromRequest(req) || undefined;

  // Item 2.1: Skip recording visits from automated link-checker bots, scanners, and crawlers
  if (isBotUserAgent(userAgent)) {
    return id;
  }

  const anonymousId = payload.anonymousId || undefined;
  const landingPage = payload.landingPage || req.originalUrl || '/';
  const referrer = payload.referrer || (req.headers['referer'] as string) || undefined;
  const utmSource = payload.utm_source || undefined;
  const utmMedium = payload.utm_medium || undefined;
  const utmCampaign = payload.utm_campaign || undefined;
  const utmTerm = payload.utm_term || undefined;
  const utmContent = payload.utm_content || undefined;
  const timezone = payload.timezone || undefined;
  const device = payload.device || undefined;
  const mod = payload.module || undefined;

  try {
    if ((prisma as any).attributionVisit) {
      await (prisma as any).attributionVisit.create({
        data: {
          id,
          anonymousId,
          module: mod,
          landingPage,
          referrer,
          utmSource,
          utmMedium,
          utmCampaign,
          utmTerm,
          utmContent,
          ipAddress,
          country: location.country,
          city: location.city,
          region: location.region,
          timezone,
          userAgent,
          device,
          host,
        },
      });
    } else {
      await prisma.$executeRawUnsafe(
        `
        INSERT INTO attribution_visits (
          id, anonymous_id, module, landing_page, referrer,
          utm_source, utm_medium, utm_campaign, utm_term, utm_content,
          ip_address, country, city, region, timezone, user_agent, device, host,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16, $17, $18,
          NOW(), NOW()
        )
      `,
        id,
        anonymousId || null,
        mod || null,
        landingPage,
        referrer || null,
        utmSource || null,
        utmMedium || null,
        utmCampaign || null,
        utmTerm || null,
        utmContent || null,
        ipAddress || null,
        location.country || null,
        location.city || null,
        location.region || null,
        timezone || null,
        userAgent || null,
        device || null,
        host || null
      );
    }
  } catch (err: any) {
    console.error('[Attribution] Failed to insert visitor attribution row:', err?.message || err);
  }

  return id;
}

/**
 * Links a converted lead with the existing attribution record in PostgreSQL,
 * and pushes the full attribution & "How did you hear about us?" payload to GoHighLevel.
 */
export async function syncLeadAttribution(
  payload: LeadConversionAttributionPayload,
  req?: Request
): Promise<string | null> {
  await ensureAttributionTable();

  const normalizedEmail = payload.email.trim().toLowerCase();
  const attr = payload.attribution || {};
  const anonymousId = payload.anonymousId || attr.anonymous_id;
  const howDidYouHear = payload.howDidYouHear;

  let ghlContactId = payload.ghlContactId;

  // 1. Forward to GoHighLevel with Lead Source - User and UTM Custom Fields
  try {
    const ghlPayload = {
      email: normalizedEmail,
      firstName: payload.leadName?.split(/\s+/)[0],
      lastName: payload.leadName?.split(/\s+/).slice(1).join(' ') || undefined,
      phone: payload.phone,
      source: `Leaders Performance - ${payload.leadForm}`,
      tags: payload.tags || [`Lead: ${payload.leadForm}`],
      howDidYouHear: howDidYouHear || undefined,
      attribution: attr,
      customFields: payload.customFields,
    };

    const syncedId = await upsertContact(ghlPayload);
    if (syncedId) {
      ghlContactId = syncedId;
    }
  } catch (ghlErr: any) {
    console.warn('[Attribution] Warning syncing to GoHighLevel CRM:', ghlErr?.message || ghlErr);
  }

  // 2. Store the inquiry as its own row, dated when it was sent. The visitor's earlier arrival row keeps its own
  //    date and is never overwritten; attribution the payload lacks is taken from that latest arrival.
  try {
    const ipAddress = req ? pseudonymizeIp(extractClientIp(req)) : null;
    const location = req ? extractClientLocation(req) : {};
    const userAgent = req ? (req.headers['user-agent'] as string) : null;

    let arrival: Record<string, string | null> = {};
    if (anonymousId) {
      const rows = await prisma.$queryRawUnsafe<any[]>(
        `
        SELECT landing_page, referrer, utm_source, utm_medium, utm_campaign, utm_term, utm_content
        FROM attribution_visits
        WHERE anonymous_id = $1
        ORDER BY created_at DESC
        LIMIT 1
      `,
        anonymousId
      );
      arrival = rows?.[0] || {};
    }

    const id = randomUUID();
    await prisma.$executeRawUnsafe(
      `
      INSERT INTO attribution_visits (
        id, anonymous_id, module, landing_page, referrer,
        utm_source, utm_medium, utm_campaign, utm_term, utm_content,
        ip_address, country, city, region, user_agent,
        email, lead_name, lead_form, how_did_you_hear, ghl_contact_id, host,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10,
        $11, $12, $13, $14, $15,
        $16, $17, $18, $19, $20, $21,
        NOW(), NOW()
      )
    `,
      id,
      anonymousId || null,
      payload.leadForm,
      attr.landing_page || arrival.landing_page || '/',
      attr.referrer || arrival.referrer || null,
      attr.utm_source || arrival.utm_source || null,
      attr.utm_medium || arrival.utm_medium || null,
      attr.utm_campaign || arrival.utm_campaign || null,
      attr.utm_term || arrival.utm_term || null,
      attr.utm_content || arrival.utm_content || null,
      ipAddress || null,
      location.country || null,
      location.city || null,
      location.region || null,
      userAgent || null,
      normalizedEmail,
      payload.leadName || null,
      payload.leadForm,
      howDidYouHear || null,
      ghlContactId || null,
      siteHostFromRequest(req)
    );
  } catch (dbErr: any) {
    console.error('[Attribution] Notice saving lead attribution to DB:', dbErr?.message || dbErr);
  }

  return ghlContactId || null;
}
