import { prisma } from '../../../utils/prisma';
import {
  IClarityAdapter,
  ClarityUxMetrics,
  ClaritySessionRow,
  ClarityIngestResult,
  ClarityNormalizedMetrics,
  ClarityWebsiteStatus,
} from './interfaces';
import { getClarityWebsiteConfig, getAllClarityWebsites, ClarityWebsiteConfig } from '../config/clarity.config';
import { LiveErrorBoundary } from './liveErrorBoundary';
import { fetchWithTimeout } from './fetchWithTimeout';
import { isLiveProduction } from '../../../config/appEnv';

/** Clarity's Data Export API allows 10 calls per project per day. */
const CLARITY_DAILY_LIMIT = 10;
/** Calls are counted over the last 24 hours, which stays within the limit whatever day boundary Clarity uses. */
const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;

interface WebsiteCacheEntry {
  data: ClarityNormalizedMetrics;
  cachedAt: number;
  lastSuccess: number;
}

interface QuotaSnapshot {
  used: number;
  remaining: number;
}

export class ClarityAdapter implements IClarityAdapter {
  private static cache: Record<string, WebsiteCacheEntry> = {};
  /** Fallback for the DB counter (calls in the last 24 hours, per website) when the DB can't be read. */
  private static quotaCalls: Record<string, number[]> = {};
  private static quotaLock: Promise<unknown> = Promise.resolve();
  private static lastAnomalyAlert: Record<string, number> = {};

  // 3-hour cache TTL: at most 8 automatic calls a day, which leaves room for /refresh and status checks
  private readonly cacheTtlMs = 180 * 60 * 1000;
  private readonly defaultRageClickThreshold: number;

  constructor() {
    this.defaultRageClickThreshold = parseFloat(process.env.CLARITY_RAGE_CLICK_THRESHOLD || '0.015');
  }

  /**
   * Generates direct session playback URL for embedding or viewing in Social CRM
   */
  public getSessionPlaybackUrl(sessionId: string, websiteKey?: string): string {
    const config = getClarityWebsiteConfig(websiteKey);
    return `https://clarity.microsoft.com/projects/view/${config.projectId}/sessions/${sessionId}`;
  }

  /**
   * Evaluates if a session playback link format is valid and safe
   */
  public validatePlaybackUrl(url: string): boolean {
    try {
      const parsed = new URL(url);
      return (
        parsed.hostname === 'clarity.microsoft.com' &&
        parsed.pathname.includes('/projects/view/') &&
        parsed.pathname.includes('/sessions/')
      );
    } catch {
      return false;
    }
  }

  /**
   * Legacy interface compatibility for aggregated UX telemetry
   */
  public async getUxTelemetryMetrics(websiteKey = 'leaders_performance'): Promise<ClarityUxMetrics> {
    const analytics = await this.getLiveAnalytics(websiteKey);
    // Without Clarity numbers these are unknown (null), not zeros or a made-up dwell time.
    const known = !analytics.isFallback;
    return {
      activeTelemetryStreams: known ? analytics.totalSessions : null,
      avgDwellSeconds: known ? analytics.executiveDwellSeconds : null,
      dwellTimeFormatted: known ? analytics.executiveDwellFormatted : null,
      rageClickRate: known ? analytics.rageClickRatio : null,
      deadClickRate: known ? analytics.deadClickRatio : null,
      ingestionLatencyMs: analytics.ingestionLatencyMs,
      sessionPlaybackBaseUrl: `https://clarity.microsoft.com/projects/view/${analytics.projectId}/sessions`,
    };
  }

  /**
   * 5.2 & 5.3: Core Clarity Data Export API integration with multi-website support,
   * PostgreSQL persistence, quota enforcement, and 15-minute caching.
   */
  public async getLiveAnalytics(
    websiteKey = 'leaders_performance',
    forceRefresh = false,
    numOfDays = 1
  ): Promise<ClarityNormalizedMetrics> {
    const config = getClarityWebsiteConfig(websiteKey);
    const daysParam = Math.min(Math.max(numOfDays || 1, 1), 3); // Clarity allows 1, 2, or 3 days
    const cacheKey = `${config.key}:${daysParam}`;
    const cached = ClarityAdapter.cache[cacheKey];
    const now = Date.now();

    // Return warm cache if valid and not forcing refresh
    if (!forceRefresh && cached && now - cached.cachedAt < this.cacheTtlMs) {
      return {
        ...cached.data,
        isStale: false,
      };
    }

    if (!config.token) {
      console.warn(`[ClarityAdapter] No token configured for ${config.key}. Serving empty fallback.`);
      return this.getFallbackNormalizedMetrics(config, cached ? new Date(cached.lastSuccess).toISOString() : null);
    }

    // Quota guard: Clarity's 10 calls per project per day, counted in the shared DB across every backend
    const quota = await this.reserveQuota(config.key);
    if (!quota.allowed) {
      console.warn(`[ClarityAdapter] Daily quota of ${CLARITY_DAILY_LIMIT} calls used for ${config.key}. Serving cached/fallback metrics.`);
      if (cached) {
        return {
          ...cached.data,
          isStale: true,
          quotaExceeded: true,
          quotaStatus: this.quotaStatusOf(quota.snapshot),
        };
      }
      return {
        ...this.getFallbackNormalizedMetrics(config, null, quota.snapshot),
        quotaExceeded: true,
      };
    }

    const start = Date.now();

    try {
      const response = await fetchWithTimeout(
        `https://www.clarity.ms/export-data/api/v1/project-live-insights?numOfDays=${daysParam}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${config.token}`,
            'Content-Type': 'application/json',
          },
        }
      );

      if (!response.ok) {
        throw new Error(`Clarity Data Export API returned HTTP ${response.status}: ${response.statusText}`);
      }

      const rawData = (await response.json()) as any[];
      const ingestionLatencyMs = Date.now() - start;

      // Normalize raw metric items from Clarity Data Export API
      const normalized = this.normalizeClarityPayload(rawData, config, ingestionLatencyMs, quota.snapshot);

      // Persist to PostgreSQL (clarity_telemetry_snapshots); shared DB, so the live backend only
      if (isLiveProduction()) {
        await this.persistSnapshot(normalized, rawData);
      }

      // 5.6: Anomaly Detection
      await this.detectAndLogAnomalies(normalized);

      // Store in memory cache
      ClarityAdapter.cache[cacheKey] = {
        data: normalized,
        cachedAt: now,
        lastSuccess: now,
      };

      return normalized;
    } catch (err: any) {
      await LiveErrorBoundary.logUpstreamError('CLARITY', `project-live-insights:${config.key}`, err);

      // Return stale cached data if available rather than breaking
      if (cached) {
        return {
          ...cached.data,
          isStale: true,
          ingestionLatencyMs: Date.now() - start,
        };
      }

      return this.getFallbackNormalizedMetrics(config, null, quota.snapshot);
    }
  }

  /**
   * 5.4: Retrieves available session recording metadata and verified playback links
   */
  public async getRecordings(websiteKey = 'leaders_performance', limit = 20): Promise<ClaritySessionRow[]> {
    return this.getSessions(limit, websiteKey);
  }

  /**
   * 5.4 & 5.5: Retrieves recorded sessions associated with attribution_visits and verified playback links
   */
  public async getSessions(limit = 20, websiteKey = 'leaders_performance'): Promise<ClaritySessionRow[]> {
    const config = getClarityWebsiteConfig(websiteKey);

    try {
      const isLp = config.key === 'leaders_performance';

      // Query real attribution visits from PostgreSQL database
      // Issue 3.3: Exclude staging and localhost visits from contaminating session listings
      const attributedVisits = await prisma.attributionVisit.findMany({
        where: isLp
          ? {
              NOT: [
                { landingPage: { contains: 'lioneleersteling' } },
                { landingPage: { contains: 'staging' } },
                { landingPage: { contains: 'localhost' } },
              ],
            }
          : {
              landingPage: { contains: 'lioneleersteling' },
              NOT: [
                { landingPage: { contains: 'staging' } },
                { landingPage: { contains: 'localhost' } },
              ],
            },
        take: limit,
        orderBy: [{ email: 'desc' }, { createdAt: 'desc' }],
      });

      const sessions: ClaritySessionRow[] = [];

      // These are website visits, not Clarity recordings: attribution_visits stores no Clarity session, so the
      // recording link and Clarity's per-session numbers are unknown (null) rather than made up.
      attributedVisits.forEach((visit) => {
        sessions.push({
          sessionId: null,
          playbackUrl: null,
          dwellSeconds: null,
          dwellTimeFormatted: null,
          rageClicks: null,
          rageClickRate: null,
          deadClicks: null,
          quickBack: null,
          device: visit.device || null,
          country: visit.country || null,
          city: visit.city || null,
          landingPage: visit.landingPage.startsWith('http') ? visit.landingPage : `${config.url}${visit.landingPage.startsWith('/') ? '' : '/'}${visit.landingPage}`,
          lead: visit.email
            ? {
                name: visit.leadName || null,
                email: visit.email,
                form: visit.leadForm || null,
              }
            : undefined,
          timestamp: visit.createdAt ? new Date(visit.createdAt).toISOString() : new Date().toISOString(),
        });
      });

      // Issue 3.4: Return actual sessions only. Do not return fake curated sessions.
      return sessions;
    } catch (err: any) {
      console.warn(`[ClarityAdapter] Error querying sessions for ${config.key}:`, err.message);
      return [];
    }
  }

  /**
   * 5.1 & 5.7: Health check and status check for a specific website
   */
  public async getWebsiteStatus(websiteKey = 'leaders_performance'): Promise<ClarityWebsiteStatus> {
    const config = getClarityWebsiteConfig(websiteKey);
    const start = Date.now();

    if (!config.token) {
      return {
        websiteKey: config.key,
        websiteName: config.name,
        websiteUrl: config.url,
        projectId: config.projectId,
        hasToken: false,
        status: 'DOWN',
        latencyMs: 0,
        lastSync: null,
        quotaStatus: 'No token configured in .env',
      };
    }

    // A status check is a real Clarity call too, so it counts against the same daily quota.
    const quota = await this.reserveQuota(config.key);
    const lastSync = this.lastSuccessFor(config.key);
    if (!quota.allowed) {
      return {
        websiteKey: config.key,
        websiteName: config.name,
        websiteUrl: config.url,
        projectId: config.projectId,
        hasToken: true,
        status: 'DEGRADED',
        latencyMs: 0,
        lastSync,
        quotaStatus: `Not checked: all ${CLARITY_DAILY_LIMIT} Clarity calls of the last 24 hours are used`,
      };
    }

    try {
      const res = await fetchWithTimeout('https://www.clarity.ms/export-data/api/v1/project-live-insights?numOfDays=1', {
        headers: { Authorization: `Bearer ${config.token}` },
      });

      const latencyMs = Date.now() - start;

      return {
        websiteKey: config.key,
        websiteName: config.name,
        websiteUrl: config.url,
        projectId: config.projectId,
        hasToken: true,
        status: res.ok ? 'HEALTHY' : 'DEGRADED',
        latencyMs,
        lastSync,
        quotaStatus: `${quota.snapshot.used} of ${CLARITY_DAILY_LIMIT} Clarity calls used in the last 24 hours`,
      };
    } catch {
      return {
        websiteKey: config.key,
        websiteName: config.name,
        websiteUrl: config.url,
        projectId: config.projectId,
        hasToken: true,
        status: 'DOWN',
        latencyMs: Date.now() - start,
        lastSync: null,
        quotaStatus: 'Upstream unreachable',
      };
    }
  }

  /**
   * Returns status across all registered Clarity websites
   */
  public async getAllWebsitesStatus(): Promise<ClarityWebsiteStatus[]> {
    const websites = getAllClarityWebsites();
    return Promise.all(websites.map((w) => this.getWebsiteStatus(w.key)));
  }

  /**
   * Ingests external webhook payload or client tracking event
   */
  public async ingestWebhookPayload(payload: any, websiteKey = 'leaders_performance'): Promise<ClarityIngestResult> {
    const config = getClarityWebsiteConfig(websiteKey);

    // Only what the payload says is stored: no made-up dwell time, click total, device or session ID.
    const toNumber = (value: unknown): number | null => {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
      return Number.isFinite(n) ? n : null;
    };
    const dwellSeconds = toNumber(payload?.dwellSeconds ?? payload?.duration);
    if (dwellSeconds === null || dwellSeconds < 0) {
      throw Object.assign(new Error('dwellSeconds (or duration) is required, in seconds.'), { statusCode: 400 });
    }

    try {
      const sessionId = typeof payload.sessionId === 'string' && payload.sessionId.trim() ? payload.sessionId.trim() : null;
      const playbackUrl = sessionId ? this.getSessionPlaybackUrl(sessionId, config.key) : null;

      const totalClicks = toNumber(payload.totalClicks);
      const rageClicks = toNumber(payload.rageClicks) ?? 0;
      const deadClicks = toNumber(payload.deadClicks) ?? 0;
      const quickBack = Boolean(payload.quickBack || dwellSeconds < 4);

      const rageClickRate = totalClicks && totalClicks > 0 ? rageClicks / totalClicks : toNumber(payload.rageClickRate) ?? 0;
      const deadClickRate = totalClicks && totalClicks > 0 ? deadClicks / totalClicks : toNumber(payload.deadClickRate) ?? 0;

      const snapshot = await prisma.clarityTelemetrySnapshot.create({
        data: {
          websiteKey: config.key,
          totalSessions: 1,
          avgDwellSeconds: Math.round(dwellSeconds),
          rageClickCount: Math.round(rageClicks),
          rageClickRate,
          deadClickCount: Math.round(deadClicks),
          deadClickRate,
          quickBackRate: quickBack ? 1.0 : 0.0,
          deviceBreakdown: payload.device ?? undefined,
        },
      });

      // attribution_visits has no Clarity session columns, so visits aren't linked to the session here.

      let anomalyDetected = false;
      if (rageClickRate > this.defaultRageClickThreshold) {
        anomalyDetected = true;
        // Same one-hour deduplication as the scheduled anomaly check
        const lastAlert = ClarityAdapter.lastAnomalyAlert[config.key] || 0;
        if (Date.now() - lastAlert >= 60 * 60 * 1000) {
          ClarityAdapter.lastAnomalyAlert[config.key] = Date.now();
          await this.logAnomalyAlert(config, rageClickRate, 'Real-time Webhook Stream', dwellSeconds);
        }
      }

      return {
        ingested: true,
        anomalyDetected,
        snapshotId: snapshot.id,
        sessionId,
        playbackUrl,
      };
    } catch (err: any) {
      await LiveErrorBoundary.logUpstreamError('CLARITY', `ingest:${config.key}`, err);
      throw err;
    }
  }

  public async ping(websiteKey = 'leaders_performance'): Promise<{ status: 'HEALTHY' | 'DEGRADED' | 'DOWN'; latencyMs: number }> {
    const status = await this.getWebsiteStatus(websiteKey);
    return {
      status: status.status,
      latencyMs: status.latencyMs,
    };
  }

  // ==========================================================================
  // PRIVATE HELPER METHODS
  // ==========================================================================

  private normalizeClarityPayload(
    rawData: any[],
    config: ClarityWebsiteConfig,
    latencyMs: number,
    quota: QuotaSnapshot
  ): ClarityNormalizedMetrics {
    const getMetric = (name: string) => rawData.find((m) => m.metricName === name);

    const deadClickInfo = getMetric('DeadClickCount')?.information?.[0] || {};
    const rageClickInfo = getMetric('RageClickCount')?.information?.[0] || {};
    const quickBackInfo = getMetric('QuickbackClick')?.information?.[0] || {};
    const excessiveScrollInfo = getMetric('ExcessiveScroll')?.information?.[0] || {};
    const scriptErrorInfo = getMetric('ScriptErrorCount')?.information?.[0] || {};
    const scrollDepthInfo = getMetric('ScrollDepth')?.information?.[0] || {};
    const trafficInfo = getMetric('Traffic')?.information?.[0] || {};
    const engagementInfo = getMetric('EngagementTime')?.information?.[0] || {};

    // Clarity sends numbers as strings, and its documented field names differ from the ones read here before
    // (distantUserCount, PagesPerSessionPercentage): accept both spellings. A missing value is unknown (null).
    const toNumber = (value: unknown): number | null => {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
      return Number.isFinite(n) ? n : null;
    };
    const totalSessions = trafficInfo.totalSessionCount || 0;
    const distinctUsers = toNumber(trafficInfo.distinctUserCount ?? trafficInfo.distantUserCount);
    const pagesPerSession = toNumber(trafficInfo.pagesPerSessionPercentage ?? trafficInfo.PagesPerSessionPercentage);

    const totalDwellSecs = engagementInfo.totalTime || 0;
    const activeDwellSecs = engagementInfo.activeTime || 0;
    // Issue 8.1: activeDwellSecs from Microsoft Clarity API is already the average active time
    // in seconds per session. Do NOT divide by totalSessions twice.
    const dwellSeconds = Math.round(activeDwellSecs || 0);
    const dwellFormatted = `${Math.floor(dwellSeconds / 60)}m ${dwellSeconds % 60}s`;

    const rageClickRatio = (rageClickInfo.sessionsWithMetricPercentage || 0) / 100;
    const deadClickRatio = (deadClickInfo.sessionsWithMetricPercentage || 0) / 100;
    const quickBackRatio = (quickBackInfo.sessionsWithMetricPercentage || 0) / 100;
    const excessiveScrollRatio = (excessiveScrollInfo.sessionsWithMetricPercentage || 0) / 100;

    const extractDimension = (metricName: string) => {
      const metric = getMetric(metricName);
      if (!metric?.information) return [];
      return metric.information
        .filter((item: any) => item.name || item.url)
        .map((item: any) => ({
          name: item.name || item.url || 'Unknown',
          sessions: item.sessionsCount || item.visitsCount || 0,
        }))
        .slice(0, 5);
    };

    const isLp = config.key === 'leaders_performance';

    // Issue 3.3: Exclude staging, dev, localhost, and non-production URLs from popularPages
    const isProductionUrl = (rawUrl: string): boolean => {
      if (!rawUrl) return false;
      const lower = rawUrl.toLowerCase();
      if (
        lower.includes('staging.') ||
        lower.includes('localhost') ||
        lower.includes('127.0.0.1') ||
        lower.includes('dev.') ||
        lower.includes('preview.') ||
        lower.includes('test.')
      ) {
        return false;
      }
      try {
        if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
          const parsed = new URL(rawUrl);
          const expectedDomain = isLp ? 'leadersperformance.ae' : 'lioneleersteling.com';
          return parsed.hostname === expectedDomain || parsed.hostname === `www.${expectedDomain}`;
        }
        return true;
      } catch {
        return false;
      }
    };

    const popularPages = (getMetric('PopularPages')?.information || [])
      .map((item: any) => ({ url: item.url || '', visits: item.visitsCount || 0 }))
      .filter((item: { url: string; visits: number }) => isProductionUrl(item.url))
      .slice(0, 5);

    const anomalyDetected = rageClickRatio > this.defaultRageClickThreshold && totalSessions >= 5;

    // Issue 3.4: Return actual provider data only. Do not fabricate cities.
    const cities = extractDimension('City');

    return {
      websiteKey: config.key,
      websiteName: config.name,
      websiteUrl: config.url,
      projectId: config.projectId,
      totalSessions,
      distinctUsers,
      pagesPerSession: pagesPerSession === null ? null : parseFloat(pagesPerSession.toFixed(2)),
      executiveDwellSeconds: dwellSeconds,
      executiveDwellFormatted: dwellFormatted,
      dwellBenchmarkMet: dwellSeconds >= 210, // 3m 30s benchmark
      rageClickRatio,
      rageClickRatioFormatted: `${(rageClickRatio * 100).toFixed(2)}%`,
      rageClickCount: rageClickInfo.subTotal || 0,
      deadClickRatio,
      deadClickCount: deadClickInfo.subTotal || 0,
      quickBackRatio,
      excessiveScrollRatio,
      averageScrollDepth: scrollDepthInfo.averageScrollDepth || null,
      scriptErrorCount: scriptErrorInfo.subTotal || 0,
      popularPages,
      browsers: extractDimension('Browser'),
      devices: extractDimension('Device'),
      operatingSystems: extractDimension('OS'),
      countries: extractDimension('Country'),
      cities,
      anomalyDetected,
      anomalyMessage: anomalyDetected
        ? `Executive friction warning: Rage click ratio ${(rageClickRatio * 100).toFixed(2)}% exceeds threshold ${this.defaultRageClickThreshold * 100}%`
        : undefined,
      ingestionLatencyMs: latencyMs,
      cachedAt: new Date().toISOString(),
      isStale: false,
      quotaStatus: this.quotaStatusOf(quota),
    };
  }

  private async persistSnapshot(metrics: ClarityNormalizedMetrics, rawData: any[]): Promise<void> {
    try {
      await prisma.clarityTelemetrySnapshot.create({
        data: {
          websiteKey: metrics.websiteKey,
          totalSessions: metrics.totalSessions,
          avgDwellSeconds: metrics.executiveDwellSeconds,
          rageClickCount: metrics.rageClickCount,
          rageClickRate: metrics.rageClickRatio,
          deadClickCount: metrics.deadClickCount,
          deadClickRate: metrics.deadClickRatio,
          quickBackRate: metrics.quickBackRatio,
          deviceBreakdown: {
            devices: metrics.devices,
            browsers: metrics.browsers,
            countries: metrics.countries,
          },
          rawInsights: rawData,
        },
      });
    } catch (err: any) {
      console.warn(`[ClarityAdapter] Notice persisting snapshot for ${metrics.websiteKey}:`, err.message);
    }
  }

  /**
   * 5.6: Anomaly Detector with deduplication (1-hour window)
   */
  private async detectAndLogAnomalies(metrics: ClarityNormalizedMetrics): Promise<void> {
    if (!metrics.anomalyDetected) return;

    const lastAlert = ClarityAdapter.lastAnomalyAlert[metrics.websiteKey] || 0;
    const oneHour = 60 * 60 * 1000;

    // Deduplication check: do not flood logs with identical alerts
    if (Date.now() - lastAlert < oneHour) {
      return;
    }

    ClarityAdapter.lastAnomalyAlert[metrics.websiteKey] = Date.now();
    await this.logAnomalyAlert(
      getClarityWebsiteConfig(metrics.websiteKey),
      metrics.rageClickRatio,
      'Last 24 Hours Window',
      metrics.executiveDwellSeconds
    );
  }

  private async logAnomalyAlert(
    config: ClarityWebsiteConfig,
    rageClickRatio: number,
    window: string,
    dwellSeconds: number
  ): Promise<void> {
    try {
      await prisma.systemLog.create({
        data: {
          level: 'warn',
          action: 'CLARITY_RAGE_CLICK_ANOMALY',
          details: JSON.stringify({
            severity: 'WARNING',
            website: config.name,
            websiteKey: config.key,
            url: config.url,
            metricValue: `${(rageClickRatio * 100).toFixed(2)}%`,
            threshold: `${(this.defaultRageClickThreshold * 100).toFixed(2)}%`,
            evaluationWindow: window,
            executiveDwellSeconds: dwellSeconds,
            benchmarkRequirement: 'Target Dwell Time > 3m 30s',
            timestamp: new Date().toISOString(),
          }),
        },
      });
    } catch (err: any) {
      console.warn('[ClarityAdapter] Error writing anomaly log:', err.message);
    }
  }

  /**
   * Reserves one Clarity call for a website, or refuses when the last 24 hours already used the daily limit. The
   * counter is in SystemConfig because every backend (local, staging, production) spends the same project quota.
   * Reservations are serialised in this process; the in-memory copy is used only when the DB can't be read.
   */
  private reserveQuota(websiteKey: string): Promise<{ allowed: boolean; snapshot: QuotaSnapshot }> {
    const run = ClarityAdapter.quotaLock.then(async () => {
      const configKey = `clarity_quota_calls_${websiteKey}`;
      const now = Date.now();
      let calls = ClarityAdapter.quotaCalls[websiteKey] || [];
      try {
        const row = await prisma.systemConfig.findUnique({ where: { key: configKey } });
        const parsed = row ? JSON.parse(row.value) : [];
        if (Array.isArray(parsed)) calls = parsed.filter((t: unknown): t is number => typeof t === 'number');
      } catch (err: any) {
        console.warn(`[ClarityAdapter] Quota counter read notice for ${websiteKey}:`, err?.message);
      }
      calls = calls.filter((t) => now - t < QUOTA_WINDOW_MS);

      if (calls.length >= CLARITY_DAILY_LIMIT) {
        return { allowed: false, snapshot: { used: calls.length, remaining: 0 } };
      }

      calls.push(now);
      ClarityAdapter.quotaCalls[websiteKey] = calls;
      try {
        const value = JSON.stringify(calls);
        await prisma.systemConfig.upsert({ where: { key: configKey }, update: { value }, create: { key: configKey, value } });
      } catch (err: any) {
        console.warn(`[ClarityAdapter] Quota counter write notice for ${websiteKey}:`, err?.message);
      }
      return { allowed: true, snapshot: { used: calls.length, remaining: CLARITY_DAILY_LIMIT - calls.length } };
    });
    ClarityAdapter.quotaLock = run.catch(() => undefined);
    return run;
  }

  private quotaStatusOf(quota: QuotaSnapshot | null): ClarityNormalizedMetrics['quotaStatus'] {
    return {
      limitPerDay: CLARITY_DAILY_LIMIT,
      remaining: quota ? quota.remaining : null,
      status: !quota ? 'UNKNOWN' : quota.remaining > 0 ? 'OK' : 'EXHAUSTED',
    };
  }

  /** When Clarity last answered for this website (any `numOfDays`), or null if not since this process started. */
  private lastSuccessFor(websiteKey: string): string | null {
    const times = Object.entries(ClarityAdapter.cache)
      .filter(([key]) => key.startsWith(`${websiteKey}:`))
      .map(([, entry]) => entry.lastSuccess);
    return times.length > 0 ? new Date(Math.max(...times)).toISOString() : null;
  }

  // Issue 3.4: Return actual provider data only. Return explicit error state with isFallback: true, isStale: true.
  private getFallbackNormalizedMetrics(
    config: ClarityWebsiteConfig,
    lastSyncAt: string | null = null,
    quota: QuotaSnapshot | null = null
  ): ClarityNormalizedMetrics {
    return {
      websiteKey: config.key,
      websiteName: config.name,
      websiteUrl: config.url,
      projectId: config.projectId,
      totalSessions: 0,
      distinctUsers: 0,
      pagesPerSession: 0,
      executiveDwellSeconds: 0,
      executiveDwellFormatted: '0m 0s',
      dwellBenchmarkMet: false,
      rageClickRatio: 0,
      rageClickRatioFormatted: '0.00%',
      rageClickCount: 0,
      deadClickRatio: 0,
      deadClickCount: 0,
      quickBackRatio: 0,
      excessiveScrollRatio: 0,
      averageScrollDepth: null,
      scriptErrorCount: 0,
      popularPages: [],
      browsers: [],
      devices: [],
      operatingSystems: [],
      countries: [],
      cities: [],
      anomalyDetected: false,
      ingestionLatencyMs: 0,
      cachedAt: new Date().toISOString(),
      isStale: true,
      isFallback: true,
      status: 'error',
      lastSyncAt,
      quotaStatus: this.quotaStatusOf(quota),
    };
  }

  // Issue 3.4: Deprecated fake curated sessions. Return empty array if no live sessions.
  private getCuratedSessionsForWebsite(_config: ClarityWebsiteConfig): ClaritySessionRow[] {
    return [];
  }
}
