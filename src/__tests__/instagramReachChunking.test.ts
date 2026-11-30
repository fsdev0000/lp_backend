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

  it('queries 30-day chunks from whole Dubai days and sums reach for 90d range', async () => {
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

    // 2. Every chunk must start at 00:00:00 Dubai and end at 23:59:59 Dubai
    const chunks = requestedChunkUrls.map((chunkUrl) => {
      const parsedUrl = new URL(chunkUrl);
      return {
        since: parseInt(parsedUrl.searchParams.get('since') || '0', 10),
        until: parseInt(parsedUrl.searchParams.get('until') || '0', 10),
      };
    });

    for (const chunk of chunks) {
      expect(chunk.until - chunk.since).toBeLessThanOrEqual(30 * 86400);

      const sinceDubaiTime = new Date(chunk.since * 1000).toLocaleTimeString('en-GB', {
        timeZone: 'Asia/Dubai',
      });
      const untilDubaiTime = new Date(chunk.until * 1000).toLocaleTimeString('en-GB', {
        timeZone: 'Asia/Dubai',
      });

      expect(sinceDubaiTime).toBe('00:00:00');
      expect(untilDubaiTime).toBe('23:59:59');
    }

    // 3. No day in two chunks and no gap between adjacent chunks
    // chunks are in reverse chronological order: chunk 0 is newest, chunk 1 is middle, chunk 2 is oldest
    expect(chunks[0].since - chunks[1].until).toBe(1);
    expect(chunks[1].since - chunks[2].until).toBe(1);

    // 4. Reach is the sum across all 3 chunks (100 + 100 + 100 = 300)
    expect(data.reach).toBe(300);
    expect(data.impressions).toBe(750);
    expect(data.profileViews).toBe(45);
    expect(data.reachLabel).toBe('90d');
    expect(data.reachDays).toBe(90);

    // 5. Successful query is cached in accountCache
    expect((InstagramAnalyticsAdapter as any).accountCache['90d']).toBeDefined();
    expect((InstagramAnalyticsAdapter as any).accountCache['90d'].data.reach).toBe(300);
  });

  it('queries 30-day chunks from whole Dubai days for all-time range within Meta retention', async () => {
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

    expect(requestedChunkUrls).toHaveLength(3);

    const chunks = requestedChunkUrls.map((chunkUrl) => {
      const parsedUrl = new URL(chunkUrl);
      return {
        since: parseInt(parsedUrl.searchParams.get('since') || '0', 10),
        until: parseInt(parsedUrl.searchParams.get('until') || '0', 10),
      };
    });

    for (const chunk of chunks) {
      const sinceDubaiTime = new Date(chunk.since * 1000).toLocaleTimeString('en-GB', {
        timeZone: 'Asia/Dubai',
      });
      const untilDubaiTime = new Date(chunk.until * 1000).toLocaleTimeString('en-GB', {
        timeZone: 'Asia/Dubai',
      });
      expect(sinceDubaiTime).toBe('00:00:00');
      expect(untilDubaiTime).toBe('23:59:59');
    }

    // 150 * 3 = 450 reach
    expect(data.reach).toBe(450);
    expect(data.impressions).toBe(1200);
    expect(data.profileViews).toBe(60);
    expect(data.reachLabel).toBe('last 90 days');
    expect(data.reachDays).toBe(90);
  });

  it('handles 7d range with a single whole-day chunk starting at 00:00:00 Dubai', async () => {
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

    expect(requestedChunkUrls).toHaveLength(1);
    const parsedUrl = new URL(requestedChunkUrls[0]);
    const since = parseInt(parsedUrl.searchParams.get('since') || '0', 10);
    const until = parseInt(parsedUrl.searchParams.get('until') || '0', 10);

    const sinceDubaiTime = new Date(since * 1000).toLocaleTimeString('en-GB', {
      timeZone: 'Asia/Dubai',
    });
    const untilDubaiTime = new Date(until * 1000).toLocaleTimeString('en-GB', {
      timeZone: 'Asia/Dubai',
    });
    expect(sinceDubaiTime).toBe('00:00:00');
    expect(untilDubaiTime).toBe('23:59:59');

    expect(data.reach).toBe(85);
    expect(data.impressions).toBe(190);
    expect(data.profileViews).toBe(12);
    expect(data.reachLabel).toBe('7d');
    expect(data.reachDays).toBe(7);
  });

  it('returns null and does not cache when any chunk fails (never labels partial total as full range)', async () => {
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
        // Second chunk fails with HTTP 400
        if (callCount === 2) {
          return { ok: false, status: 400 };
        }
        return {
          ok: true,
          json: async () => ({
            data: [
              { name: 'reach', total_value: { value: 100 } },
              { name: 'views', total_value: { value: 200 } },
              { name: 'profile_views', total_value: { value: 10 } },
            ],
          }),
        };
      }

      return { ok: false, status: 404 };
    });

    global.fetch = mockFetch as any;

    const data = await adapter.getAccountAnalytics('90d', true);

    // Partial total (100) must NOT be returned or labelled as 90d
    expect(data.reach).toBeNull();
    expect(data.impressions).toBeNull();
    expect(data.profileViews).toBeNull();
    expect(data.reachLabel).toBeNull();
    expect(data.reachDays).toBeNull();

    // Partial failure must NOT be cached in memory
    expect((InstagramAnalyticsAdapter as any).accountCache['90d']).toBeUndefined();
  });
});
