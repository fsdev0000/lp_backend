import { prisma } from '../../../utils/prisma';
import {
  IInstagramAnalyticsAdapter,
  InstagramAnalyticsData,
  InstagramPostDetailRow,
} from './interfaces';
import { InstagramAdapter } from '../../social/adapters/instagram.adapter';
import { resolveWindow, dubaiDateToStartOfDayUtc, dubaiDateToEndOfDayUtc, formatDubaiDateString } from '../utils/dateRange';
import { fetchWithTimeout } from './fetchWithTimeout';
import { isLiveProduction } from '../../../config/appEnv';

function addDubaiDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00+04:00`);
  d.setDate(d.getDate() + days);
  return formatDubaiDateString(d);
}

interface CacheEntry<T> {
  data: T;
  cachedAt: number;
  /** Shorter lifetime for a partial result (media failed); defaults to the cache TTL. */
  ttlMs?: number;
}

/** Posts fetched at most (4 pages of 25). */
const MAX_POSTS = 100;
/** A forced refresh still reuses posts fetched this recently, so one sync or CRM refresh fetches them once. */
const POSTS_REUSE_MS = 60 * 1000;

export class InstagramAnalyticsAdapter implements IInstagramAnalyticsAdapter {
  private readonly adapter = new InstagramAdapter();
  private readonly accountId: string;
  private readonly defaultToken: string;

  private static accountCache: Record<string, CacheEntry<InstagramAnalyticsData>> = {};
  private static postsCache: CacheEntry<InstagramPostDetailRow[]> | null = null;
  private static postsInFlight: Promise<InstagramPostDetailRow[]> | null = null;
  private static readonly CACHE_TTL_MS = 60 * 60 * 1000; // 1-hour cache TTL

  constructor() {
    this.accountId =
      process.env.INSTAGRAM_ACCOUNT_ID ||
      process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID ||
      '17841427503988004';
    this.defaultToken = process.env.INSTAGRAM_ACCESS_TOKEN || '';
  }

  /**
   * Retrieves account analytics for the requested date window
   */
  public async getAccountAnalytics(
    range = '7d',
    forceRefresh = false
  ): Promise<InstagramAnalyticsData> {
    const win = resolveWindow(range, 1);
    const now = Date.now();
    const cached = InstagramAnalyticsAdapter.accountCache[win.range];

    if (!forceRefresh && cached && now - cached.cachedAt < (cached.ttlMs ?? InstagramAnalyticsAdapter.CACHE_TTL_MS)) {
      return {
        ...cached.data,
        isCached: true,
        isFallback: false,
      };
    }

    const conn = await this.adapter.getActiveConnection();
    const token = conn?.accessToken || this.defaultToken;
    const accountId = (conn?.metadata as any)?.accountId || this.accountId;

    if (!conn || !token) {
      return this.buildDisconnectedResponse(win.range, win.startDate, win.endDate);
    }

    try {
      // 1. Fetch live account vitals
      const profileUrl = `https://graph.facebook.com/v21.0/${accountId}?fields=id,username,name,biography,profile_picture_url,followers_count,follows_count,media_count&access_token=${token}`;
      const profileRes = await fetchWithTimeout(profileUrl);

      if (!profileRes.ok) {
        throw new Error(`Meta Graph API returned HTTP ${profileRes.status}`);
      }

      const profile = (await profileRes.json()) as any;
      const followers = typeof profile.followers_count === 'number' ? profile.followers_count : null;
      const postsCount = typeof profile.media_count === 'number' ? profile.media_count : null;

      // 2. Fetch recent media in range (Dubai days). Unknown when the media fetch failed, or when the fetched posts
      // may not reach back to the start of the range.
      let posts: InstagramPostDetailRow[] = [];
      let mediaFailed = false;
      try {
        posts = await this.getPosts(forceRefresh);
      } catch (mediaErr: any) {
        mediaFailed = true;
        console.warn('[InstagramAnalyticsAdapter] Media fetch notice:', mediaErr?.message);
      }
      const oldestPublishedAt = [...posts].reverse().find((p) => p.publishedAt)?.publishedAt;
      const coversRange =
        !mediaFailed &&
        (posts.length < MAX_POSTS ||
          Boolean(oldestPublishedAt && formatDubaiDateString(oldestPublishedAt) < win.startDate));
      const postsInRange = posts.filter((p) => {
        if (!p.publishedAt) return false;
        const pubDate = formatDubaiDateString(p.publishedAt);
        return pubDate >= win.startDate && pubDate <= win.endDate;
      });

      // 3. Compute Engagement Rate if data is available
      let engagementRate: number | null = null;
      let engagementRateFormatted: string | null = null;

      if (postsInRange.length > 0 && followers && followers > 0) {
        let totalInteractions = 0;
        let countedPosts = 0;
        for (const p of postsInRange) {
          if (p.likes !== null || p.comments !== null) {
            totalInteractions += (p.likes || 0) + (p.comments || 0);
            countedPosts += 1;
          }
        }
        if (countedPosts > 0) {
          const rawRate = (totalInteractions / (countedPosts * followers)) * 100;
          engagementRate = Number(rawRate.toFixed(2));
          engagementRateFormatted = `${engagementRate}%`;
        }
      }

      // 4. Query Insights metrics (Meta Graph API limits a single query to 30 days).
      // For long periods (e.g. 90d, all-time), fetch in whole Dubai day 30-day chunks and sum them up.
      let reach: number | null = null;
      let reachDays: number | null = null;
      // Views and profile views come from the same 90-day-capped calls as reach, so they carry the same label.
      let reachLabel: string | null = null;
      let impressions: number | null = null;
      let profileViews: number | null = null;
      let followerGrowth: number | null = null;
      let followerGrowthFormatted: string | null = null;
      let allChunksSucceeded = false;

      try {
        // Meta Graph API Instagram insights retention is up to 90 days. Cap lookback so range 'all' does not query 2015.
        // In Dubai whole days: 90 days back from win.endDate is addDubaiDays(win.endDate, -89) (90 whole days).
        const maxRetentionStartDate = addDubaiDays(win.endDate, -89);
        const effectiveStartDate = win.startDate < maxRetentionStartDate ? maxRetentionStartDate : win.startDate;

        // Build 30-day non-overlapping chunks from whole Dubai days (since = 00:00:00 Dubai, until = 23:59:59 Dubai)
        const chunks: Array<{ since: number; until: number; startDate: string; endDate: string }> = [];
        let curEnd = win.endDate;

        while (curEnd >= effectiveStartDate) {
          const targetStart = addDubaiDays(curEnd, -29);
          const curStart = targetStart < effectiveStartDate ? effectiveStartDate : targetStart;
          chunks.push({
            startDate: curStart,
            endDate: curEnd,
            since: Math.floor(dubaiDateToStartOfDayUtc(curStart).getTime() / 1000),
            until: Math.floor(dubaiDateToEndOfDayUtc(curEnd).getTime() / 1000),
          });
          curEnd = addDubaiDays(curStart, -1);
        }

        let totalReach = 0;
        let totalImpressions = 0;
        let totalProfileViews = 0;
        let successfulChunks = 0;

        for (const chunk of chunks) {
          try {
            const insightsUrl = `https://graph.facebook.com/v21.0/${accountId}/insights?metric=views,profile_views,reach&metric_type=total_value&period=day&since=${chunk.since}&until=${chunk.until}&access_token=${token}`;
            const insightsRes = await fetchWithTimeout(insightsUrl);

            if (!insightsRes.ok) {
              break;
            }

            const insData = (await insightsRes.json()) as any;
            if (insData.error) {
              break;
            }

            const rows = insData.data || [];

            for (const row of rows) {
              const val = typeof row.total_value?.value === 'number'
                ? row.total_value.value
                : (row.values || []).reduce((acc: number, v: any) => acc + (v.value || 0), 0);
              if (typeof val === 'number') {
                if (row.name === 'reach') {
                  totalReach += val;
                }
                if (row.name === 'views' || row.name === 'impressions') {
                  totalImpressions += val;
                }
                if (row.name === 'profile_views') {
                  totalProfileViews += val;
                }
              }
            }

            successfulChunks++;
          } catch {
            break;
          }
        }

        // Only accept metrics if ALL chunks succeeded. A failed chunk never gives a number labelled as the full range.
        if (successfulChunks === chunks.length && chunks.length > 0) {
          allChunksSucceeded = true;
          reach = totalReach;
          impressions = totalImpressions;
          profileViews = totalProfileViews;
          reachDays = Math.round(
            (dubaiDateToEndOfDayUtc(win.endDate).getTime() - dubaiDateToStartOfDayUtc(effectiveStartDate).getTime()) /
              86400000
          );
          reachLabel = effectiveStartDate > win.startDate ? `last ${reachDays} days` : win.range;
        }
      } catch (e: any) {
        console.warn('[InstagramAnalyticsAdapter] Insights query notice:', e?.message);
      }

      const result: InstagramAnalyticsData = {
        accountId: profile.id || accountId,
        username: profile.username || 'lioneleersteling',
        name: profile.name || 'Lionel Eersteling | Founder Performance',
        profilePictureUrl: profile.profile_picture_url || null,
        biography: profile.biography || null,
        connected: true,
        followers,
        followerGrowth,
        followerGrowthFormatted,
        reach,
        reachDays,
        reachLabel,
        impressions,
        impressionsLabel: reachLabel,
        profileViews,
        profileViewsLabel: reachLabel,
        engagementRate,
        engagementRateFormatted,
        postsCount,
        postsInRange: coversRange ? postsInRange.length : null,
        recentPosts: posts.slice(0, 10),
        range: win.range,
        startDate: win.startDate,
        endDate: win.endDate,
        cachedAt: new Date(now).toISOString(),
        isCached: false,
        isFallback: false,
      };

      // Persist in memory cache and snapshot ONLY if all chunks and the whole media fetch succeeded
      if (allChunksSucceeded && !mediaFailed) {
        InstagramAnalyticsAdapter.accountCache[win.range] = {
          data: result,
          cachedAt: now,
        };
        if (isLiveProduction()) {
          this.persistSnapshot(result).catch(() => {});
        }
      } else if (allChunksSucceeded) {
        // Media failed (post counts are null): cache for 5 minutes only, so each CRM load doesn't repeat every Meta
        // call and use up the token's rate limit. Never saved as a snapshot.
        InstagramAnalyticsAdapter.accountCache[win.range] = {
          data: result,
          cachedAt: now,
          ttlMs: 5 * 60 * 1000,
        };
      }

      return result;
    } catch (err: any) {
      console.warn('[InstagramAnalyticsAdapter] Failed to fetch live data:', err?.message);

      if (cached) {
        return {
          ...cached.data,
          isCached: true,
          isFallback: true,
          isStale: true,
          cachedAt: new Date(cached.cachedAt).toISOString(),
          error: err?.message,
        };
      }

      return this.buildDisconnectedResponse(win.range, win.startDate, win.endDate, true);
    }
  }

  /**
   * Retrieves recent Instagram media posts and Reels: cached, or one media fetch shared by every caller at the same
   * moment (the sync job and the CRM ask for the account and the posts together). Throws when Meta fails, so a
   * failure never reads as "0 posts".
   */
  public async getPosts(forceRefresh = false): Promise<InstagramPostDetailRow[]> {
    const now = Date.now();
    const cache = InstagramAnalyticsAdapter.postsCache;
    const maxAgeMs = forceRefresh ? POSTS_REUSE_MS : InstagramAnalyticsAdapter.CACHE_TTL_MS;
    if (cache && now - cache.cachedAt < maxAgeMs) {
      return cache.data;
    }

    if (!InstagramAnalyticsAdapter.postsInFlight) {
      InstagramAnalyticsAdapter.postsInFlight = this.fetchPosts(now).finally(() => {
        InstagramAnalyticsAdapter.postsInFlight = null;
      });
    }
    return InstagramAnalyticsAdapter.postsInFlight;
  }

  private async fetchPosts(now: number): Promise<InstagramPostDetailRow[]> {
    const conn = await this.adapter.getActiveConnection();
    const token = conn?.accessToken || this.defaultToken;
    const accountId = (conn?.metadata as any)?.accountId || this.accountId;

    if (!conn || !token) {
      return [];
    }

    try {
      const allRawPosts: any[] = [];
      let nextUrl: string | null = `https://graph.facebook.com/v21.0/${accountId}/media?fields=id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count&limit=25&access_token=${token}`;
      let pageCount = 0;

      // Item 6.2: Cursor-based pagination up to 100 posts (4 pages). Any failed page fails the fetch: a partial
      // list would be cached and counted as if it were complete.
      while (nextUrl && pageCount < MAX_POSTS / 25) {
        const res = await fetchWithTimeout(nextUrl);
        if (!res.ok) {
          throw new Error(`Meta Graph API media (page ${pageCount + 1}) returned HTTP ${res.status}`);
        }
        const json = (await res.json()) as any;
        const data = json.data || [];
        allRawPosts.push(...data);
        pageCount += 1;
        nextUrl = json.paging?.next || null;
      }

      // Item 6.3: Fetch per-post reach via /{media-id}/insights in controlled batches of 5 to avoid Meta rate limits
      const posts: InstagramPostDetailRow[] = [];
      const BATCH_SIZE = 5;
      for (let i = 0; i < allRawPosts.length; i += BATCH_SIZE) {
        const batch = allRawPosts.slice(i, i + BATCH_SIZE);
        const batchResults = await Promise.all(
          batch.map(async (m: any) => {
            let mediaReach: number | null = null;
            try {
              const insRes = await fetchWithTimeout(
                `https://graph.facebook.com/v21.0/${m.id}/insights?metric=reach&access_token=${token}`
              );
              if (insRes.ok) {
                const insJson = (await insRes.json()) as any;
                const val = insJson?.data?.[0]?.values?.[0]?.value;
                if (typeof val === 'number') {
                  mediaReach = val;
                }
              }
            } catch {
              // Insights permission not available
            }

            return {
              id: m.id,
              caption: m.caption || null,
              mediaType: m.media_type || 'IMAGE',
              mediaUrl: m.media_url || null,
              thumbnailUrl: m.thumbnail_url || m.media_url || null,
              permalink: m.permalink || `https://www.instagram.com/p/${m.id}/`,
              // Item 6.7: Missing timestamps return null, never substitute current time
              publishedAt: m.timestamp || null,
              likes: typeof m.like_count === 'number' ? m.like_count : null,
              comments: typeof m.comments_count === 'number' ? m.comments_count : null,
              reach: mediaReach,
              impressions: null,
              saved: null,
              shares: null,
              engagementRate: null,
              engagementRateFormatted: null,
            };
          })
        );
        posts.push(...batchResults);
      }

      // Sort newest first
      posts.sort((a, b) => {
        const timeB = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
        const timeA = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
        return timeB - timeA;
      });

      if (posts.length > 0) {
        InstagramAnalyticsAdapter.postsCache = {
          data: posts,
          cachedAt: now,
        };
        // Persist snapshots in background (shared DB: the live backend only)
        if (isLiveProduction()) {
          this.persistMediaSnapshots(posts).catch(() => {});
        }
      }

      return posts;
    } catch (err: any) {
      console.warn('[InstagramAnalyticsAdapter] Failed to fetch media:', err?.message);
      throw err;
    }
  }

  /**
   * Health check probe
   */
  public async ping() {
    return this.adapter.ping();
  }

  private buildDisconnectedResponse(
    range: string,
    startDate: string,
    endDate: string,
    isFallback = false
  ): InstagramAnalyticsData {
    return {
      accountId: this.accountId,
      username: process.env.INSTAGRAM_USERNAME || 'lioneleersteling',
      name: 'Lionel Eersteling | Founder Performance',
      profilePictureUrl: null,
      biography: null,
      connected: false,
      followers: null,
      followerGrowth: null,
      followerGrowthFormatted: null,
      reach: null,
      reachDays: null,
      reachLabel: null,
      impressions: null,
      profileViews: null,
      engagementRate: null,
      engagementRateFormatted: null,
      postsCount: null,
      postsInRange: null,
      recentPosts: [],
      range,
      startDate,
      endDate,
      cachedAt: new Date().toISOString(),
      isCached: false,
      isFallback,
    };
  }

  private async persistSnapshot(data: InstagramAnalyticsData) {
    try {
      await prisma.instagramAnalyticsSnapshot.create({
        data: {
          followersCount: data.followers || 0,
          followsCount: 0,
          mediaCount: data.postsCount || 0,
          impressions: data.impressions,
          reach: data.reach,
          profileViews: data.profileViews,
          engagementRate: data.engagementRate,
          dateRange: data.range,
          rawMetrics: data as any,
        },
      });
    } catch (e: any) {
      console.warn('[InstagramAnalyticsAdapter] Snapshot write notice:', e?.message);
    }
  }

  private async persistMediaSnapshots(posts: InstagramPostDetailRow[]) {
    try {
      for (const p of posts.slice(0, 10)) {
        await prisma.instagramMediaSnapshot.upsert({
          where: { mediaId: p.id },
          create: {
            mediaId: p.id,
            mediaType: p.mediaType,
            caption: p.caption,
            permalink: p.permalink,
            mediaUrl: p.mediaUrl,
            thumbnailUrl: p.thumbnailUrl,
            likeCount: p.likes || 0,
            commentsCount: p.comments || 0,
            publishedAt: p.publishedAt ? new Date(p.publishedAt) : new Date(),
            lastSyncedAt: new Date(),
          },
          update: {
            likeCount: p.likes || 0,
            commentsCount: p.comments || 0,
            lastSyncedAt: new Date(),
          },
        });
      }
    } catch (e: any) {
      console.warn('[InstagramAnalyticsAdapter] Media snapshot notice:', e?.message);
    }
  }
}
