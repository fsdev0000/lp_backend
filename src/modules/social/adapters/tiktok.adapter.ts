import { createHash, randomBytes } from 'crypto';
import { socialPrisma } from './linkedin.adapter';
import { safeEncryptToken, safeDecryptToken, TokenDecryptError } from '../../automation/crypto/tokenCrypto';

export const TIKTOK_PLATFORM = 'TIKTOK';
export const TIKTOK_DEFAULT_SCOPES = [
  'user.info.basic',
  'user.info.profile',
  'user.info.stats',
  'video.list',
  'video.upload',
  'video.publish',
];

export function isTikTokPublishingEnabled(): boolean {
  return process.env.TIKTOK_PUBLISHING_ENABLED === 'true';
}

export interface TikTokTokenResponse {
  access_token: string;
  expires_in: number;
  open_id: string;
  refresh_token?: string;
  refresh_expires_in?: number;
  scope?: string;
  token_type?: string;
}

export interface TikTokUserProfile {
  openId: string;
  displayName: string;
  username: string;
  avatarUrl: string | null;
  bioDescription: string | null;
  profileDeepLink: string | null;
  isVerified: boolean;
  followerCount: number | null;
  followingCount: number | null;
  likesCount: number | null;
  videoCount: number | null;
}

export interface TikTokVideoItem {
  id: string;
  title: string;
  description: string;
  publishedAt: string | null;
  durationSeconds: number | null;
  coverImageUrl: string | null;
  shareUrl: string | null;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
}

function tiktokApiError(message: string, statusCode: number): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

type TikTokConnectionWithTokens = Awaited<ReturnType<typeof socialPrisma.socialAccountConnection.update>> & {
  accessToken: string;
  refreshToken: string | null;
};

export class TikTokAdapter {
  // One token refresh at a time: TikTok invalidates the old refresh token, so parallel refreshes can save a dead one.
  private static refreshInFlight: Promise<TikTokConnectionWithTokens> | null = null;

  private getCredentials() {
    return {
      clientKey:
        process.env.TIKTOK_CLIENT_KEY?.trim() ||
        process.env.TIKTOK_SANDBOX_CLIENT_KEY?.trim() ||
        '',
      clientSecret:
        process.env.TIKTOK_CLIENT_SECRET?.trim() ||
        process.env.TIKTOK_SANDBOX_CLIENT_SECRET?.trim() ||
        '',
      redirectUri:
        process.env.TIKTOK_REDIRECT_URI?.trim() ||
        'https://staging.leadersperformance.ae/api/v1/social/tiktok/callback',
      username: process.env.TIKTOK_USERNAME?.trim() || '',
    };
  }

  /**
   * Refreshes TikTok access token using grant_type=refresh_token (Item 7)
   */
  public async refreshAccessToken(refreshTokenStr: string): Promise<TikTokTokenResponse> {
    const creds = this.getCredentials();
    if (!creds.clientKey || !creds.clientSecret) {
      throw new Error('Missing TIKTOK_CLIENT_KEY or TIKTOK_CLIENT_SECRET in environment variables.');
    }

    const params = new URLSearchParams({
      client_key: creds.clientKey,
      client_secret: creds.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshTokenStr.trim(),
    });

    const res = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    const data = (await res.json()) as any;
    if (!res.ok || data.error) {
      throw new Error(
        `TikTok token refresh error: ${data.error_description || data.error || `HTTP ${res.status}`}`
      );
    }

    return data as TikTokTokenResponse;
  }

  /**
   * Generates PKCE code_verifier and S256 code_challenge for TikTok OAuth v2
   */
  public generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    return { codeVerifier, codeChallenge };
  }

  /**
   * Builds TikTok OAuth v2 authorization URL
   */
  public getAuthorizationUrl(
    redirectUri?: string,
    state?: string,
    scopes?: string[],
    codeChallenge?: string,
    clientKeyOverride?: string
  ): string {
    const creds = this.getCredentials();
    const uri = redirectUri || creds.redirectUri;
    const authState = state || `tt_${randomBytes(16).toString('hex')}`;
    const activeScopes = scopes && scopes.length > 0 ? scopes : TIKTOK_DEFAULT_SCOPES;
    const scopeParam = activeScopes.map((s) => s.trim()).join(',');
    const activeClientKey = clientKeyOverride?.trim() || creds.clientKey;

    let url =
      `https://www.tiktok.com/v2/auth/authorize/` +
      `?client_key=${encodeURIComponent(activeClientKey)}` +
      `&response_type=code` +
      `&scope=${encodeURIComponent(scopeParam)}` +
      `&redirect_uri=${encodeURIComponent(uri)}` +
      `&state=${encodeURIComponent(authState)}`;

    if (codeChallenge) {
      url += `&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`;
    }

    return url;
  }

  /**
   * Exchanges authorization code for TikTok OAuth v2 access token
   */
  public async exchangeCodeForToken(
    code: string,
    redirectUri?: string,
    codeVerifier?: string
  ): Promise<TikTokTokenResponse> {
    const creds = this.getCredentials();
    const uri = redirectUri || creds.redirectUri;

    const params = new URLSearchParams({
      client_key: creds.clientKey,
      client_secret: creds.clientSecret,
      code: code.trim(),
      grant_type: 'authorization_code',
      redirect_uri: uri,
    });

    if (codeVerifier) {
      params.set('code_verifier', codeVerifier);
    }

    const res = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    const data = (await res.json()) as any;
    if (!res.ok || data.error) {
      throw new Error(
        `TikTok OAuth error: ${data.error_description || data.error || `HTTP ${res.status}`}`
      );
    }

    return data as TikTokTokenResponse;
  }

  /**
   * Fetches @lioneleersteling profile and account statistics via TikTok Display API v2
   */
  public async fetchUserProfile(accessToken: string): Promise<TikTokUserProfile> {
    const creds = this.getCredentials();
    const fields = [
      'open_id',
      'union_id',
      'avatar_url',
      'display_name',
      'bio_description',
      'profile_deep_link',
      'is_verified',
      'follower_count',
      'following_count',
      'likes_count',
      'video_count',
      'username',
    ].join(',');

    const res = await fetch(`https://open.tiktokapis.com/v2/user/info/?fields=${fields}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!res.ok) {
      const errText = await res.text();
      throw tiktokApiError(`TikTok UserInfo error ${res.status}: ${errText}`, res.status);
    }

    const json = (await res.json()) as any;
    const u = json?.data?.user || {};
    const username = u.username || u.display_name || creds.username || null;

    return {
      openId: u.open_id || '',
      displayName: u.display_name || username || 'TikTok User',
      username: username || '',
      avatarUrl: u.avatar_url || null,
      bioDescription: u.bio_description || null,
      profileDeepLink: u.profile_deep_link || (username ? `https://www.tiktok.com/@${username}` : null),
      isVerified: Boolean(u.is_verified),
      followerCount: typeof u.follower_count === 'number' ? u.follower_count : null,
      followingCount: typeof u.following_count === 'number' ? u.following_count : null,
      likesCount: typeof u.likes_count === 'number' ? u.likes_count : null,
      videoCount: typeof u.video_count === 'number' ? u.video_count : null,
    };
  }

  /**
   * Lists recent TikTok videos with performance metrics via TikTok Display API v2
   */
  public async fetchVideos(accessToken: string, maxCount = 20): Promise<TikTokVideoItem[]> {
    const fields = [
      'id',
      'title',
      'video_description',
      'duration',
      'cover_image_url',
      'embed_link',
      'share_url',
      'create_time',
      'view_count',
      'like_count',
      'comment_count',
      'share_count',
    ].join(',');

    const res = await fetch(`https://open.tiktokapis.com/v2/video/list/?fields=${fields}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        max_count: Math.min(20, Math.max(1, maxCount)),
      }),
    });

    // A failed list (e.g. a missing video.list scope) is an error, not "no videos".
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw tiktokApiError(`TikTok video list error ${res.status}: ${errText}`, res.status);
    }

    const json = (await res.json()) as any;
    const videos: any[] = json?.data?.videos || [];

    return videos.map((v) => ({
      id: String(v.id || ''),
      title: v.title || v.video_description || '',
      description: v.video_description || v.title || '',
      publishedAt: v.create_time
        ? new Date(Number(v.create_time) * 1000).toISOString()
        : null,
      durationSeconds: typeof v.duration === 'number' ? v.duration : null,
      coverImageUrl: v.cover_image_url || null,
      shareUrl: v.share_url || null,
      views: typeof v.view_count === 'number' ? v.view_count : null,
      likes: typeof v.like_count === 'number' ? v.like_count : null,
      comments: typeof v.comment_count === 'number' ? v.comment_count : null,
      shares: typeof v.share_count === 'number' ? v.share_count : null,
    }));
  }

  /**
   * Publishes or uploads draft video to @lioneleersteling via TikTok Content Posting API.
   * Mode "DRAFT" routes to Creator Inbox /v2/post/publish/inbox/video/init/ (Item 8)
   * Mode "DIRECT" routes to Direct Post /v2/post/publish/video/init/
   * Blocked by TIKTOK_PUBLISHING_ENABLED kill switch while false.
   */
  public async publishVideo(
    accessToken: string,
    payload: {
      title: string;
      videoUrl: string;
      privacyLevel?: string;
      mode?: 'DIRECT' | 'DRAFT';
    }
  ): Promise<{ publishId: string | null; mode: 'DIRECT' | 'DRAFT'; isDraft: boolean }> {
    if (!isTikTokPublishingEnabled()) {
      const err: any = new Error(
        'TikTok publishing is currently disabled (TIKTOK_PUBLISHING_ENABLED=false).'
      );
      err.statusCode = 403;
      throw err;
    }

    const mode = payload.mode === 'DRAFT' ? 'DRAFT' : 'DIRECT';
    const endpoint =
      mode === 'DRAFT'
        ? 'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/'
        : 'https://open.tiktokapis.com/v2/post/publish/video/init/';

    // DRAFT goes to the creator's TikTok inbox: TikTok's inbox API takes no caption, and the video is not public
    // until it is finished in the app. Callers must not treat it as published (isDraft).
    const body =
      mode === 'DRAFT'
        ? {
            source_info: {
              source: 'PULL_FROM_URL',
              video_url: payload.videoUrl,
            },
          }
        : {
            post_info: {
              title: payload.title.slice(0, 2200),
              privacy_level: payload.privacyLevel || 'SELF_ONLY',
              disable_duet: false,
              disable_comment: false,
              disable_stitch: false,
            },
            source_info: {
              source: 'PULL_FROM_URL',
              video_url: payload.videoUrl,
            },
          };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify(body),
    });

    const json = (await res.json()) as any;
    if (!res.ok || (json?.error?.code && json.error.code !== 'ok')) {
      throw new Error(
        `TikTok Content Posting API error (${mode}): ${
          json?.error?.message || json?.error?.code || `HTTP ${res.status}`
        }`
      );
    }

    return {
      publishId: json?.data?.publish_id || null,
      mode,
      isDraft: mode === 'DRAFT',
    };
  }

  public async getActiveConnection(autoRefresh = true) {
    try {
      const rawConn = await socialPrisma.socialAccountConnection.findUnique({
        where: { platform: TIKTOK_PLATFORM },
      });
      if (!rawConn) return null;

      const conn = {
        ...rawConn,
        accessToken: safeDecryptToken(rawConn.accessToken) || rawConn.accessToken,
        refreshToken: rawConn.refreshToken ? (safeDecryptToken(rawConn.refreshToken) || rawConn.refreshToken) : rawConn.refreshToken,
      };

      // Item 7: Proactive Token Refresh before expiry
      if (autoRefresh && conn.refreshToken && conn.tokenExpiresAt) {
        const expiresInMs = new Date(conn.tokenExpiresAt).getTime() - Date.now();
        // If expired or expiring within 60 minutes, refresh token
        if (expiresInMs < 60 * 60 * 1000) {
          try {
            console.log('[TikTokAdapter] Proactively refreshing expiring TikTok access token...');
            return await this.refreshConnection(conn.accessToken);
          } catch (refErr: any) {
            console.warn('[TikTokAdapter] Proactive token refresh failed:', refErr?.message);
          }
        }
      }

      return conn;
    } catch (err) {
      if (err instanceof TokenDecryptError) throw err;
      return null;
    }
  }

  /**
   * Refreshes the stored TikTok token, one refresh at a time per process. Re-reads the row first: if another
   * process or environment already refreshed it, that token is used instead of refreshing again. Only the token
   * fields change, so scopes, avatar and metadata are kept.
   */
  public async refreshConnection(currentAccessToken: string): Promise<TikTokConnectionWithTokens> {
    if (!TikTokAdapter.refreshInFlight) {
      TikTokAdapter.refreshInFlight = this.refreshStoredToken(currentAccessToken).finally(() => {
        TikTokAdapter.refreshInFlight = null;
      });
    }
    return TikTokAdapter.refreshInFlight;
  }

  private async refreshStoredToken(currentAccessToken: string): Promise<TikTokConnectionWithTokens> {
    const row = await socialPrisma.socialAccountConnection.findUnique({
      where: { platform: TIKTOK_PLATFORM },
    });
    if (!row) {
      throw new Error('TikTok account is not connected');
    }

    const storedAccess = safeDecryptToken(row.accessToken) || '';
    const storedRefresh = row.refreshToken ? safeDecryptToken(row.refreshToken) || null : null;
    const storedValidMs = row.tokenExpiresAt ? new Date(row.tokenExpiresAt).getTime() - Date.now() : 0;
    if (storedAccess && storedAccess !== currentAccessToken && storedValidMs > 60 * 60 * 1000) {
      return { ...row, accessToken: storedAccess, refreshToken: storedRefresh };
    }

    if (!storedRefresh) {
      throw new Error('TikTok connection has no refresh token; reconnect TikTok.');
    }

    const refreshed = await this.refreshAccessToken(storedRefresh);
    const nextRefresh = refreshed.refresh_token || storedRefresh;
    const updated = await socialPrisma.socialAccountConnection.update({
      where: { platform: TIKTOK_PLATFORM },
      data: {
        accessToken: safeEncryptToken(refreshed.access_token) || refreshed.access_token,
        refreshToken: safeEncryptToken(nextRefresh) || nextRefresh,
        tokenExpiresAt: new Date(Date.now() + (refreshed.expires_in || 86400) * 1000),
        status: 'HEALTHY',
        lastSyncAt: new Date(),
      },
    });
    return { ...updated, accessToken: refreshed.access_token, refreshToken: nextRefresh };
  }

  public async saveConnection(data: {
    accountName: string;
    accountUrn: string;
    profilePictureUrl?: string | null;
    accessToken: string;
    refreshToken?: string;
    expiresInSeconds: number;
    scopes?: string[];
    followersCount?: number | null;
    metadata?: any;
  }) {
    const expiresAt = new Date(Date.now() + (data.expiresInSeconds || 86400) * 1000);
    const encAccessToken = safeEncryptToken(data.accessToken) || data.accessToken;
    const encRefreshToken = data.refreshToken ? (safeEncryptToken(data.refreshToken) || data.refreshToken) : null;

    const saved = await socialPrisma.socialAccountConnection.upsert({
      where: { platform: TIKTOK_PLATFORM },
      create: {
        platform: TIKTOK_PLATFORM,
        accountName: data.accountName,
        accountUrn: data.accountUrn,
        profilePictureUrl: data.profilePictureUrl || null,
        accessToken: encAccessToken,
        refreshToken: encRefreshToken,
        tokenExpiresAt: expiresAt,
        scopes: data.scopes || TIKTOK_DEFAULT_SCOPES,
        status: 'HEALTHY',
        lastSyncAt: new Date(),
        followersCount: data.followersCount ?? null,
        metadata: data.metadata || null,
      },
      update: {
        accountName: data.accountName,
        accountUrn: data.accountUrn,
        profilePictureUrl: data.profilePictureUrl || null,
        accessToken: encAccessToken,
        refreshToken: encRefreshToken || undefined,
        tokenExpiresAt: expiresAt,
        scopes: data.scopes || TIKTOK_DEFAULT_SCOPES,
        status: 'HEALTHY',
        lastSyncAt: new Date(),
        followersCount: data.followersCount ?? undefined,
        metadata: data.metadata || undefined,
      },
    });

    return {
      ...saved,
      accessToken: safeDecryptToken(saved.accessToken) || data.accessToken,
      refreshToken: saved.refreshToken ? (safeDecryptToken(saved.refreshToken) || data.refreshToken) : null,
    };
  }

  public async disconnect(): Promise<void> {
    await socialPrisma.socialAccountConnection.deleteMany({
      where: { platform: TIKTOK_PLATFORM },
    });
  }
}

