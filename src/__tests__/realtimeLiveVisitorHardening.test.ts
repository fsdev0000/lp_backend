import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import http from 'http';
import { analyticsRoutes } from '../modules/analytics/analytics.routes';
import { generateCrmSessionToken } from '../utils/sessionToken';
import { SseStreamManager } from '../modules/analytics/realtime/sseStreamManager';
import { Ga4Adapter } from '../modules/analytics/adapters/ga4.adapter';
import { RealtimePollingJob } from '../modules/analytics/jobs/realtimePollingJob';
import { AnalyticsService } from '../modules/analytics/services/analytics.service';

process.env.CRM_SESSION_SECRET = 'test-crm-session-secret-for-realtime-tests-1234567890';
process.env.ADMIN_API_KEY = 'test-admin-api-key';

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use('/api/v1/analytics', analyticsRoutes);

const validAdminToken = generateCrmSessionToken({
  id: 'admin-user-1',
  email: 'admin@leadersperformance.ae',
  role: 'super_admin',
  workspaces: ['leaders_performance', 'lionel_eersteling'],
});

describe('Realtime Live Visitors Hardening & Test Traffic Filtering', () => {
  beforeEach(() => {
    SseStreamManager.getInstance().resetLimitsForTests();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Null (unknown) active visitors when Google live data fails', () => {
    it('sends activeVisitors: null in initial_state and count: null on active_visitors when live data fails', (done) => {
      const streamManager = SseStreamManager.getInstance();
      // Simulate live data failure
      streamManager.broadcastActiveVisitors(null, { error: 'GA4 Realtime API request failed' }, 'leadersperformance.ae');

      const server = app.listen(0, () => {
        const port = (server.address() as any).port;

        const req = http.get(
          `http://localhost:${port}/api/v1/analytics/realtime/stream?domain=leadersperformance.ae`,
          {
            headers: {
              Authorization: `Bearer ${validAdminToken}`,
            },
          },
          (res: any) => {
            expect(res.statusCode).toBe(200);

            let buffer = '';
            res.on('data', (chunk: Buffer) => {
              buffer += chunk.toString();
              if (buffer.includes('initial_state')) {
                const match = buffer.match(/data: ({.*?})\n\n/);
                expect(match).not.toBeNull();
                const payload = JSON.parse(match![1]);
                expect(payload.activeVisitors).toBeNull();
                expect(payload.domain).toBe('leadersperformance.ae');

                res.destroy();
                server.close(done);
              }
            });
          }
        );

        req.on('error', (err: any) => {
          server.close(() => done(err));
        });
      });
    });

    it('returns realtimeActiveVisitors as null in GET /api/v1/analytics/overview when GA4 realtime fails', async () => {
      // Mock Ga4Adapter methods to isolate realtime failure test
      jest.spyOn(Ga4Adapter.prototype, 'getRealtimeActiveUsers').mockResolvedValue({
        activeUsers: null,
        byCountry: {},
        domain: 'leadersperformance.ae',
        isConfigured: true,
        status: 'error',
        error: 'GA4 client error: RESOURCE_EXHAUSTED',
      });
      jest.spyOn(Ga4Adapter.prototype, 'ping').mockResolvedValue({ status: 'DOWN', latencyMs: 50 });
      jest.spyOn(Ga4Adapter.prototype, 'getTotalActiveUsers').mockResolvedValue(null);
      jest.spyOn(Ga4Adapter.prototype, 'getTrafficReport').mockResolvedValue({ trend: [] } as any);
      jest.spyOn(Ga4Adapter.prototype, 'getCampaignYield').mockResolvedValue([]);

      const service = new AnalyticsService();
      // Mock sovereign to avoid remote DB call
      (service as any).sovereign = {
        getAttributedLeadsCount: jest.fn().mockResolvedValue(0),
        getAttributedPipelineValue: jest.fn().mockResolvedValue(0),
        getRecentFounderInbound: jest.fn().mockResolvedValue([]),
      };

      const overview = await service.getOverview('30d', 'leadersperformance.ae');
      expect(overview.metrics.realtimeActiveVisitors).toBeNull();
      expect(overview.ga4Status).toBe('error');
    });
  });

  describe('2. Filtering out the team test traffic (internal traffic / test flag)', () => {
    it('filters out internal and test visits tagged via testDataFilterName in runRealtimeReport', async () => {
      const adapter = new Ga4Adapter();

      // Mock the internal client.runRealtimeReport call
      const mockClient = {
        runRealtimeReport: jest.fn().mockImplementation((async (req: any) => {
          // If query has testDataFilterName dimension, return rows with internal traffic + external traffic
          if (req.dimensions?.[0]?.name === 'testDataFilterName') {
            return [
              {
                rows: [
                  { dimensionValues: [{ value: 'Internal Traffic' }], metricValues: [{ value: '4' }] },
                  { dimensionValues: [{ value: 'Test Filter' }], metricValues: [{ value: '2' }] },
                  { dimensionValues: [{ value: '(not set)' }], metricValues: [{ value: '11' }] },
                ],
              },
            ];
          }

          // Breakdown query mock
          return [
            {
              rows: [
                {
                  dimensionValues: [{ value: 'United Arab Emirates' }, { value: 'Dubai' }, { value: 'Home' }],
                  metricValues: [{ value: '11' }],
                },
              ],
            },
          ];
        }) as any),
        runReport: jest.fn(),
      };

      (adapter as any).client = mockClient;
      (adapter as any).propertyId = 'test-ga4-property-id';

      const report = await adapter.runRealtimeReport('leadersperformance.ae');

      expect(report.status).toBe('healthy');
      // 4 internal + 2 test must be filtered out, leaving only the 11 external visitors
      expect(report.activeUsers).toBe(11);
    });

    it('returns a real 0 when there are no external visitors (only test visits)', async () => {
      const adapter = new Ga4Adapter();

      const mockClient = {
        runRealtimeReport: jest.fn().mockImplementation((async (req: any) => {
          if (req.dimensions?.[0]?.name === 'testDataFilterName') {
            return [
              {
                rows: [
                  { dimensionValues: [{ value: 'Internal Traffic' }], metricValues: [{ value: '3' }] },
                ],
              },
            ];
          }
          return [{ rows: [] }];
        }) as any),
        runReport: jest.fn(),
      };

      (adapter as any).client = mockClient;
      (adapter as any).propertyId = 'test-ga4-property-id';

      const report = await adapter.runRealtimeReport('leadersperformance.ae');

      expect(report.status).toBe('healthy');
      // Only internal visits exist; after filtering them out, count is 0
      expect(report.activeUsers).toBe(0);
    });
  });
});
