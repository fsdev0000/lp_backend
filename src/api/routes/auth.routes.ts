import { Router, Request, Response, NextFunction } from 'express';
import {
  getSupabaseUrl,
  getSupabaseServiceKey,
  createIsolatedAuthClient,
} from '../../services/supabaseStorageService';
import { requireApiKey } from '../../middleware/apiKeyAuth';
import {
  ALL_WORKSPACES,
  getLiveUserOverride,
  hasCrmRole,
  isSupabaseUserDeactivated,
  requireCrmAuth,
  VerifiedSupabaseUser,
} from '../../middleware/crmRoleAuth';
import {
  generateCrmSessionToken,
  isUserSessionRevoked,
  revokeSessionToken,
} from '../../utils/sessionToken';
import { crmUsersService, resolveCrmOrigin } from '../../modules/users/services/crmUsers.service';

export const authRouter = Router();

interface RateBucket {
  count: number;
  resetAt: number;
}

interface LoginFailureBucket {
  failures: number;
  lockedUntil: number;
  resetAt: number;
}

const ipRateBuckets = new Map<string, RateBucket>();
const emailRateBuckets = new Map<string, RateBucket>();
const loginFailureBuckets = new Map<string, LoginFailureBucket>();

/** Longest valid email address (RFC 5321); longer input is never used as a rate-limit key. */
const MAX_EMAIL_LENGTH = 254;
const SWEEP_ABOVE_BUCKETS = 1_000;
const MAX_BUCKETS = 10_000;

/** Drops expired buckets once a store grows, and the oldest ones past a hard cap, so the maps can't fill the heap. */
function evictBuckets(store: Map<string, { resetAt: number }>, now: number): void {
  if (store.size < SWEEP_ABOVE_BUCKETS) return;
  for (const [key, bucket] of store) {
    if (now >= bucket.resetAt) store.delete(key);
  }
  for (const key of store.keys()) {
    if (store.size < MAX_BUCKETS) break;
    store.delete(key);
  }
}

function checkRateLimit(
  store: Map<string, RateBucket>,
  key: string,
  maxRequests: number,
  windowMs: number
): boolean {
  const now = Date.now();
  const bucket = store.get(key);
  if (!bucket || now >= bucket.resetAt) {
    evictBuckets(store, now);
    store.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (bucket.count >= maxRequests) {
    return false;
  }
  bucket.count += 1;
  return true;
}

/**
 * Backoff per address: the fifth failed sign-in locks it for 30 s, each further failure doubles that (up to 15
 * minutes), and a successful sign-in or 15 minutes without failures clears it.
 */
const FREE_LOGIN_FAILURES = 5;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const FIRST_LOGIN_LOCK_MS = 30 * 1000;

function loginLockRemainingMs(email: string): number {
  const now = Date.now();
  const bucket = loginFailureBuckets.get(email);
  if (!bucket) return 0;
  if (now >= bucket.resetAt) {
    loginFailureBuckets.delete(email);
    return 0;
  }
  return Math.max(0, bucket.lockedUntil - now);
}

function recordLoginFailure(email: string): void {
  const now = Date.now();
  let bucket = loginFailureBuckets.get(email);
  if (!bucket || now >= bucket.resetAt) {
    evictBuckets(loginFailureBuckets, now);
    bucket = { failures: 0, lockedUntil: 0, resetAt: 0 };
    loginFailureBuckets.set(email, bucket);
  }
  bucket.failures += 1;
  if (bucket.failures >= FREE_LOGIN_FAILURES) {
    const lockMs = FIRST_LOGIN_LOCK_MS * 2 ** (bucket.failures - FREE_LOGIN_FAILURES);
    bucket.lockedUntil = now + Math.min(lockMs, LOGIN_FAILURE_WINDOW_MS);
  }
  bucket.resetAt = now + LOGIN_FAILURE_WINDOW_MS;
}

export function resetAuthRateLimitsForTests(): void {
  ipRateBuckets.clear();
  emailRateBuckets.clear();
  loginFailureBuckets.clear();
}

const INVALID_LOGIN_MESSAGE = 'Invalid email or password.';
const DEACTIVATED_MESSAGE = 'This account is deactivated. Ask an admin to reactivate it.';

/**
 * POST /api/v1/auth/login
 * Body: { email, password }
 * Returns: { success: true, user: { id, email, name, role, workspaces, roleVersion: 2 }, token }
 */
authRouter.post('/login', async (req: Request, res: Response): Promise<void> => {
  try {
    const clientIp = req.ip || 'unknown-ip';
    if (!checkRateLimit(ipRateBuckets, `login-ip:${clientIp}`, 10, 60 * 1000)) {
      res.status(429).json({ success: false, error: 'Too many login attempts. Please try again in a minute.' });
      return;
    }

    const { email, password } = req.body || {};
    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      res.status(400).json({ success: false, error: 'Email and password are required.' });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    if (cleanEmail.length > MAX_EMAIL_LENGTH) {
      res.status(401).json({ success: false, error: INVALID_LOGIN_MESSAGE });
      return;
    }
    // Only failed sign-ins count (recordLoginFailure), with a lock that grows; successful ones never do.
    const lockMs = loginLockRemainingMs(cleanEmail);
    if (lockMs > 0) {
      const minutes = Math.ceil(lockMs / 60_000);
      res.setHeader('Retry-After', String(Math.ceil(lockMs / 1000)));
      res.status(429).json({
        success: false,
        error: `Too many failed sign-ins for this account. Please try again in ${minutes === 1 ? 'a minute' : `${minutes} minutes`}.`,
      });
      return;
    }

    const cleanPassword = password; // Do not trim password: preserve exact leading/trailing spaces

    // Whether the account is deactivated is only said after the password is checked (B98).
    // 1. Try Supabase Auth signInWithPassword using an ISOLATED, non-cached client
    try {
      const supabaseUrl = getSupabaseUrl();
      const serviceKey = await getSupabaseServiceKey();
      if (supabaseUrl && serviceKey) {
        const isolatedAuthClient = createIsolatedAuthClient(supabaseUrl, serviceKey);

        const { data, error } = await isolatedAuthClient.auth.signInWithPassword({
          email: cleanEmail,
          password: cleanPassword,
        });

        if (error) {
          // A wrong password, or a banned (deactivated) account, which Supabase may report before checking the
          // password: both get the same answer, and both count. Outages and Supabase's own rate limit don't count.
          const status = typeof error.status === 'number' ? error.status : 0;
          if (status >= 400 && status < 500 && status !== 429) {
            recordLoginFailure(cleanEmail);
          }
        }

        if (!error && data?.session && data.user) {
          loginFailureBuckets.delete(cleanEmail);
          const rawUser = data.user as unknown as VerifiedSupabaseUser;

          // Only accounts given a CRM role in Users & roles may sign in (B50).
          if (!hasCrmRole(rawUser)) {
            res.status(403).json({
              success: false,
              error: 'Forbidden: User is not authorized to access Social CRM resources.',
            });
            return;
          }

          if (isSupabaseUserDeactivated(rawUser)) {
            res.status(403).json({
              success: false,
              error: DEACTIVATED_MESSAGE,
            });
            return;
          }

          const managed = crmUsersService.toManagedUser(rawUser);
          if (managed.status === 'deactivated') {
            res.status(403).json({
              success: false,
              error: DEACTIVATED_MESSAGE,
            });
            return;
          }

          const sessionToken = generateCrmSessionToken({
            id: managed.id,
            email: managed.email,
            name: managed.name,
            role: managed.role,
            workspaces: managed.workspaces,
            roleVersion: 2,
          });

          res.status(200).json({
            success: true,
            user: {
              id: managed.id,
              email: managed.email,
              name: managed.name,
              role: managed.role,
              workspaces: managed.workspaces,
              roleVersion: 2,
            },
            token: sessionToken,
            sessionToken,
          });
          return;
        }
      }
    } catch (supabaseErr: any) {
      console.warn('[AuthRouter] Supabase signInWithPassword bypassed/failed:', supabaseErr?.message);
    }

    res.status(401).json({
      success: false,
      error: INVALID_LOGIN_MESSAGE,
    });
  } catch (error: any) {
    console.error('[AuthRouter] Login error:', error);
    res.status(500).json({ success: false, error: 'Authentication failed' });
  }
});

/**
 * POST /api/v1/auth/logout
 * Server-side session invalidation: immediately revokes the session on this and other instances.
 * Needs the CRM session itself: a token this server didn't sign, or one that expired, is refused (401).
 */
authRouter.post('/logout', async (req: Request, res: Response): Promise<void> => {
  try {
    const ip = req.ip || 'unknown-ip';
    if (!checkRateLimit(ipRateBuckets, `logout-ip:${ip}`, 30, 60 * 1000)) {
      res.status(429).json({ success: false, error: 'Too many requests. Please try again in a minute.' });
      return;
    }

    const authHeader = req.headers.authorization || '';
    const bodyToken = typeof req.body?.token === 'string' ? req.body.token : '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim() || bodyToken.trim();
    if (!token || !(await revokeSessionToken(token))) {
      res.status(401).json({ success: false, error: 'Unauthorized: Missing or invalid session.' });
      return;
    }
    res.status(200).json({ success: true, message: 'Logged out successfully' });
  } catch (error: any) {
    console.error('[AuthRouter] Logout error:', error);
    res.status(500).json({ success: false, error: 'Logout failed' });
  }
});

/**
 * GET /api/v1/auth/me
 * Returns current user with V2 role & workspaces ({ id, email, name, role, workspaces, roleVersion: 2 }).
 * Returns 401 immediately for a deactivated user or revoked session.
 */
authRouter.get(
  '/me',
  (req: Request, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      requireCrmAuth(req, res, next);
      return;
    }
    requireApiKey(req, res, next);
  },
  async (req: Request, res: Response): Promise<void> => {
    try {
      const crmUser = req.crmUser || (req as any).user;
      if (!crmUser) {
        res.status(401).json({ success: false, error: 'Unauthorized: Missing or invalid session.' });
        return;
      }

      if (isUserSessionRevoked(crmUser.id, crmUser.email)) {
        res.status(401).json({
          success: false,
          error: 'This account has been deactivated.',
        });
        return;
      }

      const live = getLiveUserOverride(crmUser.id, crmUser.email);
      if (live?.status === 'deactivated') {
        res.status(401).json({
          success: false,
          error: 'This account has been deactivated.',
        });
        return;
      }

      // If this is a real Supabase user UUID, refresh from Supabase when available so role/workspace updates apply immediately
      if (
        crmUser.id &&
        crmUser.id !== 'crm-admin' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(crmUser.id)
      ) {
        try {
          const { managed } = await crmUsersService.getUserById(crmUser.id);
          if (managed.status === 'deactivated') {
            res.status(401).json({
              success: false,
              error: 'This account has been deactivated.',
            });
            return;
          }
          res.status(200).json({
            success: true,
            user: {
              id: managed.id,
              email: managed.email,
              name: managed.name,
              role: managed.role,
              workspaces: managed.workspaces,
              roleVersion: 2,
            },
          });
          return;
        } catch (lookupErr: any) {
          // Deleted in Supabase, or no longer a CRM user: signed out (B59)
          if (lookupErr?.statusCode === 404) {
            res.status(401).json({ success: false, error: 'Unauthorized: Missing or invalid session.' });
            return;
          }
          // Fall back to verified token/live override state if Supabase lookup is unavailable in unit tests
        }
      }

      const effectiveRole = live?.role || crmUser.role || 'super_admin';
      const effectiveWorkspaces =
        live?.workspaces ||
        (Array.isArray(crmUser.workspaces) && crmUser.workspaces.length > 0
          ? crmUser.workspaces
          : [...ALL_WORKSPACES]);

      res.status(200).json({
        success: true,
        user: {
          id: crmUser.id || 'crm-admin',
          email: crmUser.email || process.env.CRM_ADMIN_EMAIL || 'admin@leadersperformance.ae',
          name: live?.name || crmUser.name || 'CRM Administrator',
          role: effectiveRole,
          workspaces: effectiveWorkspaces,
          roleVersion: 2,
        },
      });
    } catch (err: any) {
      console.error('[AuthRouter] /me error:', err);
      res.status(500).json({ success: false, error: 'Failed to resolve current user' });
    }
  }
);

/**
 * POST /api/v1/auth/forgot-password
 * Body: { email }
 * Always responds 200 (never reveals whether the email has an account).
 */
authRouter.post('/forgot-password', async (req: Request, res: Response): Promise<void> => {
  const ip = req.ip || 'unknown-ip';
  const typedEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  // No address is longer; a longer one is ignored rather than used as a rate-limit key.
  const rawEmail = typedEmail.length <= MAX_EMAIL_LENGTH ? typedEmail : '';

  if (!checkRateLimit(ipRateBuckets, `forgot-ip:${ip}`, 15, 15 * 60 * 1000)) {
    res.status(429).json({
      success: false,
      error: 'Too many password reset requests. Please wait a few minutes and try again.',
    });
    return;
  }

  if (rawEmail && !checkRateLimit(emailRateBuckets, `forgot-email:${rawEmail}`, 5, 15 * 60 * 1000)) {
    // Still return 200 to prevent account enumeration while silently dropping excessive per-email requests
    res.status(200).json({ success: true, data: {} });
    return;
  }

  // Answered before the lookup and the email, so the timing is the same whether or not the address has an account.
  void crmUsersService.sendForgotPasswordEmail(rawEmail, resolveCrmOrigin()).catch(() => {});

  res.status(200).json({
    success: true,
    data: {},
  });
});

/**
 * POST /api/v1/auth/set-password
 * Body: { accessToken, password }
 * Verifies the single-use invitation or recovery token, validates password strength,
 * sets the password, marks an invited user active, and returns { success: true, user, token }.
 */
authRouter.post('/set-password', async (req: Request, res: Response): Promise<void> => {
  const ip = req.ip || 'unknown-ip';
  if (!checkRateLimit(ipRateBuckets, `setpw-ip:${ip}`, 15, 15 * 60 * 1000)) {
    res.status(429).json({
      success: false,
      error: 'Too many attempts. Please wait a few minutes and try again.',
    });
    return;
  }

  try {
    const result = await crmUsersService.setPasswordWithToken(
      {
        accessToken: req.body?.accessToken,
        password: req.body?.password,
      },
      req.ip
    );

    res.status(200).json({
      success: true,
      user: result.user,
      token: result.token,
    });
  } catch (err: any) {
    const statusCode = Number(err?.statusCode) || 500;
    if (statusCode >= 500) console.error('[AuthRouter] Set password error:', err);
    res.status(statusCode).json({
      success: false,
      code: err?.code || 'SET_PASSWORD_ERROR',
      error: statusCode >= 500 ? 'Failed to set password.' : err?.message || 'Failed to set password.',
    });
  }
});
