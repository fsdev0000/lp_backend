import { prisma } from '../../../utils/prisma';
import { Ga4Adapter } from '../adapters/ga4.adapter';
import { GscAdapter } from '../adapters/gsc.adapter';
import { ClarityAdapter } from '../adapters/clarity.adapter';
import { SovereignAdapter } from '../adapters/sovereign.adapter';
import { YouTubeAdapter } from '../adapters/youtube.adapter';
import { LinkedInAnalyticsAdapter } from '../adapters/linkedinAnalytics.adapter';
import { InstagramAnalyticsAdapter } from '../adapters/instagramAnalytics.adapter';
import {
  ChannelPerformanceRow,
  IntegrationHealthStatus,
  YouTubeWebsiteVisitors,
  LinkedInWebsiteVisitors,
  InstagramWebsiteVisitors,
  InstagramAnalyticsData,
  InstagramPostDetailRow,
} from '../adapters/interfaces';
import { validateAnalyticsCredentials } from '../adapters/credentialValidator';
import { resolveWindow, calcGrowth, calcTrend, formatDubaiDateString } from '../utils/dateRange';
import { siteTrackingStartDate } from '../utils/inquiries';
import { getCalendarInfo } from '../../../services/ghl';

const GHL_PING_TIMEOUT_MS = 10_000;

/** B85: drops expired entries, so caches keyed by request values don't keep growing. */
function dropExpired<T>(cache: Record<string, T>, isExpired: (entry: T) => boolean): void {
  for (const key of Object.keys(cache)) {
    if (isExpired(cache[key])) delete cache[key];
  }
}

export class AnalyticsService {
  private ga4 = new Ga4Adapter();
  private gsc = new GscAdapter();
  private clarity = new ClarityAdapter();
  private sovereign = new SovereignAdapter();
  private youtube = new YouTubeAdapter();
  private linkedinAnalytics = new LinkedInAnalyticsAdapter();
  private instagramAnalytics = new InstagramAnalyticsAdapter();
  private static overviewCache: { [key: string]: { data: any; expiresAt: number } } = {};
  private static youtubeWebsiteVisitorsCache: Record<string, { data: YouTubeWebsiteVisitors; cachedAt: number }> = {};
  private static linkedinWebsiteVisitorsCache: Record<string, { data: LinkedInWebsiteVisitors; cachedAt: number }> = {};
  private static instagramWebsiteVisitorsCache: Record<string, { data: InstagramWebsiteVisitors; cachedAt: number }> = {};

  public static clearOverviewCache(): void {
    this.overviewCache = {};
  }

  public async getOverview(range = '30d', domain = 'leadersperformance.ae') {
    const win = resolveWindow(range, 1);
    // B85: keyed by the resolved range, so `30d`, `30` and `30dd` share one entry.
    const cacheKey = `${domain}_${win.range}`;
    const cached = AnalyticsService.overviewCache[cacheKey];
    if (cached && cached.expiresAt > Date.now()) {
      return {
        ...cached.data,
        metrics: {
          ...cached.data.metrics,
          ingestionLatencyMs: null, // B97: nothing was fetched for this answer
        },
      };
    }

    const start = Date.now();

    // Current window extraction from adapters
    const [traffic, campaigns, highIntentLeads, pipelineValueUsd, recentLeads, realtime, uniqueUsersCount] =
      await Promise.all([
        this.ga4.getTrafficReport(win.startDate, win.endDate, domain),
        this.ga4.getCampaignYield(win.range, domain),
        this.sovereign.getAttributedLeadsCount(win.startDate, win.endDate, domain),
        this.sovereign.getAttributedPipelineValue(win.startDate, win.endDate, domain),
        // Item 2.10: Return latest N inquiries including today regardless of reporting range
        this.sovereign.getRecentFounderInbound(4, undefined, undefined, domain),
        this.ga4.getRealtimeActiveUsers(domain),
        // Item 2.4: Query GA4 totals without date dimension for actual unique users
        this.ga4.getTotalActiveUsers(win.startDate, win.endDate, domain),
      ]);

    // Previous window extraction for growth comparison (if applicable)
    let prevAudience: number | null = null;
    let prevLeads: number | null = null;
    let prevPipelineValueUsd: number | null = null;

    if (win.prevStartDate && win.prevEndDate) {
      try {
        const [pLeads, pPipeline, prevUniqueUsers] = await Promise.all([
          this.sovereign.getAttributedLeadsCount(win.prevStartDate, win.prevEndDate, domain),
          this.sovereign.getAttributedPipelineValue(win.prevStartDate, win.prevEndDate, domain),
          this.ga4.getTotalActiveUsers(win.prevStartDate, win.prevEndDate, domain),
        ]);
        // Item 2.4: Use unique users without date dimension for previous window
        // No fallback to the daily sum: it counts returning visitors again. null (GA4 failed) means no growth.
        prevAudience = prevUniqueUsers;
        prevLeads = pLeads;
        prevPipelineValueUsd = pPipeline;
      } catch {
        // Fallback gracefully
      }
    }

    // Item 2.4: Deduplicated unique audience. Item 2.13 (25): when GA4 fails, say so with ga4Status instead of
    // passing off zeros (or the daily sum, which counts returning visitors again) as real numbers.
    const ga4Healthy = typeof uniqueUsersCount === 'number';
    const totalAudience = ga4Healthy ? uniqueUsersCount : 0;

    // D17: no growth against a previous window that starts before the site's tracking did: part of it has no data.
    const prevTracked = win.prevStartDate !== null && win.prevStartDate >= siteTrackingStartDate(domain);

    const audienceGrowth =
      win.range === 'all' || !ga4Healthy || !prevTracked ? null : calcGrowth(totalAudience, prevAudience);
    const leadsGrowth = win.range === 'all' || !prevTracked ? null : calcGrowth(highIntentLeads, prevLeads);

    // Item 2.5: Remove artificial 100% cap on conversion rate
    const rawConvRate =
      totalAudience > 0
        ? (highIntentLeads / totalAudience) * 100
        : 0.0;
    const avgConversionRate = isNaN(rawConvRate) ? 0.0 : parseFloat(rawConvRate.toFixed(2));

    const rawPrevConvRate =
      prevAudience && prevAudience > 0 && prevLeads !== null
        ? (prevLeads / prevAudience) * 100
        : null;
    const prevConvRate = rawPrevConvRate !== null && !isNaN(rawPrevConvRate) ? rawPrevConvRate : null;

    const conversionGrowth =
      win.range === 'all' || !ga4Healthy || !prevTracked ? null : calcGrowth(avgConversionRate, prevConvRate);

    // Item 2.3: Pipeline value in USD
    const pipelineGrowth =
      win.range === 'all' ? null : calcGrowth(pipelineValueUsd, prevPipelineValueUsd);

    const ingestionLatencyMs = Date.now() - start;

    const result = {
      startDate: win.startDate,
      endDate: win.endDate,
      dateRange: range,
      domain,
      /** 'error': GA4 didn't answer, so visitors, conversion and the trend's visitors are not real numbers. */
      ga4Status: ga4Healthy ? 'healthy' : 'error',
      /** D3: the trend's own GA4 status. Unless 'healthy', `trafficHistory` is empty. */
      trafficHistoryStatus: traffic.status,
      /** D33: GA4 status of the campaigns' visits. Unless 'healthy', every campaign's `clicks` is null. */
      topCampaignsStatus: campaigns.status,
      metrics: {
        totalAudience,
        audienceGrowth,
        highIntentLeads,
        leadsGrowth,
        avgConversionRate,
        conversionGrowth,
        pipelineValueUsd,
        pipelineValueEur: pipelineValueUsd, // Backward compatibility alias
        pipelineGrowth,
        realtimeActiveVisitors: realtime.status === 'error' || realtime.activeUsers === null ? null : realtime.activeUsers,
        ingestionLatencyMs,
      },
      trafficHistory: traffic.rows,
      topCampaigns: campaigns.rows,
      recentLeads,
    };

    const now = Date.now();
    dropExpired(AnalyticsService.overviewCache, (entry) => entry.expiresAt <= now);
    AnalyticsService.overviewCache[cacheKey] = {
      data: result,
      expiresAt: now + 15000, // 15s cache TTL
    };

    return result;
  }

  public async getChannels(range = '30d', domain = 'leadersperformance.ae'): Promise<ChannelPerformanceRow[]> {
    const win = resolveWindow(range, 1);

    // 1. Fetch channel traffic breakdown from GA4
    const [ga4Traffic, prevGa4Traffic, sovAttribution] = await Promise.all([
      this.ga4.getChannelTraffic(win.startDate, win.endDate, domain),
      win.prevStartDate && win.prevEndDate
        ? this.ga4.getChannelTraffic(win.prevStartDate, win.prevEndDate, domain)
        : Promise.resolve({ byChannel: {}, totalUsers: 0, totalSessions: 0 } as any),
      this.sovereign.getChannelAttribution(win.startDate, win.endDate, win.prevStartDate, win.prevEndDate, domain),
    ]);

    // 2. Fetch YouTube details
    let ytFollowers: number | null = null;
    let ytEngagement: number | null = null;
    let ytConnected = false;
    let ytPostsInRange: number | null = null;

    try {
      const yt = await this.youtube.getChannelAnalytics(false);
      ytFollowers = yt.subscriberCount;
      ytEngagement = yt.engagementRate;
      ytConnected = true;

      // Count posts published in range. A failed video list leaves the count unknown (null), not 0.
      const [longVideos, shorts] = await Promise.all([
        this.youtube.getVideos('videos', false).catch(() => null),
        this.youtube.getVideos('shorts', false).catch(() => null),
      ]);

      if (longVideos && shorts) {
        ytPostsInRange = [...longVideos, ...shorts].filter((v) => {
          if (!v.publishedAt) return false;
          const pDate = formatDubaiDateString(v.publishedAt); // D29: the window is in Dubai days
          return pDate >= win.startDate && pDate <= win.endDate;
        }).length;
      }
    } catch {
      ytConnected = false;
    }

    // 2b. Fetch LinkedIn company page details
    let liFollowers: number | null = null;
    let liEngagement: number | null = null;
    let liConnected = false;
    let liPostsInRange: number | null = null;

    try {
      const li = await this.linkedinAnalytics.getCompanyAnalytics(range, false);
      liConnected = li.connected;
      liFollowers = li.followers;
      liEngagement = li.engagementRate;
      liPostsInRange = li.postsInRange;
    } catch {
      liConnected = false;
    }

    // 3. Assemble channel rows - trend evaluates clean web traffic change against previous period.
    // D33: when GA4 gave no numbers, visitors and trend are null instead of 0 and "-100%".
    const websiteTraffic = (channel: string): { visitors: number | null; trend: string | null } => {
      if (ga4Traffic.status !== 'healthy') return { visitors: null, trend: null };
      const visitors = ga4Traffic.byChannel[channel]?.activeUsers ?? 0;
      const trend =
        win.range === 'all' || prevGa4Traffic.status !== 'healthy'
          ? null
          : calcTrend(visitors, prevGa4Traffic.byChannel?.[channel]?.activeUsers ?? 0);
      return { visitors, trend };
    };

    const { visitors: ytWebsiteVisitors, trend: ytTrend } = websiteTraffic('youtube');
    const ytLeads = sovAttribution.youtube?.leads ?? 0;
    const ytPipeline = sovAttribution.youtube?.pipelineValueEur ?? 0;

    const { visitors: liWebsiteVisitors, trend: liTrend } = websiteTraffic('linkedin');
    const liLeads = sovAttribution.linkedin?.leads ?? 0;
    const liPipeline = sovAttribution.linkedin?.pipelineValueEur ?? 0;

    let igFollowers: number | null = null;
    let igEngagement: number | null = null;
    let igConnected = false;
    let igPostsInRange: number | null = null;

    try {
      const ig = await this.instagramAnalytics.getAccountAnalytics(range, false);
      igFollowers = ig.followers;
      igEngagement = ig.engagementRate;
      igConnected = ig.connected;
      igPostsInRange = ig.postsInRange ?? null;
    } catch {}

    const { visitors: igWebsiteVisitors, trend: igTrend } = websiteTraffic('instagram');
    const igLeads = sovAttribution.instagram?.leads ?? 0;
    const igPipeline = sovAttribution.instagram?.pipelineValueEur ?? 0;

    const { visitors: ttWebsiteVisitors, trend: ttTrend } = websiteTraffic('tiktok');
    const ttLeads = sovAttribution.tiktok?.leads ?? 0;
    const ttPipeline = sovAttribution.tiktok?.pipelineValueEur ?? 0;

    return [
      {
        id: 'youtube',
        name: 'YouTube (@lioneleersteling)',
        connected: ytConnected,
        followers: ytFollowers,
        postsInRange: ytPostsInRange,
        engagementRate: ytEngagement,
        websiteVisitors: ytWebsiteVisitors,
        leads: ytLeads,
        pipelineValueUsd: ytPipeline,
        pipelineValueEur: ytPipeline,
        trend: ytTrend,
        startDate: win.startDate,
        endDate: win.endDate,
        color: '#FF0000',
      },
      {
        id: 'linkedin',
        name: 'LinkedIn (Leaders Performance)',
        connected: liConnected,
        followers: liFollowers,
        postsInRange: liPostsInRange,
        engagementRate: liEngagement,
        websiteVisitors: liWebsiteVisitors,
        leads: liLeads,
        pipelineValueUsd: liPipeline,
        pipelineValueEur: liPipeline,
        trend: liTrend,
        startDate: win.startDate,
        endDate: win.endDate,
        color: '#0A66C2',
      },
      {
        id: 'instagram',
        name: 'Instagram (@lioneleersteling)',
        connected: igConnected,
        followers: igFollowers,
        postsInRange: igPostsInRange,
        engagementRate: igEngagement,
        websiteVisitors: igWebsiteVisitors,
        leads: igLeads,
        pipelineValueUsd: igPipeline,
        pipelineValueEur: igPipeline,
        trend: igTrend,
        startDate: win.startDate,
        endDate: win.endDate,
        color: '#E4405F',
      },
      {
        id: 'tiktok',
        name: 'TikTok (Bite-sized Frameworks)',
        connected: false,
        followers: null,
        postsInRange: null,
        engagementRate: null,
        websiteVisitors: ttWebsiteVisitors,
        leads: ttLeads,
        pipelineValueUsd: ttPipeline,
        pipelineValueEur: ttPipeline,
        trend: ttTrend,
        startDate: win.startDate,
        endDate: win.endDate,
        color: '#000000',
      },
    ];
  }

  public async getKeywords(
    paramsOrLimit:
      | {
          limit?: number;
          range?: string;
          domain?: string;
          startDate?: string;
          endDate?: string;
        }
      | number = 100
  ) {
    if (typeof paramsOrLimit === 'number') {
      return await this.gsc.getTopSearchQueries(30, paramsOrLimit);
    }

    const { limit = 100, range = '30d', domain, startDate, endDate } = paramsOrLimit;
    const days = this.parseRangeToDays(range);
    return await this.gsc.getTopSearchQueries(days, limit, domain, startDate, endDate);
  }

  private parseRangeToDays(range: string): number {
    const normalized = (range || '').toString().trim().toLowerCase();
    if (normalized === '7d' || normalized === '7') return 7;
    if (normalized === '14d' || normalized === '14') return 14;
    if (normalized === '28d' || normalized === '28') return 28;
    if (normalized === '30d' || normalized === '30') return 30;
    if (normalized === '90d' || normalized === '90') return 90;
    if (normalized === '180d' || normalized === '6m') return 180;
    if (normalized === '365d' || normalized === '12m' || normalized === 'all') return 365;

    const parsed = parseInt(normalized.replace(/\D/g, ''), 10);
    return !isNaN(parsed) && parsed > 0 ? parsed : 30;
  }

  public async getTelemetry(websiteOrDomain = 'leaders_performance') {
    return await this.clarity.getUxTelemetryMetrics(websiteOrDomain);
  }

  /** D31: a read-only GoHighLevel call (the booking calendar), so its status and latency are measured. */
  private async pingGhl(): Promise<{ status: 'HEALTHY' | 'DEGRADED' | 'DOWN'; latencyMs: number }> {
    const start = Date.now();
    if (!validateAnalyticsCredentials().ghl.isConfigured) {
      return { status: 'DEGRADED', latencyMs: Date.now() - start };
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        getCalendarInfo(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('GoHighLevel did not answer in time')), GHL_PING_TIMEOUT_MS);
        }),
      ]);
      return { status: 'HEALTHY', latencyMs: Date.now() - start };
    } catch {
      return { status: 'DOWN', latencyMs: Date.now() - start };
    } finally {
      clearTimeout(timer);
    }
  }

  public async getIntegrationsStatus(): Promise<IntegrationHealthStatus[]> {
    const creds = validateAnalyticsCredentials();
    const [ga4Ping, gscPing, clarityPing, ghlPing] = await Promise.all([
      this.ga4.ping(),
      this.gsc.ping(),
      this.clarity.ping(),
      this.pingGhl(),
    ]);

    const ghlHealthy = creds.ghl.isConfigured;

    return [
      {
        id: 'ga4',
        name: 'Google Analytics 4',
        status: ga4Ping.status,
        latencyMs: ga4Ping.latencyMs,
        lastSync: new Date().toISOString(),
        message: creds.ga4.isConfigured ? 'Service account connected' : 'Decoupled cached snapshot mode',
      },
      {
        id: 'gsc',
        name: 'Google Search Console',
        status: gscPing.status,
        latencyMs: gscPing.latencyMs,
        lastSync: new Date().toISOString(),
        message: creds.gsc.isConfigured ? 'Webmaster API verified' : 'Pre-indexed organic query cache',
      },
      {
        id: 'clarity',
        name: 'Microsoft Clarity',
        status: clarityPing.status,
        latencyMs: clarityPing.latencyMs,
        lastSync: new Date().toISOString(),
        message: 'Telemetry collection active in __root.tsx',
      },
      {
        id: 'ghl',
        name: 'GoHighLevel CRM',
        status: ghlPing.status,
        latencyMs: ghlPing.latencyMs,
        lastSync: new Date().toISOString(),
        message: ghlHealthy ? 'Direct REST API & Location configured' : 'Webhook listener only',
      },
    ];
  }

  public async pingIntegration(providerId: string): Promise<IntegrationHealthStatus> {
    switch (providerId.toLowerCase()) {
      case 'ga4': {
        const ping = await this.ga4.ping();
        return {
          id: 'ga4',
          name: 'Google Analytics 4',
          status: ping.status,
          latencyMs: ping.latencyMs,
          lastSync: new Date().toISOString(),
        };
      }
      case 'gsc': {
        const ping = await this.gsc.ping();
        return {
          id: 'gsc',
          name: 'Google Search Console',
          status: ping.status,
          latencyMs: ping.latencyMs,
          lastSync: new Date().toISOString(),
        };
      }
      case 'clarity': {
        const ping = await this.clarity.ping();
        return {
          id: 'clarity',
          name: 'Microsoft Clarity',
          status: ping.status,
          latencyMs: ping.latencyMs,
          lastSync: new Date().toISOString(),
        };
      }
      case 'ghl': {
        const ping = await this.pingGhl();
        return {
          id: 'ghl',
          name: 'GoHighLevel CRM',
          status: ping.status,
          latencyMs: ping.latencyMs,
          lastSync: new Date().toISOString(),
        };
      }
      default:
        throw new Error(`Unknown provider ID: ${providerId}`);
    }
  }

  public async getReportsSnapshot(
    startDate = '30daysAgo',
    endDate = 'today',
    limit = 10,
    domain?: string,
    range?: string
  ) {
    return this.ga4.getReportsSnapshot(startDate, endDate, limit, domain, range);
  }

  public async getAiReferrals(range = '30d', domain?: string, startDate?: string, endDate?: string) {
    return this.ga4.getAiReferrals(range, domain, startDate, endDate);
  }

  public async getClaritySessions(limit = 20, websiteKey = 'leaders_performance') {
    return this.clarity.getSessions(limit, websiteKey);
  }

  public async getClarityAnalytics(websiteKey = 'leaders_performance', forceRefresh = false, numOfDays = 1) {
    return this.clarity.getLiveAnalytics(websiteKey, forceRefresh, numOfDays);
  }

  public async refreshClarityAnalytics(websiteKey = 'leaders_performance') {
    return this.clarity.getLiveAnalytics(websiteKey, true);
  }

  public async getClarityRecordings(websiteKey = 'leaders_performance', limit = 20) {
    return this.clarity.getRecordings(websiteKey, limit);
  }

  public async getClarityStatus(websiteKey?: string) {
    if (websiteKey) {
      return this.clarity.getWebsiteStatus(websiteKey);
    }
    return this.clarity.getAllWebsitesStatus();
  }

  public async ingestClarityWebhook(payload: any, websiteKey = 'leaders_performance') {
    return this.clarity.ingestWebhookPayload(payload, websiteKey);
  }

  public async getYouTubeAnalytics(range = '7d', forceRefresh = false) {
    const channelData = await this.youtube.getChannelAnalytics(forceRefresh);

    const now = Date.now();
    const visitorsKey = resolveWindow(range, 1).range; // B85: one entry per resolved range
    const cachedVisitors = AnalyticsService.youtubeWebsiteVisitorsCache[visitorsKey];
    let websiteVisitors: YouTubeWebsiteVisitors;

    if (!forceRefresh && cachedVisitors && now - cachedVisitors.cachedAt < 15 * 60 * 1000) {
      websiteVisitors = cachedVisitors.data;
    } else {
      websiteVisitors = await this.ga4.getYouTubeWebsiteVisitors(range);
      dropExpired(AnalyticsService.youtubeWebsiteVisitorsCache, (entry) => now - entry.cachedAt >= 15 * 60 * 1000);
      AnalyticsService.youtubeWebsiteVisitorsCache[visitorsKey] = {
        data: websiteVisitors,
        cachedAt: now,
      };
    }

    return {
      ...channelData,
      websiteVisitors,
    };
  }

  public async getYouTubeVideos(type: 'videos' | 'shorts' = 'videos', forceRefresh = false) {
    return this.youtube.getVideos(type, forceRefresh);
  }

  public async getYouTubePlaylists(forceRefresh = false) {
    return this.youtube.getPlaylists(forceRefresh);
  }

  public async getLinkedInAnalytics(
    range = '7d',
    forceRefresh = false,
    accountType: 'business' | 'personal' | 'all' = 'all'
  ) {
    const normType = (accountType || 'all').toLowerCase();

    const now = Date.now();
    const visitorsKey = resolveWindow(range, 1).range; // B85: one entry per resolved range
    const cachedVisitors = AnalyticsService.linkedinWebsiteVisitorsCache[visitorsKey];
    let websiteVisitors: LinkedInWebsiteVisitors;

    if (!forceRefresh && cachedVisitors && now - cachedVisitors.cachedAt < 15 * 60 * 1000) {
      websiteVisitors = cachedVisitors.data;
    } else {
      websiteVisitors = await this.ga4.getLinkedInWebsiteVisitors(range);
      dropExpired(AnalyticsService.linkedinWebsiteVisitorsCache, (entry) => now - entry.cachedAt >= 15 * 60 * 1000);
      AnalyticsService.linkedinWebsiteVisitorsCache[visitorsKey] = {
        data: websiteVisitors,
        cachedAt: now,
      };
    }

    if (normType === 'personal') {
      const personalData = await this.linkedinAnalytics.getPersonalAnalytics(range, forceRefresh);
      return {
        ...personalData,
        websiteVisitors,
      };
    }

    const companyData = await this.linkedinAnalytics.getCompanyAnalytics(range, forceRefresh);

    if (normType === 'business') {
      return {
        ...companyData,
        accountType: 'BUSINESS',
        websiteVisitors,
      };
    }

    // Default 'all': Return company data with embedded personal stats (Task 8)
    const personalData = await this.linkedinAnalytics.getPersonalAnalytics(range, forceRefresh);
    return {
      ...companyData,
      accountType: 'BUSINESS',
      websiteVisitors,
      personal: personalData,
      company: companyData,
    };
  }

  public async getLinkedInPosts(forceRefresh = false) {
    return this.linkedinAnalytics.getPosts(forceRefresh);
  }

  public async getLinkedInPersonalPosts(forceRefresh = false) {
    return this.linkedinAnalytics.getPersonalPosts?.(forceRefresh) ?? [];
  }

  public async getInstagramAnalytics(range = '7d', forceRefresh = false): Promise<InstagramAnalyticsData> {
    const accountData = await this.instagramAnalytics.getAccountAnalytics(range, forceRefresh);

    const now = Date.now();
    const visitorsKey = resolveWindow(range, 1).range; // B85: one entry per resolved range
    const cachedVisitors = AnalyticsService.instagramWebsiteVisitorsCache[visitorsKey];
    let websiteVisitors: InstagramWebsiteVisitors;

    if (!forceRefresh && cachedVisitors && now - cachedVisitors.cachedAt < 15 * 60 * 1000) {
      websiteVisitors = cachedVisitors.data;
    } else {
      websiteVisitors = await this.ga4.getInstagramWebsiteVisitors(range);
      dropExpired(AnalyticsService.instagramWebsiteVisitorsCache, (entry) => now - entry.cachedAt >= 15 * 60 * 1000);
      AnalyticsService.instagramWebsiteVisitorsCache[visitorsKey] = {
        data: websiteVisitors,
        cachedAt: now,
      };
    }

    return {
      ...accountData,
      websiteVisitors,
    };
  }

  public async getInstagramPosts(forceRefresh = false): Promise<InstagramPostDetailRow[]> {
    return this.instagramAnalytics.getPosts(forceRefresh);
  }
}

