import { NextFunction, Request, Response } from 'express';
import { createHash } from 'crypto';
import { createRateLimiter } from '../../../../middleware/rateLimiter';
import { IStaffAuthAdapter } from '../../application/adapters/interfaces';
import { CoursesModuleConfig } from '../../config/courses.config';
import { StaffActor } from '../../domain/entities/types';
import { SessionExpiredError, SessionRequiredError } from '../../domain/errors/CourseDomainError';
import { ISessionRepository } from '../../domain/repositories/interfaces';
import { hashSessionToken, isSessionValid } from '../../domain/rules/courseRules';
import { CourseMediaCache } from '../../infrastructure/cache/courseMediaCache';

export interface CourseRequestSession {
  sessionId: string;
  email: string;
  expiresAt: Date;
}

declare global {
  namespace Express {
    interface Request {
      courseSession?: CourseRequestSession;
      courseAdminActor?: StaffActor;
    }
  }
}

export function parseCookieHeader(cookieHeader?: string): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

export function extractCourseSessionToken(req: Request, cookieName: string): string | null {
  const cookies = parseCookieHeader(req.headers.cookie);
  if (cookies[cookieName]) {
    return cookies[cookieName].trim() || null;
  }
  const auth = req.headers.authorization;
  if (auth && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim() || null;
  }
  return null;
}

export function createCourseSessionMiddleware(
  sessionRepo: ISessionRepository,
  config: CoursesModuleConfig,
  required = true,
  mediaCache?: CourseMediaCache
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const rawToken = extractCourseSessionToken(req, config.cookieName);
      if (!rawToken) {
        if (required) {
          const err = new SessionRequiredError();
          res.status(err.statusCode).json({ success: false, error: err.code, message: err.message });
          return;
        }
        next();
        return;
      }

      const tokenHash = hashSessionToken(rawToken);
      const now = new Date();

      if (mediaCache) {
        const cached = mediaCache.getSession(tokenHash, now);
        if (cached) {
          req.courseSession = {
            sessionId: cached.sessionId,
            email: cached.email,
            expiresAt: cached.expiresAt,
          };
          next();
          return;
        }
      }

      const session = await sessionRepo.findByTokenHash(tokenHash);

      if (!session || session.revokedAt !== null) {
        if (required) {
          const err = new SessionRequiredError();
          res.status(err.statusCode).json({ success: false, error: err.code, message: err.message });
          return;
        }
        next();
        return;
      }

      if (!isSessionValid(session, now)) {
        if (required) {
          const err = new SessionExpiredError();
          res.status(err.statusCode).json({ success: false, error: err.code, message: err.message });
          return;
        }
        next();
        return;
      }

      if (mediaCache) {
        mediaCache.setSession(
          tokenHash,
          { sessionId: session.id, email: session.email, expiresAt: session.expiresAt },
          config.mediaAuthCacheTtlMs
        );
      }

      await sessionRepo.touchLastSeen(session.id, now).catch(() => undefined);
      req.courseSession = {
        sessionId: session.id,
        email: session.email,
        expiresAt: session.expiresAt,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function createStaffAuthMiddleware(
  staffAuthAdapter: IStaffAuthAdapter,
  allowedRoles: Array<'super_admin' | 'admin' | 'manager' | 'user'>
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const actor = await staffAuthAdapter.verifyAdminRequest(
        req.headers as Record<string, string | string[] | undefined>,
        allowedRoles
      );
      if (!actor) {
        res.status(401).json({
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Founder/Admin CRM authentication required.',
        });
        return;
      }
      req.courseAdminActor = actor;
      next();
    } catch (err) {
      next(err);
    }
  };
}

const TOO_MANY_OTP_MSG = {
  success: false,
  error: 'TOO_MANY_REQUESTS',
  message: 'Too many verification attempts. Please wait a little and try again.',
};

const emailRateKey = (prefix: string) => (req: Request): string =>
  `${prefix}:${createHash('sha256').update(String(req.body?.email || '').trim().toLowerCase()).digest('hex')}`;

export const otpRequestIpLimiter = createRateLimiter({
  limit: 10,
  windowMs: 15 * 60 * 1000,
  message: TOO_MANY_OTP_MSG,
});

export const otpRequestEmailLimiter = createRateLimiter({
  limit: 5,
  windowMs: 15 * 60 * 1000,
  keyGenerator: emailRateKey('course-otp-req'),
  message: TOO_MANY_OTP_MSG,
});

export const otpVerifyIpLimiter = createRateLimiter({
  limit: 20,
  windowMs: 15 * 60 * 1000,
  message: TOO_MANY_OTP_MSG,
});

export const otpVerifyEmailLimiter = createRateLimiter({
  limit: 10,
  windowMs: 15 * 60 * 1000,
  keyGenerator: emailRateKey('course-otp-verify'),
  message: TOO_MANY_OTP_MSG,
});
