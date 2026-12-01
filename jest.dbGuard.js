/**
 * O3: local, staging and production share one database, so the tests refuse to run against anything but a local
 * one. Listed in jest.config.js `setupFiles` after `dotenv/config`, so it checks the URL the tests will really use
 * (.env included). ALLOW_SHARED_DB_TESTS=true skips the check on purpose.
 */
const LOCAL_DB_HOSTS = ['localhost', '127.0.0.1'];

function dbHost(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function assertLocalTestDatabase(env = process.env) {
  if (String(env.ALLOW_SHARED_DB_TESTS || '').trim().toLowerCase() === 'true') return;

  // DATABASE_URL must be set (otherwise Prisma loads .env itself); DIRECT_URL is checked too, because
  // automationPrisma falls back to it.
  const checks = [['DATABASE_URL', env.DATABASE_URL, true], ['DIRECT_URL', env.DIRECT_URL, false]];
  for (const [name, url, required] of checks) {
    if (!url && !required) continue;
    const host = url ? dbHost(url) : null;
    if (!host || !LOCAL_DB_HOSTS.includes(host)) {
      throw new Error(
        `[jest] Refusing to run: ${name} ${url ? `points to "${host || 'an unreadable URL'}"` : 'is not set'}. ` +
          'The tests write to the database, and the shared one serves staging and production. ' +
          'Point DATABASE_URL (and DIRECT_URL) at a local database (localhost or 127.0.0.1), ' +
          'or set ALLOW_SHARED_DB_TESTS=true to run against it on purpose.'
      );
    }
  }
}

assertLocalTestDatabase();

module.exports = { assertLocalTestDatabase };
