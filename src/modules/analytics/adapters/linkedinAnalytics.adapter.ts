import { prisma } from '../../../utils/prisma';
import {
  ILinkedInAnalyticsAdapter,
  LinkedInAnalyticsData,
  LinkedInPostDetailRow,
} from './interfaces';
import { LiveErrorBoundary } from './liveErrorBoundary';
import { fetchWithTimeout } from './fetchWithTimeout';
import { resolveWindow, getDubaiTodayString, formatDubaiDateString } from '../utils/dateRange';
import {
  DEFAULT_LINKEDIN_ORGANIZATION_URN,
  getLinkedInApiVersion,
  getLinkedInVanityName,
  LINKEDIN_MEMBER_PLATFORM,
  LINKEDIN_PAGE_PLATFORM,
} from '../../social/config/linkedin.config';
import { safeDecryptToken } from '../../automation/crypto/tokenCrypto';
import { isLiveProduction } from '../../../config/appEnv';

export const analyticsPrisma = prisma;

interface LinkedInCacheEntry {
  data: LinkedInAnalyticsData;
  cachedAt: number;
}

/** Page posts fetched per call (`count` of LinkedIn's posts finder). */
const PAGE_POSTS_COUNT = 20;
/** A forced refresh still reuses page posts fetched this recently, so one sync or CRM refresh fetches them once. */
const POSTS_REUSE_MS = 60 * 1000;

export class LinkedInAnalyticsAdapter implements ILinkedInAnalyticsAdapter {
  private static cache: Record<string, LinkedInCacheEntry> = {};
  private static postsCache: { data: LinkedInPostDetailRow[]; cachedAt: number; oldestModifiedAt: number | null } | null = null;
  private static postsInFlight: Promise<LinkedInPostDetailRow[]> | null = null;
  private static personalCache: Record<string, { data: any; cachedAt: number }> = {};
  private static personalPostsCache: { data: LinkedInPostDetailRow[]; cachedAt: number } | null = null;
  private static resolvedOrgUrn: string | null = null;
  private readonly cacheTtlMs = 60 * 60 * 1000; // 1-hour cache for connected responses

  /**
   * Clears in-memory analytics and posts caches (e.g., upon OAuth connection or disconnect).
   */
  public static clearCache(): void {
    this.cache = {};
    this.postsCache = null;
    this.personalCache = {};
    this.personalPostsCache = null;
    this.resolvedOrgUrn = null;
  }

  /**
   * Resolves the configured organization URN (urn:li:organization:<id>)
   */
  public getOrganizationUrn(connAccountUrn?: string | null): string | null {
    const raw =
      process.env.LINKEDIN_ORGANIZATION_URN?.trim() ||
      process.env.LINKEDIN_ORGANIZATION_ID?.trim() ||
      (connAccountUrn && connAccountUrn.startsWith('urn:li:organization:') ? connAccountUrn.trim() : '') ||
      LinkedInAnalyticsAdapter.resolvedOrgUrn ||
      DEFAULT_LINKEDIN_ORGANIZATION_URN;

    if (!raw) return null;
    if (raw.startsWith('urn:li:organization:')) {
      return raw;
    }
    return `urn:li:organization:${raw}`;
  }

  /**
   * Dynamically resolves the organization URN by vanityName (lioneleersteling) if not set in env
   */
  private async resolveOrganizationUrnFromApi(token: string, connAccountUrn?: string | null): Promise<string | null> {
    const existing = this.getOrganizationUrn(connAccountUrn);
    if (existing && /^urn:li:organization:\d+$/.test(existing)) {
      return existing;
    }

    const vanityName = getLinkedInVanityName();
    const apiVersion = getLinkedInApiVersion();
    const headers = {
      Authorization: `Bearer ${token}`,
      'LinkedIn-Version': apiVersion,
      'X-Restli-Protocol-Version': '2.0.0',
    };

    try {
      const url = `https://api.linkedin.com/rest/organizations?q=vanityName&vanityName=${encodeURIComponent(
        vanityName
      )}`;
      const res = await fetchWithTimeout(url, { headers });
      if (res.ok) {
        const data = (await res.json()) as any;
        const orgId = data?.elements?.[0]?.id;
        if (orgId) {
          const urn = `urn:li:organization:${orgId}`;
          LinkedInAnalyticsAdapter.resolvedOrgUrn = urn;
          return urn;
        }
      }
    } catch {
      // Ignore network lookup failure and try organizationAcls next
    }

    try {
      const aclRes = await fetchWithTimeout('https://api.linkedin.com/rest/organizationAcls?q=roleAssignee', { headers });
      if (aclRes.ok) {
        const aclData = (await aclRes.json()) as any;
        const firstOrgUrn: string | undefined = aclData.elements?.find(
          (el: any) => typeof el.organization === 'string' && el.organization.startsWith('urn:li:organization:')
        )?.organization;
        if (firstOrgUrn) {
          LinkedInAnalyticsAdapter.resolvedOrgUrn = firstOrgUrn;
          return firstOrgUrn;
        }
      }
    } catch {
      // Ignore network lookup failure and fall back to existing
    }

    return existing;
  }

  /**
   * Retrieves active LinkedIn connection from database, differentiated by accountType (Task 8).
   * Supports 'BUSINESS' (Leaders Performance Company Page) and 'PERSONAL' (Lionel Eersteling personal profile).
   */
  private async getActiveConnection(accountType: 'BUSINESS' | 'PERSONAL' = 'BUSINESS') {
    try {
      let conn: any = null;
      if (accountType === 'PERSONAL') {
        // Only Lionel's LinkedIn member row: matching on his name also picked the TikTok or Instagram row.
        conn = await (analyticsPrisma as any).socialAccountConnection.findFirst({
          where: { platform: LINKEDIN_MEMBER_PLATFORM, status: { not: 'DISCONNECTED' } },
        });
      } else {
        conn = await (analyticsPrisma as any).socialAccountConnection.findFirst({
          where: {
            OR: [
              { platform: 'LINKEDIN_PAGE' },
              { accountUrn: { startsWith: 'urn:li:organization:' } },
              { accountName: { contains: 'Leaders', mode: 'insensitive' } },
            ],
          },
          orderBy: { updatedAt: 'desc' },
        });
      }
      if (conn) {
        return {
          ...conn,
          accessToken: safeDecryptToken(conn.accessToken) || conn.accessToken,
          refreshToken: conn.refreshToken ? (safeDecryptToken(conn.refreshToken) || conn.refreshToken) : conn.refreshToken,
        };
      }
      return null;
    } catch (e: any) {
      console.warn('[LinkedInAnalyticsAdapter] Database connection notice:', e?.message);
      return null;
    }
  }

  /**
   * Retrieves organization analytics for a given time window (7d, 30d, 90d, all)
   */
  public async getCompanyAnalytics(range = '7d', forceRefresh = false): Promise<LinkedInAnalyticsData> {
    const win = resolveWindow(range, 1);
    const now = Date.now();
    const cacheKey = win.range;
    const vanityName = getLinkedInVanityName();
    const apiVersion = getLinkedInApiVersion();

    // 1. Serve cached metrics ONLY if connected and within TTL
    if (!forceRefresh && LinkedInAnalyticsAdapter.cache[cacheKey]) {
      const cached = LinkedInAnalyticsAdapter.cache[cacheKey];
      if (cached.data.connected && now - cached.cachedAt < this.cacheTtlMs) {
        return {
          ...cached.data,
          isCached: true,
        };
      }
    }

    const conn = await this.getActiveConnection();
    const envToken =
      process.env.LINKEDIN_PAGE_ACCESS_TOKEN?.trim() ||
      process.env.LINKEDIN_ACCESS_TOKEN?.trim() ||
      '';
    const token = conn?.accessToken || envToken;
    const isTokenValid = Boolean(
      token && (conn?.tokenExpiresAt ? new Date(conn.tokenExpiresAt).getTime() > now : true)
    );

    const orgUrn = isTokenValid
      ? await this.resolveOrganizationUrnFromApi(token, conn?.accountUrn)
      : this.getOrganizationUrn(conn?.accountUrn);

    const isConnected = Boolean(isTokenValid && orgUrn);

    // Item 14: Never cache the "not connected" state so connecting the page shows live data immediately
    if (!isConnected || !orgUrn) {
      delete LinkedInAnalyticsAdapter.cache[cacheKey];
      return {
        organizationId: orgUrn ? orgUrn.replace(/^urn:li:organization:/, '') : null,
        organizationUrn: orgUrn,
        name: 'Leaders Performance',
        vanityName,
        description: null,
        logoUrl: null,
        connected: false,
        followers: null,
        followerGrowth: null,
        followerGrowthFormatted: null,
        impressions: null,
        clicks: null,
        engagementRate: null,
        engagementRateFormatted: null,
        pageViews: null,
        uniquePageViews: null,
        postsInRange: null,
        recentPosts: [],
        range: win.range,
        startDate: win.startDate,
        endDate: win.endDate,
        cachedAt: new Date().toISOString(),
        isCached: false,
        isFallback: false,
      };
    }

    // LinkedIn keeps about 12 months of page statistics, so longer ranges ("All time") cover the last 12 months.
    const [ty, tm, td] = getDubaiTodayString().split('-').map(Number);
    const oldestStatsDate = new Date(Date.UTC(ty - 1, tm - 1, td + 1)).toISOString().slice(0, 10);
    const statsStartDate = win.startDate < oldestStatsDate ? oldestStatsDate : win.startDate;
    const rangeLabel = statsStartDate === win.startDate ? win.range : 'last 12 months';

    const startMs = new Date(`${statsStartDate}T00:00:00Z`).getTime();
    const endMs = new Date(`${win.endDate}T23:59:59Z`).getTime();
    const headers = {
      Authorization: `Bearer ${token}`,
      'LinkedIn-Version': apiVersion,
      'X-Restli-Protocol-Version': '2.0.0',
    };

    try {
      // A statistics call LinkedIn answered; with none, LinkedIn failed and the result must not look live.
      let statsAnswered = false;
      let lastStatsStatus: number | null = null;
      const noteStats = (res: Response) => {
        if (res.ok) statsAnswered = true;
        else lastStatsStatus = res.status;
      };

      // 2. Fetch Follower Statistics & Network Size (Total Followers + Growth)
      let followers: number | null = null;
      let followerGrowth: number | null = null;

      try {
        const followerStatsUrl = `https://api.linkedin.com/rest/organizationalEntityFollowerStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(
          orgUrn
        )}&timeIntervals=(timeGranularityType:DAY,timeRange:(start:${startMs},end:${endMs}))`;

        const fRes = await fetchWithTimeout(followerStatsUrl, { headers });
        noteStats(fRes);
        if (fRes.ok) {
          const fData = (await fRes.json()) as any;
          let netGains = 0;
          let hasGains = false;

          for (const item of fData.elements || []) {
            const gains = item.followerGains;
            if (gains) {
              const organic = gains.organicFollowerGain || 0;
              const paid = gains.paidFollowerGain || 0;
              netGains += organic + paid;
              hasGains = true;
            }
          }
          if (hasGains) followerGrowth = netGains;
        }

        // Also fetch total followers from networkSizes
        const networkUrl = `https://api.linkedin.com/v2/networkSizes/${encodeURIComponent(
          orgUrn
        )}?edgeType=CompanyFollowedByMember`;
        const netRes = await fetchWithTimeout(networkUrl, {
          headers: { Authorization: `Bearer ${token}` },
        });
        noteStats(netRes);

        if (netRes.ok) {
          const netData = (await netRes.json()) as any;
          if (typeof netData.firstDegreeSize === 'number') {
            followers = netData.firstDegreeSize;
          }
        }
      } catch (err: any) {
        console.warn('[LinkedInAnalyticsAdapter] Follower stats notice:', err?.message);
      }

      // 3. Fetch Share Statistics (Impressions, Clicks, Engagement Rate)
      // Item 12: Use totalShareStatistics.engagement (or properly parenthesized fallback)
      let impressions: number | null = null;
      let clicks: number | null = null;
      let engagementRate: number | null = null;

      try {
        const shareStatsUrl = `https://api.linkedin.com/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(
          orgUrn
        )}&timeIntervals=(timeGranularityType:DAY,timeRange:(start:${startMs},end:${endMs}))`;

        const sRes = await fetchWithTimeout(shareStatsUrl, { headers });
        noteStats(sRes);
        if (sRes.ok) {
          const sData = (await sRes.json()) as any;
          const elements = sData.elements || [];
          let totalImp = 0;
          let totalClicks = 0;
          let totalInteractions = 0;
          let weightedEngagementSum = 0;
          let hasEngagementField = false;
          let hasStats = false;

          for (const item of elements) {
            const stats = item.totalShareStatistics;
            if (stats) {
              // Prioritize LinkedIn total impressionCount; fallback to uniqueImpressionsCount only if missing
              const imp = stats.impressionCount ?? stats.uniqueImpressionsCount ?? 0;
              const clk = stats.clickCount || 0;
              const likes = stats.likeCount || 0;
              const comments = stats.commentCount || 0;
              const shares = stats.shareCount || 0;

              totalImp += imp;
              totalClicks += clk;
              totalInteractions += likes + comments + shares;

              if (typeof stats.engagement === 'number') {
                hasEngagementField = true;
                weightedEngagementSum += imp > 0 ? stats.engagement * imp : stats.engagement;
              }
              hasStats = true;
            }
          }

          if (hasStats) {
            impressions = totalImp;
            clicks = totalClicks;
            if (
              elements.length === 1 &&
              typeof elements[0]?.totalShareStatistics?.engagement === 'number'
            ) {
              engagementRate = parseFloat((elements[0].totalShareStatistics.engagement * 100).toFixed(2));
            } else if (hasEngagementField && impressions > 0) {
              engagementRate = parseFloat(((weightedEngagementSum / impressions) * 100).toFixed(2));
            } else if (impressions > 0) {
              engagementRate = parseFloat((((totalClicks + totalInteractions) / impressions) * 100).toFixed(2));
            }
          }
        }
      } catch (err: any) {
        console.warn('[LinkedInAnalyticsAdapter] Share stats notice:', err?.message);
      }

      // 4. Fetch Page Statistics (Page Views & Unique Visitors)
      let pageViews: number | null = null;
      let uniquePageViews: number | null = null;

      try {
        const pageStatsUrl = `https://api.linkedin.com/rest/organizationPageStatistics?q=organization&organization=${encodeURIComponent(
          orgUrn
        )}&timeIntervals=(timeGranularityType:DAY,timeRange:(start:${startMs},end:${endMs}))`;

        const pRes = await fetchWithTimeout(pageStatsUrl, { headers });
        noteStats(pRes);
        if (pRes.ok) {
          const pData = (await pRes.json()) as any;
          let views = 0;
          let uViews = 0;
          let hasPageStats = false;

          for (const item of pData.elements || []) {
            const v = item.views?.allPageViews;
            if (v) {
              views += v.pageViews || 0;
              uViews += v.uniquePageViews || 0;
              hasPageStats = true;
            }
          }

          if (hasPageStats) {
            pageViews = views;
            uniquePageViews = uViews;
          }
        }
      } catch (err: any) {
        console.warn('[LinkedInAnalyticsAdapter] Page stats notice:', err?.message);
      }

      if (!statsAnswered) {
        throw new Error(
          `LinkedIn answered none of the page statistics calls${lastStatsStatus ? ` (last HTTP ${lastStatsStatus})` : ''}`
        );
      }

      // 5. Fetch Page Posts to derive postsInRange (null when the posts failed, or when the fetched posts may not
      // reach back to the start of the range)
      let recentPosts: LinkedInPostDetailRow[] = [];
      let postsInRange: number | null = null;
      try {
        recentPosts = await this.getPosts(forceRefresh);
        const oldestModifiedAt = LinkedInAnalyticsAdapter.postsCache?.oldestModifiedAt ?? null;
        const coversRange =
          recentPosts.length < PAGE_POSTS_COUNT ||
          (oldestModifiedAt !== null && formatDubaiDateString(new Date(oldestModifiedAt)) < win.startDate);
        if (coversRange) {
          postsInRange = recentPosts.filter((p) => {
            const pDate = p.publishedAt ? formatDubaiDateString(p.publishedAt) : '';
            return pDate >= win.startDate && pDate <= win.endDate;
          }).length;
        }
      } catch (postsErr: any) {
        console.warn('[LinkedInAnalyticsAdapter] Page posts notice:', postsErr?.message);
      }

      const result: LinkedInAnalyticsData = {
        organizationId: orgUrn.replace(/^urn:li:organization:/, ''),
        organizationUrn: orgUrn,
        name: conn?.accountName || 'Leaders Performance',
        vanityName,
        description: 'Strategic Growth Partner | Executive Coaching, High-Performance Systems & Sovereign Leadership.',
        logoUrl: conn?.profilePictureUrl || null,
        connected: true,
        followers,
        followerGrowth,
        followerGrowthFormatted:
          followerGrowth !== null ? (followerGrowth >= 0 ? `+${followerGrowth}` : `${followerGrowth}`) : null,
        impressions,
        clicks,
        engagementRate,
        engagementRateFormatted: engagementRate !== null ? `${engagementRate}%` : null,
        pageViews,
        uniquePageViews,
        postsInRange,
        recentPosts: recentPosts.slice(0, 10),
        range: win.range,
        rangeLabel,
        startDate: statsStartDate,
        endDate: win.endDate,
        cachedAt: new Date().toISOString(),
        isCached: false,
        isFallback: false,
      };

      LinkedInAnalyticsAdapter.cache[cacheKey] = {
        data: result,
        cachedAt: now,
      };

      // Persist updated followersCount, lastSyncAt, and analytics snapshot to DB (shared DB: the live backend only)
      try {
        if (!isLiveProduction()) return result;
        if (conn) {
          await analyticsPrisma.socialAccountConnection?.update?.({
            where: { platform: LINKEDIN_PAGE_PLATFORM },
            data: {
              followersCount: typeof followers === 'number' ? followers : conn.followersCount ?? 0,
              lastSyncAt: new Date(),
              status: 'HEALTHY',
            },
          });
        }
        await analyticsPrisma.systemConfig?.upsert?.({
          where: { key: `linkedin_analytics_snapshot_${win.range}` },
          update: {
            value: result as any,
            description: `Cached LinkedIn Company Page analytics snapshot (${win.range})`,
          },
          create: {
            key: `linkedin_analytics_snapshot_${win.range}`,
            value: result as any,
            description: `Cached LinkedIn Company Page analytics snapshot (${win.range})`,
          },
        });
      } catch {
        // Non-blocking DB snapshot persistence
      }

      return result;
    } catch (err: any) {
      await LiveErrorBoundary.logUpstreamError('LINKEDIN' as any, 'getCompanyAnalytics', err);
      if (LinkedInAnalyticsAdapter.cache[cacheKey] && LinkedInAnalyticsAdapter.cache[cacheKey].data.connected) {
        return {
          ...LinkedInAnalyticsAdapter.cache[cacheKey].data,
          isCached: true,
          isFallback: true,
          isStale: true,
          error: err?.message,
        };
      }

      return {
        organizationId: orgUrn ? orgUrn.replace(/^urn:li:organization:/, '') : null,
        organizationUrn: orgUrn,
        name: 'Leaders Performance',
        vanityName,
        description: null,
        logoUrl: null,
        connected: isConnected,
        followers: null,
        followerGrowth: null,
        followerGrowthFormatted: null,
        impressions: null,
        clicks: null,
        engagementRate: null,
        engagementRateFormatted: null,
        pageViews: null,
        uniquePageViews: null,
        postsInRange: null,
        recentPosts: [],
        range: win.range,
        startDate: win.startDate,
        endDate: win.endDate,
        cachedAt: new Date().toISOString(),
        isCached: false,
        isFallback: true,
        error: err?.message,
      };
    }
  }

  /**
   * Retrieves personal profile analytics for Mr. Lionel (Task 8).
   * Follower count (first-degree connections / followers) + post engagements.
   */
  public async getPersonalAnalytics(range = '7d', forceRefresh = false): Promise<any> {
    const win = resolveWindow(range, 1);
    const now = Date.now();
    const cached = LinkedInAnalyticsAdapter.personalCache[win.range];
    if (!forceRefresh && cached && now - cached.cachedAt < this.cacheTtlMs) {
      return { ...cached.data, isCached: true };
    }

    const conn = await this.getActiveConnection('PERSONAL');
    const token = conn?.accessToken || process.env.LINKEDIN_ACCESS_TOKEN || '';
    const isTokenValid = Boolean(
      token && (conn?.tokenExpiresAt ? new Date(conn.tokenExpiresAt).getTime() > now : true)
    );

    let followers: number | null = conn?.followersCount ?? null;
    let impressions: number | null = null;
    let membersReached: number | null = null;
    let reactions: number | null = null;
    let comments: number | null = null;
    let reshares: number | null = null;
    let dailyImpressions: Array<{ date: string; count: number }> = [];
    let postCount = 0;
    let answered = false;

    if (isTokenValid && token) {
      const apiVersion = getLinkedInApiVersion();
      const headers = {
        Authorization: `Bearer ${token}`,
        'LinkedIn-Version': apiVersion,
        'X-Restli-Protocol-Version': '2.0.0',
      };

      // 1. Follower count
      try {
        const countUrl = 'https://api.linkedin.com/rest/memberFollowersCount?q=me';
        const countRes = await fetchWithTimeout(countUrl, { headers });
        if (countRes.ok) {
          answered = true;
          const countData = (await countRes.json()) as any;
          const directCount = countData?.elements?.[0]?.memberFollowersCount;
          if (typeof directCount === 'number') {
            followers = directCount;
          }
        }
      } catch (err: any) {
        console.warn('[LinkedInAnalyticsAdapter] memberFollowersCount notice:', err?.message);
      }

      if (followers == null && conn?.accountUrn) {
        try {
          const netUrl = `https://api.linkedin.com/v2/networkSizes/${encodeURIComponent(
            conn.accountUrn
          )}?edgeType=MemberFollowedByMember`;
          const netRes = await fetchWithTimeout(netUrl, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (netRes.ok) {
            const netData = (await netRes.json()) as any;
            if (typeof netData.firstDegreeSize === 'number') {
              followers = netData.firstDegreeSize;
            }
          }
        } catch {
          // ignore
        }
      }

      // 2. Creator lifetime post analytics (r_member_postAnalytics)
      const metricTypes = [
        { type: 'IMPRESSION', assign: (c: number) => { impressions = c; } },
        { type: 'MEMBERS_REACHED', assign: (c: number) => { membersReached = c; } },
        { type: 'REACTION', assign: (c: number) => { reactions = c; } },
        { type: 'COMMENT', assign: (c: number) => { comments = c; } },
        { type: 'RESHARE', assign: (c: number) => { reshares = c; } },
      ];

      await Promise.all(
        metricTypes.map(async ({ type, assign }) => {
          try {
            const url = `https://api.linkedin.com/rest/memberCreatorPostAnalytics?q=me&queryType=${type}&aggregation=TOTAL`;
            const res = await fetchWithTimeout(url, { headers });
            if (res.ok) {
              answered = true;
              const d = (await res.json()) as any;
              const count = d?.elements?.[0]?.count;
              if (typeof count === 'number') assign(count);
            }
          } catch {
            // non-blocking
          }
        })
      );

      // 3. Daily impressions history
      try {
        const dailyUrl =
          'https://api.linkedin.com/rest/memberCreatorPostAnalytics?q=me&queryType=IMPRESSION&aggregation=DAILY';
        const dRes = await fetchWithTimeout(dailyUrl, { headers });
        if (dRes.ok) {
          const dData = (await dRes.json()) as any;
          if (Array.isArray(dData?.elements)) {
            dailyImpressions = dData.elements
              .map((el: any) => {
                const s = el.dateRange?.start;
                const dStr = s
                  ? `${s.year}-${String(s.month).padStart(2, '0')}-${String(s.day).padStart(2, '0')}`
                  : '';
                return { date: dStr, count: el.count || 0 };
              })
              .filter((p: any) => p.date)
              .slice(-30);
          }
        }
      } catch {
        // non-blocking
      }
    }

    try {
      const posts = await (analyticsPrisma as any).socialPost.findMany({
        where: {
          platform: 'LINKEDIN',
          status: 'PUBLISHED',
        },
      });
      postCount = posts.length;
    } catch {
      // fallback
    }

    const totalInteractions = (reactions ?? 0) + (comments ?? 0) + (reshares ?? 0);
    const engagementRate =
      typeof impressions === 'number' && impressions > 0
        ? parseFloat(((totalInteractions / impressions) * 100).toFixed(2))
        : null;

    const result = {
      accountType: 'PERSONAL',
      profileUrn: conn?.accountUrn || 'urn:li:person:lionel-eersteling',
      name: conn?.accountName || 'Lionel Eersteling',
      connected: Boolean(conn && isTokenValid),
      followers,
      impressions,
      membersReached,
      reactions,
      comments,
      reshares,
      totalInteractions: totalInteractions > 0 ? totalInteractions : null,
      engagementRate,
      dailyImpressions,
      postCount,
      range: win.range,
      startDate: win.startDate,
      endDate: win.endDate,
    };

    // Cached like the company page, but only when LinkedIn answered: a failed read is retried on the next request.
    if (result.connected && answered) {
      LinkedInAnalyticsAdapter.personalCache[win.range] = { data: result, cachedAt: now };
    }
    return result;
  }

  /**
   * Retrieves the company page's recent posts with per-post performance metrics (newest first).
   * Item 10: Returns ONLY posts read from the LinkedIn page (never falls back to DB posts).
   * Item 11: Populates per-post impressions, clicks, reactions, comments, reposts, and engagementRate
   * via organizationalEntityShareStatistics with shares/ugcPosts params.
   */
  public async getPosts(forceRefresh = false): Promise<LinkedInPostDetailRow[]> {
    const now = Date.now();

    if (
      LinkedInAnalyticsAdapter.postsCache &&
      now - LinkedInAnalyticsAdapter.postsCache.cachedAt < (forceRefresh ? POSTS_REUSE_MS : this.cacheTtlMs)
    ) {
      return LinkedInAnalyticsAdapter.postsCache.data;
    }

    // Callers at the same moment (the sync job's ranges, a CRM tab) share one request to LinkedIn.
    if (!LinkedInAnalyticsAdapter.postsInFlight) {
      LinkedInAnalyticsAdapter.postsInFlight = this.fetchPosts(now).finally(() => {
        LinkedInAnalyticsAdapter.postsInFlight = null;
      });
    }
    return LinkedInAnalyticsAdapter.postsInFlight;
  }

  /** Throws when the page isn't connected or LinkedIn fails, so a failure never reads as "no posts". */
  private async fetchPosts(now: number): Promise<LinkedInPostDetailRow[]> {
    const conn = await this.getActiveConnection();
    const envToken =
      process.env.LINKEDIN_PAGE_ACCESS_TOKEN?.trim() ||
      process.env.LINKEDIN_ACCESS_TOKEN?.trim() ||
      '';
    const token = conn?.accessToken || envToken;
    const isTokenValid = Boolean(
      token && (conn?.tokenExpiresAt ? new Date(conn.tokenExpiresAt).getTime() > now : true)
    );

    if (!isTokenValid) {
      throw new Error('The LinkedIn company page is not connected (no valid access token).');
    }

    const orgUrn = await this.resolveOrganizationUrnFromApi(token, conn?.accountUrn);
    if (!orgUrn) {
      throw new Error('The LinkedIn organization for the company page could not be resolved.');
    }

    const apiVersion = getLinkedInApiVersion();
    const headers = {
      Authorization: `Bearer ${token}`,
      'LinkedIn-Version': apiVersion,
      'X-Restli-Protocol-Version': '2.0.0',
    };

    try {
      // 1. Query organization posts via LinkedIn REST API
      const postsUrl = `https://api.linkedin.com/rest/posts?author=${encodeURIComponent(
        orgUrn
      )}&q=author&count=${PAGE_POSTS_COUNT}&sortBy=LAST_MODIFIED`;

      const postsRows: LinkedInPostDetailRow[] = [];
      // The least recently modified post fetched: older posts weren't fetched (lets callers tell whether a range is covered).
      let oldestModifiedAt: number | null = null;
      const noteModified = (time: unknown) => {
        if (typeof time === 'number' && (oldestModifiedAt === null || time < oldestModifiedAt)) oldestModifiedAt = time;
      };
      const res = await fetchWithTimeout(postsUrl, { headers });

      if (res.ok) {
        const data = (await res.json()) as any;
        for (const item of data.elements || []) {
          const postUrn = String(item.id || '').trim();
          if (!postUrn.startsWith('urn:li:')) continue;
          noteModified(item.lastModifiedAt);

          const commentary = item.commentary || item.title || '';
          const publishedAt = item.publishedAt ? new Date(item.publishedAt).toISOString() : new Date().toISOString();
          const cleanUrl = `https://www.linkedin.com/feed/update/${encodeURIComponent(postUrn)}`;

          postsRows.push({
            id: postUrn,
            urn: postUrn,
            title: item.title || (commentary.length > 60 ? `${commentary.substring(0, 57)}...` : commentary),
            text: commentary,
            publishedAt,
            mediaUrl: item.content?.article?.thumbnail || item.content?.media?.id || null,
            mediaType: item.content?.media ? 'image' : item.content?.article ? 'article' : 'text',
            impressions: null,
            clicks: null,
            reactions: null,
            comments: null,
            reposts: null,
            engagementRate: null,
            engagementRateFormatted: null,
            url: cleanUrl,
          });
        }
      } else {
        // Fallback to UGC Posts API for the organization page
        const ugcUrl = `https://api.linkedin.com/v2/ugcPosts?q=authors&authors=List(${encodeURIComponent(
          orgUrn
        )})&count=${PAGE_POSTS_COUNT}`;
        const ugcRes = await fetchWithTimeout(ugcUrl, {
          headers: {
            Authorization: `Bearer ${token}`,
            'LinkedIn-Version': apiVersion,
            'X-Restli-Protocol-Version': '2.0.0',
          },
        });

        if (ugcRes.ok) {
          const ugcData = (await ugcRes.json()) as any;
          for (const item of ugcData.elements || []) {
            const postUrn = String(item.id || '').trim();
            if (!postUrn.startsWith('urn:li:')) continue;
            noteModified(item.lastModified?.time);

            const shareContent = item.specificContent?.['com.linkedin.ugc.ShareContent'];
            const text = shareContent?.shareCommentary?.text || '';
            const createdAt = item.created?.time ? new Date(item.created.time).toISOString() : new Date().toISOString();

            postsRows.push({
              id: postUrn,
              urn: postUrn,
              title: text.length > 60 ? `${text.substring(0, 57)}...` : text,
              text,
              publishedAt: createdAt,
              mediaUrl: shareContent?.media?.[0]?.originalUrl || null,
              mediaType: shareContent?.shareMediaCategory || 'text',
              impressions: null,
              clicks: null,
              reactions: null,
              comments: null,
              reposts: null,
              engagementRate: null,
              engagementRateFormatted: null,
              url: `https://www.linkedin.com/feed/update/${encodeURIComponent(postUrn)}`,
            });
          }
        } else {
          throw new Error(`LinkedIn page posts returned HTTP ${res.status} (ugcPosts HTTP ${ugcRes.status})`);
        }
      }

      if (postsRows.length === 0) {
        return [];
      }

      // 2. Item 11: Fetch per-post statistics via organizationalEntityShareStatistics with shares / ugcPosts params
      await this.enrichPostsWithShareStatistics(orgUrn, postsRows, headers);

      // 3. Fallback to Content Calendar posts if LinkedIn API returned 0 posts
      if (postsRows.length === 0) {
        try {
          const crmPosts = await (analyticsPrisma as any).post.findMany({
            where: { platform: 'LINKEDIN' },
            include: { contentItem: true },
            orderBy: { scheduledAt: 'desc' },
            take: 30,
          });
          for (const p of crmPosts) {
            const ch = (p.contentItem?.channelRaw || '').toLowerCase();
            if (!ch.includes('business') && !ch.includes('company')) continue;
            const text = p.caption || p.contentItem?.subject || p.title;
            if (!text) continue;
            const u = p.platformPostId || `urn:li:post:${p.id}`;
            postsRows.push({
              id: u,
              urn: u,
              title: p.title || p.contentItem?.subject || (text.length > 60 ? `${text.substring(0, 57)}...` : text),
              text,
              publishedAt: p.publishedAt
                ? new Date(p.publishedAt).toISOString()
                : new Date(p.scheduledAt).toISOString(),
              mediaUrl: null,
              mediaType: 'article',
              impressions: null,
              clicks: null,
              reactions: null,
              comments: null,
              reposts: null,
              engagementRate: null,
              engagementRateFormatted: null,
              url:
                p.platformUrl ||
                (p.platformPostId && p.platformPostId.startsWith('urn:li:')
                  ? `https://www.linkedin.com/feed/update/${encodeURIComponent(p.platformPostId)}`
                  : undefined),
            });
          }
        } catch {
          // ignore
        }
      }

      postsRows.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

      LinkedInAnalyticsAdapter.postsCache = {
        data: postsRows,
        cachedAt: now,
        oldestModifiedAt,
      };

      return postsRows;
    } catch (err: any) {
      console.warn('[LinkedInAnalyticsAdapter] getPosts notice:', err?.message);
      throw err;
    }
  }

  /**
   * Queries organizationalEntityShareStatistics with shares=List(...) and ugcPosts=List(...)
   * to populate per-post impressions, clicks, reactions, comments, reposts, and engagementRate.
   */
  private async enrichPostsWithShareStatistics(
    orgUrn: string,
    postsRows: LinkedInPostDetailRow[],
    headers: Record<string, string>
  ): Promise<void> {
    try {
      const shareUrns = postsRows
        .map((p) => p.urn)
        .filter((urn) => urn.startsWith('urn:li:share:'));
      const ugcPostUrns = postsRows
        .map((p) => p.urn)
        .filter((urn) => urn.startsWith('urn:li:ugcPost:'));

      if (shareUrns.length === 0 && ugcPostUrns.length === 0) {
        return;
      }

      const params: string[] = [
        'q=organizationalEntity',
        `organizationalEntity=${encodeURIComponent(orgUrn)}`,
      ];
      if (shareUrns.length > 0) {
        params.push(`shares=List(${shareUrns.map((u) => encodeURIComponent(u)).join(',')})`);
      }
      if (ugcPostUrns.length > 0) {
        params.push(`ugcPosts=List(${ugcPostUrns.map((u) => encodeURIComponent(u)).join(',')})`);
      }

      const statsUrl = `https://api.linkedin.com/rest/organizationalEntityShareStatistics?${params.join('&')}`;
      const statsRes = await fetchWithTimeout(statsUrl, { headers });
      if (!statsRes.ok) {
        return;
      }

      const statsData = (await statsRes.json()) as any;
      const statsByUrn = new Map<string, any>();

      for (const el of statsData.elements || []) {
        const urn = el.share || el.ugcPost;
        if (urn && el.totalShareStatistics) {
          statsByUrn.set(urn, el.totalShareStatistics);
        }
      }

      for (const post of postsRows) {
        const st = statsByUrn.get(post.urn);
        if (!st) continue;

        const impressions =
          typeof st.impressionCount === 'number'
            ? st.impressionCount
            : typeof st.uniqueImpressionsCount === 'number'
            ? st.uniqueImpressionsCount
            : 0;
        const clicks = typeof st.clickCount === 'number' ? st.clickCount : 0;
        const reactions = typeof st.likeCount === 'number' ? st.likeCount : 0;
        const comments = typeof st.commentCount === 'number' ? st.commentCount : 0;
        const reposts = typeof st.shareCount === 'number' ? st.shareCount : 0;

        let engagementRate: number | null = null;
        if (typeof st.engagement === 'number') {
          engagementRate = parseFloat((st.engagement * 100).toFixed(2));
        } else if (impressions > 0) {
          engagementRate = parseFloat((((clicks + reactions + comments + reposts) / impressions) * 100).toFixed(2));
        }

        post.impressions = impressions;
        post.clicks = clicks;
        post.reactions = reactions;
        post.comments = comments;
        post.reposts = reposts;
        post.engagementRate = engagementRate;
        post.engagementRateFormatted = engagementRate !== null ? `${engagementRate}%` : null;
      }
    } catch (err: any) {
      console.warn('[LinkedInAnalyticsAdapter] Per-post share statistics notice:', err?.message);
    }
  }

  /**
   * Retrieves Lionel's personal posts with live creator performance metrics (impressions, reactions, comments, clicks)
   * via Community Management API (posts?author= & memberCreatorPostAnalytics).
   */
  public async getPersonalPosts(forceRefresh = false): Promise<LinkedInPostDetailRow[]> {
    const now = Date.now();
    const cached = LinkedInAnalyticsAdapter.personalPostsCache;
    if (!forceRefresh && cached && now - cached.cachedAt < this.cacheTtlMs) {
      return cached.data;
    }

    const conn = await this.getActiveConnection('PERSONAL');
    const token = conn?.accessToken;
    const isTokenValid = Boolean(
      token && (conn?.tokenExpiresAt ? new Date(conn.tokenExpiresAt).getTime() > now : true)
    );

    if (!isTokenValid || !conn?.accountUrn) {
      throw new Error('Lionel’s LinkedIn profile is not connected (no valid access token).');
    }

    const apiVersion = getLinkedInApiVersion();
    const headers = {
      Authorization: `Bearer ${token}`,
      'LinkedIn-Version': apiVersion,
      'X-Restli-Protocol-Version': '2.0.0',
    };

    try {
      const postsRows: LinkedInPostDetailRow[] = [];
      let apiAnswered = false;

      // 1. Try /rest/posts with viewContext=AUTHOR
      let res = await fetchWithTimeout(
        `https://api.linkedin.com/rest/posts?author=${encodeURIComponent(
          conn.accountUrn
        )}&q=author&viewContext=AUTHOR&count=20&sortBy=LAST_MODIFIED`,
        { headers }
      );

      // If viewContext=AUTHOR failed, try plain author finder
      if (!res.ok) {
        res = await fetchWithTimeout(
          `https://api.linkedin.com/rest/posts?author=${encodeURIComponent(
            conn.accountUrn
          )}&q=author&count=20&sortBy=LAST_MODIFIED`,
          { headers }
        );
      }

      if (res.ok) {
        apiAnswered = true;
        const data = (await res.json()) as any;
        for (const item of data.elements || []) {
          const postUrn = String(item.id || '').trim();
          if (!postUrn.startsWith('urn:li:')) continue;

          const commentary = item.commentary || item.title || '';
          const publishedAt = item.publishedAt ? new Date(item.publishedAt).toISOString() : new Date().toISOString();
          const cleanUrl = `https://www.linkedin.com/feed/update/${encodeURIComponent(postUrn)}`;

          postsRows.push({
            id: postUrn,
            urn: postUrn,
            title: item.title || (commentary.length > 60 ? `${commentary.substring(0, 57)}...` : commentary),
            text: commentary,
            publishedAt,
            mediaUrl: item.content?.article?.thumbnail || item.content?.media?.id || null,
            mediaType: item.content?.media ? 'image' : item.content?.article ? 'article' : 'text',
            impressions: null,
            clicks: null,
            reactions: null,
            comments: null,
            reposts: null,
            engagementRate: null,
            engagementRateFormatted: null,
            url: cleanUrl,
          });
        }
      } else {
        const errText = await res.text().catch(() => '');
        console.warn('[LinkedInAnalyticsAdapter] /rest/posts personal query notice:', res.status, errText);

        // 2. Fallback to /v2/ugcPosts
        try {
          const ugcRes = await fetchWithTimeout(
            `https://api.linkedin.com/v2/ugcPosts?q=authors&authors=List(${encodeURIComponent(conn.accountUrn)})&count=20`,
            { headers: { Authorization: `Bearer ${token}`, 'X-Restli-Protocol-Version': '2.0.0' } }
          );
          if (ugcRes.ok) {
            apiAnswered = true;
            const ugcData = (await ugcRes.json()) as any;
            for (const item of ugcData.elements || []) {
              const postUrn = String(item.id || '').trim();
              if (!postUrn.startsWith('urn:li:')) continue;
              const shareContent = item.specificContent?.['com.linkedin.ugc.ShareContent'];
              const text = shareContent?.shareCommentary?.text || '';
              const createdAt = item.created?.time ? new Date(item.created.time).toISOString() : new Date().toISOString();
              postsRows.push({
                id: postUrn,
                urn: postUrn,
                title: text.length > 60 ? `${text.substring(0, 57)}...` : text,
                text,
                publishedAt: createdAt,
                mediaUrl: shareContent?.media?.[0]?.originalUrl || null,
                mediaType: shareContent?.shareMediaCategory || 'text',
                impressions: null,
                clicks: null,
                reactions: null,
                comments: null,
                reposts: null,
                engagementRate: null,
                engagementRateFormatted: null,
                url: `https://www.linkedin.com/feed/update/${encodeURIComponent(postUrn)}`,
              });
            }
          }
        } catch (ugcErr: any) {
          console.warn('[LinkedInAnalyticsAdapter] /v2/ugcPosts notice:', ugcErr?.message);
        }

        // 3. Fallback to /v2/shares
        if (postsRows.length === 0) {
          try {
            const sharesRes = await fetchWithTimeout(
              `https://api.linkedin.com/v2/shares?q=owners&owners=List(${encodeURIComponent(conn.accountUrn)})&count=20`,
              { headers: { Authorization: `Bearer ${token}`, 'X-Restli-Protocol-Version': '2.0.0' } }
            );
            if (sharesRes.ok) {
              apiAnswered = true;
              const sData = (await sharesRes.json()) as any;
              for (const item of sData.elements || []) {
                const postUrn = String(item.id || '').trim();
                const text = item.text?.text || '';
                const createdAt = item.created?.time ? new Date(item.created.time).toISOString() : new Date().toISOString();
                postsRows.push({
                  id: postUrn,
                  urn: `urn:li:share:${postUrn}`,
                  title: text.length > 60 ? `${text.substring(0, 57)}...` : text,
                  text,
                  publishedAt: createdAt,
                  mediaUrl: null,
                  mediaType: 'text',
                  impressions: null,
                  clicks: null,
                  reactions: null,
                  comments: null,
                  reposts: null,
                  engagementRate: null,
                  engagementRateFormatted: null,
                  url: `https://www.linkedin.com/feed/update/urn:li:share:${encodeURIComponent(postUrn)}`,
                });
              }
            }
          } catch {
            // ignore
          }
        }
      }

      // Rows read from LinkedIn come first; the DB rows merged below carry their own numbers (or none).
      const apiRows = postsRows.slice();

      // 4. Merge published socialPost records from DB
      try {
        const localPosts = await (analyticsPrisma as any).socialPost.findMany({
          where: {
            platform: 'LINKEDIN',
          },
          orderBy: { createdAt: 'desc' },
          take: 20,
        });
        const existingUrns = new Set(postsRows.map((p) => p.urn));
        for (const lp of localPosts) {
          const u = lp.platformPostId || lp.id;
          if (!existingUrns.has(u)) {
            const body = lp.body || lp.hook || lp.title || '';
            const m = lp.metrics && typeof lp.metrics === 'object' ? lp.metrics : {};
            postsRows.push({
              id: u,
              urn: u,
              title: lp.title || (body.length > 60 ? `${body.substring(0, 57)}...` : body) || 'LinkedIn Post',
              text: body,
              publishedAt: lp.publishedAt
                ? new Date(lp.publishedAt).toISOString()
                : new Date(lp.createdAt).toISOString(),
              mediaUrl: lp.mediaUrl || null,
              mediaType: lp.mediaType || 'text',
              impressions: typeof m.impressions === 'number' ? m.impressions : null,
              clicks: typeof m.clicks === 'number' ? m.clicks : null,
              reactions: typeof m.reactions === 'number' ? m.reactions : null,
              comments: typeof m.comments === 'number' ? m.comments : null,
              reposts: typeof m.reposts === 'number' ? m.reposts : null,
              engagementRate: null,
              engagementRateFormatted: null,
              url:
                lp.platformPostUrl ||
                (lp.platformPostId && lp.platformPostId.startsWith('urn:li:')
                  ? `https://www.linkedin.com/feed/update/${encodeURIComponent(lp.platformPostId)}`
                  : undefined),
            });
            existingUrns.add(u);
          }
        }
      } catch {
        // ignore
      }

      // 4b. Merge LinkedIn posts from Content Calendar (Post model)
      try {
        const crmCalendarPosts = await (analyticsPrisma as any).post.findMany({
          where: { platform: 'LINKEDIN' },
          include: { contentItem: true },
          orderBy: { scheduledAt: 'desc' },
          take: 30,
        });
        const existingUrns = new Set(postsRows.map((p) => p.urn));
        for (const p of crmCalendarPosts) {
          const ch = (p.contentItem?.channelRaw || '').toLowerCase();
          // Exclude company page rows from personal profile view
          if (ch.includes('business') || ch.includes('company')) continue;
          const text = p.caption || p.contentItem?.subject || p.title;
          if (!text) continue;
          const u = p.platformPostId || `urn:li:post:${p.id}`;
          if (!existingUrns.has(u)) {
            postsRows.push({
              id: u,
              urn: u,
              title: p.title || p.contentItem?.subject || (text.length > 60 ? `${text.substring(0, 57)}...` : text),
              text,
              publishedAt: p.publishedAt
                ? new Date(p.publishedAt).toISOString()
                : new Date(p.scheduledAt).toISOString(),
              mediaUrl: null,
              mediaType: 'article',
              impressions: null,
              clicks: null,
              reactions: null,
              comments: null,
              reposts: null,
              engagementRate: null,
              engagementRateFormatted: null,
              url:
                p.platformUrl ||
                (p.platformPostId && p.platformPostId.startsWith('urn:li:')
                  ? `https://www.linkedin.com/feed/update/${encodeURIComponent(p.platformPostId)}`
                  : undefined),
            });
            existingUrns.add(u);
          }
        }
      } catch (crmErr: any) {
        console.warn('[LinkedInAnalyticsAdapter] CRM Post query notice:', crmErr?.message);
      }

      // 5. Populate personal creator metrics if available (memberCreatorPostAnalytics & socialMetadata),
      // for every row read from LinkedIn, five posts at a time
      for (let i = 0; i < apiRows.length; i += 5) {
        await Promise.all(
          apiRows.slice(i, i + 5).map(async (row) => {
            if (!row.urn || !row.urn.startsWith('urn:li:')) return;
            try {
              // A. Social metadata (reactions, comments)
              try {
                const metaRes = await fetchWithTimeout(
                  `https://api.linkedin.com/rest/socialMetadata/${encodeURIComponent(row.urn)}`,
                  { headers }
                );
                if (metaRes.ok) {
                  const metaData = (await metaRes.json()) as any;
                  let rxCount = 0;
                  if (metaData?.reactionSummaries && typeof metaData.reactionSummaries === 'object') {
                    for (const val of Object.values(metaData.reactionSummaries) as any[]) {
                      rxCount += typeof val?.count === 'number' ? val.count : 0;
                    }
                  }
                  row.reactions = rxCount;
                  row.comments =
                    typeof metaData?.commentSummary?.count === 'number' ? metaData.commentSummary.count : 0;
                }
              } catch {}

              // B. Creator post analytics (impressions, reshares)
              const types = ['IMPRESSION', 'RESHARE'];
              const entityTuple = row.urn.startsWith('urn:li:share:')
                ? `(share:${encodeURIComponent(row.urn)})`
                : row.urn.startsWith('urn:li:ugcPost:')
                ? `(ugcPost:${encodeURIComponent(row.urn)})`
                : encodeURIComponent(row.urn);

              for (const t of types) {
                try {
                  const caUrl = `https://api.linkedin.com/rest/memberCreatorPostAnalytics?q=entity&entity=${entityTuple}&queryType=${t}&aggregation=TOTAL`;
                  const caRes = await fetchWithTimeout(caUrl, { headers });
                  if (caRes.ok) {
                    const caData = (await caRes.json()) as any;
                    const count = caData?.elements?.[0]?.count;
                    if (typeof count === 'number') {
                      if (t === 'IMPRESSION') row.impressions = count;
                      if (t === 'RESHARE') row.reposts = count;
                    }
                  }
                } catch {}
              }

              if (typeof row.impressions === 'number' && row.impressions > 0) {
                const interactions =
                  (row.reactions || 0) + (row.comments || 0) + (row.reposts || 0) + (row.clicks || 0);
                row.engagementRate = parseFloat(((interactions / row.impressions) * 100).toFixed(2));
                row.engagementRateFormatted = `${row.engagementRate}%`;
              }
            } catch {
              // Non-blocking
            }
          })
        );
      }

      // LinkedIn failed and there is nothing else to show: an error, not "LinkedIn returned no posts"
      if (!apiAnswered && postsRows.length === 0) {
        throw new Error(`LinkedIn didn’t return Lionel’s posts (HTTP ${res.status})`);
      }

      postsRows.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
      if (apiAnswered) {
        LinkedInAnalyticsAdapter.personalPostsCache = { data: postsRows, cachedAt: now };
      }
      return postsRows;
    } catch (err: any) {
      console.warn('[LinkedInAnalyticsAdapter] getPersonalPosts notice:', err?.message);
      throw err;
    }
  }

  /**
   * Probes integration health and response latency
   */
  public async ping(): Promise<{ status: 'HEALTHY' | 'DEGRADED' | 'DOWN'; latencyMs: number; message: string }> {
    const start = Date.now();
    const conn = await this.getActiveConnection();
    const orgUrn = this.getOrganizationUrn(conn?.accountUrn);

    if (!conn) {
      return {
        status: 'DEGRADED',
        latencyMs: Date.now() - start,
        message: 'LinkedIn company page not connected via OAuth yet',
      };
    }

    if (!orgUrn) {
      return {
        status: 'DEGRADED',
        latencyMs: Date.now() - start,
        message: 'LinkedIn page connected, but LINKEDIN_ORGANIZATION_URN is not set in environment',
      };
    }

    try {
      const res = await fetchWithTimeout(
        `https://api.linkedin.com/v2/networkSizes/${encodeURIComponent(orgUrn)}?edgeType=CompanyFollowedByMember`,
        {
          headers: { Authorization: `Bearer ${conn.accessToken}` },
        }
      );
      const latencyMs = Date.now() - start;

      if (res.ok) {
        return { status: 'HEALTHY', latencyMs, message: `Connected to LinkedIn Organization: ${orgUrn}` };
      }
      return { status: 'DEGRADED', latencyMs, message: `Organization check returned HTTP ${res.status}` };
    } catch (err: any) {
      return { status: 'DOWN', latencyMs: Date.now() - start, message: err?.message || 'Connection error' };
    }
  }
}
