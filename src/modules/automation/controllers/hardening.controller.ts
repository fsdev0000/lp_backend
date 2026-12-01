import { randomUUID } from 'crypto';
import { Request, Response } from 'express';
import { Platform, PublishMode } from '@prisma/client';
import { automationPrisma } from '../state/transition';
import { encryptToken } from '../crypto/tokenCrypto';
import { digestService } from '../hardening/digest.service';
import { maintenanceService } from '../hardening/maintenance.service';
import { inventoryService } from '../hardening/inventory.service';
import { calendarVerificationService } from '../hardening/calendarVerification.service';
import { notificationService } from '../notifications/notification.service';

/**
 * Answers 403 unless the signed-in CRM user has one of `roles` (the routes' role lists also let in
 * roles that must not see or change accounts).
 */
function requireRole(req: Request, res: Response, roles: string[]): boolean {
  if (req.crmUser && roles.includes(req.crmUser.role)) return true;
  res.status(req.crmUser ? 403 : 401).json({
    success: false,
    code: req.crmUser ? 'FORBIDDEN_ROLE' : 'UNAUTHORIZED',
    error: req.crmUser
      ? `Role "${req.crmUser.role}" is not permitted to perform this action.`
      : 'Authentication required.',
  });
  return false;
}

export class HardeningController {
  /**
   * GET /internal/digest
   * Generates the Daily Digest at the end of Flow 1 and queues the DAILY_DIGEST email if non-empty.
   */
  public getDailyDigest = async (req: Request, res: Response): Promise<void> => {
    try {
      const now = req.query.now ? new Date(String(req.query.now)) : new Date();
      const queueEmail = req.query.queueEmail !== 'false';
      const result = await digestService.generateDigest({ now, queueEmail });

      if (queueEmail && result.emailQueued) {
        await notificationService.dispatchPendingOutbox().catch((err: any) => {
          console.error('[HardeningController] dispatchPendingOutbox error:', err?.message);
        });
      }

      res.status(200).json({
        success: true,
        data: result,
      });
    } catch (err: any) {
      console.error(`[HardeningController] postId=none getDailyDigest error:`, err?.message);
      res.status(500).json({
        success: false,
        code: 'DIGEST_ERROR',
        error: err?.message || 'Failed to generate daily digest',
      });
    }
  };

  /**
   * POST /internal/maintenance/run
   * Runs the 4 daily maintenance tasks at the end of Flow 1.
   */
  public runMaintenance = async (req: Request, res: Response): Promise<void> => {
    try {
      const now = req.body?.now ? new Date(req.body.now) : new Date();
      const summary = await maintenanceService.run({ now });

      res.status(200).json({
        success: true,
        data: summary,
      });
    } catch (err: any) {
      console.error(`[HardeningController] postId=none runMaintenance error:`, err?.message);
      res.status(500).json({
        success: false,
        code: 'MAINTENANCE_ERROR',
        error: err?.message || 'Failed to run maintenance',
      });
    }
  };

  /**
   * POST /internal/inventory/check
   * Read-only 30-day inventory check (Flow 3).
   */
  public checkInventory = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await inventoryService.checkInventory({
        rows: Array.isArray(req.body?.rows) ? req.body.rows : [],
        folderListings: Array.isArray(req.body?.folderListings)
          ? req.body.folderListings
          : [],
        calendarGaps: Array.isArray(req.body?.calendarGaps)
          ? req.body.calendarGaps
          : [],
        now: req.body?.now ? new Date(req.body.now) : new Date(),
        daysAhead: req.body?.daysAhead ? Number(req.body.daysAhead) : undefined,
        isManualRun: Boolean(req.body?.isManualRun),
      });

      res.status(200).json({
        success: true,
        data: result,
      });
    } catch (err: any) {
      console.error(`[HardeningController] postId=none checkInventory error:`, err?.message);
      res.status(500).json({
        success: false,
        code: 'INVENTORY_CHECK_ERROR',
        error: err?.message || 'Failed to run inventory check',
      });
    }
  };

  /**
   * GET /inventory & GET /api/v1/crm/inventory
   * Two-Tier Inventory Model (Task 7):
   * Returns total available stock = raw_unscheduled + date_scheduled, burn rate, and days of coverage.
   */
  public getInventory = async (req: Request, res: Response): Promise<void> => {
    try {
      const daysAhead = req.query.daysAhead ? Number(req.query.daysAhead) : 30;
      const now = req.query.now ? new Date(String(req.query.now)) : new Date();

      const result = await inventoryService.getTwoTierInventory({
        daysAhead,
        now,
      });

      res.status(200).json({
        success: true,
        data: result,
      });
    } catch (err: any) {
      console.error('[HardeningController] getInventory error:', err?.message);
      res.status(500).json({
        success: false,
        code: 'INVENTORY_FETCH_ERROR',
        error: err?.message || 'Failed to retrieve two-tier inventory',
      });
    }
  };

  /**
   * POST /internal/calendar/verify
   * Flow 4: Reconciles Content Calendar rows against database posts & publishing state.
   */
  public verifyCalendar = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await calendarVerificationService.verifyCalendar({
        rows: Array.isArray(req.body?.rows) ? req.body.rows : [],
        now: req.body?.now ? new Date(req.body.now) : new Date(),
        lookbackDays: req.body?.lookbackDays ? Number(req.body.lookbackDays) : 7,
        lookaheadDays: req.body?.lookaheadDays ? Number(req.body.lookaheadDays) : 7,
      });

      res.status(200).json({
        success: true,
        data: result,
      });
    } catch (err: any) {
      console.error(`[HardeningController] postId=none verifyCalendar error:`, err?.message);
      res.status(500).json({
        success: false,
        code: 'CALENDAR_VERIFICATION_ERROR',
        error: err?.message || 'Failed to run calendar verification',
      });
    }
  };

  /**
   * POST /internal/job-runs/error-alert
   * Called by the n8n Error Trigger workflow when Flow 1, Flow 2, or Flow 3 crashes.
   */
  public reportWorkflowCrash = async (req: Request, res: Response): Promise<void> => {
    try {
      const workflowName = String(req.body?.workflowName || 'unknown-workflow').trim();
      const failedNode = req.body?.failedNode ? String(req.body.failedNode).trim() : undefined;
      const errorMessage = String(req.body?.errorMessage || req.body?.error || 'Workflow execution failed');
      const executionId = req.body?.executionId ? String(req.body.executionId) : undefined;
      const executionUrl = req.body?.executionUrl ? String(req.body.executionUrl) : undefined;
      const isTest = req.body?.isTest === true || workflowName === 'Example Workflow' || failedNode === 'Node With Error';

      // False-positive guard: If health check reports HEALTHY, ignore and do not alert
      if (
        (workflowName.includes('Health') || failedNode === 'Health Evaluator') &&
        errorMessage.includes('HEALTHY') &&
        !errorMessage.includes('DEGRADED') &&
        !errorMessage.includes('UNHEALTHY')
      ) {
        res.status(200).json({ success: true, ignored: true, reason: 'System reported HEALTHY' });
        return;
      }

      const jobRun = await automationPrisma.jobRun.create({
        data: {
          workflow: workflowName,
          startedAt: new Date(),
          finishedAt: new Date(),
          error: failedNode ? `[${failedNode}] ${errorMessage}` : errorMessage,
          stats: {
            executionId: executionId || null,
            executionUrl: executionUrl || null,
            failedNode: failedNode || null,
            isTest,
          },
        },
      });

      // Queued in the outbox only: its dispatcher sends it with the dry-run rules and retries a failed send (B56)
      const queued = await notificationService.queueJobFailed({
        workflowName,
        failedNode,
        errorMessage,
        executionId,
        executionUrl,
        isTest,
      });
      // Send it now: the outbox is otherwise only dispatched after a successful publisher run, which may be what is failing
      await notificationService.dispatchPendingOutbox().catch((err: any) => {
        console.error('[HardeningController] dispatchPendingOutbox error:', err?.message);
      });

      res.status(200).json({
        success: true,
        data: {
          jobRun,
          notification: queued.notification,
        },
      });
    } catch (err: any) {
      console.error(`[HardeningController] postId=none reportWorkflowCrash error:`, err?.message);
      res.status(500).json({
        success: false,
        code: 'ERROR_ALERT_FAILURE',
        error: err?.message || 'Failed to record workflow crash alert',
      });
    }
  };

  /**
   * GET /api/v1/social-crm/accounts
   * Screen 5 (Accounts & Settings): Returns connected accounts (without exposing raw tokens),
   * token expiry, channel aliases, folder rules, recent JobRuns, and read-only env settings.
   */
  public listAccountsAndSettings = async (req: Request, res: Response): Promise<void> => {
    // External ids, token expiry, aliases, JobRun errors and email settings: admins only (B140)
    if (!requireRole(req, res, ['super_admin', 'admin'])) return;
    try {
      const page = Math.max(Number(req.query.page) || 1, 1);
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
      const skip = (page - 1) * limit;

      const accounts = await automationPrisma.socialAccount.findMany({
        orderBy: { createdAt: 'asc' },
        take: limit,
        skip,
        select: {
          id: true,
          platform: true,
          label: true,
          externalId: true,
          tokenExpiresAt: true,
          isActive: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      const channelAliases = await automationPrisma.channelAlias.findMany({
        orderBy: { alias: 'asc' },
      });

      const folderRules = await automationPrisma.folderRule.findMany({
        orderBy: { drivePath: 'asc' },
      });

      const recentJobRuns = await automationPrisma.jobRun.findMany({
        orderBy: { startedAt: 'desc' },
        take: 20,
      });

      const settings = {
        CALENDAR_SHEET_ID:
          process.env.CALENDAR_FILE_ID ||
          process.env.CALENDAR_SHEET_ID ||
          '1eb9XK1hvhX-ABd4nHjpmMBdtTH6cmMgL',
        CALENDAR_SOURCE: process.env.CALENDAR_SOURCE || 'xlsx',
        CALENDAR_TZ: process.env.CALENDAR_TZ || 'Europe/Amsterdam',
        DRIVE_ROOT_FOLDER_ID: process.env.DRIVE_ROOT_FOLDER_ID || '177ptcsSWKiBveriapQmPo1KQwFhsi44C',
        SOCIAL_FOLDER_NAME: process.env.SOCIAL_FOLDER_NAME || '07_Social_media',
        DUMP_DAYS_BEFORE: Number(process.env.DUMP_DAYS_BEFORE) || 14,
        INVENTORY_DAYS_AHEAD: Number(process.env.INVENTORY_DAYS_AHEAD) || 30,
        PUBLISH_GRACE_MINUTES: Number(process.env.PUBLISH_GRACE_MINUTES) || 120,
        MAX_PUBLISH_ATTEMPTS: Number(process.env.MAX_PUBLISH_ATTEMPTS) || 3,
        MEDIA_RETENTION_DAYS: Number(process.env.MEDIA_RETENTION_DAYS) || 90,
        STORAGE_PROVIDER: process.env.STORAGE_PROVIDER || 'supabase',
        STORAGE_BUCKET: process.env.STORAGE_BUCKET || 'social-media',
        TIKTOK_AUDITED: (process.env.TIKTOK_AUDITED || 'false').toLowerCase() === 'true',
        EMAIL_APPROVER: process.env.EMAIL_APPROVER || 'lionel@leadersperformance.ae',
        EMAIL_EDITORS:
          process.env.EMAIL_EDITORS ||
          'sarath@leadersperformance.ae,asad@leadersperformance.ae',
        EMAIL_ADMIN: process.env.EMAIL_ADMIN || 'asif@leadersperformance.ae',
        EMAIL_INFO: process.env.EMAIL_INFO || 'info@leadersperformance.ae',
      };

      res.status(200).json({
        success: true,
        data: {
          accounts,
          channelAliases,
          folderRules,
          recentJobRuns,
          settings,
        },
      });
    } catch (err: any) {
      console.error(`[HardeningController] postId=none listAccountsAndSettings error:`, err?.message);
      res.status(500).json({
        success: false,
        code: 'LIST_ACCOUNTS_ERROR',
        error: err?.message || 'Failed to list accounts and settings',
      });
    }
  };

  /**
   * POST /api/v1/social-crm/accounts
   * Admin creates or updates a connected SocialAccount (encrypting tokens with AES-256-GCM) or adds a ChannelAlias.
   */
  public upsertAccountOrAlias = async (req: Request, res: Response): Promise<void> => {
    // Changing where approved posts publish: Super Admin only, and every change is audited (B86)
    if (!requireRole(req, res, ['super_admin'])) return;
    const actor = req.crmUser!.email;
    const audit = (action: string, entity: string, details: string, metadata: Record<string, any>) =>
      automationPrisma.socialAuditLog.create({
        data: { actor, action, entity, details, ipAddress: req.ip || null, metadata },
      });

    try {
      if (req.body?.alias) {
        const cleanAlias = String(req.body.alias).toLowerCase().trim();
        const platform = String(req.body.platform || 'LINKEDIN').toUpperCase() as Platform;
        const mode = String(req.body.mode || 'AUTO').toUpperCase() as PublishMode;
        const accountId = req.body.accountId ? String(req.body.accountId) : null;

        // An alias may only name an existing account of its platform, so it never dangles (B140)
        if (accountId) {
          const target = await automationPrisma.socialAccount.findUnique({ where: { id: accountId } });
          if (!target || target.platform !== platform) {
            res.status(400).json({
              success: false,
              code: 'VALIDATION_ERROR',
              error: `accountId must be an existing ${platform} account.`,
            });
            return;
          }
        }

        const previous = await automationPrisma.channelAlias.findUnique({ where: { alias: cleanAlias } });
        const [aliasRow] = await automationPrisma.$transaction([
          automationPrisma.channelAlias.upsert({
            where: { alias: cleanAlias },
            update: { platform, mode, accountId },
            create: { alias: cleanAlias, platform, mode, accountId },
          }),
          audit(
            'CRM_CHANNEL_ALIAS_SAVED',
            `ChannelAlias "${cleanAlias}"`,
            `Channel alias "${cleanAlias}" set to ${platform}/${mode}, account ${accountId || 'none'}`,
            {
              before: previous
                ? { platform: previous.platform, mode: previous.mode, accountId: previous.accountId }
                : null,
              after: { platform, mode, accountId },
            }
          ),
        ]);

        res.status(200).json({
          success: true,
          data: { channelAlias: aliasRow },
        });
        return;
      }

      const platform = String(req.body?.platform || '').toUpperCase() as Platform;
      const label = String(req.body?.label || '').trim();
      const externalId = String(req.body?.externalId || '').trim();

      if (!platform || !label || !externalId) {
        res.status(400).json({
          success: false,
          code: 'VALIDATION_ERROR',
          error: 'platform, label, and externalId are required.',
        });
        return;
      }

      const tokenEncrypted = req.body?.accessToken
        ? encryptToken(String(req.body.accessToken))
        : undefined;
      const refreshEncrypted = req.body?.refreshToken
        ? encryptToken(String(req.body.refreshToken))
        : undefined;
      const tokenExpiresAt = req.body?.tokenExpiresAt
        ? new Date(req.body.tokenExpiresAt)
        : undefined;

      const accountSelect = {
        id: true,
        platform: true,
        label: true,
        externalId: true,
        tokenExpiresAt: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      } as const;
      // What changed, never the token values
      const auditFields = {
        platform,
        label,
        externalId,
        accessTokenChanged: tokenEncrypted !== undefined,
        refreshTokenChanged: refreshEncrypted !== undefined,
        isActive: req.body?.isActive !== undefined ? Boolean(req.body.isActive) : undefined,
      };

      let account;
      if (req.body?.id) {
        const accountId = String(req.body.id);
        const previous = await automationPrisma.socialAccount.findUnique({
          where: { id: accountId },
          select: accountSelect,
        });
        if (!previous) {
          res.status(404).json({ success: false, code: 'NOT_FOUND', error: `Account ${accountId} not found.` });
          return;
        }
        [account] = await automationPrisma.$transaction([
          automationPrisma.socialAccount.update({
            where: { id: accountId },
            data: {
              platform,
              label,
              externalId,
              ...(tokenEncrypted !== undefined ? { tokenEncrypted } : {}),
              ...(refreshEncrypted !== undefined ? { refreshEncrypted } : {}),
              ...(tokenExpiresAt !== undefined ? { tokenExpiresAt } : {}),
              // Left as it is unless sent: an update must not reactivate a retired account (B120)
              ...(req.body?.isActive !== undefined ? { isActive: Boolean(req.body.isActive) } : {}),
            },
            select: accountSelect,
          }),
          audit(
            'CRM_SOCIAL_ACCOUNT_UPDATED',
            `SocialAccount ${accountId}`,
            `Account "${label}" (${platform}) updated`,
            {
              before: {
                platform: previous.platform,
                label: previous.label,
                externalId: previous.externalId,
                isActive: previous.isActive,
              },
              after: auditFields,
            }
          ),
        ]);
      } else {
        // A second row for the same platform account makes the publish account ambiguous (B120)
        const duplicate = await automationPrisma.socialAccount.findFirst({ where: { platform, externalId } });
        if (duplicate) {
          res.status(409).json({
            success: false,
            code: 'ACCOUNT_EXISTS',
            error: `A ${platform} account with this externalId already exists (id ${duplicate.id}); update it instead.`,
          });
          return;
        }
        const accountId = randomUUID();
        [account] = await automationPrisma.$transaction([
          automationPrisma.socialAccount.create({
            data: {
              id: accountId,
              platform,
              label,
              externalId,
              tokenEncrypted: tokenEncrypted ?? null,
              refreshEncrypted: refreshEncrypted ?? null,
              tokenExpiresAt: tokenExpiresAt ?? null,
              isActive: true,
            },
            select: accountSelect,
          }),
          audit(
            'CRM_SOCIAL_ACCOUNT_CREATED',
            `SocialAccount ${accountId}`,
            `Account "${label}" (${platform}) created`,
            { after: auditFields }
          ),
        ]);
      }

      res.status(200).json({
        success: true,
        data: { account },
      });
    } catch (err: any) {
      console.error(`[HardeningController] postId=none upsertAccountOrAlias error:`, err?.message);
      res.status(500).json({
        success: false,
        code: 'UPSERT_ACCOUNT_ERROR',
        error: err?.message || 'Failed to save account or alias',
      });
    }
  };

  /**
   * POST /api/v1/social-crm/ingest/run-now
   * Admin triggers an immediate n8n Flow 1 or Flow 3 webhook run.
   */
  public triggerWebhookRunNow = async (req: Request, res: Response): Promise<void> => {
    try {
      const workflow = String(req.body?.workflow || 'flow1-content-dump').trim();
      const webhookUrl =
        workflow === 'flow3-inventory-check'
          ? (process.env.N8N_FLOW3_WEBHOOK_URL || '').trim()
          : (process.env.N8N_FLOW1_WEBHOOK_URL || '').trim();

      if (webhookUrl && process.env.NODE_ENV !== 'test') {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              triggeredBy: req.crmUser?.email || 'admin',
              isManualRun: true,
            }),
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
      }

      res.status(200).json({
        success: true,
        data: {
          workflow,
          triggered: true,
          triggeredBy: req.crmUser?.email || 'admin',
          webhookConfigured: Boolean(webhookUrl),
        },
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        code: 'RUN_NOW_ERROR',
        error: err?.message || 'Failed to trigger n8n webhook',
      });
    }
  };
}

export const hardeningController = new HardeningController();
