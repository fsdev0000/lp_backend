import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import { crmHealthHandler, crmHealthService } from '../modules/automation/monitoring/crmHealth.service';
import { generateCrmSessionToken } from '../utils/sessionToken';
import { InstagramAdapter } from '../modules/social/adapters/instagram.adapter';
import { YouTubeAdapter } from '../modules/analytics/adapters/youtube.adapter';
import { TikTokAdapter } from '../modules/social/adapters/tiktok.adapter';
import { LinkedInAdapter } from '../modules/social/adapters/linkedin.adapter';
import { prisma } from '../utils/prisma';

process.env.CRM_SESSION_SECRET = 'test-crm-session-secret-for-health-hardening-32bytes';
process.env.CRM_API_KEY = 'valid-crm-api-key-test';

const app = express();
app.use(express.json());
app.get('/crm/health', crmHealthHandler);
app.get('/api/crm/health', crmHealthHandler);
app.get('/api/v1/crm/health', crmHealthHandler);

const validToken = generateCrmSessionToken({
  id: 'admin-user-1',
  email: 'admin@leadersperformance.ae',
  role: 'super_admin',
  workspaces: ['leaders_performance', 'lionel_eersteling'],
});

describe('CRM Health Endpoint & Platform Hardening (GET /crm/health)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    InstagramAdapter.resetMemoryConnectionForTests();
    process.env.CRM_SESSION_SECRET = 'test-crm-session-secret-for-health-hardening-32bytes';
    process.env.CRM_API_KEY = 'valid-crm-api-key-test';

    // Platform status now comes from a live call per platform (cached for 4 minutes): drop the cache and answer
    // those calls here, so no test reaches YouTube, Meta, TikTok or LinkedIn
    (crmHealthService as any).liveChecks = null;
    jest.spyOn(YouTubeAdapter.prototype, 'ping').mockResolvedValue({ status: 'HEALTHY', latencyMs: 5 });
    jest.spyOn(prisma.socialAccountConnection, 'findUnique').mockResolvedValue(null as any);
    jest
      .spyOn(InstagramAdapter.prototype, 'inspectToken')
      .mockResolvedValue({ isValid: true, expiresAt: null, scopes: ['instagram_basic'] } as any);
    jest
      .spyOn(InstagramAdapter.prototype, 'ping')
      .mockResolvedValue({ status: 'HEALTHY', latencyMs: 5, message: 'Connected as @lioneleersteling' });
    jest.spyOn(TikTokAdapter.prototype, 'getActiveConnection').mockResolvedValue(null as any);
    jest.spyOn(LinkedInAdapter.prototype, 'ensureValidConnection').mockResolvedValue(null as any);
  });

  afterEach(() => {
    InstagramAdapter.resetMemoryConnectionForTests();
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  describe('Authentication Scoping & Public Probe Privacy', () => {
    it('returns minimal status for public probes without authorization', async () => {
      const res = await request(app).get('/crm/health');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'OK',
        uptimeSeconds: expect.any(Number),
        timestamp: expect.any(String),
      });
      // Diagnostics, platforms, and flags must be hidden
      expect(res.body.platforms).toBeUndefined();
      expect(res.body.publishingFlags).toBeUndefined();
      expect(res.body.database).toBeUndefined();
      expect(res.body.n8nFlows).toBeUndefined();
    });

    it('returns ONLY minimal status when a fake/invalid Authorization header is provided', async () => {
      const res = await request(app)
        .get('/crm/health')
        .set('Authorization', 'Bearer fake-invalid-token-attacker');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'OK',
        uptimeSeconds: expect.any(Number),
        timestamp: expect.any(String),
      });
      expect(res.body.platforms).toBeUndefined();
      expect(res.body.publishingFlags).toBeUndefined();
      expect(res.body.database).toBeUndefined();
    });

    it('returns ONLY minimal status when a fake API key is provided', async () => {
      const res = await request(app)
        .get('/crm/health')
        .set('x-api-key', 'unauthorized-fake-api-key');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'OK',
        uptimeSeconds: expect.any(Number),
        timestamp: expect.any(String),
      });
      expect(res.body.platforms).toBeUndefined();
      expect(res.body.publishingFlags).toBeUndefined();
    });

    it('returns complete health report when a valid CRM session token is provided', async () => {
      const res = await request(app)
        .get('/crm/health')
        .set('Authorization', `Bearer ${validToken}`);

      expect([200, 503]).toContain(res.status);
      expect(res.body.status).toBeDefined();
      expect(res.body.platforms).toBeDefined();
      expect(res.body.publishingFlags).toBeDefined();
      expect(res.body.database).toBeDefined();
      expect(res.body.n8nFlows).toBeDefined();
    });

    it('returns complete health report when a valid CRM API key is provided', async () => {
      const res = await request(app)
        .get('/crm/health')
        .set('x-api-key', 'valid-crm-api-key-test');

      expect([200, 503]).toContain(res.status);
      expect(res.body.platforms).toBeDefined();
      expect(res.body.publishingFlags).toBeDefined();
    });
  });

  describe('Social Platform Status Resolution (YouTube & Instagram)', () => {
    it('shows YouTube and Instagram as CONNECTED when environment tokens are configured', async () => {
      process.env.YOUTUBE_API_KEY = 'AIzaSyTestYouTubeApiKey123456';
      process.env.INSTAGRAM_ACCESS_TOKEN = 'EAABtestInstagramSystemUserToken123456';

      const report = await crmHealthService.getHealthStatus();

      expect(report.platforms.youtube.status).toBe('CONNECTED');
      expect(report.platforms.instagram.status).toBe('CONNECTED');
    });

    it('shows YouTube as DISCONNECTED when neither DB account nor environment tokens exist', async () => {
      delete process.env.YOUTUBE_API_KEY;
      delete process.env.YOUTUBE_REFRESH_TOKEN;
      delete process.env.YOUTUBE_OAUTH_REFRESH_TOKEN;
      process.env.INSTAGRAM_ACCESS_TOKEN = 'EAABtestInstagramSystemUserToken123456';

      const report = await crmHealthService.getHealthStatus();

      expect(report.platforms.youtube.status).toBe('DISCONNECTED');
      expect(report.platforms.youtube.details).toContain('API key not set');
    });

    it('shows Instagram as DISCONNECTED when neither DB connection nor environment token exists', async () => {
      process.env.YOUTUBE_API_KEY = 'AIzaSyTestYouTubeApiKey123456';
      delete process.env.INSTAGRAM_ACCESS_TOKEN;

      const report = await crmHealthService.getHealthStatus();

      expect(report.platforms.instagram.status).toBe('DISCONNECTED');
      expect(report.platforms.instagram.details).toContain('not connected');
    });
  });
});
