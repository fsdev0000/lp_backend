import { Router } from 'express';
import { AnalyticsController } from './controllers/analytics.controller';
import { requireCrmAuth, requireWorkspaceAuth, requireCrmRoles } from '../../middleware/crmRoleAuth';

export const clarityRoutes = Router();
const controller = new AnalyticsController();

/**
 * Issue 4.1: Protect Clarity recording, session, and analytics endpoints
 */
clarityRoutes.use(requireCrmAuth);
clarityRoutes.use(requireWorkspaceAuth);

/**
 * @route POST /api/v1/clarity/webhook
 * @desc Ingest external session payload or client telemetry event
 * @access Protected (CRM session); it writes telemetry rows, so it is no longer public
 */
clarityRoutes.post('/webhook', controller.ingestClarityWebhook);

/**
 * @route GET /api/v1/clarity/analytics
 * @desc Retrieve cached analytics for an authorized website (leaders_performance | lionel_eersteling)
 */
clarityRoutes.get('/analytics', controller.getClarityAnalytics);

/**
 * @route POST /api/v1/clarity/refresh
 * @desc Request a controlled refresh for an authorized website
 */
clarityRoutes.post('/refresh', requireCrmRoles('admin'), controller.refreshClarityAnalytics);

/**
 * @route GET /api/v1/clarity/recordings
 * @desc Retrieve available recording metadata and verified playback links
 */
clarityRoutes.get('/recordings', controller.getClarityRecordings);

/**
 * @route GET /api/v1/clarity/sessions
 * @desc Alias for recordings with lead attribution for Social CRM embed
 */
clarityRoutes.get('/sessions', controller.getClaritySessions);

/**
 * @route GET /api/v1/clarity/status
 * @desc Retrieve website-specific integration, refresh status, and quota
 */
clarityRoutes.get('/status', controller.getClarityStatus);
