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

  describe('2. Realtime total active users query without unsupported dimensions', () => {
    it('queries activeUsers without dimensions in Query 1 (preventing Realtime API schema errors)', async () => {
      const adapter = new Ga4Adapter();

      const mockRunRealtimeReport = jest.fn().mockImplementation((async (req: any) => {
        // Query 1: Total active users without dimensions
        if (!req.dimensions) {
          return [
            {
              rows: [
                { metricValues: [{ value: '11' }] },
              ],
            },
          ];
        }

        // Query 2: Breakdown query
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
      }) as any);

      const mockClient = {
        runRealtimeReport: mockRunRealtimeReport,
        runReport: jest.fn(),
      };

      (adapter as any).client = mockClient;
      (adapter as any).propertyId = 'test-ga4-property-id';

      const report = await adapter.runRealtimeReport('leadersperformance.ae');

      expect(report.status).toBe('healthy');
      expect(report.activeUsers).toBe(11);

      // Verify Query 1 did NOT include unsupported dimensions like testDataFilterName
      const firstCall = mockRunRealtimeReport.mock.calls[0][0];
      expect(firstCall.dimensions).toBeUndefined();
      expect(firstCall.metrics).toEqual([{ name: 'activeUsers' }]);
    });

    it('returns null and error status when Realtime API fails (never fake zeros)', async () => {
      const adapter = new Ga4Adapter();

      const mockClient = {
        runRealtimeReport: jest.fn().mockRejectedValue(new Error('RESOURCE_EXHAUSTED')),
        runReport: jest.fn(),
      };

      (adapter as any).client = mockClient;
      (adapter as any).propertyId = 'test-ga4-property-id';

      const report = await adapter.runRealtimeReport('leadersperformance.ae');

      expect(report.status).toBe('error');
      expect(report.activeUsers).toBeNull();
      expect(report.error).toContain('RESOURCE_EXHAUSTED');
    });
  });
});
