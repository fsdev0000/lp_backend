import { Router } from 'express';
import { InstagramController } from './controllers/instagram.controller';
import { requireApiKey } from '../../middleware/apiKeyAuth';
import { requireCrmRoles } from '../../middleware/crmRoleAuth';

const router = Router();
const controller = new InstagramController();

// OAuth callback (browser redirect from Meta OAuth; protected by state verification)
router.get('/callback', controller.handleCallback);

// Authenticated Instagram Integration Endpoints (Item 2a)
// Connecting replaces the account, so Admins only
router.get('/auth-url', requireApiKey, requireCrmRoles('super_admin', 'admin'), controller.getAuthUrl);
router.get('/status', requireApiKey, controller.getStatus);
router.get('/ping', requireApiKey, controller.ping);
router.post('/disconnect', requireApiKey, requireCrmRoles('super_admin', 'admin'), controller.disconnect);

export default router;
