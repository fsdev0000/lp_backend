/**
 * Which deployment this process is.
 *
 * NODE_ENV is 'production' on staging too (the Dockerfile sets it), and local, staging and production share one
 * database. So jobs, workers and writes that must happen only on the live backend use isLiveProduction(), not NODE_ENV.
 *
 * Same rule as stripeWebhookService: APP_ENV=production, or NODE_ENV=production with no APP_ENV, is the live backend.
 * Staging must set APP_ENV=staging.
 */
export type AppEnv = 'production' | 'staging' | 'development' | 'test';

export function getAppEnv(): AppEnv {
  const app = (process.env.APP_ENV || '').trim().toLowerCase();
  if (app === 'production' || app === 'staging' || app === 'development' || app === 'test') return app;
  const node = (process.env.NODE_ENV || '').trim().toLowerCase();
  if (node === 'test') return 'test';
  if (node === 'production') return 'production';
  return 'development';
}

/** True only on the live production backend. */
export function isLiveProduction(): boolean {
  return getAppEnv() === 'production';
}
