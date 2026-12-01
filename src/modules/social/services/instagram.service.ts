import { InstagramAdapter } from '../adapters/instagram.adapter';
import { prisma } from '../../../utils/prisma';
import crypto from 'crypto';

export class InstagramService {
  private adapter = new InstagramAdapter();

  // Active CSRF OAuth states with 10-minute TTL (also saved in SystemConfig, so a restart or another instance
  // between auth-url and callback still finds them)
  private static oauthStates = new Map<string, number>();
  private static readonly STATE_TTL_MS = 10 * 60 * 1000;

  /**
   * Generates OAuth 2.0 authorization URL for Instagram Unified Login
   */
  public getAuthUrl(redirectUri?: string) {
    const state = `ig_state_${Date.now()}_${crypto.randomBytes(12).toString('hex')}`;
    const expiresAt = Date.now() + InstagramService.STATE_TTL_MS;
    InstagramService.oauthStates.set(state, expiresAt);
    prisma.systemConfig
      .upsert({
        where: { key: state },
        create: { key: state, value: JSON.stringify({ expiresAt }) },
        update: { value: JSON.stringify({ expiresAt }) },
      })
      .catch((e: any) => console.warn('[InstagramService] Could not save OAuth state:', e?.message));

    const { url } = this.adapter.getAuthorizationUrl(redirectUri, state);

    return {
      url,
      state,
      appId: process.env.META_APP_ID || '2399278297568224',
      configId: process.env.META_CONFIG_ID || '1692644065797185',
    };
  }

  /**
   * Validates and invalidates an OAuth CSRF state token
   */
  public validateState(state?: string): boolean {
    if (!state) return false;
    const expiresAt = InstagramService.oauthStates.get(state);
    if (!expiresAt) return false;
    InstagramService.oauthStates.delete(state);
    return Date.now() <= expiresAt;
  }

  /**
   * Validates a state from memory or the database, single use, and deletes it.
   */
  public async consumeState(state?: string): Promise<boolean> {
    if (!state || !state.startsWith('ig_state_')) return false;
    let expiresAt = InstagramService.oauthStates.get(state);
    InstagramService.oauthStates.delete(state);
    try {
      const row = await prisma.systemConfig.findUnique({ where: { key: state } });
      if (row) {
        await prisma.systemConfig.delete({ where: { key: state } }).catch(() => {});
        if (!expiresAt) expiresAt = Number(JSON.parse(row.value)?.expiresAt) || undefined;
      }
    } catch (e: any) {
      console.warn('[InstagramService] OAuth state lookup notice:', e?.message);
    }
    return Boolean(expiresAt && Date.now() <= expiresAt);
  }

  /**
   * Handles OAuth callback: exchanges authorization code, verifies account, and persists credentials
   */
  public async handleCallback(code: string, state?: string, redirectUri?: string) {
    if (!code) {
      throw new Error('Missing authorization code from Meta redirect');
    }

    // 1. Verify CSRF state token (strictly required to prevent CSRF / connection takeover)
    if (!state || !(await this.consumeState(state))) {
      throw new Error('Invalid or expired OAuth state parameter for Instagram');
    }

    // 2. Exchange code for access token
    const tokenRes = await this.adapter.exchangeCodeForToken(code, redirectUri);

    // 3. Resolve account profile
    const profile = await this.adapter.resolveInstagramAccount(tokenRes.accessToken);

    // 4. Persist connection
    const connection = await this.adapter.saveConnection({
      accountName: profile.name || `Lionel Eersteling (@${tokenRes.username})`,
      accountId: tokenRes.accountId,
      username: tokenRes.username,
      accessToken: tokenRes.accessToken,
      expiresInSeconds: tokenRes.expiresIn,
      followersCount: profile.followers_count ?? null,
    });

    // 5. Audit log
    try {
      await prisma.socialAuditLog.create({
        data: {
          actor: 'System Admin',
          action: 'INSTAGRAM_OAUTH_CONNECTED',
          entity: `InstagramAccount @${tokenRes.username}`,
          details: `Successfully connected Instagram Professional account @${tokenRes.username} (ID: ${tokenRes.accountId}).`,
          metadata: { workspace: 'lionel_eersteling' },
        },
      });
    } catch {}

    return {
      connected: true,
      username: tokenRes.username,
      accountId: tokenRes.accountId,
      followersCount: profile.followers_count ?? null,
      status: (connection as any).status || 'HEALTHY',
    };
  }

  /**
   * Retrieves active Instagram connection status (never exposes access tokens)
   */
  public async getStatus() {
    try {
      const conn = await this.adapter.getActiveConnection();
      if (!conn || !conn.accessToken) {
        return {
          connected: false,
          status: 'DISCONNECTED',
          username: null,
          accountId: null,
          accountType: 'INSTAGRAM_PROFESSIONAL',
          followersCount: null,
          tokenHealth: 'DISCONNECTED',
          tokenExpiresAt: null,
          lastSyncAt: null,
          message: 'No Instagram account connected yet',
        };
      }

      // Check the token with Meta Graph API as /ping does (Item 4a)
      const pingRes = await this.adapter.ping();
      const isHealthy = pingRes.status === 'HEALTHY';
      const meta = (conn.metadata as any) || {};
      const isSystemToken = meta.tokenType === 'SYSTEM_USER';
      const isExpired = conn.tokenExpiresAt && new Date(conn.tokenExpiresAt).getTime() < Date.now();

      let tokenHealth = 'HEALTHY';
      if (isExpired) {
        tokenHealth = 'EXPIRED';
      } else if (!isHealthy) {
        tokenHealth = pingRes.message.toLowerCase().includes('blocked') ? 'BLOCKED' : 'INVALID';
      }

      return {
        connected: isHealthy && !isExpired,
        status: isHealthy ? 'HEALTHY' : pingRes.status === 'DEGRADED' ? 'DEGRADED' : 'DOWN',
        username: pingRes.account?.username || meta.username || process.env.INSTAGRAM_USERNAME || 'lioneleersteling',
        accountId: pingRes.account?.id || meta.accountId || process.env.INSTAGRAM_ACCOUNT_ID || '17841427503988004',
        accountName: conn.accountName,
        accountType: 'INSTAGRAM_PROFESSIONAL',
        followersCount: isHealthy ? (pingRes.account?.followersCount ?? conn.followersCount ?? null) : null,
        tokenHealth,
        tokenExpiresAt: isSystemToken ? 'PERMANENT' : conn.tokenExpiresAt,
        tokenType: isSystemToken ? 'SYSTEM_USER' : meta.tokenType === 'UNKNOWN' ? 'UNKNOWN' : 'USER_ACCESS_TOKEN',
        lastSyncAt: isHealthy ? (conn.lastSyncAt || new Date()) : null,
        scopes: conn.scopes,
        message: pingRes.message,
      };
    } catch (error: any) {
      // An error reading the connection is reported as an error, not as "disconnected".
      console.warn('[InstagramService] Failed to check status:', error?.message);
      return {
        connected: false,
        status: 'DOWN',
        username: null,
        accountId: null,
        accountType: 'INSTAGRAM_PROFESSIONAL',
        followersCount: null,
        tokenHealth: 'UNKNOWN',
        tokenExpiresAt: null,
        lastSyncAt: null,
        message: `Could not read the Instagram connection: ${error?.message || 'database error'}`,
      };
    }
  }

  /**
   * Health check probe testing live Meta API response latency
   */
  public async ping() {
    return this.adapter.ping();
  }

  /**
   * Disconnects the active Instagram account
   */
  public async disconnect(actor = 'Unknown user', ipAddress?: string) {
    await this.adapter.disconnect();
    try {
      await prisma.socialAuditLog.create({
        data: {
          actor,
          action: 'INSTAGRAM_DISCONNECTED',
          entity: 'InstagramAccount',
          details: 'Revoked Instagram connection credentials and stopped synchronization.',
          ipAddress: ipAddress || null,
          metadata: { workspace: 'lionel_eersteling' },
        },
      });
    } catch {}

    return { success: true, message: 'Instagram account successfully disconnected' };
  }
}
