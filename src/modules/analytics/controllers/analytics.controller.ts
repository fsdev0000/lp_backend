import { Request, Response } from 'express';
import { AnalyticsService } from '../services/analytics.service';
import { SseStreamManager } from '../realtime/sseStreamManager';
import { analyticsReportGeneratorService } from '../services/analyticsReportGenerator.service';

function getTargetDomain(req: Request): string {
  return (req as any).crmDomain || (req.query.domain as string) || 'leadersperformance.ae';
}

function getTargetWebsite(req: Request): string {
  return (req as any).crmWebsite || (req.query.website as string) || (req.query.domain as string) || 'leaders_performance';
}

const LIONEL_EERSTELING = 'lionel_eersteling';
const LEADERS_PERFORMANCE = 'leaders_performance';
const BRAND_NAMES: Record<string, string> = {
  [LIONEL_EERSTELING]: 'Lionel Eersteling',
  [LEADERS_PERFORMANCE]: 'Leaders Performance',
};

function isAdmin(req: Request): boolean {
  return req.crmUser?.role === 'super_admin' || req.crmUser?.role === 'admin';
}

function canUseBrand(req: Request, brand: string): boolean {
  return isAdmin(req) || (req.crmUser?.workspaces || []).includes(brand);
}

/**
 * Each social account belongs to one brand (as in automation/workspace.ts): YouTube, Instagram and Lionel's own
 * LinkedIn to Lionel Eersteling, the LinkedIn company page to Leaders Performance. A request that names a brand must
 * name that one (requireWorkspaceAuth has already checked the person may use it); a request that names none needs
 * access to it. Sends the 403 and returns false otherwise.
 */
function brandAllowed(req: Request, res: Response, brand: string): boolean {
  const allowed = res.locals.brandRequested ? req.crmWorkspace === brand : canUseBrand(req, brand);
  if (!allowed) {
    res.status(403).json({
      success: false,
      code: 'FORBIDDEN_WORKSPACE',
      error: `This account belongs to the ${BRAND_NAMES[brand]} workspace (workspace=${brand}).`,
    });
  }
  return allowed;
}

/** `refresh=true` (skip the platform caches) and POST /clarity/refresh: at most once per 5 minutes per resource. */
const REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;
const lastRefreshAt = new Map<string, number>();

function claimRefresh(resource: string): boolean {
  const now = Date.now();
  if (now - (lastRefreshAt.get(resource) || 0) < REFRESH_MIN_INTERVAL_MS) return false;
  lastRefreshAt.set(resource, now);
  return true;
}

/** Honours `refresh=true` for Admins only and within the interval above; otherwise the cached numbers are served. */
function allowRefresh(req: Request, resource: string): boolean {
  return req.query.refresh === 'true' && isAdmin(req) && claimRefresh(resource);
}

/** The executive report goes out by email: at most one manual dispatch an hour. */
const DISPATCH_MIN_INTERVAL_MS = 60 * 60 * 1000;
let lastDispatchAt = 0;

export class AnalyticsController {
  private service = new AnalyticsService();

  public getOverview = async (req: Request, res: Response): Promise<void> => {
    try {
      const range = (req.query.range as string) || '30d';
      const domain = getTargetDomain(req);
      const data = await this.service.getOverview(range, domain);
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getOverview failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve analytics overview',
      });
    }
  };

  public getChannels = async (req: Request, res: Response): Promise<void> => {
    try {
      const range = (req.query.range as string) || '30d';
      const domain = getTargetDomain(req);
      // Only the social accounts of brands the person may see (the LinkedIn row is the company page)
      const data = (await this.service.getChannels(range, domain)).filter((row) =>
        canUseBrand(req, row.id === 'linkedin' ? LEADERS_PERFORMANCE : LIONEL_EERSTELING)
      );
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getChannels failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve channel performance',
      });
    }
  };

  public getKeywords = async (req: Request, res: Response): Promise<void> => {
    try {
      const limit = parseInt(req.query.limit as string, 10) || 100;
      const range = (req.query.range as string) || '30d';
      const domain = getTargetDomain(req);
      const startDate = req.query.startDate as string | undefined;
      const endDate = req.query.endDate as string | undefined;

      const result = await this.service.getKeywords({
        limit,
        range,
        domain,
        startDate,
        endDate,
      });

      res.status(200).json({
        success: true,
        data: result,
        totals: result.totals,
        queries: result.queries,
      });
    } catch (error: any) {
      console.error('[AnalyticsController] getKeywords failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve search queries',
      });
    }
  };

  public getTelemetry = async (req: Request, res: Response): Promise<void> => {
    try {
      const website = getTargetWebsite(req);
      const data = await this.service.getTelemetry(website);
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getTelemetry failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve telemetry signals',
      });
    }
  };

  public getIntegrationsStatus = async (req: Request, res: Response): Promise<void> => {
    try {
      const data = await this.service.getIntegrationsStatus();
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getIntegrationsStatus failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to evaluate integration health',
      });
    }
  };

  public pingIntegration = async (req: Request, res: Response): Promise<void> => {
    try {
      const providerId = (Array.isArray(req.params.id) ? req.params.id[0] : req.params.id) || '';
      const data = await this.service.pingIntegration(providerId);
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] pingIntegration failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Integration ping failed',
      });
    }
  };

  public streamRealtime = (req: Request, res: Response): void => {
    SseStreamManager.getInstance().registerClient(req, res);
  };

  public getReportsSnapshot = async (req: Request, res: Response): Promise<void> => {
    try {
      const domain = getTargetDomain(req);
      const range = req.query.range as string | undefined;
      const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined;
      const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : undefined;
      const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 10;

      const data = await this.service.getReportsSnapshot(startDate, endDate, limit, domain, range);
      res.status(200).json({ success: true, data, domain });
    } catch (error: any) {
      console.error('[AnalyticsController] getReportsSnapshot failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to generate GA4 reports snapshot',
      });
    }
  };

  public getAiReferrals = async (req: Request, res: Response): Promise<void> => {
    try {
      const domain = getTargetDomain(req);
      const range = (req.query.range as string) || '30d';
      const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined;
      const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : undefined;

      const data = await this.service.getAiReferrals(range, domain, startDate, endDate);

      if (data.status === 'error') {
        res.status(503).json({
          success: false,
          status: 'error',
          error: data.error || 'GA4 service temporarily unavailable',
          rows: [],
          totals: data.totals || { users: 0, sessions: 0, engagedSessions: 0 },
          domain: data.domain || domain,
        });
        return;
      }

      res.status(200).json({
        success: true,
        status: data.status,
        rows: data.rows,
        totals: data.totals,
        data,
        domain: data.domain || domain,
      });
    } catch (error: any) {
      console.error('[AnalyticsController] getAiReferrals failed:', error);
      res.status(503).json({
        success: false,
        status: 'error',
        rows: [],
        totals: { users: 0, sessions: 0, engagedSessions: 0 },
        error: error?.message || 'Failed to retrieve AI referral analytics',
      });
    }
  };

  public getClaritySessions = async (req: Request, res: Response): Promise<void> => {
    try {
      const website = getTargetWebsite(req);
      const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 20;
      const data = await this.service.getClaritySessions(limit, website);
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getClaritySessions failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve Clarity sessions',
      });
    }
  };

  public getClarityAnalytics = async (req: Request, res: Response): Promise<void> => {
    try {
      const website = getTargetWebsite(req);
      const days = typeof req.query.days === 'string' ? parseInt(req.query.days, 10) : 1;
      const data = await this.service.getClarityAnalytics(website, false, days);
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getClarityAnalytics failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve Clarity analytics',
      });
    }
  };

  public refreshClarityAnalytics = async (req: Request, res: Response): Promise<void> => {
    try {
      const website = getTargetWebsite(req);
      if (!claimRefresh(`clarity:${website}`)) {
        res.status(429).json({
          success: false,
          code: 'REFRESH_TOO_SOON',
          error: 'Clarity was refreshed less than 5 minutes ago; its 10 calls a day are shared.',
        });
        return;
      }
      const data = await this.service.refreshClarityAnalytics(website);
      res.status(200).json({ success: true, message: 'Clarity cache refreshed', data });
    } catch (error: any) {
      console.error('[AnalyticsController] refreshClarityAnalytics failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to refresh Clarity analytics',
      });
    }
  };

  public getClarityRecordings = async (req: Request, res: Response): Promise<void> => {
    try {
      const website = getTargetWebsite(req);
      const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 20;
      const data = await this.service.getClarityRecordings(website, limit);
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getClarityRecordings failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve Clarity recordings',
      });
    }
  };

  public getClarityStatus = async (req: Request, res: Response): Promise<void> => {
    try {
      const website = getTargetWebsite(req);
      const data = await this.service.getClarityStatus(website);
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getClarityStatus failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to evaluate Clarity status',
      });
    }
  };

  public ingestClarityWebhook = async (req: Request, res: Response): Promise<void> => {
    try {
      const website = getTargetWebsite(req);
      const result = await this.service.ingestClarityWebhook(req.body, website);
      res.status(200).json({ success: true, data: result });
    } catch (error: any) {
      console.error('[AnalyticsController] ingestClarityWebhook failed:', error);
      res.status(error?.statusCode === 400 ? 400 : 500).json({
        success: false,
        error: error?.message || 'Failed to ingest Clarity webhook payload',
      });
    }
  };

  public getYouTubeAnalytics = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!brandAllowed(req, res, LIONEL_EERSTELING)) return;
      const range = ((req.query.range as string) || '7d').toLowerCase();
      const refresh = allowRefresh(req, `youtube:${range}`);
      const data = await this.service.getYouTubeAnalytics(range, refresh);
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getYouTubeAnalytics failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve YouTube analytics',
      });
    }
  };

  public getYouTubeVideos = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!brandAllowed(req, res, LIONEL_EERSTELING)) return;
      const type = ((req.query.type as string) || 'videos').toLowerCase();
      if (type !== 'videos' && type !== 'shorts') {
        res.status(400).json({
          success: false,
          error: "Invalid type parameter. Expected 'videos' or 'shorts'.",
        });
        return;
      }
      const refresh = allowRefresh(req, `youtube:videos:${type}`);
      const videos = await this.service.getYouTubeVideos(type as 'videos' | 'shorts', refresh);
      res.status(200).json({ success: true, videos, data: { videos } });
    } catch (error: any) {
      console.error('[AnalyticsController] getYouTubeVideos failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve YouTube videos',
      });
    }
  };

  public getYouTubePlaylists = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!brandAllowed(req, res, LIONEL_EERSTELING)) return;
      const refresh = allowRefresh(req, 'youtube:playlists');
      const playlists = await this.service.getYouTubePlaylists(refresh);
      res.status(200).json({ success: true, playlists, data: { playlists } });
    } catch (error: any) {
      console.error('[AnalyticsController] getYouTubePlaylists failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve YouTube playlists',
      });
    }
  };

  public getLinkedInAnalytics = async (req: Request, res: Response): Promise<void> => {
    try {
      const range = ((req.query.range as string) || '7d').toLowerCase();
      // Without accountType: the resolved brand's account (Lionel's profile, or the company page). `all` is both.
      const accountType = (
        (req.query.accountType as string) ||
        (req.query.type as string) ||
        (req.crmWorkspace === LIONEL_EERSTELING ? 'personal' : 'business')
      ).toLowerCase();
      if (accountType !== 'business' && accountType !== 'personal' && accountType !== 'all') {
        res.status(400).json({
          success: false,
          error: "Invalid accountType parameter. Expected 'business', 'personal' or 'all'.",
        });
        return;
      }
      if (accountType === 'all') {
        if (!canUseBrand(req, LEADERS_PERFORMANCE) || !canUseBrand(req, LIONEL_EERSTELING)) {
          res.status(403).json({
            success: false,
            code: 'FORBIDDEN_WORKSPACE',
            error: 'accountType=all returns both the company page and Lionel’s profile, which needs both workspaces.',
          });
          return;
        }
      } else if (!brandAllowed(req, res, accountType === 'personal' ? LIONEL_EERSTELING : LEADERS_PERFORMANCE)) {
        return;
      }
      const refresh = allowRefresh(req, `linkedin:${accountType}:${range}`);
      const data = await this.service.getLinkedInAnalytics(range, refresh, accountType);
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getLinkedInAnalytics failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve LinkedIn analytics',
      });
    }
  };

  public getLinkedInPosts = async (req: Request, res: Response): Promise<void> => {
    try {
      const target = (
        (req.query.target as string) ||
        (req.query.accountType as string) ||
        (req.crmWorkspace === LIONEL_EERSTELING ? 'member' : 'company')
      ).toLowerCase();
      const personal = target === 'member' || target === 'personal';
      if (!brandAllowed(req, res, personal ? LIONEL_EERSTELING : LEADERS_PERFORMANCE)) return;
      const refresh = allowRefresh(req, `linkedin:posts:${personal ? 'member' : 'company'}`);
      const posts = personal
        ? await this.service.getLinkedInPersonalPosts(refresh)
        : await this.service.getLinkedInPosts(refresh);
      res.status(200).json({ success: true, posts, data: { posts } });
    } catch (error: any) {
      console.error('[AnalyticsController] getLinkedInPosts failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve LinkedIn posts',
      });
    }
  };

  public getInstagramAnalytics = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!brandAllowed(req, res, LIONEL_EERSTELING)) return;
      const range = ((req.query.range as string) || '7d').toLowerCase();
      const refresh = allowRefresh(req, `instagram:${range}`);
      const data = await this.service.getInstagramAnalytics(range, refresh);
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[AnalyticsController] getInstagramAnalytics failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve Instagram analytics',
      });
    }
  };

  public getInstagramPosts = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!brandAllowed(req, res, LIONEL_EERSTELING)) return;
      const refresh = allowRefresh(req, 'instagram:posts');
      const posts = await this.service.getInstagramPosts(refresh);
      res.status(200).json({ success: true, posts, data: { posts } });
    } catch (error: any) {
      console.error('[AnalyticsController] getInstagramPosts failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to retrieve Instagram posts',
      });
    }
  };

  public exportReport = async (req: Request, res: Response): Promise<void> => {
    try {
      const format = ((req.query.format as string) || 'pdf').toLowerCase();
      if (!['csv', 'json', 'pdf'].includes(format)) {
        // Checked before the data is collected, so a bad format is a 400 even when GA4 or the DB is down
        res.status(400).json({ success: false, error: `Unsupported format "${format}". Use pdf, csv or json.` });
        return;
      }
      const domain = getTargetDomain(req);
      const range = (req.query.range as string) || '30d';
      const startDate = req.query.startDate as string | undefined;
      const endDate = req.query.endDate as string | undefined;
      const frequency = (range === '7d' ? 'WEEKLY' : range === '30d' ? 'MONTHLY' : 'ON_DEMAND') as any;

      const data = await analyticsReportGeneratorService.collectReportData({
        range,
        domain,
        startDate,
        endDate,
        frequency,
      });

      const dateStr = new Date().toISOString().slice(0, 10);

      if (format === 'csv') {
        const csv = analyticsReportGeneratorService.generateCsvReport(data);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="analytics-report-${domain}-${dateStr}.csv"`);
        res.status(200).send(csv);
        return;
      }

      if (format === 'json') {
        res.status(200).json({ success: true, data });
        return;
      }

      if (format === 'pdf') {
        const pdf = analyticsReportGeneratorService.generatePdfReport(data);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="analytics-report-${domain}-${dateStr}.pdf"`);
        res.status(200).send(pdf);
        return;
      }

      res.status(400).json({
        success: false,
        code: 'UNSUPPORTED_FORMAT',
        error: `Unsupported format "${format}". Supported formats are: pdf, csv, json. Note: CSV exports are RFC 4180 / UTF-8 compliant and open natively in Microsoft Excel.`,
      });
      return;
    } catch (error: any) {
      console.error('[AnalyticsController] exportReport failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to export analytics report',
      });
    }
  };

  public dispatchReport = async (req: Request, res: Response): Promise<void> => {
    const now = Date.now();
    if (now - lastDispatchAt < DISPATCH_MIN_INTERVAL_MS) {
      res.setHeader('Retry-After', String(Math.ceil((DISPATCH_MIN_INTERVAL_MS - (now - lastDispatchAt)) / 1000)));
      res.status(429).json({
        success: false,
        code: 'DISPATCH_RATE_LIMITED',
        error: 'An analytics report was already dispatched in the last hour.',
      });
      return;
    }
    const previousDispatchAt = lastDispatchAt;
    lastDispatchAt = now;

    try {
      const frequency = ((req.body?.frequency || req.query.frequency || 'WEEKLY') as string).toUpperCase() as any;
      const domain = getTargetDomain(req);

      const result = await analyticsReportGeneratorService.dispatchExecutiveAnalyticsReport({
        frequency,
        domain,
      });

      res.status(200).json({
        success: true,
        message: `Analytics report successfully dispatched (${frequency})`,
        data: result,
      });
    } catch (error: any) {
      // Nothing went out, so a retry is allowed
      lastDispatchAt = previousDispatchAt;
      console.error('[AnalyticsController] dispatchReport failed:', error);
      res.status(502).json({
        success: false,
        error: error?.message || 'Failed to dispatch analytics report',
      });
    }
  };
}


