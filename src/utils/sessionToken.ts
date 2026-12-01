import { createHmac, createHash, timingSafeEqual, randomUUID } from 'crypto';
import { prisma } from './prisma';

/**
 * Revocations are stored one SystemConfig row each, so two writers never overwrite each other and a reactivation
 * removes its rows for every instance:
 * - `crm_revoked_uid:<user id>` and `crm_revoked_email:<email>` for a deactivated user;
 * - `crm_revoked_token:<sha256 of the token>` (value: expiry in ms) for a signed-out session.
 * Each instance re-reads them every 30 seconds and replaces its in-memory copy with what it reads.
 */
const REVOKED_UID_PREFIX = 'crm_revoked_uid:';
const REVOKED_EMAIL_PREFIX = 'crm_revoked_email:';
const REVOKED_TOKEN_PREFIX = 'crm_revoked_token:';
/** The single JSON row used before, imported into rows once. */
const LEGACY_CONFIG_KEY = 'crm_revoked_users';
const LEGACY_IMPORTED_KEY = 'crm_revoked_users_imported';
const MAX_SESSION_MS = 24 * 60 * 60 * 1000;
let hasLoadedFromDb = false;
let lastDbSyncMs = 0;
let syncInFlight = false;
const DB_SYNC_INTERVAL_MS = 30_000; // 30-second multi-instance sync interval
/** Bumped before and after every local change, so a sync that overlapped one doesn't replace the newer state. */
let localChangeSeq = 0;
let pendingWrites = 0;

export interface CrmSessionPayload {
  id: string;
  email: string;
  name?: string;
  role: string;
  workspaces?: string[];
  roleVersion?: number;
  jti?: string;
  iat: number;
  exp: number;
}

/**
 * Registry of deactivated user IDs and emails, persisted in SystemConfig and cached in-memory,
 * so existing lp_sess.* tokens are rejected immediately upon deactivation across restarts and instances.
 */
const revokedUserIds = new Set<string>();
const revokedUserEmails = new Set<string>();

/**
 * Registry of individually logged-out session tokens (tokenHash -> expiryTimestampMs).
 * Keeps track of revoked sessions without putting the user on the deactivation list.
 */
const revokedSessionTokens = new Map<string, number>();

/** Timing-safe check of a presented key against configured secrets (compares SHA-256 digests, so lengths don't leak). */
export function matchesSecret(candidate: string | null | undefined, secrets: string[]): boolean {
  if (!candidate) return false;
  const digest = createHash('sha256').update(candidate).digest();
  let match = false;
  for (const secret of secrets) {
    if (secret && timingSafeEqual(digest, createHash('sha256').update(secret).digest())) match = true;
  }
  return match;
}

async function importLegacyRevocations(): Promise<void> {
  const legacy = await prisma.systemConfig.findUnique({ where: { key: LEGACY_CONFIG_KEY } });
  if (!legacy?.value) return;
  if (await prisma.systemConfig.findUnique({ where: { key: LEGACY_IMPORTED_KEY } })) return;

  let data: { userIds?: unknown[]; emails?: unknown[]; revokedTokens?: Record<string, unknown> } = {};
  try {
    data = JSON.parse(legacy.value);
  } catch {
    console.warn('[SessionToken] The old revocation list is not valid JSON; nothing imported from it.');
  }
  const now = new Date();
  const rows: { key: string; value: string; updatedAt: Date }[] = [];
  for (const id of Array.isArray(data.userIds) ? data.userIds : []) {
    if (typeof id === 'string' && id.trim()) rows.push({ key: REVOKED_UID_PREFIX + id.trim(), value: now.toISOString(), updatedAt: now });
  }
  for (const e of Array.isArray(data.emails) ? data.emails : []) {
    if (typeof e === 'string' && e.trim()) {
      rows.push({ key: REVOKED_EMAIL_PREFIX + e.trim().toLowerCase(), value: now.toISOString(), updatedAt: now });
    }
  }
  // No session outlives 24 hours, whatever expiry an unverified entry claimed.
  const maxExpMs = now.getTime() + MAX_SESSION_MS;
  for (const [hash, expMs] of Object.entries(data.revokedTokens || {})) {
    if (typeof expMs === 'number' && expMs > now.getTime()) {
      rows.push({ key: REVOKED_TOKEN_PREFIX + hash, value: String(Math.min(expMs, maxExpMs)), updatedAt: now });
    }
  }
  if (rows.length > 0) await prisma.systemConfig.createMany({ data: rows, skipDuplicates: true });
  await prisma.systemConfig.upsert({
    where: { key: LEGACY_IMPORTED_KEY },
    update: { value: now.toISOString(), updatedAt: now },
    create: { key: LEGACY_IMPORTED_KEY, value: now.toISOString(), updatedAt: now },
  });
}

async function syncRevocationsFromDb(): Promise<void> {
  if (process.env.NODE_ENV === 'test' || syncInFlight) return;
  syncInFlight = true;
  try {
    if (!hasLoadedFromDb) await importLegacyRevocations();
    const seqAtStart = localChangeSeq;
    const rows = await prisma.systemConfig.findMany({
      where: {
        OR: [
          { key: { startsWith: REVOKED_UID_PREFIX } },
          { key: { startsWith: REVOKED_EMAIL_PREFIX } },
          { key: { startsWith: REVOKED_TOKEN_PREFIX } },
        ],
      },
      select: { key: true, value: true },
    });
    // A local change raced this read: keep the local state; the next sync picks it up.
    if (pendingWrites > 0 || localChangeSeq !== seqAtStart) return;

    const now = Date.now();
    const expiredKeys: string[] = [];
    revokedUserIds.clear();
    revokedUserEmails.clear();
    revokedSessionTokens.clear();
    for (const { key, value } of rows) {
      if (key.startsWith(REVOKED_UID_PREFIX)) {
        revokedUserIds.add(key.slice(REVOKED_UID_PREFIX.length));
      } else if (key.startsWith(REVOKED_EMAIL_PREFIX)) {
        revokedUserEmails.add(key.slice(REVOKED_EMAIL_PREFIX.length));
      } else {
        const expMs = Number(value);
        if (expMs > now) revokedSessionTokens.set(key.slice(REVOKED_TOKEN_PREFIX.length), expMs);
        else expiredKeys.push(key);
      }
    }
    hasLoadedFromDb = true;
    lastDbSyncMs = now;
    if (expiredKeys.length > 0) {
      await prisma.systemConfig.deleteMany({ where: { key: { in: expiredKeys } } }).catch(() => { });
    }
  } catch {
  } finally {
    syncInFlight = false;
  }
}

/** Applies a revocation change to the database; the in-memory sets were already updated by the caller. */
async function writeRevocations(write: () => Promise<unknown>): Promise<void> {
  localChangeSeq++;
  if (process.env.NODE_ENV === 'test') return;
  pendingWrites++;
  try {
    await write();
  } catch (err: any) {
    console.warn('[SessionToken] Failed to persist session revocations to DB:', err?.message);
  } finally {
    pendingWrites--;
    localChangeSeq++;
  }
}

// Initial hydration from DB on load
syncRevocationsFromDb().catch(() => { });

/**
 * Ends one session. Only a CRM session this server signed (and that hasn't expired) is recorded, so a forged
 * token can't add entries. Returns whether the token was such a session.
 */
export async function revokeSessionToken(token?: string | null): Promise<boolean> {
  const clean = (token || '').replace(/^Bearer\s+/i, '').trim();
  const payload = clean ? readSignedSession(clean) : null;
  if (!payload) return false;

  const hash = createHash('sha256').update(clean).digest('hex');
  const expMs = payload.exp * 1000;
  revokedSessionTokens.set(hash, expMs);
  const now = new Date();
  await writeRevocations(() =>
    prisma.systemConfig.createMany({
      data: [{ key: REVOKED_TOKEN_PREFIX + hash, value: String(expMs), updatedAt: now }],
      skipDuplicates: true,
    })
  );
  return true;
}

export function isTokenRevoked(token?: string | null): boolean {
  if (!token) return false;
  const clean = token.replace(/^Bearer\s+/i, '').trim();
  if (!clean) return false;

  const hash = createHash('sha256').update(clean).digest('hex');
  const exp = revokedSessionTokens.get(hash);
  if (!exp) return false;
  if (Date.now() > exp) {
    revokedSessionTokens.delete(hash);
    return false;
  }
  return true;
}

export function clearRevokedTokens(): void {
  revokedSessionTokens.clear();
}

/** Ends every session of a deactivated user (one row per id and per email, so no other write can undo it). */
export async function revokeUserSessions(userId?: string | null, email?: string | null): Promise<void> {
  const keys: string[] = [];
  const id = userId?.trim();
  const cleanEmail = email?.trim().toLowerCase();
  if (id) {
    revokedUserIds.add(id);
    keys.push(REVOKED_UID_PREFIX + id);
  }
  if (cleanEmail) {
    revokedUserEmails.add(cleanEmail);
    keys.push(REVOKED_EMAIL_PREFIX + cleanEmail);
  }
  if (keys.length === 0) return;
  const now = new Date();
  await writeRevocations(() =>
    prisma.systemConfig.createMany({
      data: keys.map((key) => ({ key, value: now.toISOString(), updatedAt: now })),
      skipDuplicates: true,
    })
  );
}

/** Lifts a deactivation: deletes its rows, so every instance drops it at its next sync. */
export async function restoreUserSessions(userId?: string | null, email?: string | null): Promise<void> {
  const keys: string[] = [];
  const id = userId?.trim();
  const cleanEmail = email?.trim().toLowerCase();
  if (id) {
    revokedUserIds.delete(id);
    keys.push(REVOKED_UID_PREFIX + id);
  }
  if (cleanEmail) {
    revokedUserEmails.delete(cleanEmail);
    keys.push(REVOKED_EMAIL_PREFIX + cleanEmail);
  }
  if (keys.length === 0) return;
  await writeRevocations(() => prisma.systemConfig.deleteMany({ where: { key: { in: keys } } }));
}

export function isUserSessionRevoked(userId?: string | null, email?: string | null): boolean {
  const now = Date.now();
  if (process.env.NODE_ENV !== 'test' && (!hasLoadedFromDb || now - lastDbSyncMs > DB_SYNC_INTERVAL_MS)) {
    lastDbSyncMs = now;
    syncRevocationsFromDb().catch(() => { });
  }
  if (userId && revokedUserIds.has(userId.trim())) return true;
  if (email && revokedUserEmails.has(email.trim().toLowerCase())) return true;
  return false;
}

export function clearRevokedUserSessions(): void {
  revokedUserIds.clear();
  revokedUserEmails.clear();
  revokedSessionTokens.clear();
}

function getSessionSecret(): string {
  const secret = process.env.CRM_SESSION_SECRET?.trim();
  if (!secret) {
    throw new Error('CRM_SESSION_SECRET environment variable is required for CRM session signing');
  }
  return secret;
}

/**
 * Creates a signed, expiring session token for CRM staff (default 24h TTL)
 */
export function generateCrmSessionToken(
  user: {
    id: string;
    email: string;
    name?: string;
    role: string;
    workspaces?: string[];
    roleVersion?: number;
  },
  expiresInSeconds = 24 * 60 * 60
): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: CrmSessionPayload = {
    id: user.id,
    email: user.email.toLowerCase(),
    name: user.name || user.email.split('@')[0],
    role: user.role.toLowerCase(),
    ...(Array.isArray(user.workspaces) ? { workspaces: user.workspaces } : {}),
    ...(typeof user.roleVersion === 'number' ? { roleVersion: user.roleVersion } : {}),
    jti: randomUUID(),
    iat: now,
    exp: now + expiresInSeconds,
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url');

  return `lp_sess.${payloadB64}.${signature}`;
}

/** A CRM session token's payload when this server signed it and it hasn't expired; revocation isn't checked. */
function readSignedSession(token: string): CrmSessionPayload | null {
  if (!token || !token.startsWith('lp_sess.')) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }

  const [, payloadB64, signature] = parts;
  let expectedSig: string;
  try {
    expectedSig = createHmac('sha256', getSessionSecret())
      .update(payloadB64)
      .digest('base64url');
  } catch {
    return null;
  }

  const sigBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSig);

  if (sigBuffer.length !== expectedBuffer.length || !timingSafeEqual(sigBuffer, expectedBuffer)) {
    return null;
  }

  try {
    const payload: CrmSessionPayload = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    );
    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < now) {
      return null; // Expired
    }
    return payload;
  } catch {
    return null;
  }
}

/**
 * Verifies a CRM session token, checking signature, expiration, and immediate deactivation revocation.
 */
export function verifyCrmSessionToken(token: string): CrmSessionPayload | null {
  if (!token || !token.startsWith('lp_sess.')) {
    return null;
  }

  if (isTokenRevoked(token)) {
    return null;
  }

  const payload = readSignedSession(token);
  if (!payload) {
    return null;
  }
  if (isUserSessionRevoked(payload.id, payload.email)) {
    return null; // Deactivated
  }
  return payload;
}
