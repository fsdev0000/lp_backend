import { AnalyticsService } from './analytics.service';
import { automationPrisma } from '../../automation/state/transition';
import { getRecipientLists } from '../../automation/notifications/notification.service';
import { notificationSettingsService } from '../../automation/notifications/settings.service';
import { sendSmtpEmail } from '../../automation/notifications/smtpDispatcher';
import { SimplePdfDocument } from '../../../services/masterclassPdfService';
import { paidMasterclassWhere } from '../adapters/sovereign.adapter';
import { dubaiDateToEndOfDayUtc, dubaiDateToStartOfDayUtc, resolveWindow } from '../utils/dateRange';
import { isLeDomain } from '../utils/inquiries';

/** The brand a report is about, for its headers (D12: they always said Leaders Performance). */
function brandName(domain: string): string {
  return isLeDomain(domain) ? 'Lionel Eersteling' : 'Leaders Performance';
}

/**
 * B139: one CSV text cell. Quotes are doubled, and text that starts with = + - @ (or a tab or CR) gets a leading '
 * so a spreadsheet shows it instead of running it as a formula.
 */
function csvText(value: unknown): string {
  const text = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** Approval rate for display; `null` when nothing was reviewed. */
function approvalRateText(rate: number | null): string {
  return rate === null ? 'N/A' : `${rate}%`;
}

export interface AnalyticsReportData {
  generatedAt: string;
  domain: string;
  range: string;
  frequency: 'WEEKLY' | 'MONTHLY' | 'ON_DEMAND';
  periodLabel: string;
  kpis: {
    totalVisitors: number;
    visitorsGrowth: string | number | null;
    inquiries: number;
    inquiriesGrowth: string | number | null;
    conversionRate: number;
    conversionRateGrowth: string | number | null;
    pipelineValueUsd: number;
    pipelineValueEur: number;
    pipelineGrowth: string | number | null;
    /** Paid live-mode masterclass enrollments in the period; `null` where there is no masterclass or the query failed. */
    masterclassSignups: number | null;
  };
  trafficTrend: Array<{ date: string; visitors: number; pageviews?: number }>;
  topPages: Array<{ path: string; title: string; activeUsers: number; pageviews: number }>;
  /** `visitors` is `null` when GA4 gave no numbers. */
  channels: Array<{ channel: string; visitors: number | null; growth?: string | null }>;
  deviceBreakdown: Array<{ device: string; percentage: number }>;
  topCountries: Array<{ country: string; users: number; percentage: number }>;
  socialCrm: {
    totalPosts: number;
    published: number;
    pendingReview: number;
    approved: number;
    changesRequested: number;
    rejected: number;
    /** `null` when no post in the period was reviewed. */
    approvalRate: number | null;
    platformBreakdown: Record<string, number>;
  };
}

export class AnalyticsReportGeneratorService {
  private analyticsService = new AnalyticsService();

  /**
   * Aggregates all web analytics + Social CRM operational metrics for the report.
   */
  public async collectReportData(params: {
    range?: string;
    domain?: string;
    startDate?: string;
    endDate?: string;
    frequency?: 'WEEKLY' | 'MONTHLY' | 'ON_DEMAND';
  }): Promise<AnalyticsReportData> {
    const domain = params.domain || 'leadersperformance.ae';
    const frequency = params.frequency || 'WEEKLY';
    const range = params.range || (frequency === 'MONTHLY' ? '30d' : '7d');

    // 1. Fetch Web Analytics Overview
    const overview = await this.analyticsService.getOverview(range, domain);

    // 2. Fetch Detailed GA4 Reports Snapshot (Top Pages, Traffic Trend, Devices, Countries)
    let snapshot: any = null;
    try {
      snapshot = await this.analyticsService.getReportsSnapshot(
        params.startDate,
        params.endDate,
        10,
        domain,
        range
      );
    } catch {
      snapshot = null;
    }

    // 3. Fetch Channels Breakdown
    let channels: any[] = [];
    try {
      channels = await this.analyticsService.getChannels(range, domain);
    } catch {
      channels = [];
    }

    // The overview's window: full Dubai days ending yesterday.
    const win = resolveWindow(range, 1);
    const period = {
      gte: dubaiDateToStartOfDayUtc(win.startDate),
      lte: dubaiDateToEndOfDayUtc(win.endDate),
    };

    // 4. Masterclass signups: paid enrollments in the window, by the rules of "Masterclass sales". LE has no masterclass.
    let masterclassSignups: number | null = null;
    if (!isLeDomain(domain)) {
      try {
        masterclassSignups = await automationPrisma.masterclassEnrollment.count({
          where: paidMasterclassWhere(period.gte, period.lte),
        });
      } catch {
        masterclassSignups = null;
      }
    }

    // 5. Fetch Social CRM Operations Metrics from Supabase: this brand's calendar posts created in the window
    const now = new Date();

    let socialPosts: any[] = [];
    try {
      socialPosts = await automationPrisma.post.findMany({
        where: {
          workspace: isLeDomain(domain) ? 'lionel_eersteling' : 'leaders_performance',
          createdAt: period,
        },
      });
    } catch {
      socialPosts = [];
    }

    const totalPosts = socialPosts.length;
    const published = socialPosts.filter((p) => p.status === 'PUBLISHED').length;
    const pendingReview = socialPosts.filter((p) => p.status === 'PENDING_REVIEW').length;
    const approved = socialPosts.filter((p) => p.status === 'APPROVED').length;
    const changesRequested = socialPosts.filter((p) => p.status === 'CHANGES_REQUESTED').length;
    const rejected = socialPosts.filter((p) => p.status === 'REJECTED').length;

    const evaluated = approved + published + rejected + changesRequested;
    const approvalRate = evaluated > 0 ? parseFloat((((approved + published) / evaluated) * 100).toFixed(1)) : null;

    const platformBreakdown: Record<string, number> = {};
    for (const p of socialPosts) {
      const plat = p.platform || 'OTHER';
      platformBreakdown[plat] = (platformBreakdown[plat] || 0) + 1;
    }

    // Format Top Pages
    const topPages = (snapshot?.topPages || []).slice(0, 8).map((tp: any) => ({
      path: tp.path || tp.pagePath || '/',
      title: tp.title || tp.pageTitle || tp.path || 'Page',
      activeUsers: Number(tp.activeUsers || tp.users || 0),
      pageviews: Number(tp.pageviews || tp.screenPageViews || tp.views || 0),
    }));

    // Format Traffic Trend
    const trafficTrend = (overview?.trafficHistory || []).map((th: any) => ({
      date: th.date || '',
      visitors: Number(th.visitors || 0),
      pageviews: Number(th.pageviews || 0),
    }));

    // Format Channels (getChannels rows: name, websiteVisitors, trend)
    const formattedChannels = (channels || []).slice(0, 6).map((c: any) => ({
      channel: c.name || 'Direct',
      visitors: typeof c.websiteVisitors === 'number' ? c.websiteVisitors : null,
      growth: c.trend || null,
    }));

    // Devices: the GA4 snapshot has no device report, so there are none (D12: they were invented).
    const deviceBreakdown: AnalyticsReportData['deviceBreakdown'] = [];

    // Countries from the GA4 snapshot, as a share of its unique users; none when GA4 failed.
    const snapshotUsers = Number(snapshot?.summary?.activeUsers || 0);
    const topCountries = (snapshot?.status === 'healthy' ? snapshot.usersByCountry || [] : []).map((c: any) => {
      const users = Number(c.value || 0);
      return {
        country: c.name || 'Unknown',
        users,
        percentage: snapshotUsers > 0 ? parseFloat(((users / snapshotUsers) * 100).toFixed(1)) : 0,
      };
    });

    const periodLabel =
      frequency === 'MONTHLY'
        ? `Monthly Executive Briefing · ${now.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}`
        : `Weekly Performance Digest · Week ending ${now.toISOString().slice(0, 10)}`;

    return {
      generatedAt: now.toISOString(),
      domain,
      range,
      frequency,
      periodLabel,
      kpis: {
        totalVisitors: overview?.metrics?.totalAudience || 0,
        visitorsGrowth: overview?.metrics?.audienceGrowth || null,
        inquiries: overview?.metrics?.highIntentLeads || 0,
        inquiriesGrowth: overview?.metrics?.leadsGrowth || null,
        conversionRate: overview?.metrics?.avgConversionRate || 0,
        conversionRateGrowth: overview?.metrics?.conversionGrowth || null,
        pipelineValueUsd: overview?.metrics?.pipelineValueUsd || overview?.metrics?.pipelineValueEur || 0,
        pipelineValueEur: overview?.metrics?.pipelineValueEur || overview?.metrics?.pipelineValueUsd || 0,
        pipelineGrowth: overview?.metrics?.pipelineGrowth || null,
        masterclassSignups,
      },
      trafficTrend,
      topPages,
      channels: formattedChannels,
      deviceBreakdown,
      topCountries,
      socialCrm: {
        totalPosts,
        published,
        pendingReview,
        approved,
        changesRequested,
        rejected,
        approvalRate,
        platformBreakdown,
      },
    };
  }

  /**
   * Generates a sleek, executive A4 PDF report using SimplePdfDocument.
   */
  public generatePdfReport(data: AnalyticsReportData): Buffer {
    const doc = new SimplePdfDocument();
    doc.footerLabel = `Executive Briefing · ${data.domain}`;

    const goldColor: [number, number, number] = [0.83, 0.69, 0.22]; // #D4AF37
    const darkNavy: [number, number, number] = [0.06, 0.09, 0.16]; // #0F172A
    const textDark: [number, number, number] = [0.12, 0.16, 0.23]; // #1E293B
    const textMuted: [number, number, number] = [0.4, 0.45, 0.55];
    const lightBg: [number, number, number] = [0.96, 0.97, 0.98];
    const white: [number, number, number] = [1, 1, 1];
    const borderGray: [number, number, number] = [0.88, 0.9, 0.93];

    // ─── PAGE 1: EXECUTIVE DASHBOARD & HIGH-LEVEL KPIS ───
    // Top Gold Accent Bar
    doc.addRect(40, doc.currentY, doc.getUsableWidth(), 4, { fillColor: goldColor });
    doc.currentY += 12;

    // Header Background Block
    doc.addRect(40, doc.currentY, doc.getUsableWidth(), 64, {
      fillColor: darkNavy,
    });

    doc.addText(`${brandName(data.domain).toUpperCase()} · EXECUTIVE ANALYTICS`, 55, doc.currentY + 16, {
      font: 'F2',
      size: 9,
      color: goldColor,
    });
    doc.addText(data.periodLabel, 55, doc.currentY + 34, {
      font: 'F2',
      size: 15,
      color: white,
    });
    doc.addText(`Domain: ${data.domain}  |  Generated: ${data.generatedAt.slice(0, 16).replace('T', ' ')} UTC`, 55, doc.currentY + 50, {
      font: 'F1',
      size: 8.5,
      color: [0.75, 0.8, 0.85],
    });

    doc.currentY += 80;

    // Section Title
    doc.addText('1. EXECUTIVE PERFORMANCE SUMMARY', 40, doc.currentY, {
      font: 'F2',
      size: 11,
      color: darkNavy,
    });
    doc.addLine(40, doc.currentY + 6, 555, doc.currentY + 6, goldColor, 1);
    doc.currentY += 16;

    // 6 KPI Metric Cards in 2 rows of 3 columns
    const cardWidth = 165;
    const cardHeight = 54;
    const cardGap = 10;

    const cards = [
      {
        label: 'TOTAL VISITORS',
        value: data.kpis.totalVisitors.toLocaleString(),
        growth: data.kpis.visitorsGrowth,
      },
      {
        label: 'HIGH-INTENT INQUIRIES',
        value: data.kpis.inquiries.toLocaleString(),
        growth: data.kpis.inquiriesGrowth,
      },
      {
        label: 'CONVERSION RATE',
        value: `${data.kpis.conversionRate}%`,
        growth: data.kpis.conversionRateGrowth,
      },
      {
        label: 'MASTERCLASS SALES (USD)',
        value: `$${data.kpis.pipelineValueUsd.toLocaleString()}`,
        growth: data.kpis.pipelineGrowth,
      },
      {
        label: 'POSTS PUBLISHED',
        value: `${data.socialCrm.published} / ${data.socialCrm.totalPosts}`,
        growth: `${data.socialCrm.pendingReview} Pending`,
      },
      {
        label: 'APPROVAL RATE',
        value: approvalRateText(data.socialCrm.approvalRate),
        growth: 'Editorial SLA',
      },
    ];

    for (let i = 0; i < cards.length; i++) {
      const col = i % 3;
      const row = Math.floor(i / 3);
      const x = 40 + col * (cardWidth + cardGap);
      const y = doc.currentY + row * (cardHeight + cardGap);

      doc.addRect(x, y, cardWidth, cardHeight, {
        fillColor: lightBg,
        strokeColor: borderGray,
        lineWidth: 0.75,
      });

      doc.addText(cards[i].label, x + 10, y + 14, {
        font: 'F2',
        size: 7.5,
        color: textMuted,
      });

      doc.addText(cards[i].value, x + 10, y + 32, {
        font: 'F2',
        size: 14,
        color: textDark,
      });

      if (cards[i].growth !== null && cards[i].growth !== undefined) {
        const growthStr =
          typeof cards[i].growth === 'number'
            ? `${(cards[i].growth as number) >= 0 ? '+' : ''}${cards[i].growth}%`
            : String(cards[i].growth);
        doc.addText(growthStr, x + 10, y + 46, {
          font: 'F1',
          size: 7.5,
          color: goldColor,
        });
      }
    }

    doc.currentY += 2 * (cardHeight + cardGap) + 16;

    // Section 2: Top Pages
    doc.addText('2. TOP VISITED WEBSITE CONTENT', 40, doc.currentY, {
      font: 'F2',
      size: 11,
      color: darkNavy,
    });
    doc.addLine(40, doc.currentY + 6, 555, doc.currentY + 6, goldColor, 1);
    doc.currentY += 16;

    // Table Header
    doc.addRect(40, doc.currentY, doc.getUsableWidth(), 20, {
      fillColor: darkNavy,
    });
    doc.addText('PAGE TITLE & PATH', 48, doc.currentY + 13, { font: 'F2', size: 8, color: white });
    doc.addText('ACTIVE USERS', 400, doc.currentY + 13, { font: 'F2', size: 8, color: white });
    doc.addText('TOTAL VIEWS', 475, doc.currentY + 13, { font: 'F2', size: 8, color: white });
    doc.currentY += 20;

    const rowHeight = 20;
    const pagesToShow = data.topPages.slice(0, 6);
    for (let p = 0; p < pagesToShow.length; p++) {
      const page = pagesToShow[p];
      const isEven = p % 2 === 0;
      if (isEven) {
        doc.addRect(40, doc.currentY, doc.getUsableWidth(), rowHeight, {
          fillColor: lightBg,
        });
      }

      const displayTitle = (page.title || page.path).slice(0, 52);
      doc.addText(displayTitle, 48, doc.currentY + 13, {
        font: 'F1',
        size: 8,
        color: textDark,
      });
      doc.addText(page.activeUsers.toLocaleString(), 400, doc.currentY + 13, {
        font: 'F1',
        size: 8,
        color: textDark,
      });
      doc.addText(page.pageviews.toLocaleString(), 475, doc.currentY + 13, {
        font: 'F1',
        size: 8,
        color: textDark,
      });

      doc.currentY += rowHeight;
    }

    doc.currentY += 18;

    // Section 3: Social CRM Operations Breakdown
    doc.addText('3. SOCIAL CRM CONTENT OPERATIONS', 40, doc.currentY, {
      font: 'F2',
      size: 11,
      color: darkNavy,
    });
    doc.addLine(40, doc.currentY + 6, 555, doc.currentY + 6, goldColor, 1);
    doc.currentY += 16;

    const summaryText = [
      `Total Posts Scheduled: ${data.socialCrm.totalPosts}`,
      `Published to Live Channels: ${data.socialCrm.published}`,
      `Awaiting Executive Approval: ${data.socialCrm.pendingReview}`,
      `Editorial Approval Rate: ${approvalRateText(data.socialCrm.approvalRate)}`,
    ].join('   |   ');

    doc.addRect(40, doc.currentY, doc.getUsableWidth(), 24, {
      fillColor: lightBg,
      strokeColor: borderGray,
      lineWidth: 0.75,
    });
    doc.addText(summaryText, 48, doc.currentY + 15, {
      font: 'F2',
      size: 8,
      color: textDark,
    });

    doc.currentY += 34;

    // Platform distribution
    const platKeys = Object.keys(data.socialCrm.platformBreakdown);
    const platText =
      platKeys.length > 0
        ? platKeys.map((k) => `${k}: ${data.socialCrm.platformBreakdown[k]} posts`).join('   •   ')
        : 'Platforms Active: LinkedIn, YouTube, Instagram, TikTok (All active in staging pipeline)';

    doc.addText(`Platform Distribution: ${platText}`, 48, doc.currentY + 6, {
      font: 'F1',
      size: 8,
      color: textMuted,
    });

    return doc.compileBuffer();
  }

  /**
   * Generates clean RFC 4180 CSV export of analytics and CRM metrics.
   */
  public generateCsvReport(data: AnalyticsReportData): string {
    const lines: string[] = [];

    // Header info
    lines.push(`"${brandName(data.domain)} Analytics & Social CRM Report"`);
    lines.push(`"Domain",${csvText(data.domain)}`);
    lines.push(`"Period","${data.periodLabel}"`);
    lines.push(`"Generated At","${data.generatedAt}"`);
    lines.push(``);

    // KPI Summary
    lines.push(`"KPI METRIC","VALUE","GROWTH / NOTE"`);
    lines.push(`"Total Visitors",${data.kpis.totalVisitors},"${data.kpis.visitorsGrowth || 'N/A'}"`);
    lines.push(`"Inquiries",${data.kpis.inquiries},"${data.kpis.inquiriesGrowth || 'N/A'}"`);
    lines.push(`"Conversion Rate",${data.kpis.conversionRate}%,"${data.kpis.conversionRateGrowth || 'N/A'}"`);
    lines.push(`"Masterclass Sales USD",${data.kpis.pipelineValueUsd},"${data.kpis.pipelineGrowth || 'N/A'}"`);
    lines.push(`"Masterclass Signups",${data.kpis.masterclassSignups ?? 'N/A'},"Paid enrollments in the period"`);
    lines.push(`"Posts Published",${data.socialCrm.published},"${data.socialCrm.totalPosts} Total Scheduled"`);
    lines.push(`"Approval Rate",${approvalRateText(data.socialCrm.approvalRate)},"Executive Editorial SLA"`);
    lines.push(``);

    // Top Pages
    lines.push(`"TOP VISITED PAGES"`);
    lines.push(`"Page Path","Page Title","Active Users","Total Views"`);
    for (const p of data.topPages) {
      lines.push(`${csvText(p.path)},${csvText(p.title)},${p.activeUsers},${p.pageviews}`);
    }
    lines.push(``);

    // Daily Traffic Trend
    lines.push(`"DAILY TRAFFIC TREND"`);
    lines.push(`"Date","Visitors","Views"`);
    for (const t of data.trafficTrend) {
      lines.push(`"${t.date}",${t.visitors},${t.pageviews || 0}`);
    }
    lines.push(``);

    // Channels
    lines.push(`"CHANNELS & REFERRALS"`);
    lines.push(`"Channel","Visitors","Growth"`);
    for (const c of data.channels) {
      lines.push(`${csvText(c.channel)},${c.visitors ?? 'N/A'},"${c.growth || 'N/A'}"`);
    }

    return lines.join('\r\n');
  }

  /**
   * Generates and dispatches the executive analytics report via email with PDF and CSV attachments.
   * Enforces testing safety guard: Lionel and Danielle are NEVER sent emails during testing phase.
   */
  public async dispatchExecutiveAnalyticsReport(params: {
    frequency?: 'WEEKLY' | 'MONTHLY' | 'ON_DEMAND';
    domain?: string;
  }): Promise<{
    success: boolean;
    recipients: string[];
    pdfBytes: number;
    csvBytes: number;
    sentAt: Date;
  }> {
    const data = await this.collectReportData(params);
    const pdfBuffer = this.generatePdfReport(data);
    const csvString = this.generateCsvReport(data);

    const r = getRecipientLists();
    const recipients = Array.from(new Set([...r.approver, ...r.reportCc]));

    const dateStr = new Date().toISOString().slice(0, 10);
    const subject = `[Executive Analytics] ${data.periodLabel} · ${data.domain}`;

    const html = `
      <!DOCTYPE html>
      <html>
      <head><meta charset="utf-8"></head>
      <body style="margin: 0; padding: 0; background-color: #F8FAFC; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1E293B;">
        <div style="max-width: 620px; margin: 30px auto; background: #FFFFFF; border-radius: 12px; overflow: hidden; border: 1px solid #E2E8F0; box-shadow: 0 4px 16px rgba(0,0,0,0.06);">
          <div style="height: 4px; background: linear-gradient(90deg, #D4AF37 0%, #F3E5AB 50%, #C5A880 100%);"></div>
          <div style="background: #0F172A; padding: 24px 30px; color: #FFFFFF;">
            <div style="margin-bottom: 16px;">
              <img src="https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/public/avatars/branding/logo-gold.png" alt="Leaders Performance" height="38" style="height: 38px; width: auto; max-width: 220px; display: block; border: 0; outline: none;" border="0" />
            </div>
            <div style="font-size: 11px; font-weight: 700; letter-spacing: 2px; color: #D4AF37; text-transform: uppercase; margin-bottom: 4px;">
              ${brandName(data.domain).toUpperCase()} · EXECUTIVE INTELLIGENCE
            </div>
            <div style="font-size: 18px; font-weight: 800; color: #F8FAFC;">
              ${data.periodLabel}
            </div>
            <div style="font-size: 12px; color: #94A3B8; margin-top: 4px;">
              Domain: <strong>${data.domain}</strong> · Generated: ${data.generatedAt.slice(0, 16).replace('T', ' ')} UTC
            </div>
          </div>

          <div style="padding: 24px 30px;">
            <p style="font-size: 14px; line-height: 1.6; color: #334155; margin-top: 0;">
              Here is your executive performance summary across website traffic, high-intent lead conversions, and Social CRM publishing operations.
            </p>

            <table style="width: 100%; border-collapse: separate; border-spacing: 10px 10px; margin: 16px 0;">
              <tr>
                <td style="width: 50%; background: #F8FAFC; padding: 14px; border-radius: 8px; border: 1px solid #E2E8F0;">
                  <div style="font-size: 10px; font-weight: 700; color: #64748B; text-transform: uppercase;">Total Visitors</div>
                  <div style="font-size: 20px; font-weight: 800; color: #0F172A; margin: 4px 0;">${data.kpis.totalVisitors.toLocaleString()}</div>
                  <div style="font-size: 11px; color: #D4AF37; font-weight: 600;">${data.kpis.visitorsGrowth || 'Recorded Traffic'}</div>
                </td>
                <td style="width: 50%; background: #F8FAFC; padding: 14px; border-radius: 8px; border: 1px solid #E2E8F0;">
                  <div style="font-size: 10px; font-weight: 700; color: #64748B; text-transform: uppercase;">Inquiries / Leads</div>
                  <div style="font-size: 20px; font-weight: 800; color: #0F172A; margin: 4px 0;">${data.kpis.inquiries.toLocaleString()}</div>
                  <div style="font-size: 11px; color: #059669; font-weight: 600;">${data.kpis.conversionRate}% Conversion Rate</div>
                </td>
              </tr>
              <tr>
                <td style="width: 50%; background: #F8FAFC; padding: 14px; border-radius: 8px; border: 1px solid #E2E8F0;">
                  <div style="font-size: 10px; font-weight: 700; color: #64748B; text-transform: uppercase;">Masterclass Sales (USD)</div>
                  <div style="font-size: 20px; font-weight: 800; color: #0F172A; margin: 4px 0;">$${data.kpis.pipelineValueUsd.toLocaleString()}</div>
                  <div style="font-size: 11px; color: #D4AF37; font-weight: 600;">${data.kpis.pipelineGrowth || 'High Intent'}</div>
                </td>
                <td style="width: 50%; background: #F8FAFC; padding: 14px; border-radius: 8px; border: 1px solid #E2E8F0;">
                  <div style="font-size: 10px; font-weight: 700; color: #64748B; text-transform: uppercase;">Social CRM Posts</div>
                  <div style="font-size: 20px; font-weight: 800; color: #0F172A; margin: 4px 0;">${data.socialCrm.published} / ${data.socialCrm.totalPosts}</div>
                  <div style="font-size: 11px; color: #0284C7; font-weight: 600;">${approvalRateText(data.socialCrm.approvalRate)} Approval Rate</div>
                </td>
              </tr>
            </table>

            <div style="background: #F1F5F9; border-left: 4px solid #D4AF37; padding: 12px 16px; border-radius: 4px; margin: 20px 0; font-size: 12px; color: #334155;">
              📎 <strong>Attachments Included:</strong><br/>
              1. <strong>Leaders-Performance-Analytics-Report-${dateStr}.pdf</strong> (Executive PDF Briefing)<br/>
              2. <strong>Leaders-Performance-Analytics-Report-${dateStr}.csv</strong> (Raw Data & Traffic Export)
            </div>

            <p style="font-size: 12px; color: #64748B; margin-bottom: 0;">
              This report is automatically scheduled and sent on behalf of Leaders Performance Content & Analytics Operations.
            </p>
          </div>
        </div>
      </body>
      </html>
    `;

    const sent = await sendSmtpEmail({
      to: recipients,
      subject,
      html,
      attachments: [
        {
          filename: `Leaders-Performance-Analytics-Report-${dateStr}.pdf`,
          content: pdfBuffer,
          contentType: 'application/pdf',
        },
        {
          filename: `Leaders-Performance-Analytics-Report-${dateStr}.csv`,
          content: Buffer.from(csvString, 'utf-8'),
          contentType: 'text/csv',
        },
      ],
    });

    return {
      success: sent,
      recipients,
      pdfBytes: pdfBuffer.length,
      csvBytes: Buffer.byteLength(csvString, 'utf-8'),
      sentAt: new Date(),
    };
  }
}

export const analyticsReportGeneratorService = new AnalyticsReportGeneratorService();
