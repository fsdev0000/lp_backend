import { Request, Response, NextFunction } from 'express';
import { cmsCache } from './cmsCache.service';
import { createRateLimiter } from '../../../middleware/rateLimiter';

// Query parameters the public CMS endpoints read; nothing else goes into the cache key.
const CACHE_KEY_PARAMS = ['locale', 'category'];

// A cache miss reads the database, so misses (and previews) are limited per IP.
const cacheMissLimiter = createRateLimiter({ windowMs: 60 * 1000, limit: 120 });

export interface CacheOptions {
  ttlSeconds?: number;
  tags?: string[] | ((req: Request) => string[]);
  cacheControl?: string; // Optional custom Cache-Control header (e.g. 'no-cache')
}

export function createCmsCacheMiddleware(options: CacheOptions = {}) {
  const defaultTtl = options.ttlSeconds || 300; // 5 minutes
  const customCacheControl = options.cacheControl;

  return (req: Request, res: Response, next: NextFunction): void => {
    // Only cache GET or HEAD requests
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }

    // Fix 2a: NEVER cache draft/preview responses. Only pages have drafts (previewing needs an admin session);
    // other routes ignore `preview`, so it can't be used to skip their cache.
    const isPreview = req.query.preview === 'true' && req.path.startsWith('/pages/');
    if (isPreview) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('X-Cache', 'BYPASS');
      cacheMissLimiter(req, res, next);
      return;
    }

    // Deterministic, locale-aware cache key from the known parameters only: junk parameters can neither skip the
    // cache nor fill it. Public callers can't bypass it (no ?fresh=true, no Cache-Control: no-cache).
    const keyParams: string[] = [];
    for (const name of CACHE_KEY_PARAMS) {
      let value = req.query[name] !== undefined ? String(req.query[name]) : undefined;
      if (name === 'locale' && value === undefined && req.path.startsWith('/texts')) value = 'en';
      if (value !== undefined) keyParams.push(`${name}=${value}`);
    }
    const cacheKey = `cms:${req.baseUrl}${req.path}${keyParams.length ? `?${keyParams.join('&')}` : ''}`;

    const effectiveCacheControl =
      customCacheControl || 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400';

    const cached = cmsCache.get<any>(cacheKey);
    if (cached) {
      res.setHeader('ETag', cached.etag);
      res.setHeader('Cache-Control', effectiveCacheControl);
      res.setHeader('X-Cache', 'HIT');

      // Check conditional request (If-None-Match)
      const clientETag = req.headers['if-none-match'];
      if (clientETag && (clientETag === cached.etag || clientETag === `W/${cached.etag}`)) {
        res.status(304).end();
        return;
      }

      res.status(200).json(cached.data);
      return;
    }

    // Response interception to populate cache
    res.setHeader('X-Cache', 'MISS');
    const originalJson = res.json.bind(res);

    res.json = (body: any): Response => {
      // Only cache successful 200 responses
      if (res.statusCode === 200 && body && body.success !== false) {
        let tags: string[] = [];
        if (typeof options.tags === 'function') {
          tags = options.tags(req);
        } else if (Array.isArray(options.tags)) {
          tags = options.tags;
        } else {
          // Automatic tag extraction from path
          if (req.path.startsWith('/pages/')) {
            const slug = req.params.slug || req.path.split('/')[2];
            tags = [`page:${slug}`, 'pages'];
          } else if (req.path.startsWith('/texts')) {
            tags = ['texts', `texts:${req.query.locale || 'en'}`];
          } else if (req.path.startsWith('/navigation')) {
            tags = ['navigation'];
          } else if (req.path.startsWith('/testimonials')) {
            tags = ['testimonials'];
          } else if (req.path.startsWith('/faqs')) {
            tags = ['faqs'];
          } else if (req.path.startsWith('/settings')) {
            tags = ['settings'];
          }
        }

        const etag = cmsCache.set(cacheKey, body, defaultTtl, tags);
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', effectiveCacheControl);

        const clientETag = req.headers['if-none-match'];
        if (clientETag && (clientETag === etag || clientETag === `W/${etag}`)) {
          res.status(304).end();
          return res;
        }
      }
      return originalJson(body);
    };

    cacheMissLimiter(req, res, next);
  };
}
