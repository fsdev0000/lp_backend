import { prisma } from '../../../utils/prisma';
import { ISovereignAdapter } from './interfaces';
import {
  resolveWindow,
  dubaiDateToStartOfDayUtc,
  dubaiDateToEndOfDayUtc,
  getDubaiTodayString,
} from '../utils/dateRange';
import {
  NOT_SCAN_VISIT,
  countDistinctEmails,
  inquiryVisitWhere,
  isLeDomain,
  isTestLeadEmail,
  scanWhere,
} from '../utils/inquiries';
import { lionelWebsiteService } from '../../lionelWebsite/services/lionelWebsite.service';

/**
 * Masterclass sales: enrollments paid in the window, through live-mode Stripe Checkout only. Staging runs Stripe in
 * test mode (session ids `cs_test_…`) against the same database. Only status paid counts, so a refund drops out once
 * the webhook changes the status.
 */
export function paidMasterclassWhere(start: Date, end: Date): Record<string, any> {
  return {
    paymentStatus: { in: ['paid', 'PAID'] },
    stripeSessionId: { startsWith: 'cs_live_' },
    // Rows paid before `paidAt` was recorded fall back to their checkout start.
    OR: [{ paidAt: { gte: start, lte: end } }, { paidAt: null, createdAt: { gte: start, lte: end } }],
  };
}

export class SovereignAdapter implements ISovereignAdapter {
  public async getAttributedLeadsCount(startDateOrRange: string, endDate?: string, domain?: string): Promise<number> {
    const { startDate, endDate: resolvedEnd } = this.resolveDates(startDateOrRange, endDate);
    // Align leads reporting window with GA4 visitors (ending yesterday / requested end date)
    const effectiveEnd = resolvedEnd;

    // Item 2.8: Use Asia/Dubai timezone boundaries
    const start = dubaiDateToStartOfDayUtc(startDate);
    const end = dubaiDateToEndOfDayUtc(effectiveEnd);

    const createdAt = { gte: start, lte: end };

    const [visitEmails, scanEmails] = await Promise.all([
      // Item 2.6: website forms, matched to the site without requiring the domain in the path
      prisma.attributionVisit.findMany({
        where: inquiryVisitWhere(domain, createdAt),
        distinct: ['email'],
        select: { email: true },
      }),
      // Item 2.7: Pressure scans belong strictly to Leaders Performance, exclude test scans
      isLeDomain(domain)
        ? []
        : prisma.pressureScanSubmission.findMany({
            where: scanWhere(createdAt),
            distinct: ['email'],
            select: { email: true },
          }),
    ]);

    // Item 2.9: one person counts once. A scan also saves an attribution visit with the email, so adding the two
    // lists counted every scan twice.
    return countDistinctEmails([...visitEmails, ...scanEmails]);
  }

  public async getAttributedPipelineValue(startDateOrRange: string, endDate?: string, domain?: string): Promise<number> {
    const { startDate, endDate: resolvedEnd } = this.resolveDates(startDateOrRange, endDate);
    // Item 2.8: Use Asia/Dubai timezone boundaries
    const start = dubaiDateToStartOfDayUtc(startDate);
    const end = dubaiDateToEndOfDayUtc(resolvedEnd);

    const clean = domain ? domain.toLowerCase().trim() : undefined;
    const isLe = clean?.includes('lioneleersteling');

    if (isLe) {
      // Lionel Eersteling workspace has its own direct advisory pipeline
      return 0;
    }

    // Item 2.3: Only count verified paid deals; divide cents by 100
    const enrollments = await prisma.masterclassEnrollment.findMany({
      where: paidMasterclassWhere(start, end),
      select: { amount: true, paymentStatus: true, currency: true, metadata: true },
    });

    // D11: US dollars only (the sum is shown in $), minus partial refunds; a payment Stripe reported as test mode
    // never counts.
    const totalCents = enrollments.reduce((acc, curr) => {
      const currency = curr.currency?.trim().toLowerCase();
      if (currency && currency !== 'usd') return acc;
      let meta: Record<string, any> = {};
      try {
        meta = curr.metadata ? JSON.parse(curr.metadata) : {};
      } catch {
        meta = {};
      }
      if (meta?.livemode === false) return acc;
      const refunded = Number(meta?.amountRefunded) || 0;
      return acc + Math.max(0, (curr.amount || 0) - refunded);
    }, 0);
    return Math.round((totalCents / 100) * 100) / 100;
  }

  public async getRecentFounderInbound(
    limit = 4,
    startDate?: string,
    endDate?: string,
    domain?: string
  ): Promise<any[]> {
    const createdAt =
      startDate && endDate
        ? { gte: dubaiDateToStartOfDayUtc(startDate), lte: dubaiDateToEndOfDayUtc(endDate) }
        : undefined;
    const isLe = isLeDomain(domain);

    const [visits, scans] = await Promise.all([
      // Website forms. A scan's own visit (lead_form founder_pressure_scan) is left out: the scan is listed itself.
      // Older submissions copied the email onto earlier visits, so read extra rows and keep the latest per email.
      prisma.attributionVisit.findMany({
        where: { AND: [inquiryVisitWhere(domain, createdAt), NOT_SCAN_VISIT] },
        take: limit * 10,
        orderBy: { createdAt: 'desc' },
      }),
      isLe
        ? []
        : prisma.pressureScanSubmission.findMany({
            where: scanWhere(createdAt),
            take: limit,
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              email: true,
              fullName: true,
              companyName: true,
              overallNormalised: true,
              signalClassification: true,
              createdAt: true,
            },
          }),
    ]);

    const leMetaById = new Map<string, any>();
    if (isLe && visits.length > 0) {
      try {
        const configs = await prisma.systemConfig.findMany({
          where: { key: { in: visits.map((v) => `le_website_inquiry_${v.id}`) } },
        });
        for (const cfg of configs) {
          try {
            const parsed = typeof cfg.value === 'string' ? JSON.parse(cfg.value) : cfg.value;
            leMetaById.set(cfg.key.replace('le_website_inquiry_', ''), parsed);
          } catch {}
        }
      } catch {}
    }

    const seen = new Set<string>();
    const forms = visits
      .filter((v) => {
        const email = v.email?.trim().toLowerCase();
        if (!email || seen.has(email) || isTestLeadEmail(email)) return false;
        seen.add(email);
        return true;
      })
      .map((v) => {
        const meta = leMetaById.get(v.id) || {};
        return {
          id: v.id,
          name: v.leadName || meta.name || (v.email ? v.email.split('@')[0] : 'Website inquiry'),
          company: meta.company || (v.email ? v.email.split('@')[1] : null),
          message: meta.message || null,
          revenueTier: null, // Item 2.2: Do not invent revenue tier
          leadScore: null, // Item 2.2: forms have no score
          status: 'NEW',
          source: 'form',
          form: v.leadForm,
          timestamp: v.createdAt,
        };
      });

    const scanRows = scans.filter((s) => !isTestLeadEmail(s.email)).map((s) => ({
      id: s.id,
      name: s.fullName,
      company: s.companyName,
      revenueTier: null, // Item 2.2: Return null for uncollected revenueTier
      leadScore: Math.round(s.overallNormalised), // Item 2.1: overallNormalised is already 0-100
      status: s.signalClassification,
      source: 'scan',
      form: 'founder_pressure_scan',
      timestamp: s.createdAt,
    }));

    // Item 2.10: scans and website forms together, newest first (forms used to show only when there were no scans).
    return [...scanRows, ...forms]
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, limit);
  }

  public async getChannelAttribution(
    startDate: string,
    endDate: string,
    prevStartDate?: string | null,
    prevEndDate?: string | null,
    domain?: string
  ): Promise<
    Record<
      string,
      {
        leads: number;
        pipelineValueEur: number;
        pipelineValueUsd: number;
        prevLeads: number;
        prevPipelineValueEur: number;
        prevPipelineValueUsd: number;
      }
    >
  > {
    const channels = ['youtube', 'linkedin', 'instagram', 'tiktok'];
    const result: Record<
      string,
      {
        leads: number;
        pipelineValueEur: number;
        pipelineValueUsd: number;
        prevLeads: number;
        prevPipelineValueEur: number;
        prevPipelineValueUsd: number;
      }
    > = {};

    for (const ch of channels) {
      result[ch] = {
        leads: 0,
        pipelineValueEur: 0,
        pipelineValueUsd: 0,
        prevLeads: 0,
        prevPipelineValueEur: 0,
        prevPipelineValueUsd: 0,
      };
    }

    const start = dubaiDateToStartOfDayUtc(startDate);
    const end = dubaiDateToEndOfDayUtc(endDate);

    // Leads per channel: different people (emails) who arrived with that utm_source, not every visit row.
    const countByChannel = async (createdAt: { gte: Date; lte: Date }) => {
      const visits = await prisma.attributionVisit.findMany({
        where: { AND: [inquiryVisitWhere(domain, createdAt), { utmSource: { not: null } }] },
        select: { utmSource: true, email: true },
      });
      const emailsByChannel = new Map<string, Set<string>>();
      for (const v of visits) {
        const src = (v.utmSource || '').toLowerCase();
        const email = v.email?.trim().toLowerCase();
        if (!email || isTestLeadEmail(email)) continue;
        for (const ch of channels) {
          if (!src.includes(ch)) continue;
          if (!emailsByChannel.has(ch)) emailsByChannel.set(ch, new Set());
          emailsByChannel.get(ch)!.add(email);
        }
      }
      return emailsByChannel;
    };

    try {
      const current = await countByChannel({ gte: start, lte: end });
      for (const [ch, emails] of current) result[ch].leads = emails.size;

      // Previous period if requested. Pipeline value per channel stays 0: deals aren't linked to channels.
      if (prevStartDate && prevEndDate) {
        const previous = await countByChannel({
          gte: dubaiDateToStartOfDayUtc(prevStartDate),
          lte: dubaiDateToEndOfDayUtc(prevEndDate),
        });
        for (const [ch, emails] of previous) result[ch].prevLeads = emails.size;
      }
    } catch (err) {
      console.warn('[SovereignAdapter] getChannelAttribution database query failed, using empty attribution:', err);
    }

    return result;
  }

  private resolveDates(startDateOrRange: string, endDate?: string): { startDate: string; endDate: string } {
    if (endDate) {
      return { startDate: startDateOrRange, endDate };
    }
    const win = resolveWindow(startDateOrRange, 1);
    return { startDate: win.startDate, endDate: win.endDate };
  }
}
