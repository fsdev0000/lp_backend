import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import contentRoutes from '../modules/content/content.routes';
import { ContentService, contentPrisma } from '../modules/content/services/content.service';
import { generateCrmSessionToken } from '../utils/sessionToken';

process.env.CRM_SESSION_SECRET = 'test-crm-session-secret-xyz12345';
process.env.ADMIN_API_KEY = 'test-admin-api-key';
process.env.CRM_API_KEY = 'test-crm-api-key';

const app = express();
app.use(express.json());
app.use('/api/v1/content', contentRoutes);

describe('Content Studio Pagination and Counts Hardening Suite (>100 items)', () => {
  const mockPosts = new Map<string, any>();
  const mockAuditLogs = new Map<string, any>();

  // Tokens
  const superAdminToken = generateCrmSessionToken({
    id: 'usr-super-admin',
    email: 'superadmin@leadersperformance.ae',
    name: 'Super Admin',
    role: 'super_admin',
    workspaces: ['leaders_performance', 'lionel_eersteling'],
    roleVersion: 2,
  });

  const lionelManagerToken = generateCrmSessionToken({
    id: 'usr-lionel-mgr',
    email: 'lionel.mgr@leadersperformance.ae',
    name: 'Lionel Manager',
    role: 'manager',
    workspaces: ['lionel_eersteling'],
    roleVersion: 2,
  });

  beforeEach(() => {
    ContentService.resetLegacyPurgeState();
    mockPosts.clear();
    mockAuditLogs.clear();

    // 1. Populate 150 posts across various statuses and workspaces
    // Lionel: 30 drafts, 20 pending, 10 approved, 10 scheduled, 10 published = 80 total
    // Leaders Performance: 20 drafts, 15 pending, 15 approved, 10 scheduled, 5 rejected, 5 failed = 70 total
    // Grand total: 150 posts
    for (let i = 1; i <= 30; i++) {
      const id = `post-le-draft-${i}`;
      mockPosts.set(id, {
        id,
        title: `Lionel Draft Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'lionel_eersteling',
        status: 'DRAFT',
        author: 'Lionel',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: null,
      });
    }
    for (let i = 1; i <= 20; i++) {
      const id = `post-le-pending-${i}`;
      mockPosts.set(id, {
        id,
        title: `Lionel Pending Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'lionel_eersteling',
        status: 'PENDING_REVIEW',
        author: 'Lionel',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: null,
      });
    }
    for (let i = 1; i <= 10; i++) {
      const id = `post-le-approved-${i}`;
      mockPosts.set(id, {
        id,
        title: `Lionel Approved Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'lionel_eersteling',
        status: 'APPROVED',
        author: 'Lionel',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: null,
      });
    }
    for (let i = 1; i <= 10; i++) {
      const id = `post-le-scheduled-${i}`;
      mockPosts.set(id, {
        id,
        title: `Lionel Scheduled Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'lionel_eersteling',
        status: 'SCHEDULED',
        author: 'Lionel',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: new Date(Date.now() + i * 100000),
      });
    }
    for (let i = 1; i <= 10; i++) {
      const id = `post-le-published-${i}`;
      mockPosts.set(id, {
        id,
        title: `Lionel Published Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'lionel_eersteling',
        status: 'PUBLISHED',
        author: 'Lionel',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: null,
      });
    }

    // Leaders Performance posts (70 total)
    for (let i = 1; i <= 20; i++) {
      const id = `post-lp-draft-${i}`;
      mockPosts.set(id, {
        id,
        title: `LP Draft Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'leaders_performance',
        status: 'DRAFT',
        author: 'LP Team',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: null,
      });
    }
    for (let i = 1; i <= 15; i++) {
      const id = `post-lp-pending-${i}`;
      mockPosts.set(id, {
        id,
        title: `LP Pending Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'leaders_performance',
        status: 'PENDING_REVIEW',
        author: 'LP Team',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: null,
      });
    }
    for (let i = 1; i <= 15; i++) {
      const id = `post-lp-approved-${i}`;
      mockPosts.set(id, {
        id,
        title: `LP Approved Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'leaders_performance',
        status: 'APPROVED',
        author: 'LP Team',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: null,
      });
    }
    for (let i = 1; i <= 10; i++) {
      const id = `post-lp-scheduled-${i}`;
      mockPosts.set(id, {
        id,
        title: `LP Scheduled Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'leaders_performance',
        status: 'SCHEDULED',
        author: 'LP Team',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: new Date(Date.now() + i * 100000),
      });
    }
    for (let i = 1; i <= 5; i++) {
      const id = `post-lp-rejected-${i}`;
      mockPosts.set(id, {
        id,
        title: `LP Rejected Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'leaders_performance',
        status: 'REJECTED',
        author: 'LP Team',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: null,
      });
    }
    for (let i = 1; i <= 5; i++) {
      const id = `post-lp-failed-${i}`;
      mockPosts.set(id, {
        id,
        title: `LP Failed Post ${i}`,
        platform: 'LINKEDIN',
        workspace: 'leaders_performance',
        status: 'FAILED',
        author: 'LP Team',
        createdAt: new Date(Date.now() - i * 10000),
        scheduledFor: null,
      });
    }

    // 2. Populate 125 audit logs
    for (let i = 1; i <= 125; i++) {
      const id = `audit-log-${i}`;
      mockAuditLogs.set(id, {
        id,
        actor: 'Admin',
        action: 'DRAFT_CREATED',
        entity: `ContentPost #post-${i}`,
        details: `Created draft post ${i}`,
        ipAddress: '127.0.0.1',
        timestamp: new Date(Date.now() - i * 60000),
      });
    }

    // Mock Prisma methods
    jest.spyOn(contentPrisma.socialPost, 'deleteMany').mockResolvedValue({ count: 0 } as any);
    jest.spyOn(contentPrisma.socialAuditLog, 'deleteMany').mockResolvedValue({ count: 0 } as any);

    jest.spyOn(contentPrisma.socialPost, 'findMany').mockImplementation((async ({ where, skip, take }: any = {}) => {
      const items = Array.from(mockPosts.values()).filter((p) => {
        if (where?.workspace) {
          if (where.workspace?.in) {
            if (!where.workspace.in.includes(p.workspace)) return false;
          } else if (p.workspace !== where.workspace) {
            return false;
          }
        }
        if (where?.platform && p.platform !== where.platform) return false;
        if (where?.status && p.status !== where.status) return false;
        return true;
      });
      const s = skip || 0;
      const t = take !== undefined ? take : items.length;
      return items.slice(s, s + t);
    }) as any);

    jest.spyOn(contentPrisma.socialPost, 'count').mockImplementation((async ({ where }: any = {}) => {
      const items = Array.from(mockPosts.values()).filter((p) => {
        if (where?.workspace) {
          if (where.workspace?.in) {
            if (!where.workspace.in.includes(p.workspace)) return false;
          } else if (p.workspace !== where.workspace) {
            return false;
          }
        }
        if (where?.platform && p.platform !== where.platform) return false;
        if (where?.status && p.status !== where.status) return false;
        return true;
      });
      return items.length;
    }) as any);

    jest.spyOn(contentPrisma.socialAuditLog, 'findMany').mockImplementation((async ({ skip, take }: any = {}) => {
      const items = Array.from(mockAuditLogs.values());
      const s = skip || 0;
      const t = take !== undefined ? take : items.length;
      return items.slice(s, s + t);
    }) as any);

    jest.spyOn(contentPrisma.socialAuditLog, 'count').mockImplementation((async () => {
      return mockAuditLogs.size;
    }) as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Post counts and pagination with >100 posts', () => {
    it('returns accurate total and status counts for all 150 posts when querying as super_admin', async () => {
      const res = await request(app)
        .get('/api/v1/content/posts')
        .set('Authorization', `Bearer ${superAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      // Total posts across both workspaces is 150
      expect(res.body.total).toBe(150);
      expect(res.body.pagination.total).toBe(150);
      expect(res.body.pagination.limit).toBe(50);
      expect(res.body.pagination.totalPages).toBe(3);
      expect(res.body.posts).toHaveLength(50);

      // Verify status counts
      expect(res.body.counts).toBeDefined();
      expect(res.body.counts.total).toBe(150);
      expect(res.body.counts.draft).toBe(50); // 30 LE + 20 LP
      expect(res.body.counts.pendingReview).toBe(35); // 20 LE + 15 LP
      expect(res.body.counts.approved).toBe(25); // 10 LE + 15 LP
      expect(res.body.counts.scheduled).toBe(20); // 10 LE + 10 LP
      expect(res.body.counts.published).toBe(10); // 10 LE + 0 LP
      expect(res.body.counts.rejected).toBe(5); // 0 LE + 5 LP
      expect(res.body.counts.failed).toBe(5); // 0 LE + 5 LP
      expect(res.body.counts.drafts).toBe(55); // 50 draft + 5 rejected
      expect(res.body.counts.attention).toBe(5); // 5 failed

      // Status counts alias
      expect(res.body.statusCounts).toEqual(res.body.counts);
    });

    it('allows fetching more than 100 posts when limit > 100 is explicitly requested', async () => {
      const res = await request(app)
        .get('/api/v1/content/posts?limit=150')
        .set('Authorization', `Bearer ${superAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.posts).toHaveLength(150);
      expect(res.body.pagination.limit).toBe(150);
      expect(res.body.pagination.totalPages).toBe(1);
      expect(res.body.total).toBe(150);
    });

    it('scopes totals and status counts strictly to the user workspace (Lionel: 80 posts)', async () => {
      const res = await request(app)
        .get('/api/v1/content/posts')
        .set('Authorization', `Bearer ${lionelManagerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(80);
      expect(res.body.pagination.total).toBe(80);
      expect(res.body.counts.total).toBe(80);
      expect(res.body.counts.draft).toBe(30);
      expect(res.body.counts.pendingReview).toBe(20);
      expect(res.body.counts.approved).toBe(10);
      expect(res.body.counts.scheduled).toBe(10);
      expect(res.body.counts.published).toBe(10);
      expect(res.body.counts.rejected).toBe(0);
      expect(res.body.counts.failed).toBe(0);
    });

    it('returns filtered posts and matching total when filtering by status, while preserving full counts across all statuses', async () => {
      const res = await request(app)
        .get('/api/v1/content/posts?status=DRAFT')
        .set('Authorization', `Bearer ${superAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(50); // 50 drafts matching the status filter
      expect(res.body.pagination.total).toBe(50);
      expect(res.body.posts).toHaveLength(50);

      // Counts remain comprehensive across all statuses
      expect(res.body.counts.total).toBe(150);
      expect(res.body.counts.draft).toBe(50);
      expect(res.body.counts.pendingReview).toBe(35);
      expect(res.body.counts.approved).toBe(25);
    });
  });

  describe('2. Activity log (audit-logs) pagination and totals with >100 entries', () => {
    it('returns accurate total and pagination with 125 audit logs', async () => {
      const res = await request(app)
        .get('/api/v1/content/audit-logs')
        .set('Authorization', `Bearer ${superAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      // Backward compatible array in res.body.data
      expect(Array.isArray(res.body.data)).toBe(true);
      expect(res.body.data).toHaveLength(50);

      // Top-level total and pagination
      expect(res.body.total).toBe(125);
      expect(res.body.pagination).toBeDefined();
      expect(res.body.pagination.total).toBe(125);
      expect(res.body.pagination.page).toBe(1);
      expect(res.body.pagination.limit).toBe(50);
      expect(res.body.pagination.totalPages).toBe(3);
      expect(res.body.pagination.hasMore).toBe(true);
    });

    it('allows fetching up to 1000 logs when limit > 100 is requested', async () => {
      const res = await request(app)
        .get('/api/v1/content/audit-logs?limit=125')
        .set('Authorization', `Bearer ${superAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(125);
      expect(res.body.items).toHaveLength(125);
      expect(res.body.pagination.limit).toBe(125);
      expect(res.body.pagination.totalPages).toBe(1);
      expect(res.body.pagination.hasMore).toBe(false);
    });

    it('supports page navigation across >100 logs', async () => {
      const res = await request(app)
        .get('/api/v1/content/audit-logs?page=3&limit=50')
        .set('Authorization', `Bearer ${superAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(25); // remaining 25 items on page 3
      expect(res.body.pagination.page).toBe(3);
      expect(res.body.pagination.totalPages).toBe(3);
      expect(res.body.pagination.hasMore).toBe(false);
    });
  });

  describe('3. GET /api/v1/content/approvals/stats', () => {
    it('returns full approval stats across all statuses for all 150 posts', async () => {
      const res = await request(app)
        .get('/api/v1/content/approvals/stats')
        .set('Authorization', `Bearer ${superAdminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe(150);
      expect(res.body.data.pendingReview).toBe(35);
      expect(res.body.data.scheduled).toBe(20);
      expect(res.body.data.approved).toBe(25);
      expect(res.body.data.published).toBe(10);
      expect(res.body.data.rejected).toBe(5);
      expect(res.body.data.draft).toBe(50);
      expect(res.body.data.failed).toBe(5);
    });
  });
});
