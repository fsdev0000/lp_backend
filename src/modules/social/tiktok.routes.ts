import { Router, Request, Response, NextFunction } from 'express';
import { TikTokController } from './controllers/tiktok.controller';
import { requireApiKey } from '../../middleware/apiKeyAuth';
import { requireCrmAuth, requireCrmRoles, checkCanAccessPostWorkspace } from '../../middleware/crmRoleAuth';

const router = Router();
const controller = new TikTokController();

// TikTok is Lionel Eersteling's account (automation/workspace.ts), so only users with that workspace may read it.
function requireLionelWorkspace(req: Request, res: Response, next: NextFunction): void {
  const access = checkCanAccessPostWorkspace(req.crmUser, 'lionel_eersteling');
  if (!access.allowed) {
    res.status(access.statusCode).json({ success: false, code: access.code, error: access.error });
    return;
  }
  next();
}

// OAuth callback (protected by single-use state + PKCE + redirect allowlist)
// Also accepts POST so TikTok Webhook "Send test event" succeeds if /callback is used as Webhook URL
router.get('/callback', controller.handleCallback);
router.post('/callback', controller.handleWebhook);

// TikTok Webhook receiver (for post status notifications & Test URL check)
router.get('/webhook', controller.handleWebhook);
router.post('/webhook', controller.handleWebhook);

// Authenticated TikTok endpoints (Item 9: requireApiKey on /auth-url)
router.get('/auth-url', requireApiKey, requireCrmRoles('super_admin', 'admin'), controller.getAuthUrl);
router.get('/status', requireApiKey, requireLionelWorkspace, controller.getStatus);
router.get('/analytics', requireApiKey, requireLionelWorkspace, controller.getAnalytics);
router.post('/publish', requireApiKey, requireCrmRoles('super_admin', 'manager'), controller.publishDirect);
router.post('/disconnect', requireApiKey, requireCrmRoles('super_admin', 'admin'), controller.disconnect);

export default router;
