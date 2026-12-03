import { normalizeEmail } from '../../domain/rules/courseRules';

export interface CachedMediaSession {
  sessionId: string;
  email: string;
  expiresAt: Date;
  cacheExpiresAtMs: number;
}

export interface CachedVideoAuth {
  providerVideoRef: string;
  thumbnailStorageKey: string | null;
  cacheExpiresAtMs: number;
}

export class CourseMediaCache {
  private readonly sessionCache = new Map<string, CachedMediaSession>();
  private readonly videoAuthCache = new Map<string, CachedVideoAuth>();

  constructor(private readonly maxEntries = 500) {}

  private setBounded<V>(map: Map<string, V>, key: string, value: V): void {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= this.maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
    map.set(key, value);
  }

  getSession(
    tokenHash: string,
    now = new Date()
  ): { sessionId: string; email: string; expiresAt: Date } | null {
    const entry = this.sessionCache.get(tokenHash);
    if (!entry) return null;
    const nowMs = now.getTime();
    if (nowMs >= entry.cacheExpiresAtMs || nowMs >= entry.expiresAt.getTime()) {
      this.sessionCache.delete(tokenHash);
      return null;
    }
    return {
      sessionId: entry.sessionId,
      email: entry.email,
      expiresAt: entry.expiresAt,
    };
  }

  setSession(
    tokenHash: string,
    session: { sessionId: string; email: string; expiresAt: Date },
    ttlMs: number
  ): void {
    if (ttlMs <= 0) return;
    const cacheExpiresAtMs = Math.min(Date.now() + ttlMs, session.expiresAt.getTime());
    if (cacheExpiresAtMs <= Date.now()) return;
    this.setBounded(this.sessionCache, tokenHash, {
      sessionId: session.sessionId,
      email: session.email,
      expiresAt: session.expiresAt,
      cacheExpiresAtMs,
    });
  }

  invalidateSessionById(sessionId: string): void {
    if (!sessionId) return;
    for (const [key, entry] of this.sessionCache.entries()) {
      if (entry.sessionId === sessionId) {
        this.sessionCache.delete(key);
      }
    }
  }

  getVideoAuth(
    cacheKey: string,
    now = new Date()
  ): { providerVideoRef: string; thumbnailStorageKey: string | null } | null {
    const entry = this.videoAuthCache.get(cacheKey);
    if (!entry) return null;
    if (now.getTime() >= entry.cacheExpiresAtMs) {
      this.videoAuthCache.delete(cacheKey);
      return null;
    }
    return {
      providerVideoRef: entry.providerVideoRef,
      thumbnailStorageKey: entry.thumbnailStorageKey,
    };
  }

  setVideoAuth(
    cacheKey: string,
    value: { providerVideoRef: string; thumbnailStorageKey: string | null },
    ttlMs: number
  ): void {
    if (ttlMs <= 0) return;
    this.setBounded(this.videoAuthCache, cacheKey, {
      providerVideoRef: value.providerVideoRef,
      thumbnailStorageKey: value.thumbnailStorageKey,
      cacheExpiresAtMs: Date.now() + ttlMs,
    });
  }

  invalidateUserAuth(email: string): void {
    const clean = normalizeEmail(email);
    const prefix = `${clean}:`;
    for (const key of this.videoAuthCache.keys()) {
      if (key.startsWith(prefix)) {
        this.videoAuthCache.delete(key);
      }
    }
    for (const [key, entry] of this.sessionCache.entries()) {
      if (normalizeEmail(entry.email) === clean) {
        this.sessionCache.delete(key);
      }
    }
  }

  clear(): void {
    this.sessionCache.clear();
    this.videoAuthCache.clear();
  }
}
