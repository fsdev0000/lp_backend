import { Request, Response, NextFunction } from 'express';
import {
  verifyCrmSessionToken,
  isUserSessionRevoked,
  isTokenRevoked,
  matchesSecret,
} from '../utils/sessionToken';
import { getSupabaseClient } from '../services/supabaseStorageService';

export type CanonicalCrmRole = 'super_admin' | 'admin' | 'manager' | 'user';
export type SocialCrmRole = CanonicalCrmRole | 'approver' | 'editor';

export interface AuthenticatedCrmUser {
  id: string;
  email: string;
  name: string;
  role: CanonicalCrmRole;
  workspaces: string[];
  roleVersion: 2;
}

declare global {
  namespace Express {
    interface Request {
      crmUser?: AuthenticatedCrmUser;
      crmWorkspace?: string;
      crmDomain?: string;
      crmWebsite?: string;
    }
  }
}

export const ALL_WORKSPACES = ['leaders_performance', 'lionel_eersteling'] as const;

export function normalizeWorkspace(raw?: string | null): string {
  const norm = (raw || 'leaders_performance').toLowerCase().trim();
  if (
    norm.includes('lioneleersteling') ||
    norm.includes('lionel_eersteling') ||
    norm === 'le' ||
    norm === 'personal'
  ) {
    return 'lionel_eersteling';
  }
  return 'leaders_performance';
}

export function cleanWorkspacesForRole(
  role: CanonicalCrmRole,
  rawWorkspaces?: unknown,
  defaultAllIfMissing = true
): string[] {
  if (role === 'super_admin' || role === 'admin') {
    return [...ALL_WORKSPACES];
  }
  if (Array.isArray(rawWorkspaces)) {
    const valid = rawWorkspaces
      .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
      .map((w) => normalizeWorkspace(w))
      .filter((w) => (ALL_WORKSPACES as readonly string[]).includes(w));
    return [...new Set(valid)];
  }
  return defaultAllIfMissing ? [...ALL_WORKSPACES] : [];
}

/** Default approver while EMAIL_APPROVER is unset (used strictly as notification recipient). */
export const DEFAULT_APPROVER_EMAIL = 'asif@leadersperformance.ae';

/**
 * Live user state overrides from User Management (/api/v1/crm/users) so role/workspace updates
 * and deactivations apply immediately on /auth/me and protected routes without re-signing in.
 */
interface LiveUserOverride {
  id: string;
  email: string;
  name?: string;
  role: CanonicalCrmRole;
  workspaces: string[];
  status: 'active' | 'invited' | 'deactivated';
}

const liveOverridesById = new Map<string, LiveUserOverride>();
const liveOverridesByEmail = new Map<string, LiveUserOverride>();

export function setLiveUserOverride(override: LiveUserOverride): void {
  const cleanEmail = override.email.trim().toLowerCase();
  const normalized: LiveUserOverride = {
    ...override,
    email: cleanEmail,
    workspaces: cleanWorkspacesForRole(override.role, override.workspaces, false),
  };
  liveOverridesById.set(override.id, normalized);
  liveOverridesByEmail.set(cleanEmail, normalized);
  // Memory only: revocations are written by deactivate/reactivate, never while users are just read.
}

export function getLiveUserOverride(id?: string | null, email?: string | null): LiveUserOverride | null {
  if (id && liveOverridesById.has(id)) {
    return liveOverridesById.get(id)!;
  }
  if (email && liveOverridesByEmail.has(email.trim().toLowerCase())) {
    return liveOverridesByEmail.get(email.trim().toLowerCase())!;
  }
  return null;
}

export function clearLiveUserOverrides(): void {
  liveOverridesById.clear();
  liveOverridesByEmail.clear();
}

/**
 * Maps a raw role name to the V2 4-role model (owner's decision, 17 Nov 2026):
 * - super_admin
 * - admin
 * - manager (formerly approver / founder)
 * - user (formerly editor / staff / crm)
 *
 * EMAIL_APPROVER / EMAIL_EDITORS / EMAIL_ADMIN are NO LONGER used for role assignment
 * (they remain only as notification recipients).
 * Legacy tokens without roleVersion === 2 map 'admin' -> 'super_admin' so legacy admin tokens keep full access.
 */
export function mapEmailAndRoleToCrmRole(
  _email: string,
  rawRole: string,
  roleVersion?: number
): CanonicalCrmRole {
  const lowerRole = (rawRole || '').toLowerCase().trim();

  if (lowerRole === 'super_admin') {
    return 'super_admin';
  }
  if (lowerRole === 'admin') {
    return roleVersion === 2 ? 'admin' : 'super_admin';
  }
  if (lowerRole === 'manager' || lowerRole === 'approver' || lowerRole === 'founder') {
    return 'manager';
  }
  if (
    lowerRole === 'user' ||
    lowerRole === 'editor' ||
    lowerRole === 'staff' ||
    lowerRole === 'crm' ||
    lowerRole === 'content_manager'
  ) {
    return 'user';
  }
  return 'user';
}

export type VerifiedSupabaseUser = {
  id: string;
  email?: string;
  email_confirmed_at?: string | null;
  confirmed_at?: string | null;
  banned_until?: string | null;
  last_sign_in_at?: string | null;
  invited_at?: string | null;
  created_at?: string | null;
  app_metadata?: Record<string, any>;
  user_metadata?: Record<string, any>;
};

export function isSupabaseUserDeactivated(user: VerifiedSupabaseUser): boolean {
  if (isUserSessionRevoked(user.id, user.email)) return true;
  if (user.app_metadata?.deactivated === true || user.app_metadata?.status === 'deactivated') {
    return true;
  }
  if (user.banned_until) {
    const bannedUntilMs = new Date(user.banned_until).getTime();
    if (!isNaN(bannedUntilMs) && bannedUntilMs > Date.now()) {
      return true;
    }
  }
  if (user.app_metadata?.deactivated === false || user.app_metadata?.status === 'active') {
    return false;
  }
  const live = getLiveUserOverride(user.id, user.email);
  if (live && live.status === 'deactivated') {
    return true;
  }
  return false;
}

/**
 * A Supabase JWT, verified by Supabase itself. Returns null for a token Supabase doesn't accept.
 */
export async function verifySupabaseToken(token: string): Promise<VerifiedSupabaseUser | null> {
  if (token.split('.').length !== 3) return null;
  try {
    const supabase = await getSupabaseClient();
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return null;
    return data.user as VerifiedSupabaseUser;
  } catch {
    return null;
  }
}

const CRM_ROLE_NAMES = [
  'super_admin',
  'admin',
  'manager',
  'user',
  'approver',
  'founder',
  'staff',
  'crm',
  'editor',
  'content_manager',
];

/**
 * Whether a Supabase account is a CRM user: one given a CRM role (Users & roles sets it when inviting). Other
 * accounts in the shared Supabase project, whatever their email domain, are not.
 */
export function hasCrmRole(user: VerifiedSupabaseUser): boolean {
  return CRM_ROLE_NAMES.includes(String(user.app_metadata?.role || '').toLowerCase());
}

/** Checks whether a verified Supabase user is an authorized CRM staff member (and not deactivated). */
export function isStaffSupabaseUser(user: VerifiedSupabaseUser): boolean {
  if (isSupabaseUserDeactivated(user)) return false;
  return hasCrmRole(user);
}

/** Role and workspaces as stored in a Supabase account's app_metadata. */
function roleAndWorkspacesFromMetadata(user: VerifiedSupabaseUser): { role: CanonicalCrmRole; workspaces: string[] } {
  const email = (user.email || '').toLowerCase();
  const rawRole = String(user.app_metadata?.role || 'user');
  const roleVersion = user.app_metadata?.roleVersion;
  const role = mapEmailAndRoleToCrmRole(email, rawRole, roleVersion);
  const hasExplicitWorkspaces = Array.isArray(user.app_metadata?.workspaces);
  const workspaces = cleanWorkspacesForRole(
    role,
    user.app_metadata?.workspaces,
    !hasExplicitWorkspaces && roleVersion !== 2
  );
  return { role, workspaces };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE_USER_REFRESH_MS = 60_000;
const LIVE_USER_REFRESH_WAIT_MS = 3_000;
const liveUserCheckedAt = new Map<string, number>();
const liveUserRefreshes = new Map<string, Promise<void>>();

async function loadLiveUserState(id: string, email: string): Promise<void> {
  try {
    const supabase = await getSupabaseClient();
    const { data, error } = await supabase.auth.admin.getUserById(id);
    if (error && error.status !== 404) return; // Supabase unavailable: keep the last known state
    const user = (error ? null : data?.user) as VerifiedSupabaseUser | null;
    if (!user || !hasCrmRole(user)) {
      // Deleted, or no longer a CRM user: nobody may use this session.
      setLiveUserOverride({ id, email, role: 'user', workspaces: [], status: 'deactivated' });
    } else {
      const { role, workspaces } = roleAndWorkspacesFromMetadata(user);
      setLiveUserOverride({
        id,
        email: (user.email || email).toLowerCase(),
        name: user.app_metadata?.name || user.user_metadata?.full_name || user.user_metadata?.name,
        role,
        workspaces,
        status: isSupabaseUserDeactivated(user) ? 'deactivated' : 'active',
      });
    }
    liveUserCheckedAt.set(id, Date.now());
  } catch {
    // Keep the last known state
  }
}

/**
 * Re-reads a session user's role, workspaces and status from Supabase at most once a minute, so a change made on
 * another instance or before a restart reaches their session token, and a deleted or deactivated account stops
 * working. Waits at most 3 seconds; keeps the last known state when Supabase can't answer.
 */
export async function refreshLiveUserState(id: string, email: string): Promise<void> {
  if (!UUID_PATTERN.test(id)) return;
  const checkedAt = liveUserCheckedAt.get(id);
  if (checkedAt !== undefined && Date.now() - checkedAt < LIVE_USER_REFRESH_MS) return;
  let refresh = liveUserRefreshes.get(id);
  if (!refresh) {
    refresh = loadLiveUserState(id, email).finally(() => liveUserRefreshes.delete(id));
    liveUserRefreshes.set(id, refresh);
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([refresh, new Promise<void>((resolve) => (timer = setTimeout(resolve, LIVE_USER_REFRESH_WAIT_MS)))]);
  clearTimeout(timer);
}

/** Builds the AuthenticatedCrmUser from a verified Supabase account, honoring live overrides. */
export function crmUserFromSupabase(user: VerifiedSupabaseUser): AuthenticatedCrmUser {
  const email = (user.email || '').toLowerCase();
  const live = getLiveUserOverride(user.id, email);
  if (live) {
    return {
      id: user.id,
      email,
      name:
        live.name ||
        user.app_metadata?.name ||
        user.user_metadata?.full_name ||
        user.user_metadata?.name ||
        email.split('@')[0] ||
        'CRM User',
      role: live.role,
      workspaces: cleanWorkspacesForRole(live.role, live.workspaces, false),
      roleVersion: 2,
    };
  }

  const { role, workspaces } = roleAndWorkspacesFromMetadata(user);

  return {
    id: user.id,
    email,
    name:
      user.app_metadata?.name ||
      user.user_metadata?.full_name ||
      user.user_metadata?.name ||
      email.split('@')[0] ||
      'CRM User',
    role,
    workspaces,
    roleVersion: 2,
  };
}

/** Builds AuthenticatedCrmUser from a verified lp_sess.* payload, honoring live role/workspace/deactivation overrides. */
export function crmUserFromSessionPayload(verified: {
  id: string;
  email: string;
  name?: string;
  role: string;
  workspaces?: string[];
  roleVersion?: number;
}): AuthenticatedCrmUser | null {
  if (isUserSessionRevoked(verified.id, verified.email)) {
    return null;
  }
  // Sessions are only signed for Supabase accounts (UUIDs); test suites use made-up ids.
  if (!UUID_PATTERN.test(verified.id) && process.env.NODE_ENV !== 'test') {
    return null;
  }
  const live = getLiveUserOverride(verified.id, verified.email);
  if (live) {
    if (live.status === 'deactivated') return null;
    return {
      id: verified.id,
      email: verified.email,
      name: live.name || verified.name || verified.email.split('@')[0],
      role: live.role,
      workspaces: cleanWorkspacesForRole(live.role, live.workspaces, false),
      roleVersion: 2,
    };
  }

  const role = mapEmailAndRoleToCrmRole(verified.email, verified.role, verified.roleVersion);
  const hasExplicitWorkspaces = Array.isArray(verified.workspaces);
  const workspaces = cleanWorkspacesForRole(
    role,
    verified.workspaces,
    !hasExplicitWorkspaces && verified.roleVersion !== 2
  );

  return {
    id: verified.id,
    email: verified.email,
    name: verified.name || verified.email.split('@')[0],
    role,
    workspaces,
    roleVersion: 2,
  };
}

/**
 * Authenticates logged-in CRM users via either:
 * 1. Bearer session token (`lp_sess.*`)
 * 2. Supabase JWT
 * Attaches `req.crmUser` with their V2 role (`super_admin`, `admin`, `manager`, or `user`), workspaces, and roleVersion: 2.
 */
export async function requireCrmAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const apiKeyHeader = (req.headers['x-api-key'] || req.headers['x-api-token']) as string | undefined;
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length).trim()
    : authHeader.startsWith('Basic ') ? '' : authHeader;

  // Master keys that are permitted full CRM Super Admin access
  const crmAdminKeys = [process.env.ADMIN_API_KEY, process.env.CRM_API_KEY]
    .map((k) => k?.trim())
    .filter(Boolean) as string[];

  const candidateKey = apiKeyHeader?.trim() || bearerToken;

  // A signed-in user's token decides on its own, even when an admin key rides along (the CRM's dev proxy adds one
  // to every call): an invalid, expired or deactivated session is refused, never upgraded to the key.
  if (bearerToken && !matchesSecret(bearerToken, crmAdminKeys)) {
    if (isTokenRevoked(bearerToken)) {
      res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Session has been invalidated. Please log in again.',
      });
      return;
    }
    // 1. Internal signed CRM session token (lp_sess.*)
    if (bearerToken.startsWith('lp_sess.')) {
      const verified = verifyCrmSessionToken(bearerToken);
      if (verified) {
        await refreshLiveUserState(verified.id, verified.email);
        const crmUser = crmUserFromSessionPayload(verified);
        if (!crmUser) {
          res.status(401).json({
            success: false,
            code: 'UNAUTHORIZED',
            error: 'This account has been deactivated.',
          });
          return;
        }
        req.crmUser = crmUser;
        next();
        return;
      }
    }

    // 2. Supabase Auth JWT
    const supabaseUser = bearerToken.startsWith('lp_sess.') ? null : await verifySupabaseToken(bearerToken);
    if (supabaseUser) {
      if (isSupabaseUserDeactivated(supabaseUser)) {
        res.status(401).json({
          success: false,
          code: 'UNAUTHORIZED',
          error: 'This account has been deactivated.',
        });
        return;
      }
      if (!isStaffSupabaseUser(supabaseUser)) {
        res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          error: 'This account is not authorized to use the Social CRM.',
        });
        return;
      }
      req.crmUser = crmUserFromSupabase(supabaseUser);
      next();
      return;
    }

    res.status(401).json({
      success: false,
      code: 'UNAUTHORIZED',
      error: 'Valid CRM session token is required.',
    });
    return;
  }

  if (matchesSecret(candidateKey, crmAdminKeys)) {
    req.crmUser = {
      id: 'api-key-admin',
      email: process.env.CRM_ADMIN_EMAIL || 'admin@leadersperformance.ae',
      name: 'API Key Administrator',
      role: 'super_admin',
      workspaces: [...ALL_WORKSPACES],
      roleVersion: 2,
    };
    next();
    return;
  }

  res.status(401).json({
    success: false,
    code: 'UNAUTHORIZED',
    error: 'Valid CRM session token is required.',
  });
}

/**
 * Evaluates whether a request comes from an authenticated CRM session or verified CRM admin API key.
 * Does not write HTTP responses; returns true if authenticated, false otherwise.
 */
export async function isCrmAuthenticated(req: Request): Promise<boolean> {
  if (req.crmUser) return true;

  const authHeader = String(req.headers.authorization || '').trim();
  const apiKeyHeader = (req.headers['x-api-key'] || req.headers['x-api-token']) as string | undefined;

  const crmAdminKeys = [process.env.ADMIN_API_KEY, process.env.CRM_API_KEY]
    .map((k) => k?.trim())
    .filter(Boolean) as string[];

  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length).trim()
    : authHeader.startsWith('Basic ') ? '' : authHeader;

  const candidateKey = apiKeyHeader?.trim() || bearerToken;
  // As in requireCrmAuth: a user token is judged on its own, even next to an admin key.
  if (!bearerToken || matchesSecret(bearerToken, crmAdminKeys)) {
    return matchesSecret(candidateKey, crmAdminKeys);
  }

  if (isTokenRevoked(bearerToken)) return false;

  // 1. Internal signed CRM session token (lp_sess.*)
  if (bearerToken.startsWith('lp_sess.')) {
    const verified = verifyCrmSessionToken(bearerToken);
    if (verified) {
      await refreshLiveUserState(verified.id, verified.email);
      const crmUser = crmUserFromSessionPayload(verified);
      return Boolean(crmUser);
    }
    return false;
  }

  // 2. Supabase Auth JWT
  const supabaseUser = await verifySupabaseToken(bearerToken);
  if (supabaseUser) {
    return !isSupabaseUserDeactivated(supabaseUser) && isStaffSupabaseUser(supabaseUser);
  }

  return false;
}

/**
 * Optional authentication: verifies session token if present, but does not block requests if omitted.
 */
export async function optionalCrmAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length).trim()
    : authHeader;

  if (bearerToken) {
    if (bearerToken.startsWith('lp_sess.')) {
      const verified = verifyCrmSessionToken(bearerToken);
      if (verified) {
        await refreshLiveUserState(verified.id, verified.email);
        const crmUser = crmUserFromSessionPayload(verified);
        if (crmUser) req.crmUser = crmUser;
      }
    } else {
      const supabaseUser = await verifySupabaseToken(bearerToken);
      if (supabaseUser && isStaffSupabaseUser(supabaseUser)) {
        req.crmUser = crmUserFromSupabase(supabaseUser);
      }
    }
  }
  next();
}

/**
 * Stream-level authentication middleware for SSE / realtime endpoints.
 * Requires CRM authentication strictly via the Authorization header (Bearer token).
 * Query parameter tokens/API keys (?token= or ?accessToken=) are explicitly rejected
 * to prevent leaking credentials into URL query strings, browser history, and proxy/access logs.
 */
export async function requireStreamAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (req.query?.token !== undefined || req.query?.accessToken !== undefined) {
    res.status(401).json({
      success: false,
      code: 'UNAUTHORIZED',
      error: 'Passing authentication tokens or API keys via query parameters is not permitted. Use the Authorization header.',
    });
    return;
  }

  await requireCrmAuth(req, res, () => {
    requireWorkspaceAuth(req, res, next);
  });
}

/**
 * Workspace-level authorization guard.
 * Resolves the target brand once from workspace, domain, or website,
 * verifies the user has access to it, and stores resolvedWorkspace,
 * resolvedDomain, and resolvedWebsite on the request for downstream controllers.
 *
 * super_admin and admin have universal access to all workspaces.
 * manager and user may only access workspaces assigned in req.crmUser.workspaces.
 */
export function requireWorkspaceAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req.crmUser) {
    res.status(401).json({
      success: false,
      code: 'UNAUTHORIZED',
      error: 'Authentication required.',
    });
    return;
  }

  const user = req.crmUser;
  const isSuperOrAdmin = user.role === 'super_admin' || user.role === 'admin';
  const allowed = (user.workspaces || []).map((w: string) => normalizeWorkspace(w));

  // A Manager or User with no workspace assigned gets none, not a default one.
  if (!isSuperOrAdmin && allowed.length === 0) {
    res.status(403).json({
      success: false,
      code: 'FORBIDDEN_WORKSPACE',
      error: 'No workspace is assigned to this account.',
    });
    return;
  }

  const rawWorkspace =
    (req.query.workspace as string) ||
    (req.headers['x-workspace-id'] as string) ||
    (req.body && req.body.workspace);

  const rawDomain =
    (req.query.domain as string) ||
    (req.body && req.body.domain);

  const rawWebsite =
    (req.query.website as string) ||
    (req.body && req.body.website);

  const targets: { type: string; raw: string; normalized: string }[] = [];
  if (rawWorkspace) targets.push({ type: 'workspace', raw: rawWorkspace, normalized: normalizeWorkspace(rawWorkspace) });
  if (rawDomain) targets.push({ type: 'domain', raw: rawDomain, normalized: normalizeWorkspace(rawDomain) });
  if (rawWebsite) targets.push({ type: 'website', raw: rawWebsite, normalized: normalizeWorkspace(rawWebsite) });

  // For non-super/admin: verify every provided parameter is in user's allowed workspaces
  if (!isSuperOrAdmin) {
    for (const t of targets) {
      if (!allowed.includes(t.normalized)) {
        res.status(403).json({
          success: false,
          code: 'FORBIDDEN_WORKSPACE',
          error: `Access denied to workspace "${t.normalized}".`,
        });
        return;
      }
    }
  }

  // Check for conflicting targets (e.g. ?workspace=lionel_eersteling&domain=leadersperformance.ae)
  if (targets.length > 1) {
    const first = targets[0].normalized;
    const conflicting = targets.find((t) => t.normalized !== first);
    if (conflicting) {
      res.status(403).json({
        success: false,
        code: 'FORBIDDEN_WORKSPACE',
        error: `Conflicting brand parameters: ${targets[0].type} "${targets[0].raw}" conflicts with ${conflicting.type} "${conflicting.raw}".`,
      });
      return;
    }
  }

  // Resolve canonical workspace
  let resolvedWorkspace: string;
  if (targets.length > 0) {
    resolvedWorkspace = targets[0].normalized;
  } else if (!isSuperOrAdmin && allowed.length === 1) {
    resolvedWorkspace = allowed[0];
  } else if (!isSuperOrAdmin && allowed.length > 0) {
    resolvedWorkspace = allowed.includes('leaders_performance') ? 'leaders_performance' : allowed[0];
  } else {
    resolvedWorkspace = 'leaders_performance';
  }

  const resolvedDomain = resolvedWorkspace === 'lionel_eersteling' ? 'lioneleersteling.com' : 'leadersperformance.ae';
  const resolvedWebsite = resolvedWorkspace;

  req.crmWorkspace = resolvedWorkspace;
  req.crmDomain = resolvedDomain;
  req.crmWebsite = resolvedWebsite;

  // Sync req.query so any helper reading query receives the resolved value
  try {
    const updatedQuery = {
      ...(req.query || {}),
      domain: resolvedDomain,
      workspace: resolvedWorkspace,
      website: resolvedWebsite,
    };
    Object.defineProperty(req, 'query', {
      value: updatedQuery,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  } catch (_e) {
    // fallback
  }

  next();
}

/**
 * Normalizes a list of allowed roles (supporting legacy 'approver' -> 'manager' and 'editor' -> 'user').
 */
function expandAllowedRoles(roles: SocialCrmRole[]): Set<CanonicalCrmRole> {
  const set = new Set<CanonicalCrmRole>();
  for (const r of roles) {
    if (r === 'super_admin') set.add('super_admin');
    else if (r === 'admin') set.add('admin');
    else if (r === 'manager' || r === 'approver') set.add('manager');
    else if (r === 'user' || r === 'editor') set.add('user');
  }
  return set;
}

/**
 * Role guard enforcing the V2 4-role matrix:
 * - super_admin: permitted on all routes
 * - admin: manages users (not Super Admins) & integrations; does NOT approve or publish
 * - manager: approves posts and publishes website texts in assigned workspaces
 * - user: analytics and drafts in assigned workspaces
 */
export function requireCrmRoles(...allowedRoles: SocialCrmRole[]) {
  const expanded = expandAllowedRoles(allowedRoles);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.crmUser) {
      res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Authentication required.',
      });
      return;
    }

    if (req.crmUser.role === 'super_admin' || expanded.has(req.crmUser.role)) {
      next();
      return;
    }

    res.status(403).json({
      success: false,
      code: 'FORBIDDEN_ROLE',
      error: `Role "${req.crmUser.role}" is not permitted to perform this action.`,
    });
  };
}

/**
 * Verifies that the signed-in user may approve, reject, request changes, or publish a post in `postWorkspace`.
 * - super_admin: allowed in all workspaces.
 * - manager: allowed ONLY if `postWorkspace` is in `crmUser.workspaces`.
 * - admin / user: never allowed to approve or publish (403).
 */
export function checkCanApprovePostWorkspace(
  crmUser: AuthenticatedCrmUser | undefined | null,
  postWorkspace?: string | null
): { allowed: boolean; statusCode: number; code: string; error: string } {
  if (!crmUser) {
    return {
      allowed: false,
      statusCode: 401,
      code: 'UNAUTHORIZED',
      error: 'Authentication required.',
    };
  }

  if (crmUser.role === 'super_admin') {
    return { allowed: true, statusCode: 200, code: 'OK', error: '' };
  }

  if (crmUser.role !== 'manager') {
    return {
      allowed: false,
      statusCode: 403,
      code: 'FORBIDDEN_ROLE',
      error:
        crmUser.role === 'admin'
          ? 'Admins cannot approve or publish posts. Only Super Admins and Managers can approve.'
          : 'Users cannot approve or publish posts. Only Super Admins and Managers can approve.',
    };
  }

  const targetWs = normalizeWorkspace(postWorkspace);
  const assigned = Array.isArray(crmUser.workspaces) ? crmUser.workspaces : [];
  if (!assigned.includes(targetWs)) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'FORBIDDEN_WORKSPACE',
      error: `You can only approve or publish posts in your assigned workspaces (${assigned.join(', ') || 'none'}).`,
    };
  }

  return { allowed: true, statusCode: 200, code: 'OK', error: '' };
}

/**
 * Verifies that `crmUser` is allowed to access/view/edit `postWorkspace`
 * - super_admin / admin: allowed anywhere
 * - manager / user: allowed only in assigned workspaces
 */
export function checkCanAccessPostWorkspace(
  crmUser: AuthenticatedCrmUser | undefined | null,
  postWorkspace?: string | null
): { allowed: boolean; statusCode: number; code: string; error: string } {
  if (!crmUser) {
    return {
      allowed: false,
      statusCode: 401,
      code: 'UNAUTHORIZED',
      error: 'Authentication required.',
    };
  }

  if (crmUser.role === 'super_admin' || crmUser.role === 'admin') {
    return { allowed: true, statusCode: 200, code: 'OK', error: '' };
  }

  const targetWs = normalizeWorkspace(postWorkspace);
  const assigned = Array.isArray(crmUser.workspaces) ? crmUser.workspaces : [];
  if (!assigned.includes(targetWs)) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'FORBIDDEN_WORKSPACE',
      error: `You do not have access to posts in workspace '${targetWs}' (assigned: ${assigned.join(', ') || 'none'}).`,
    };
  }

  return { allowed: true, statusCode: 200, code: 'OK', error: '' };
}
