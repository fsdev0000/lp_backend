import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import {
  CourseEntity,
  CourseSectionEntity,
  CourseSessionEntity,
  CourseVideoEntity,
  EnrollmentEntity,
  OtpVerificationEntity,
} from '../entities/types';
import { CourseNotPublishableError, ValidationError } from '../errors/CourseDomainError';

export function resolveSafeCourseReturnUrl(
  rawReturnUrl: string | undefined,
  frontendUrl: string,
  fallbackPath: string
): string {
  const base = (frontendUrl || 'https://leadersperformance.ae').trim().replace(/\/+$/, '');
  const cleanFallback = fallbackPath.startsWith('/') ? fallbackPath : `/${fallbackPath}`;
  const trimmed = (rawReturnUrl || '').trim();
  if (!trimmed) {
    return `${base}${cleanFallback}`;
  }

  let allowedOrigin: string;
  try {
    allowedOrigin = new URL(base).origin;
  } catch {
    throw new ValidationError('Invalid server FRONTEND_URL configuration.');
  }

  let cleanPath: string;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('\\')) {
      throw new ValidationError('Invalid returnUrl path.');
    }
    cleanPath = trimmed.split(/[?#]/)[0].replace(/\/+$/, '');
  } else if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new ValidationError('Invalid returnUrl format.');
    }
    if (parsed.origin !== allowedOrigin) {
      throw new ValidationError('returnUrl must belong to our site or be a relative path.');
    }
    cleanPath = parsed.pathname.replace(/\/+$/, '');
  } else {
    throw new ValidationError('returnUrl must be a relative path or an HTTPS URL on our site.');
  }

  if (!cleanPath || cleanPath === '/') {
    return `${base}${cleanFallback}`;
  }
  return `${base}${cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`}`;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function generateSixDigitOtp(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function generateSalt(): string {
  return randomBytes(16).toString('hex');
}

export function hashOtpCode(email: string, code: string, salt: string, secret: string): string {
  const digest = createHmac('sha256', secret)
    .update(`${normalizeEmail(email)}:${salt}:${code.trim()}`)
    .digest('hex');
  return `${salt}:${digest}`;
}

export function verifyOtpCode(email: string, code: string, storedHash: string, secret: string): boolean {
  const cleanCode = code.trim();
  if (!/^\d{6}$/.test(cleanCode)) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const candidate = hashOtpCode(email, cleanCode, salt, secret);
  const candidateHex = candidate.split(':')[1] || '';
  const a = Buffer.from(candidateHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export function generateSessionToken(): { rawToken: string; tokenHash: string } {
  const rawToken = randomBytes(32).toString('base64url');
  return {
    rawToken,
    tokenHash: hashSessionToken(rawToken),
  };
}

export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken.trim()).digest('hex');
}

export function hashAuditValue(value: string | undefined | null, secret: string): string | null {
  const trimmed = (value || '').trim();
  if (!trimmed) return null;
  return createHmac('sha256', secret).update(trimmed).digest('hex').slice(0, 32);
}

export function canVerifyOtp(otp: OtpVerificationEntity | null, now = new Date()): boolean {
  if (!otp) return false;
  if (otp.consumedAt !== null) return false;
  if (otp.attemptCount >= otp.maxAttempts) return false;
  return otp.expiresAt.getTime() > now.getTime();
}

export function isSessionValid(session: CourseSessionEntity | null, now = new Date()): boolean {
  if (!session) return false;
  if (session.revokedAt !== null) return false;
  return session.expiresAt.getTime() > now.getTime();
}

export function hasActiveEntitlement(enrollment: EnrollmentEntity | null, now = new Date()): boolean {
  if (!enrollment) return false;
  if (enrollment.status !== 'ACTIVE' || !enrollment.accessGranted) return false;
  if (enrollment.revokedAt !== null) return false;
  if (enrollment.expiresAt && enrollment.expiresAt.getTime() <= now.getTime()) return false;
  return true;
}

export function calculateCompletionPercent(completedVideosCount: number, totalPublishedVideos: number): number {
  if (totalPublishedVideos <= 0) return 0;
  const bounded = Math.max(0, Math.min(completedVideosCount, totalPublishedVideos));
  return Math.round((bounded / totalPublishedVideos) * 100);
}

export function assertPublishableCourse(
  course: CourseEntity,
  sections: CourseSectionEntity[],
  videos: CourseVideoEntity[]
): void {
  const reasons: string[] = [];
  const publishedSectionIds = new Set(sections.filter((s) => s.isPublished).map((s) => s.id));
  if (publishedSectionIds.size === 0) {
    reasons.push('At least one published section is required before publishing.');
  }

  const publishedVideos = videos.filter((v) => v.isPublished && publishedSectionIds.has(v.sectionId));
  if (publishedVideos.length === 0) {
    reasons.push('At least one published video inside a published section is required.');
  }

  if (course.accessType === 'PAID' && course.priceMinor <= 0) {
    reasons.push('Paid courses must configure priceMinor > 0.');
  }

  if (reasons.length > 0) {
    throw new CourseNotPublishableError('Course cannot be published until all required items are configured.', {
      reasons,
    });
  }
}

export function normalizeCourseBasePath(basePath?: string): string {
  const clean = (basePath || '').trim().replace(/\/+$/, '');
  return clean || '/api/v1/courses';
}
