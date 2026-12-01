import { Router } from 'express';
import { requireCrmAuth, requireCrmRoles, optionalCrmAuth } from '../../middleware/crmRoleAuth';
import { crmPostsController, crmMediaUpload } from './controllers/crmPosts.controller';
import { hardeningController } from './controllers/hardening.controller';
import { notificationSettingsController } from './controllers/notificationSettings.controller';
import { crmHealthService } from './monitoring/crmHealth.service';

export const crmAutomationRouter = Router();


// Caption/document file content preview (accessible strictly to authenticated CRM users)
crmAutomationRouter.get('/posts/:id/caption-file-content', requireCrmAuth, crmPostsController.getCaptionFileContent);

// Scope CRM session authentication strictly to CRM automation sub-paths so public routes (scan, bookings, terms, Stripe webhooks) are never blocked
crmAutomationRouter.use(
  ['/posts', '/accounts', '/ingest', '/inventory', '/reminders', '/settings', '/crm/settings'],
  requireCrmAuth
);

// Read endpoints (accessible to approver, editor, admin)
crmAutomationRouter.get('/posts', crmPostsController.listPosts);
crmAutomationRouter.get('/posts/:id', crmPostsController.getPostDetail);

// Draft & Editor actions (edit, replace media, resubmit, manual-done)
crmAutomationRouter.patch(
  '/posts/:id',
  requireCrmRoles('super_admin', 'admin', 'manager', 'user'),
  crmPostsController.updatePost
);
crmAutomationRouter.post(
  '/posts/:id/media',
  requireCrmRoles('super_admin', 'admin', 'manager', 'user'),
  crmMediaUpload.single('file'), // to a temp file on disk, not memory (B89)
  crmPostsController.uploadMedia
);
crmAutomationRouter.post(
  '/posts/:id/submit',
  requireCrmRoles('super_admin', 'admin', 'manager', 'user'),
  crmPostsController.submitPost
);
crmAutomationRouter.post(
  '/posts/:id/manual-done',
  requireCrmRoles('super_admin', 'admin', 'manager', 'user'),
  crmPostsController.manualDone
);

// Super Admin & Manager actions (approve, request changes, reject — scoped to assigned workspaces for managers)
crmAutomationRouter.post(
  '/posts/:id/approve',
  requireCrmRoles('super_admin', 'manager'),
  crmPostsController.approvePost
);
crmAutomationRouter.post(
  '/posts/:id/request-changes',
  requireCrmRoles('super_admin', 'manager'),
  crmPostsController.requestChanges
);
crmAutomationRouter.post(
  '/posts/:id/reject',
  requireCrmRoles('super_admin', 'manager'),
  crmPostsController.rejectPost
);

// Comment thread (accessible to all signed-in CRM roles)
crmAutomationRouter.post(
  '/posts/:id/comments',
  requireCrmRoles('super_admin', 'admin', 'manager', 'user'),
  crmPostsController.addComment
);

// Super Admin & Admin actions (retry FAILED post)
crmAutomationRouter.post(
  '/posts/:id/retry',
  requireCrmRoles('super_admin', 'admin', 'manager'),
  crmPostsController.retryPost
);

// Super Admin & Manager action: Publish now (only allowed for APPROVED posts in assigned workspace)
crmAutomationRouter.post(
  '/posts/:id/publish-now',
  requireCrmRoles('super_admin', 'manager'),
  crmPostsController.publishNow
);

// Step 5 Hardening: Screen 5 (Accounts & Settings) & Manual Run-Now Triggers
// Accounts data (external ids, token expiry, aliases, job errors) is Admin only.
crmAutomationRouter.get(
  '/accounts',
  requireCrmRoles('admin'),
  hardeningController.listAccountsAndSettings
);
crmAutomationRouter.post(
  '/accounts',
  requireCrmRoles('admin'),
  hardeningController.upsertAccountOrAlias
);
crmAutomationRouter.post(
  '/ingest/run-now',
  requireCrmRoles('admin'),
  hardeningController.triggerWebhookRunNow
);

// Notification Settings & SLA Reminders
crmAutomationRouter.get(
  '/settings/notifications',
  requireCrmRoles('admin', 'approver', 'editor'),
  notificationSettingsController.getSettings
);
// Changing recipients or the email dry-run is Super Admin only.
crmAutomationRouter.put(
  '/settings/notifications',
  requireCrmRoles('super_admin'),
  notificationSettingsController.updateSettings
);
crmAutomationRouter.post(
  '/reminders/process',
  requireCrmRoles('admin'),
  notificationSettingsController.processReminders
);
crmAutomationRouter.get(
  '/posts/:id/reminders',
  requireCrmRoles('admin', 'approver', 'editor'),
  notificationSettingsController.getReminderStatus
);
crmAutomationRouter.get(
  '/reminders/status',
  requireCrmRoles('admin', 'approver', 'editor'),
  notificationSettingsController.getReminderStatus
);

// Two-Tier Inventory Model (Task 7): available_stock = raw_unscheduled + date_scheduled
crmAutomationRouter.get(
  '/inventory',
  requireCrmRoles('admin', 'approver', 'editor'),
  hardeningController.getInventory
);

// System Health Status (Task 13)
crmAutomationRouter.get(
  ['/health', '/crm/health'],
  requireCrmAuth,
  requireCrmRoles('admin', 'approver', 'editor'),
  async (_req, res) => {
    try {
      const report = await crmHealthService.getHealthStatus();
      const code = report.status === 'UNHEALTHY' ? 503 : 200;
      res.status(code).json({ success: true, data: report });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message });
    }
  }
);

// Per-platform Auto-Publishing Feature Flags (Task 14)
crmAutomationRouter.get(
  ['/settings/publishing-flags', '/crm/settings/publishing-flags'],
  requireCrmRoles('admin', 'approver', 'editor'),
  async (_req, res) => {
    try {
      const flags = await crmHealthService.getPublishingFlags();
      res.json({ success: true, data: flags });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message });
    }
  }
);

crmAutomationRouter.put(
  ['/settings/publishing-flags', '/crm/settings/publishing-flags'],
  requireCrmRoles('super_admin'),
  async (req, res) => {
    try {
      const updated = await crmHealthService.updatePublishingFlags(req.body);
      res.json({ success: true, data: updated });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message });
    }
  }
);

export default crmAutomationRouter;

