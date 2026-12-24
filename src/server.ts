// Load .env before any other module reads the environment. Real environment variables win over .env.
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { timingSafeEqual } from 'crypto';
import swaggerUi from 'swagger-ui-express';
import { swaggerSpec } from './config/swagger';
import { apiRoutes } from './api/routes';
import { isLiveProduction, getAppEnv } from './config/appEnv';

import { createServer, IncomingMessage } from 'http';
import { Server } from 'socket.io';

import { WebSocketServer } from 'ws';
import { setupLlmWebSocket } from './api/routes/llm';

/**
 * Express "trust proxy" (TRUST_PROXY). req.ip, and so the login and live-stream rate limits, depend on it.
 * Default 1: one proxy hop (Traefik). Set it to the real chain, e.g. 2 when Traefik sits in front of the CRM's nginx,
 * or a comma-separated list of proxy IPs/subnets. "true" trusts every hop, so clients could fake their IP.
 */
function parseTrustProxy(raw?: string): boolean | number | string {
  const value = (raw || '').trim();
  if (!value) return 1;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

const app = express();
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));
app.disable('x-powered-by');
const PORT = process.env.PORT || 4000;
const httpServer = createServer(app);

// Allowed origins: production domain + ElevenLabs (for voice WebSocket handshake)
const ALLOWED_ORIGINS = [
  'https://leadersperformance.ae',
  'https://www.leadersperformance.ae',
  'https://lioneleersteling.com',
  'https://www.lioneleersteling.com',
  'https://api.leadersperformance.ae',
  'https://staging.leadersperformance.ae',
  'https://social.leadersperformance.ae',
  'https://unmasked.leadersperformance.ae',
  'https://srv826934.hstgr.cloud',
  'https://elevenlabs.io',
  'https://api.elevenlabs.io',
  'https://clarity.microsoft.com',
];


if (process.env.FRONTEND_URL) {
  const customFrontend = process.env.FRONTEND_URL.replace(/\/$/, '');
  if (!ALLOWED_ORIGINS.includes(customFrontend)) {
    ALLOWED_ORIGINS.push(customFrontend);
  }
}

// Allow localhost only in development
if (process.env.NODE_ENV !== 'production') {
  ALLOWED_ORIGINS.push('http://localhost:3000', 'http://localhost:5173', 'http://localhost:5174', 'http://localhost:5175', 'http://localhost:4000', 'http://localhost:8080');
}

const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (e.g. mobile apps, curl, server-to-server)
    // NOTE: Remove this if you want to block all non-browser requests
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) {
      return callback(null, true);
    }
    // No CORS headers, so the browser refuses the response; an Error here would turn it into a 500.
    console.warn(`[CORS] Blocked request from unauthorized origin: ${origin}`);
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'x-api-key',
    'apikey',
    'x-client-info',
    'x-slug',
    'x-title',
    'x-excerpt',
    'x-pillar',
    'x-meta-title',
    'x-meta-description',
    'x-pillar-color',
    'x-keywords',
    'x-publish-date',
    'x-reading-time',
    'x-author',
    'x-published',
    'X-Internal-Key',
    'x-internal-key',
    'X-LE-Sync-Secret',
    'x-le-sync-secret',
    'Range',
  ],
  exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
  credentials: true,
};

// Setup Socket.IO for general purpose real-time connection
export const io = new Server(httpServer, {
  cors: {
    origin: ALLOWED_ORIGINS,
    methods: ['GET', 'POST']
  }
});

// Setup standard WebSocket for ElevenLabs Custom LLM
const wss = new WebSocketServer({ noServer: true });
setupLlmWebSocket(wss);

// Each voice socket runs Gemini calls, so their number is capped.
const MAX_LLM_STREAM_CONNECTIONS = 25;

/**
 * The llm-stream socket is opened by ElevenLabs (the website's voice scan), not by browsers directly.
 * A browser Origin must be on the allow-list. When VOICE_LLM_WS_TOKEN is set, the upgrade must also carry it
 * (Authorization: Bearer, x-api-key, or ?token= in the Custom LLM URL configured in ElevenLabs).
 */
function isLlmStreamUpgradeAllowed(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return false;

  const expected = (process.env.VOICE_LLM_WS_TOKEN || '').trim();
  if (!expected) return true;

  const auth = String(request.headers.authorization || '');
  const query = new URL(request.url || '/', 'http://localhost').searchParams;
  const provided = (
    (auth.startsWith('Bearer ') ? auth.slice(7) : '') ||
    String(request.headers['x-api-key'] || '') ||
    query.get('token') ||
    ''
  ).trim();
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function refuseUpgrade(socket: { write: (s: string) => void; destroy: () => void }, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

httpServer.on('upgrade', (request, socket, head) => {
  const pathname = request.url ? request.url.split('?')[0] : '';
  if (pathname === '/api/v1/voice/llm-stream') {
    if (!isLlmStreamUpgradeAllowed(request)) {
      console.warn(`[VOICE] Refused llm-stream upgrade (origin: ${request.headers.origin || 'none'})`);
      refuseUpgrade(socket, '403 Forbidden');
      return;
    }
    if (wss.clients.size >= MAX_LLM_STREAM_CONNECTIONS) {
      refuseUpgrade(socket, '503 Service Unavailable');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  } else {
    // Socket.io handles upgrades that don't match our custom path automatically 
    // when it intercepts the server. We don't need to manually route it unless disabled.
  }
});

io.on('connection', (socket) => {
  console.log('A user connected via socket.io');
  socket.on('disconnect', () => {
    console.log('User disconnected');
  });
});

app.set('io', io);

import { checkoutRouter } from './api/routes/checkout';
import { contactRouter } from './api/routes/contact';
import { articlesRoutes } from './api/routes/articles.routes';
import { unmaskedPrivateRouter } from './api/routes/unmaskedPrivate';
import { pressureScanV11Router } from './api/routes/pressureScanV11';
import { newsletterRouter } from './api/routes/newsletter';
import { masterclassRouter } from './api/routes/masterclass';
import { attributionRouter } from './api/routes/attribution';
import { booksRouter } from './api/routes/books';
import { coursesAdminRouter, coursesRouter } from './modules/courses';
import { handleStripeWebhook } from './api/controllers/stripeWebhookController';

// Prevent all search engine crawling / indexing on backend & staging requests
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  if (host.includes('staging') || host.includes('test') || host.includes('hstgr.cloud')) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  }
  // Browsers must not guess content types (e.g. an uploaded file under /uploads rendered as HTML).
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

// Explicit robots.txt for backend APIs
app.get('/robots.txt', (_req, res) => {
  res.type('text/plain').send('User-agent: *\nDisallow: /\n');
});

app.use(cors(corsOptions));

// Small JSON bodies by default (login and the public forms are parsed before any rate limit).
// Only the routes that take base64 files in JSON get the large limit.
const LARGE_JSON_PATHS = [/^\/(api\/v1\/)?internal\//, /\/posts\/[^/]+\/media\/?$/];
const keepRawBody = (req: any, _res: any, buf: Buffer) => {
  req.rawBody = buf;
};
const smallJson = express.json({ limit: '1mb', verify: keepRawBody });
const largeJson = express.json({ limit: '25mb', verify: keepRawBody });
app.use((req, res, next) =>
  (LARGE_JSON_PATHS.some((re) => re.test(req.path)) ? largeJson : smallJson)(req, res, next)
);
app.use(express.text({ type: ['text/*', 'application/x-yaml', 'text/markdown'] }));
app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));
app.use('/assets', express.static(path.join(process.cwd(), 'public/assets')));
app.use('/api/assets', express.static(path.join(process.cwd(), 'public/assets')));
app.use('/api/v1/assets', express.static(path.join(process.cwd(), 'public/assets')));

app.use('/api', checkoutRouter);
app.use('/api/v1', checkoutRouter);
app.use('/api', contactRouter);
app.use('/api/v1', contactRouter);
app.use('/attribution', attributionRouter);
app.use('/api/attribution', attributionRouter);
app.use('/api/v1/attribution', attributionRouter);
// B117: the newsletter router is mounted only under /newsletter paths, so /send, /campaigns and /subscribe
// no longer also answer at /, /api and /api/v1. Used today: /api/v1/newsletter/{pdf,subscribe,unsubscribe,confirm,send}.
app.use('/api/newsletter', newsletterRouter);
app.use('/api/v1/newsletter', newsletterRouter);
app.use('/api/articles', articlesRoutes);
app.use('/api/v1/articles', articlesRoutes);
app.use('/unmasked-private', unmaskedPrivateRouter);
app.use('/api/unmasked-private', unmaskedPrivateRouter);
app.use('/api/v1/unmasked-private', unmaskedPrivateRouter);
app.use('/api/pressure-scan', pressureScanV11Router);
app.use('/api/v1/pressure-scan', pressureScanV11Router);
app.use('/masterclass', masterclassRouter);
app.use('/api/masterclass', masterclassRouter);
app.use('/api/v1/masterclass', masterclassRouter);
app.use('/books', booksRouter);
app.use('/api/books', booksRouter);
app.use('/api/v1/books', booksRouter);
app.use('/api/courses', coursesRouter);
app.use('/api/v1/courses', coursesRouter);
app.use('/api/admin/courses', coursesAdminRouter);
app.use('/api/v1/admin/courses', coursesAdminRouter);

import { authRouter } from './api/routes/auth.routes';
app.use('/api/auth', authRouter);
app.use('/api/v1/auth', authRouter);

import { analyticsRoutes } from './modules/analytics/analytics.routes';
import { clarityRoutes } from './modules/analytics/clarity.routes';
import { RealtimePollingJob } from './modules/analytics/jobs/realtimePollingJob';
import contentRoutes from './modules/content/content.routes';
import linkedinRoutes from './modules/social/linkedin.routes';
import { LinkedInSchedulerJob } from './modules/content/jobs/linkedinSchedulerJob';

app.use('/api/analytics', analyticsRoutes);
app.use('/api/v1/analytics', analyticsRoutes);
app.use('/api/clarity', clarityRoutes);
app.use('/api/v1/clarity', clarityRoutes);
app.use('/api/content', contentRoutes);
app.use('/api/v1/content', contentRoutes);
app.use('/api/social/linkedin', linkedinRoutes);
app.use('/api/v1/social/linkedin', linkedinRoutes);

import instagramRoutes from './modules/social/instagram.routes';
app.use('/api/social/instagram', instagramRoutes);
app.use('/api/v1/social/instagram', instagramRoutes);
app.use('/api/v1/integrations/instagram', instagramRoutes);
app.use('/api/integrations/instagram', instagramRoutes);

import tiktokRoutes from './modules/social/tiktok.routes';
app.use('/api/social/tiktok', tiktokRoutes);
app.use('/api/v1/social/tiktok', tiktokRoutes);
app.use('/api/v1/integrations/tiktok', tiktokRoutes);
app.use('/api/integrations/tiktok', tiktokRoutes);

import { cmsRouter } from './modules/cms';
app.use('/api/cms', cmsRouter);
app.use('/api/v1/cms', cmsRouter);

import { notificationsRouter } from './api/routes/notifications.routes';
app.use('/api/notifications', notificationsRouter);
app.use('/api/v1/notifications', notificationsRouter);

import { lionelWebsiteRoutes } from './modules/lionelWebsite/lionelWebsite.routes';
app.use('/api/le', lionelWebsiteRoutes);
app.use('/api/v1/le', lionelWebsiteRoutes);
app.use('/api/lionel-website', lionelWebsiteRoutes);
app.use('/api/v1/lionel-website', lionelWebsiteRoutes);

import { crmUsersRouter } from './modules/users/crmUsers.routes';
app.use('/api/crm/users', crmUsersRouter);
app.use('/api/v1/crm/users', crmUsersRouter);

const healthCheckHandler = (_req: express.Request, res: express.Response) => {
  res.status(200).json({
    status: 'ok',
    message: 'Backend is running',
    timestamp: new Date().toISOString(),
  });
};

app.get('/health', healthCheckHandler);
app.get('/healthz', healthCheckHandler);
app.get('/api/health', healthCheckHandler);
app.get('/api/healthz', healthCheckHandler);
app.get('/api/v1/health', healthCheckHandler);
app.get('/api/v1/healthz', healthCheckHandler);

const pingHandler = (_req: express.Request, res: express.Response) => {
  res.status(200).json({ message: 'pong' });
};

app.get('/ping', pingHandler);

import { crmHealthService, crmHealthHandler } from './modules/automation/monitoring/crmHealth.service';

app.get('/crm/health', crmHealthHandler);
app.get('/api/crm/health', crmHealthHandler);
app.get('/api/v1/crm/health', crmHealthHandler);

import { internalAutomationRouter } from './modules/automation/internal.routes';
import { crmAutomationRouter } from './modules/automation/crm.routes';
app.use('/internal', internalAutomationRouter);
app.use('/api/v1/internal', internalAutomationRouter);
app.use('/api/v1/social-crm', crmAutomationRouter);
app.use('/api/social-crm', crmAutomationRouter);
app.use('/api/v1', crmAutomationRouter);
app.use('/api', crmAutomationRouter);

// Universal TikTok Developer signature file verification handler
// Catches ANY request containing tiktok verification token with or without trailing slash
app.use((req, res, next) => {
  const p = req.path || '';
  if (
    p.includes('M8l9oAyxWhM5ocXLCepRfVuqatZ1dBJV') ||
    (p.includes('tiktok') && p.includes('.txt'))
  ) {
    const rawContent = process.env.TIKTOK_SITE_VERIFICATION?.trim();
    const verificationContent = rawContent
      ? rawContent.startsWith('tiktok-developers-site-verification=')
        ? rawContent
        : `tiktok-developers-site-verification=${rawContent}`
      : 'tiktok-developers-site-verification=M8l9oAyxWhM5ocXLCepRfVuqatZ1dBJV';
    res.type('text/plain').send(verificationContent);
    return;
  }
  next();
});

// TikTok Developer Portal URL verification handler (supports root, /api, /api/v1, and /api/v1/social/tiktok prefixes)
const tiktokVerificationHandler = (req: express.Request, res: express.Response) => {
  const rawContent = process.env.TIKTOK_SITE_VERIFICATION?.trim();
  const verificationContent = rawContent
    ? rawContent.startsWith('tiktok-developers-site-verification=')
      ? rawContent
      : `tiktok-developers-site-verification=${rawContent}`
    : `tiktok-developers-site-verification=${req.params.token}`;
  res.type('text/plain').send(verificationContent);
};

app.get('/tiktok:token.txt', tiktokVerificationHandler);
app.get('/api/tiktok:token.txt', tiktokVerificationHandler);
app.get('/api/v1/tiktok:token.txt', tiktokVerificationHandler);
app.get('/api/social/tiktok/tiktok:token.txt', tiktokVerificationHandler);
app.get('/api/v1/social/tiktok/tiktok:token.txt', tiktokVerificationHandler);
app.get(
  [
    '/tiktokM8l9oAyxWhM5ocXLCepRfVuqatZ1dBJV.txt',
    '/tiktok_M8l9oAyxWhM5ocXLCepRfVuqatZ1dBJV.txt',
    '/api/tiktokM8l9oAyxWhM5ocXLCepRfVuqatZ1dBJV.txt',
    '/api/tiktok_M8l9oAyxWhM5ocXLCepRfVuqatZ1dBJV.txt',
    '/api/v1/tiktokM8l9oAyxWhM5ocXLCepRfVuqatZ1dBJV.txt',
    '/api/v1/tiktok_M8l9oAyxWhM5ocXLCepRfVuqatZ1dBJV.txt',
  ],
  (_req, res) => {
    res.type('text/plain').send('tiktok-developers-site-verification=M8l9oAyxWhM5ocXLCepRfVuqatZ1dBJV');
  }
);

// Backend-hosted Terms & Privacy routes under /api/* so verifying the /api/ URL prefix satisfies TikTok URL checks
app.get(['/api/terms', '/api/v1/terms', '/api/v1/social/tiktok/terms'], (_req, res) => {
  res.redirect(302, 'https://leadersperformance.ae/terms');
});
app.get(['/api/privacy', '/api/v1/privacy', '/api/v1/social/tiktok/privacy'], (_req, res) => {
  res.redirect(302, 'https://leadersperformance.ae/privacy');
});

// Stripe Webhook Endpoint (Universal)
app.post('/api/v1/webhooks/stripe', handleStripeWebhook);
app.post('/api/webhooks/stripe', handleStripeWebhook);
app.post('/webhooks/stripe', handleStripeWebhook);
app.get('/review', (req, res) => {
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  res.redirect(302, `/masterclass/review${query}`);
});
app.get('/review/:ref', (req, res) => {
  res.redirect(302, `/masterclass/review/${encodeURIComponent(req.params.ref)}`);
});
app.get('/api/review', (req, res) => {
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  res.redirect(302, `/api/masterclass/review${query}`);
});
app.get('/api/review/:ref', (req, res) => {
  res.redirect(302, `/api/masterclass/review/${encodeURIComponent(req.params.ref)}`);
});
app.use('/api/v1', apiRoutes);


import { swaggerBasicAuth } from './middleware/swaggerAuth';

app.use('/api-docs', swaggerBasicAuth, swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.use('/api/docs', swaggerBasicAuth, swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.use('/docs', swaggerBasicAuth, swaggerUi.serve, swaggerUi.setup(swaggerSpec));

app.get('/api/ping', pingHandler);

// JSON errors instead of Express's HTML page, which shows the stack trace outside production.
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const status = Number(err?.status || err?.statusCode);
  const isClientError = status >= 400 && status < 500;
  if (!isClientError) {
    console.error(`[Server] Unhandled error on ${req.method} ${req.path}:`, err);
  }
  res.status(isClientError ? status : 500).json({
    success: false,
    error: isClientError ? (err?.expose ? err.message : 'Bad request') : 'Internal server error',
  });
});

import { syncDefaultReferralsToDb } from './services/masterclassReferralService';
import { ensureAudiobookFromSupabase } from './services/audiobookService';
import {
  initAppointmentReminderWorker,
  stopAppointmentReminderWorker,
  drainAppointmentReminderWorker,
} from './services/reminderService';
import { runNotificationRetention } from './modules/automation/notifications/inbox.service';
import { runDataRetentionJob } from './services/dataRetentionService';

import { validateAnalyticsCredentials } from './modules/analytics/adapters/credentialValidator';
import { assertTokenEncryptionKeyConfigured } from './modules/automation/crypto/tokenCrypto';
import { GscIngestionJob } from './modules/analytics/jobs/gscIngestionJob';
import { LinkedInAnalyticsSyncJob } from './modules/analytics/jobs/linkedinAnalyticsSyncJob';
import { InstagramAnalyticsSyncJob } from './modules/analytics/jobs/instagramAnalyticsSyncJob';

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SHUTDOWN_GRACE_MS = 8000; // Docker sends SIGKILL 10 s after SIGTERM by default
let retentionTimer: NodeJS.Timeout | null = null;

httpServer.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
  assertTokenEncryptionKeyConfigured();
  const creds = validateAnalyticsCredentials();
  console.log(`[Startup] Analytics credentials validated on boot: GA4 (${creds.ga4.isConfigured ? 'OK' : 'MISSING'}), GSC (${creds.gsc.isConfigured ? 'OK' : 'MISSING'}), Clarity (${creds.clarity.isConfigured ? 'OK' : 'DECOUPLED'}), GHL (${creds.ghl.isConfigured ? 'OK' : 'WEBHOOK_ONLY'})`);
  RealtimePollingJob.start(); // in memory only (live visitors)
  LinkedInSchedulerJob.start(); // has its own environment guard

  // Local, staging and production share one database: only the live backend runs the jobs that write to it,
  // send customer emails or alert the admins.
  if (isLiveProduction()) {
    GscIngestionJob.start();
    LinkedInAnalyticsSyncJob.start();
    InstagramAnalyticsSyncJob.start();
    crmHealthService.startHealthDaemon();
    initAppointmentReminderWorker();

    const runRetention = () => {
      // Inbox rows, sent/failed outbox rows and old used-password markers (B82).
      runNotificationRetention().catch((e) => console.warn('[Retention] Notification cleanup notice:', e?.message));
      // 24-month operational PII retention (Privacy Policy v2.4 Section 5).
      runDataRetentionJob().catch((e) => console.warn('[Retention] Data retention notice:', e?.message));
    };
    setTimeout(runRetention, 60 * 1000).unref();
    retentionTimer = setInterval(runRetention, RETENTION_INTERVAL_MS);

    if (!(process.env.VOICE_LLM_WS_TOKEN || '').trim()) {
      console.warn('[Startup] VOICE_LLM_WS_TOKEN is not set: the voice llm-stream socket only checks the Origin.');
    }
  } else {
    console.log(
      `[Startup] APP_ENV=${getAppEnv()} is not the live backend: GSC/LinkedIn/Instagram sync jobs, the health daemon, the customer-email worker and notification retention are off.`
    );
    if (getAppEnv() === 'staging') {
      const runStagingRetentionDryRun = () => {
        runDataRetentionJob({ dryRun: true }).catch((e) =>
          console.warn('[Retention][DRY-RUN] Staging data retention preview notice:', e?.message)
        );
      };
      setTimeout(runStagingRetentionDryRun, 60 * 1000).unref();
      retentionTimer = setInterval(runStagingRetentionDryRun, RETENTION_INTERVAL_MS);
      retentionTimer.unref();
    }
  }

  syncDefaultReferralsToDb().catch((e) => console.warn('[Startup] Referral sync notice:', e?.message));
  ensureAudiobookFromSupabase().catch((e) => console.warn('[Startup] Audiobook sync notice:', e?.message));
});

// Graceful shutdown: stop the timers so no new batch starts, stop taking requests, and give running work a few
// seconds before the process ends.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] ${signal} received: stopping jobs and closing the server...`);

  // Open live streams (SSE) keep the server from closing, so the process ends after the grace period at the latest
  // (counted from the signal, so a long email batch can't push it past Docker's SIGKILL).
  // Laptops and staging run no customer-email batches, so they stop at once.
  setTimeout(() => process.exit(0), isLiveProduction() ? SHUTDOWN_GRACE_MS : 0).unref();

  RealtimePollingJob.stop();
  GscIngestionJob.stop();
  LinkedInSchedulerJob.stop();
  LinkedInAnalyticsSyncJob.stop();
  InstagramAnalyticsSyncJob.stop();
  crmHealthService.stopHealthDaemon();
  stopAppointmentReminderWorker();
  if (retentionTimer) clearInterval(retentionTimer);

  // Let the customer email being sent finish (no new one is claimed) before the server stops taking requests.
  await drainAppointmentReminderWorker().catch((e) => console.warn('[Shutdown] Reminder drain notice:', e?.message));

  io.disconnectSockets(true);
  wss.clients.forEach((client) => client.close(1001, 'Server shutting down'));
  httpServer.close(() => console.log('[Shutdown] HTTP server closed.'));
  httpServer.closeIdleConnections();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
