import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { InstagramAnalyticsAdapter } from '../modules/analytics/adapters/instagramAnalytics.adapter';
import { InstagramAdapter } from '../modules/social/adapters/instagram.adapter';

jest.mock('@prisma/client', () => {
  return {
    PrismaClient: jest.fn().mockImplementation(() => ({
      instagramAnalyticsSnapshot: {
        create: jest.fn().mockResolvedValue({ id: 'mock-snapshot-1' }),
      },
      instagramPostSnapshot: {
        create: jest.fn().mockResolvedValue({ id: 'mock-media-1' }),
        upsert: jest.fn().mockResolvedValue({ id: 'mock-media-1' }),
      },
      $disconnect: jest.fn().mockResolvedValue(undefined),
    })),
  };
});

describe('Instagram Analytics Reach Chunking (90-day & All-Time Ranges)', () => {
  let adapter: InstagramAnalyticsAdapter;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    adapter = new InstagramAnalyticsAdapter();
    (InstagramAnalyticsAdapter as any).accountCache = {};

    jest.spyOn(InstagramAdapter.prototype, 'getActiveConnection').mockResolvedValue({
      accessToken: 'test-meta-token',
      metadata: { accountId: '17841427503988004' },
      tokenExpiresAt: new Date(Date.now() + 86400000),
    } as any);

    jest.spyOn(adapter, 'getPosts').mockResolvedValue([]);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('queries 30-day chunks and sums reach for 90d range', async () => {
    const requestedChunkUrls: string[] = [];

    const mockFetch = jest.fn().mockImplementation(async (url: any) => {
      const urlStr = String(url);

      // Account profile query
      if (urlStr.includes('/17841427503988004?fields=')) {
        return {
          ok: true,
          json: async () => ({
            id: '17841427503988004',
            username: 'lioneleersteling',
            name: 'Lionel Eersteling | Founder Performance',
            followers_count: 1250,
            media_count: 45,
          }),
        };
      }

      // Insights queries
      if (urlStr.includes('/insights')) {
        requestedChunkUrls.push(urlStr);
        // Each chunk returns reach: 100, impressions: 250, profile_views: 15
        return {
          ok: true,
          json: async () => ({
            data: [
              { name: 'reach', total_value: { value: 100 } },
              { name: 'views', total_value: { value: 250 } },
              { name: 'profile_views', total_value: { value: 15 } },
            ],
          }),
        };
      }

      return { ok: false, status: 404 };
    });

    global.fetch = mockFetch as any;

    const data = await adapter.getAccountAnalytics('90d', true);

    // 1. Must fetch in 30-day chunks (3 chunks for 90 days)
    expect(requestedChunkUrls).toHaveLength(3);

    // 2. Each chunk must obey Meta's max 30-day window (until - since <= 30 * 86400)
    for (const chunkUrl of requestedChunkUrls) {
      const parsedUrl = new URL(chunkUrl);
      const since = parseInt(parsedUrl.searchParams.get('since') || '0', 10);
      const until = parseInt(parsedUrl.searchParams.get('until') || '0', 10);
      expect(until - since).toBeLessThanOrEqual(30 * 86400);
      expect(until).toBeGreaterThan(since);
    }

    // 3. Reach is the sum across all 3 chunks (100 + 100 + 100 = 300)
    expect(data.reach).toBe(300);
    expect(data.impressions).toBe(750);
    expect(data.profileViews).toBe(45);
    expect(data.reachLabel).toBe('90d');
  });

  it('queries 30-day chunks and sums reach for all-time range within Meta retention', async () => {
    const requestedChunkUrls: string[] = [];

    const mockFetch = jest.fn().mockImplementation(async (url: any) => {
      const urlStr = String(url);

      if (urlStr.includes('/17841427503988004?fields=')) {
        return {
          ok: true,
          json: async () => ({
            id: '17841427503988004',
            username: 'lioneleersteling',
            name: 'Lionel Eersteling | Founder Performance',
            followers_count: 1250,
            media_count: 45,
          }),
        };
      }

      if (urlStr.includes('/insights')) {
        requestedChunkUrls.push(urlStr);
        return {
          ok: true,
          json: async () => ({
            data: [
              { name: 'reach', total_value: { value: 150 } },
              { name: 'views', total_value: { value: 400 } },
              { name: 'profile_views', total_value: { value: 20 } },
            ],
          }),
        };
      }

      return { ok: false, status: 404 };
    });

    global.fetch = mockFetch as any;

    const data = await adapter.getAccountAnalytics('all', true);

    // All-time chunks cover Meta's full retention limit (90 days = 3 chunks)
    expect(requestedChunkUrls).toHaveLength(3);

    for (const chunkUrl of requestedChunkUrls) {
      const parsedUrl = new URL(chunkUrl);
      const since = parseInt(parsedUrl.searchParams.get('since') || '0', 10);
      const until = parseInt(parsedUrl.searchParams.get('until') || '0', 10);
      expect(until - since).toBeLessThanOrEqual(30 * 86400);
    }

    // 150 * 3 = 450 reach
    expect(data.reach).toBe(450);
    expect(data.impressions).toBe(1200);
    expect(data.profileViews).toBe(60);
    expect(data.reachLabel).toBe('last 90 days');
  });

  it('handles 7d range with a single chunk without extra chunk requests', async () => {
    const requestedChunkUrls: string[] = [];

    const mockFetch = jest.fn().mockImplementation(async (url: any) => {
      const urlStr = String(url);

      if (urlStr.includes('/17841427503988004?fields=')) {
        return {
          ok: true,
          json: async () => ({
            id: '17841427503988004',
            username: 'lioneleersteling',
            name: 'Lionel Eersteling | Founder Performance',
            followers_count: 1250,
            media_count: 45,
          }),
        };
      }

      if (urlStr.includes('/insights')) {
        requestedChunkUrls.push(urlStr);
        return {
          ok: true,
          json: async () => ({
            data: [
              { name: 'reach', total_value: { value: 85 } },
              { name: 'views', total_value: { value: 190 } },
              { name: 'profile_views', total_value: { value: 12 } },
            ],
          }),
        };
      }

      return { ok: false, status: 404 };
    });

    global.fetch = mockFetch as any;

    const data = await adapter.getAccountAnalytics('7d', true);

    // Exactly 1 chunk
    expect(requestedChunkUrls).toHaveLength(1);
    expect(data.reach).toBe(85);
    expect(data.impressions).toBe(190);
    expect(data.profileViews).toBe(12);
    expect(data.reachLabel).toBe('7d');
  });

  it('survives when one chunk fails and returns the sum of successful chunks', async () => {
    let callCount = 0;

    const mockFetch = jest.fn().mockImplementation(async (url: any) => {
      const urlStr = String(url);

      if (urlStr.includes('/17841427503988004?fields=')) {
        return {
          ok: true,
          json: async () => ({
            id: '17841427503988004',
            username: 'lioneleersteling',
            name: 'Lionel Eersteling | Founder Performance',
            followers_count: 1250,
            media_count: 45,
          }),
        };
      }

      if (urlStr.includes('/insights')) {
        callCount++;
        // Second chunk fails with 400
        if (callCount === 2) {
          return { ok: false, status: 400 };
        }
        return {
          ok: true,
          json: async () => ({
            data: [
              { name: 'reach', total_value: { value: 100 } },
            ],
          }),
        };
      }

      return { ok: false, status: 404 };
    });

    global.fetch = mockFetch as any;

    const data = await adapter.getAccountAnalytics('90d', true);

    // Two chunks succeeded (100 + 100 = 200)
    expect(data.reach).toBe(200);
  });
});
