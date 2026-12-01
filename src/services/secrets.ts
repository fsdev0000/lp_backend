import { prisma } from '../utils/prisma';
import { isLiveProduction } from '../config/appEnv';

// Vault values (and misses) are kept for 10 minutes, so a rotated key reaches running backends without a restart.
const SECRET_CACHE_TTL_MS = 10 * 60 * 1000;
const secretCache = new Map<string, { value: string | undefined; expiresAt: number }>();

/**
 * Fetches a secret from environment variables or Supabase Vault.
 * The vault (in the database every environment shares) holds production's keys, so only the live backend reads
 * it; local and staging backends use their own environment variables only.
 */
export async function getSecret(name: string): Promise<string | undefined> {
  // 1. Check process.env first (for local overrides)
  if (process.env[name]) {
    return process.env[name];
  }

  if (!isLiveProduction()) {
    return undefined;
  }

  // 2. Check memory cache
  const cached = secretCache.get(name);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  // 3. Query Supabase Vault using Prisma raw query
  try {
    const result = await prisma.$queryRawUnsafe<any[]>(
      'SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = $1 LIMIT 1',
      name
    );

    const secret: string | undefined = result && result.length > 0 ? result[0].decrypted_secret : undefined;
    secretCache.set(name, { value: secret, expiresAt: Date.now() + SECRET_CACHE_TTL_MS });
    return secret;
  } catch (error) {
    console.error(`Failed to fetch secret ${name} from Vault:`, error);
  }

  return undefined;
}
