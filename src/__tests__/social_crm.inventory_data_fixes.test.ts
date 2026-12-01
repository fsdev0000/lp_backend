import express from 'express';
import request from 'supertest';
import { crmAutomationRouter } from '../modules/automation/crm.routes';
import { internalAutomationRouter } from '../modules/automation/internal.routes';
import { analyticsRoutes } from '../modules/analytics/analytics.routes';
import { inventoryService } from '../modules/automation/hardening/inventory.service';
import { resolveExpectedDrivePath } from '../modules/automation/ingest/folderMatcher';
import {
  cleanCaptionBoilerplate,
  cleanTitleBoilerplate,
  validateGeminiDraftOutput,
} from '../modules/automation/review/geminiDraft.service';
import { generateCrmSessionToken } from '../utils/sessionToken';
import { automationPrisma } from '../modules/automation/state/transition';

jest.setTimeout(30000);

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/internal', internalAutomationRouter);
  app.use('/api/v1/crm', crmAutomationRouter);
  app.use('/api/v1/analytics', analyticsRoutes);
  return app;
}

describe('Section C: Inventory & Data Fixes (Tasks 7, 8, 9, 10)', () => {
  const app = createTestApp();
  let adminToken: string;

  beforeAll(() => {
    adminToken = generateCrmSessionToken({
      id: 'admin-asif',
      email: 'asif@leadersperformance.ae',
      name: 'Asif',
      role: 'admin',
    });
  });

  describe('Task 7: Two-Tier Inventory Model', () => {
    // Real counts only (B138): the database and the Drive scan are stubbed here, so nothing is invented or read live
    const rawLinkedInAssets = Array.from({ length: 5 }, (_, i) => ({
      name: `poster-${i + 1}.png`,
      stream: 'STREAM_C_LinkedIn',
      folderPath: `Raw_Inventory/STREAM_C_LinkedIn`,
      mimeType: 'image/png',
    }));

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('calculates available_stock = raw_unscheduled + date_scheduled', async () => {
      jest
        .spyOn(automationPrisma.post, 'findMany')
        // posts scheduled in the next 30 days
        .mockResolvedValueOnce([{ platform: 'LINKEDIN' }, { platform: 'LINKEDIN' }, { platform: 'YOUTUBE' }] as any)
        // posts published over the last 4 weeks (burn rate 2 per week)
        .mockResolvedValueOnce(Array.from({ length: 8 }, () => ({ platform: 'LINKEDIN' })) as any);
      jest.spyOn(inventoryService as any, 'scanRawInventoryCached').mockResolvedValue(rawLinkedInAssets);

      const result = await inventoryService.getTwoTierInventory();

      expect(result.summary.dateScheduledCount).toBe(3);
      expect(result.summary.rawUnscheduledCount).toBe(5);
      expect(result.summary.totalAvailableStock).toBe(8);
      expect(result.summary.burnRatePerWeek).toBe(2);
      expect(result.summary.daysOfCoverage).toBe(28);
      expect(result.summary.status).toBe('HEALTHY');
      expect(Array.isArray(result.byStream)).toBe(true);
      expect(result.byStream.length).toBe(4);
      const linkedin = result.byStream.find((s) => s.platform === 'LINKEDIN');
      expect(linkedin).toMatchObject({ dateScheduled: 2, rawUnscheduled: 5, totalAvailable: 7, burnRatePerWeek: 2 });
      expect(result.rawAssets).toHaveLength(5);
    });

    it('returns null counts (no invented assets or stand-in numbers) when the database and Drive cannot be read', async () => {
      jest.spyOn(automationPrisma.post, 'findMany').mockRejectedValue(new Error('database unreachable'));
      jest.spyOn(inventoryService as any, 'scanRawInventoryCached').mockResolvedValue(null);

      const result = await inventoryService.getTwoTierInventory();

      expect(result.summary).toEqual({
        totalAvailableStock: null,
        dateScheduledCount: null,
        rawUnscheduledCount: null,
        burnRatePerWeek: null,
        daysOfCoverage: null,
        status: null,
      });
      expect(result.byStream).toHaveLength(4);
      for (const stream of result.byStream) {
        expect(stream.totalAvailable).toBeNull();
        expect(stream.status).toBeNull();
      }
      expect(result.rawAssets).toEqual([]);
    });

    it('GET /api/v1/crm/inventory returns two-tier stock and coverage', async () => {
      jest
        .spyOn(automationPrisma.post, 'findMany')
        .mockResolvedValueOnce([{ platform: 'LINKEDIN' }] as any)
        .mockResolvedValueOnce([] as any);
      jest.spyOn(inventoryService as any, 'scanRawInventoryCached').mockResolvedValue(rawLinkedInAssets);

      const res = await request(app)
        .get('/api/v1/crm/inventory')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.summary.totalAvailableStock).toBe(6);
      expect(res.body.data.summary.rawUnscheduledCount).toBe(5);
      // Nothing published in the last 4 weeks: no burn rate, so no coverage figure
      expect(res.body.data.summary.burnRatePerWeek).toBe(0);
      expect(res.body.data.summary.daysOfCoverage).toBeNull();
      expect(Array.isArray(res.body.data.rawAssets)).toBe(true);
    });
  });

  describe('Task 8: LinkedIn Business vs Personal Profile Stats', () => {
    it('GET /api/v1/analytics/social/linkedin returns company and personal stats', async () => {
      const res = await request(app)
        .get('/api/v1/analytics/social/linkedin?accountType=all')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveProperty('accountType', 'BUSINESS');
      expect(res.body.data).toHaveProperty('personal');
      expect(res.body.data.personal).toHaveProperty('accountType', 'PERSONAL');
      expect(res.body.data.personal).toHaveProperty('name', 'Lionel Eersteling');
    });

    it('GET /api/v1/analytics/social/linkedin?accountType=personal returns personal stats only', async () => {
      const res = await request(app)
        .get('/api/v1/analytics/social/linkedin?accountType=personal')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveProperty('accountType', 'PERSONAL');
      expect(res.body.data).toHaveProperty('name', 'Lionel Eersteling');
    });
  });

  describe('Task 9: LinkedIn UNKNOWN_CONTENT_TYPE Resolution', () => {
    it('resolves complex LinkedIn content type strings without being marked BLOCKED', () => {
      const res1 = resolveExpectedDrivePath({
        platform: 'LINKEDIN',
        contentType: 'New batch (October 2026) poster nr 2',
        dateYmd: '2026-11-20',
      });

      expect(res1.blockedReason).toBeUndefined();
      expect(res1.requiresDriveFolder).toBe(true);
      expect(res1.drivePath).toContain('01_Linkedin/02_Poster/2026-11-20');

      const res2 = resolveExpectedDrivePath({
        platform: 'LINKEDIN',
        contentType: 'Post',
        dateYmd: '2026-11-20',
      });
      expect(res2.blockedReason).toBeUndefined();
      expect(res2.drivePath).toContain('01_Linkedin/02_Poster/2026-11-20');

      const res3 = resolveExpectedDrivePath({
        platform: 'LINKEDIN',
        contentType: '',
        dateYmd: '2026-11-20',
      });
      expect(res3.blockedReason).toBeUndefined();
      expect(res3.drivePath).toContain('01_Linkedin/02_Poster/2026-11-20');
    });
  });

  describe('Task 10: AI Caption Cleanup', () => {
    it('strips prompt boilerplate, intro lines, leading hashtag dumps, and quotes', () => {
      const rawCaption = `Here is a caption:
#Leadership #Founder #Business

When leading through high uncertainty, founders must separate noise from strategic signal.

Option 1 provides maximum clarity for executive teams.`;

      const cleaned = cleanCaptionBoilerplate(rawCaption);
      expect(cleaned.startsWith('Here is a caption:')).toBe(false);
      expect(cleaned.startsWith('#Leadership')).toBe(false);
      expect(cleaned).toContain('When leading through high uncertainty');
    });

    it('strips title boilerplate like "MAIN TITLE:"', () => {
      const rawTitle = 'MAIN TITLE: Leading Under Pressure';
      const clean = cleanTitleBoilerplate(rawTitle);
      expect(clean).toBe('Leading Under Pressure');
    });

    it('validates and auto-cleans drafts in validateGeminiDraftOutput', () => {
      const draft = {
        title: 'Title: Strategic Focus',
        caption: 'Here is the post:\n\nFocus on the few levers that truly compound.',
        hashtags: ['#Strategy', '#Leadership'],
        category: 'Leadership',
      };

      const result = validateGeminiDraftOutput(draft, 'LINKEDIN');
      expect(result.valid).toBe(true);
      expect(result.normalized?.title).toBe('Strategic Focus');
      expect(result.normalized?.caption).toBe('Focus on the few levers that truly compound.');
    });
  });
});

