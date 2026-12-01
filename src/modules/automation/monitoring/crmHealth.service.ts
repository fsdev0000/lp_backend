import { Request, Response } from 'express';
import { automationPrisma } from '../state/transition';
import { notificationService, getRecipientLists } from '../notifications/notification.service';
import { notificationSettingsService } from '../notifications/settings.service';
import { isCrmAuthenticated } from '../../../middleware/crmRoleAuth';
import { InstagramAdapter } from '../../social/adapters/instagram.adapter';
import { LinkedInAdapter } from '../../social/adapters/linkedin.adapter';
import { TikTokAdapter } from '../../social/adapters/tiktok.adapter';
import { YouTubeAdapter } from '../../analytics/adapters/youtube.adapter';
import { getAppEnv, isLiveProduction } from '../../../config/appEnv';

export interface PlatformHealthStatus {
  status: 'CONNECTED' | 'TOKEN_EXPIRING' | 'DISCONNECTED' | 'AUDIT_PENDING' | 'APPROVAL_PENDING';
  label: string;
  tokenExpiresAt?: string | null;
  daysUntilExpiry?: number | null;
  details?: string;
  autoPublishEnabled: boolean;
}

export interface FlowHealthStatus {
  name: string;
  lastRunAt: string | null;
  /** RUNNING: started, not finished yet. UNKNOWN: the job table couldn't be read. */
  lastStatus: 'SUCCESS' | 'FAILED' | 'RUNNING' | 'NEVER_RUN' | 'UNKNOWN';
  lastExecutionId?: string | null;
  durationMs?: number | null;
}

export interface CrmHealthReport {
  status: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY';
  timestamp: string;
  uptimeSeconds: number;
  environment: string;
  database: {
    status: 'UP' | 'DOWN';
    latencyMs: number;
  };
  platforms: {
    youtube: PlatformHealthStatus;
    instagram: PlatformHealthStatus;
    tiktok: PlatformHealthStatus;
    linkedin: PlatformHealthStatus;
  };
  n8nFlows: {
    flow1_content_dump: FlowHealthStatus;
    flow2_publisher: FlowHealthStatus;
    flow3_inventory_check: FlowHealthStatus;
    flow4_calendar_audit: FlowHealthStatus;
    flow5_daily_digest: FlowHealthStatus;
    error_alert_trigger: FlowHealthStatus;
  };
  publishingFlags: PublishingFlags;
}

export interface PublishingFlags {
  youtube: boolean;
  instagram: boolean;
  tiktok: boolean;
  linkedin: boolean;
  dryRunGlobal: boolean;
}

const PUBLISHING_FLAGS_KEY = 'publishing_flags';

/**
 * Local, staging and production share the database, so each environment keeps its own publishing flags.
 * Production keeps the original key, so its current flags stay as they are.
 */
function publishingFlagsKey(): string {
  return isLiveProduction() ? PUBLISHING_FLAGS_KEY : `${PUBLISHING_FLAGS_KEY}:${getAppEnv()}`;
}

/** Result of one cheap live call to a platform (cached, see LIVE_CHECK_TTL_MS). */
interface LiveCheck {
  connected: boolean;
  ok: boolean;
  message: string;
  expiresAt?: Date | string | null;
}

type LivePlatform = 'youtube' | 'instagram' | 'tiktok' | 'linkedin';

/**
 * Wraps a promise with a timeout in milliseconds.
 * Ensures long-running or stalled DB pooler requests reject cleanly.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number = 5000): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Operation timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

export const DEFAULT_PUBLISHING_FLAGS: PublishingFlags = {
  youtube: false,         // Off: no live posts until the owner says so (13 Nov 2026)
  instagram: false,       // Off: no live posts until the owner says so (13 Nov 2026)
  tiktok: false,          // Keep disabled (pending audit)
  linkedin: false,        // Keep disabled (pending community management approval)
  dryRunGlobal: true,     // Global dry run active in testing
};

export class CrmHealthService {
  private daemonInterval: NodeJS.Timeout | null = null;
  private lastReportedStatus: Record<string, string> = {};
  private readonly CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
  // Just under the daemon interval, so each daemon run checks again; CRM calls in between reuse the result.
  private readonly LIVE_CHECK_TTL_MS = 4 * 60 * 1000;
  private liveChecks: { at: number; result: Record<LivePlatform, LiveCheck> } | null = null;

  /**
   * Retrieves or updates per-platform publishing feature flags (Task 14).
   */
  public async getPublishingFlags(): Promise<PublishingFlags> {
    try {
      return await this.getPublishingFlagsStrict();
    } catch {
      // Fallback: dry run on. Callers that must not treat a failed read as "off" use getPublishingFlagsStrict().
      return { ...DEFAULT_PUBLISHING_FLAGS };
    }
  }

  /**
   * Like getPublishingFlags, but throws when the flags can't be read (DB error or timeout) instead of answering with
   * the defaults, so a slow read isn't mistaken for "publishing switched off". No saved row still means the defaults.
   */
  public async getPublishingFlagsStrict(): Promise<PublishingFlags> {
    const setting = await withTimeout<any>(
      (automationPrisma as any).crmSetting.findUnique({
        where: { key: publishingFlagsKey() },
      }),
      5000
    );
    if (setting && setting.value) {
      const val = typeof setting.value === 'string' ? JSON.parse(setting.value) : setting.value;
      return {
        ...DEFAULT_PUBLISHING_FLAGS,
        ...val,
      };
    }
    return { ...DEFAULT_PUBLISHING_FLAGS };
  }

  public async updatePublishingFlags(patch: Partial<PublishingFlags>): Promise<PublishingFlags> {
    const current = await this.getPublishingFlags();
    const updated: PublishingFlags = {
      youtube: typeof patch.youtube === 'boolean' ? patch.youtube : current.youtube,
      instagram: typeof patch.instagram === 'boolean' ? patch.instagram : current.instagram,
      tiktok: typeof patch.tiktok === 'boolean' ? patch.tiktok : current.tiktok,
      linkedin: typeof patch.linkedin === 'boolean' ? patch.linkedin : current.linkedin,
      dryRunGlobal: typeof patch.dryRunGlobal === 'boolean' ? patch.dryRunGlobal : current.dryRunGlobal,
    };

    const key = publishingFlagsKey();
    let saved: any;
    try {
      saved = await withTimeout<any>(
        (automationPrisma as any).crmSetting.upsert({
          where: { key },
          update: { value: updated, updatedAt: new Date() },
          create: {
            key,
            value: updated,
            description: `Per-platform auto-publishing toggles and dry-run flag for Social CRM (${getAppEnv()})`,
          },
        }),
        5000
      );
    } catch (e: any) {
      // Never answer with flags that weren't saved (e.g. dry-run looking on while it is still off).
      console.warn('[CrmHealthService] Could not persist publishing flags:', e?.message);
      throw new Error('Could not save the publishing flags; nothing was changed.');
    }

    const value = typeof saved?.value === 'string' ? JSON.parse(saved.value) : saved?.value;
    return { ...DEFAULT_PUBLISHING_FLAGS, ...(value || {}) };
  }

  private async checkYouTube(): Promise<LiveCheck> {
    if (!process.env.YOUTUBE_API_KEY) {
      return { connected: false, ok: false, message: 'YouTube API key not set' };
    }
    const ping = await new YouTubeAdapter().ping();
    return ping.status === 'HEALTHY'
      ? { connected: true, ok: true, message: 'YouTube Data API answered (API key, public channel data)' }
      : { connected: true, ok: false, message: `YouTube Data API check failed (${ping.status})` };
  }

  private async checkInstagram(): Promise<LiveCheck> {
    const adapter = new InstagramAdapter();
    const conn = await adapter.getActiveConnection();
    if (!conn || !conn.accessToken) {
      return { connected: false, ok: false, message: 'Instagram Professional account not connected' };
    }
    const ping = await adapter.ping();
    return { connected: true, ok: ping.status === 'HEALTHY', message: ping.message, expiresAt: conn.tokenExpiresAt };
  }

  private async checkTikTok(): Promise<LiveCheck> {
    const adapter = new TikTokAdapter();
    const conn = await adapter.getActiveConnection();
    if (!conn || !conn.accessToken) {
      return { connected: false, ok: false, message: 'TikTok account not connected' };
    }
    try {
      const profile = await adapter.fetchUserProfile(conn.accessToken);
      const audit = process.env.TIKTOK_AUDITED === 'true' ? '' : ' (app audit pending: posts stay private)';
      return { connected: true, ok: true, message: `Connected as @${profile.username}${audit}` };
    } catch (err: any) {
      return {
        connected: true,
        ok: false,
        message: err?.statusCode === 401 ? 'TikTok rejected the access token (HTTP 401)' : err?.message || 'TikTok check failed',
      };
    }
  }

  private async checkLinkedIn(): Promise<LiveCheck> {
    const adapter = new LinkedInAdapter();
    // Renews an expiring token first, as every LinkedIn call does, so a renewable token isn't reported as broken.
    const [member, page] = await Promise.all([
      adapter.ensureValidConnection('member'),
      adapter.ensureValidConnection('page'),
    ]);
    if (!member && !page) {
      return { connected: false, ok: false, message: 'LinkedIn not connected' };
    }
    const ping = await adapter.ping();
    // Lionel's profile publishes, so its expiry counts; with a refresh token, the refresh token's expiry.
    const conn: any = member || page;
    const expiresAt = conn.refreshToken ? conn.refreshTokenExpiresAt ?? null : conn.tokenExpiresAt;
    return { connected: true, ok: ping.status === 'HEALTHY', message: ping.message, expiresAt };
  }

  /** One cheap read call per platform, cached for LIVE_CHECK_TTL_MS. */
  private async getLiveChecks(): Promise<Record<LivePlatform, LiveCheck>> {
    if (this.liveChecks && Date.now() - this.liveChecks.at < this.LIVE_CHECK_TTL_MS) {
      return this.liveChecks.result;
    }
    const guard = (check: () => Promise<LiveCheck>): Promise<LiveCheck> =>
      withTimeout(check(), 8000).catch((err: any) => ({
        connected: true,
        ok: false,
        message: err?.message || 'Check failed',
      }));
    const [youtube, instagram, tiktok, linkedin] = await Promise.all([
      guard(() => this.checkYouTube()),
      guard(() => this.checkInstagram()),
      guard(() => this.checkTikTok()),
      guard(() => this.checkLinkedIn()),
    ]);
    const result = { youtube, instagram, tiktok, linkedin };
    this.liveChecks = { at: Date.now(), result };
    return result;
  }

  /**
   * Generates comprehensive Health Status report for GET /crm/health (Task 13).
   */
  public async getHealthStatus(): Promise<CrmHealthReport> {
    const startDb = Date.now();
    let dbStatus: 'UP' | 'DOWN' = 'UP';
    let dbLatencyMs = 0;

    try {
      // 5-second fast-fail timeout so a frozen DB pooler never hangs the daemon/worker
      await withTimeout(automationPrisma.$queryRaw`SELECT 1`, 5000);
      dbLatencyMs = Date.now() - startDb;
    } catch {
      dbStatus = 'DOWN';
      dbLatencyMs = Date.now() - startDb;
    }

    const now = new Date();

    // Query n8n flows from JobRun table with 5s timeout
    const getFlowStatus = async (workflowName: string): Promise<FlowHealthStatus> => {
      try {
        const lastRun = await withTimeout(
          automationPrisma.jobRun.findFirst({
            where: { workflow: { contains: workflowName, mode: 'insensitive' } },
            orderBy: { startedAt: 'desc' },
          }),
          5000
        );

        if (!lastRun) {
          return {
            name: workflowName,
            lastRunAt: null,
            lastStatus: 'NEVER_RUN',
          };
        }

        const durationMs =
          lastRun.finishedAt && lastRun.startedAt
            ? new Date(lastRun.finishedAt).getTime() - new Date(lastRun.startedAt).getTime()
            : null;

        return {
          name: workflowName,
          lastRunAt: lastRun.finishedAt ? new Date(lastRun.finishedAt).toISOString() : new Date(lastRun.startedAt).toISOString(),
          lastStatus: lastRun.error ? 'FAILED' : lastRun.finishedAt ? 'SUCCESS' : 'RUNNING',
          lastExecutionId: lastRun.id,
          durationMs,
        };
      } catch {
        // The query failed or timed out: unknown, not "never run".
        return {
          name: workflowName,
          lastRunAt: null,
          lastStatus: 'UNKNOWN',
        };
      }
    };

    // Query social account connections with 5s timeout (combines crm_social_accounts and social_account_connections)
    const fetchConnections = async (): Promise<any[]> => {
      try {
        const [crmAccounts, oauthConnections] = await Promise.all([
          withTimeout<any[]>(
            automationPrisma.socialAccount.findMany({
              where: { isActive: true },
            }),
            5000
          ).catch(() => []),
          withTimeout<any[]>(
            (automationPrisma as any).socialAccountConnection.findMany({
              where: { status: { not: 'DISCONNECTED' } },
            }),
            5000
          ).catch(() => []),
        ]);
        return [...(crmAccounts || []), ...(oauthConnections || [])];
      } catch {
        return [];
      }
    };

    // Execute publishing flags, connections, and flow health queries concurrently to guarantee response <= 10s
    const [publishingFlags, connections, live, [flow1, flow2, flow3, flow4, flow5, errorFlow]] = await Promise.all([
      this.getPublishingFlags(),
      fetchConnections(),
      this.getLiveChecks(),
      Promise.all([
        getFlowStatus('Content Dump'),
        getFlowStatus('Publisher'),
        getFlowStatus('Inventory Check'),
        getFlowStatus('Calendar Verification'),
        getFlowStatus('Daily Digest'),
        getFlowStatus('Error Alert'),
      ]),
    ]);

    const getDaysRemaining = (expDate?: Date | string | null): number | null => {
      if (!expDate) return null;
      return Math.round((new Date(expDate).getTime() - now.getTime()) / (24 * 3600 * 1000));
    };

    // Every platform's status comes from a real (cached) check of its connection.
    const fromLiveCheck = (label: string, check: LiveCheck, autoPublishEnabled: boolean): PlatformHealthStatus => {
      const days = getDaysRemaining(check.expiresAt);
      let status: PlatformHealthStatus['status'] = 'CONNECTED';
      let details = check.message;
      if (!check.connected || !check.ok) {
        status = 'DISCONNECTED';
      } else if (days !== null && days < 0) {
        status = 'DISCONNECTED';
        details = `Token expired on ${new Date(check.expiresAt as any).toISOString().slice(0, 10)}`;
      } else if (days !== null && days < 7) {
        status = 'TOKEN_EXPIRING';
      }
      return {
        label,
        status,
        tokenExpiresAt: check.expiresAt ? new Date(check.expiresAt).toISOString() : null,
        daysUntilExpiry: days,
        autoPublishEnabled,
        details,
      };
    };

    // Platform 1: YouTube (the API key the CRM's Analytics reads with; a publishing account without a refresh
    // token adds its expiry)
    const ytAccount = connections.find((c) => c.platform === 'YOUTUBE');
    const ytStatus = fromLiveCheck(
      'YouTube Data API v3',
      { ...live.youtube, expiresAt: ytAccount && !ytAccount.refreshEncrypted ? ytAccount.tokenExpiresAt : null },
      publishingFlags.youtube && !publishingFlags.dryRunGlobal
    );

    // Platform 2: Instagram (Meta may block a token that is still stored)
    const igStatus = fromLiveCheck(
      'Instagram Graph API Professional',
      live.instagram,
      publishingFlags.instagram && !publishingFlags.dryRunGlobal
    );

    // Platform 3: TikTok (24-hour access tokens are renewed automatically, so no expiry here)
    const ttStatus = fromLiveCheck(
      'TikTok Content Posting API',
      live.tiktok,
      publishingFlags.tiktok && !publishingFlags.dryRunGlobal
    );

    // Platform 4: LinkedIn (Lionel's profile and the company page)
    const liStatus = fromLiveCheck(
      'LinkedIn Community Management & Pages API',
      live.linkedin,
      publishingFlags.linkedin && !publishingFlags.dryRunGlobal
    );

    let overallStatus: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' = 'HEALTHY';
    if (dbStatus === 'DOWN') {
      overallStatus = 'UNHEALTHY';
    } else if (flow1.lastStatus === 'FAILED' || flow2.lastStatus === 'FAILED') {
      overallStatus = 'DEGRADED';
    }

    return {
      status: overallStatus,
      timestamp: now.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      environment: process.env.NODE_ENV || 'production',
      database: {
        status: dbStatus,
        latencyMs: dbLatencyMs,
      },
      platforms: {
        youtube: ytStatus,
        instagram: igStatus,
        tiktok: ttStatus,
        linkedin: liStatus,
      },
      n8nFlows: {
        flow1_content_dump: flow1,
        flow2_publisher: flow2,
        flow3_inventory_check: flow3,
        flow4_calendar_audit: flow4,
        flow5_daily_digest: flow5,
        error_alert_trigger: errorFlow,
      },
      publishingFlags,
    };
  }

  /**
   * 5-Minute Health Daemon execution step (Task 12).
   */
  public async runHealthCheck(): Promise<{
    status: string;
    alertsDispatched: number;
  }> {
    const report = await this.getHealthStatus();
    let alertsDispatched = 0;

    // Check platforms for unexpected disconnection
    for (const [key, plat] of Object.entries(report.platforms)) {
      if (plat.status === 'DISCONNECTED') {
        const prev = this.lastReportedStatus[key];
        if (prev !== 'DISCONNECTED') {
          this.lastReportedStatus[key] = 'DISCONNECTED';
          await notificationService.queueAccountAlert({
            type: 'ACCOUNT_DISCONNECTED',
            account: {
              id: key,
              platform: key.toUpperCase(),
              label: plat.label,
            },
            reason: plat.details || 'API authorization failed or disconnected',
            dedupeSuffix: new Date().toISOString().slice(0, 13), // 1 per hour
          });
          alertsDispatched++;
        }
      } else {
        this.lastReportedStatus[key] = plat.status;
      }
    }

    // Check overall health status (alert Asif on system failure or degradation): only when the status changes,
    // with a stable dedupe key (one per status per day), so restarts and other processes don't send it again.
    if (report.status === 'UNHEALTHY' || report.status === 'DEGRADED') {
      if (this.lastReportedStatus.SYSTEM !== report.status) {
        this.lastReportedStatus.SYSTEM = report.status;
        await notificationService.queueJobFailed({
          workflowName: 'CRM System Health Daemon (5-min check)',
          failedNode: report.database.status === 'DOWN' ? 'Database Connection' : 'Flow / Platform Degradation',
          errorMessage: `System health status is ${report.status}. Database: ${report.database.status} (${report.database.latencyMs}ms). Attention needed for Social CRM operations.`,
          executionId: `health-${report.status}-${new Date().toISOString().slice(0, 10)}`,
          isTest: false,
        });
        alertsDispatched++;
      }
    } else {
      this.lastReportedStatus.SYSTEM = report.status;
    }

    return {
      status: report.status,
      alertsDispatched,
    };
  }

  /**
   * Starts the 5-minute background health daemon.
   */
  public startHealthDaemon(): void {
    if (this.daemonInterval) return;
    console.log('[CrmHealthService] Starting 5-minute health check daemon...');
    this.daemonInterval = setInterval(() => {
      this.runHealthCheck().catch((err) => {
        console.error('[CrmHealthDaemon] Error running health check:', err?.message);
      });
    }, this.CHECK_INTERVAL_MS);
  }

  public stopHealthDaemon(): void {
    if (this.daemonInterval) {
      clearInterval(this.daemonInterval);
      this.daemonInterval = null;
    }
  }
}

export const crmHealthService = new CrmHealthService();

export const crmHealthHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const isAuthed = await isCrmAuthenticated(req);

    // Finding 17: Public probe returns minimal status; hide internal platform diagnostics, token expiry, and flags
    if (!isAuthed) {
      res.status(200).json({
        status: 'OK',
        uptimeSeconds: Math.round(process.uptime()),
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const report = await crmHealthService.getHealthStatus();
    const code = report.status === 'UNHEALTHY' ? 503 : 200;
    res.status(code).json(report);
  } catch (err: any) {
    res.status(500).json({ status: 'UNHEALTHY', error: err?.message });
  }
};
