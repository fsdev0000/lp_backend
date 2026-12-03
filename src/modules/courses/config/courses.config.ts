export interface CoursesModuleConfig {
  otpSecret: string;
  otpTtlSeconds: number;
  otpMaxAttempts: number;
  otpResendCooldownSeconds: number;
  sessionDays: number;
  cookieName: string;
  videoUrlTtlSeconds: number;
  storageBucket: string;
  ghlSyncEnabled: boolean;
  frontendUrl: string;
  isProduction: boolean;
  mediaAuthCacheTtlMs: number;
}

const MAX_SIGNED_URL_TTL_SECONDS = 6 * 60 * 60; // 6 hours hard cap

export function loadCoursesConfig(): CoursesModuleConfig {
  const isProd =
    (process.env.APP_ENV || '').trim().toLowerCase() === 'production' ||
    ((process.env.NODE_ENV || '').trim().toLowerCase() === 'production' && !(process.env.APP_ENV || '').trim());

  const otpSecret = (
    process.env.COURSE_OTP_SECRET ||
    process.env.CRM_SESSION_SECRET ||
    (process.env.NODE_ENV === 'production' ? '' : 'dev-courses-otp-secret-change-me')
  ).trim();

  if (!otpSecret && process.env.NODE_ENV === 'production') {
    throw new Error('[Courses] COURSE_OTP_SECRET or CRM_SESSION_SECRET must be set in production');
  }

  const rawVideoTtl = Number(process.env.COURSES_VIDEO_URL_TTL_SECONDS) || MAX_SIGNED_URL_TTL_SECONDS;
  const rawMediaCacheTtl = Number(process.env.COURSES_MEDIA_AUTH_CACHE_TTL_MS);
  const mediaAuthCacheTtlMs = Number.isFinite(rawMediaCacheTtl)
    ? Math.min(Math.max(0, rawMediaCacheTtl), 300_000)
    : 60_000;

  return {
    otpSecret: otpSecret || 'dev-courses-otp-secret',
    otpTtlSeconds: Math.max(60, Number(process.env.COURSES_OTP_TTL_SECONDS) || 300),
    otpMaxAttempts: Math.max(1, Number(process.env.COURSES_OTP_MAX_ATTEMPTS) || 5),
    otpResendCooldownSeconds: Math.max(10, Number(process.env.COURSES_OTP_RESEND_COOLDOWN_SECONDS) || 60),
    sessionDays: Math.max(1, Number(process.env.COURSES_SESSION_DAYS) || 7),
    cookieName: (process.env.COURSES_SESSION_COOKIE_NAME || 'lp_course_session').trim(),
    videoUrlTtlSeconds: Math.min(Math.max(60, rawVideoTtl), MAX_SIGNED_URL_TTL_SECONDS),
    storageBucket: (process.env.COURSES_STORAGE_BUCKET || 'masterclass').trim(),
    ghlSyncEnabled: process.env.COURSES_GHL_SYNC_ENABLED === 'true',
    frontendUrl: (process.env.FRONTEND_URL || 'https://leadersperformance.ae').replace(/\/$/, ''),
    isProduction: isProd,
    mediaAuthCacheTtlMs,
  };
}
