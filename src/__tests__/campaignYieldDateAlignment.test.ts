(global as any).__mockAttributionCalls = [];
(global as any).__mockAttributionVisits = [];

jest.mock('@prisma/client', () => {
  return {
    PrismaClient: jest.fn().mockImplementation(() => ({
      attributionVisit: {
        findMany: jest.fn().mockImplementation((args: any) => {
          (global as any).__mockAttributionCalls.push(args);
          return Promise.resolve((global as any).__mockAttributionVisits);
        }),
      },
      pressureScanSubmission: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      $disconnect: jest.fn().mockResolvedValue(undefined),
    })),
  };
});

import { resolveWindow, dubaiDateToStartOfDayUtc, dubaiDateToEndOfDayUtc, getDubaiTodayString } from '../modules/analytics/utils/dateRange';
import { Ga4Adapter } from '../modules/analytics/adapters/ga4.adapter';

describe('Campaign Yield Date Alignment (Inquiries and Visits Date Range)', () => {
  let adapter: Ga4Adapter;

  beforeEach(() => {
    jest.clearAllMocks();
    (global as any).__mockAttributionCalls = [];
    (global as any).__mockAttributionVisits = [];
    adapter = new Ga4Adapter();
    (adapter as any).propertyId = 'properties/123456789';
  });

  it('queries attributionVisit inquiries up to win.endDate (yesterday), excluding today', async () => {
    const win = resolveWindow('7d', 1);
    const expectedStart = dubaiDateToStartOfDayUtc(win.startDate);
    const expectedEnd = dubaiDateToEndOfDayUtc(win.endDate);
    const todayEnd = dubaiDateToEndOfDayUtc(getDubaiTodayString());

    // Ensure yesterday's end differs from today's end
    expect(expectedEnd.getTime()).toBeLessThan(todayEnd.getTime());

    // Mock GA4 runReport (1st call: sessions + conversions, 2nd call: inquiry events)
    const mockRunReport = jest.fn()
      .mockResolvedValueOnce([
        {
          rows: [
            {
              dimensionValues: [{ value: 'winter_sale' }, { value: 'google' }],
              metricValues: [{ value: '200' }, { value: '180' }, { value: '10' }], // sessions: 200, users: 180, conversions: 10
            },
          ],
        },
      ])
      .mockResolvedValueOnce([
        {
          rows: [
            {
              dimensionValues: [{ value: 'winter_sale' }, { value: 'google' }],
              metricValues: [{ value: '10' }, { value: '10' }], // leadUsers: 10, eventCount: 10
            },
          ],
        },
      ]);
    (adapter as any).client = {
      runReport: mockRunReport,
    };

    // Mock DB inquiries: 5 leads within the window up to yesterday
    (global as any).__mockAttributionVisits.push(
      { utmCampaign: 'winter_sale', utmSource: 'google', email: 'lead1@customer.com' },
      { utmCampaign: 'winter_sale', utmSource: 'google', email: 'lead2@customer.com' },
      { utmCampaign: 'winter_sale', utmSource: 'google', email: 'lead3@customer.com' },
      { utmCampaign: 'winter_sale', utmSource: 'google', email: 'lead4@customer.com' },
      { utmCampaign: 'winter_sale', utmSource: 'google', email: 'lead5@customer.com' }
    );

    const result = await adapter.getCampaignYield('7d', 'leadersperformance.ae');

    // 1. Verify GA4 was called with win.startDate and win.endDate
    expect(mockRunReport).toHaveBeenCalled();
    const ga4CallArgs = (mockRunReport as any).mock.calls[0][0];
    expect(ga4CallArgs.dateRanges).toEqual([
      { startDate: win.startDate, endDate: win.endDate },
    ]);

    // 2. Verify Prisma attributionVisit.findMany was called with createdAt { gte: expectedStart, lte: expectedEnd }
    expect((global as any).__mockAttributionCalls.length).toBeGreaterThanOrEqual(1);
    const prismaCallArgs = (global as any).__mockAttributionCalls[0];
    const createdAtClause = prismaCallArgs.where.AND.find((clause: any) => clause.createdAt);
    expect(createdAtClause).toBeDefined();
    expect(createdAtClause.createdAt.gte.toISOString()).toBe(expectedStart.toISOString());
    expect(createdAtClause.createdAt.lte.toISOString()).toBe(expectedEnd.toISOString());

    // Explicitly verify that createdAt.lte is NOT today
    expect(createdAtClause.createdAt.lte.toISOString()).not.toBe(todayEnd.toISOString());

    // 3. Verify conversion rate calculation matches GA4 sessions & aligned inquiries
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      campaign: 'winter_sale',
      source: 'google',
      impressions: 200,
      clicks: 200,
      leads: 10, // Math.max(ga4Leads: 10, dbEmails: 5)
      convRate: '5.0%', // (10 / 200) * 100 = 5.0%
    });
  });

  it('correctly aligns date ranges across 30d window and calculates conversion rate accurately', async () => {
    const win = resolveWindow('30d', 1);
    const expectedStart = dubaiDateToStartOfDayUtc(win.startDate);
    const expectedEnd = dubaiDateToEndOfDayUtc(win.endDate);

    const mockRunReport = jest.fn()
      .mockResolvedValueOnce([
        {
          rows: [
            {
              dimensionValues: [{ value: 'executive_coaching' }, { value: 'linkedin' }],
              metricValues: [{ value: '50' }, { value: '45' }, { value: '2' }], // clicks: 50, conversions: 2
            },
          ],
        },
      ])
      .mockResolvedValueOnce([
        {
          rows: [
            {
              dimensionValues: [{ value: 'executive_coaching' }, { value: 'linkedin' }],
              metricValues: [{ value: '2' }, { value: '2' }], // leadUsers: 2
            },
          ],
        },
      ]);
    (adapter as any).client = {
      runReport: mockRunReport,
    };

    // 4 DB inquiries in the aligned period
    (global as any).__mockAttributionVisits.push(
      { utmCampaign: 'executive_coaching', utmSource: 'linkedin', email: 'exec1@corp.ae' },
      { utmCampaign: 'executive_coaching', utmSource: 'linkedin', email: 'exec2@corp.ae' },
      { utmCampaign: 'executive_coaching', utmSource: 'linkedin', email: 'exec3@corp.ae' },
      { utmCampaign: 'executive_coaching', utmSource: 'linkedin', email: 'exec4@corp.ae' }
    );

    const result = await adapter.getCampaignYield('30d', 'leadersperformance.ae');

    // Verify Prisma query bounds
    expect((global as any).__mockAttributionCalls.length).toBeGreaterThanOrEqual(1);
    const prismaCallArgs = (global as any).__mockAttributionCalls[0];
    const createdAtClause = prismaCallArgs.where.AND.find((clause: any) => clause.createdAt);
    expect(createdAtClause.createdAt.gte.toISOString()).toBe(expectedStart.toISOString());
    expect(createdAtClause.createdAt.lte.toISOString()).toBe(expectedEnd.toISOString());

    // Leads = Math.max(ga4Leads: 2, dbEmails: 4) = 4
    // Clicks = 50
    // convRate = (4 / 50) * 100 = 8.0%
    expect(result[0].clicks).toBe(50);
    expect(result[0].leads).toBe(4);
    expect(result[0].convRate).toBe('8.0%');
  });
});
