export interface TrafficMetricRow {
  date: string;
  visitors: number;
  leads: number;
  pageviews: number;
}

export interface CampaignYieldRow {
  campaign: string;
  source: string;
  impressions: number;
  clicks: number;
  leads: number;
  convRate: string;
}

export interface GscQueryRow {
  query: string;
  impressions: number;
  clicks: number;
  ctr: string;
  position: number;
}

export interface GscTotals {
  clicks: number;
  impressions: number;
  ctr: string;
  ctrValue: number;
  position: number;
}

export interface GscKeywordsResponse {
  status?: string;
  error?: string;
  totals: GscTotals | null;
  queries: GscQueryRow[];
  range: string;
  domain: string;
  startDate: string;
  endDate: string;
  totalQueries: number;
}

export interface ClarityUxMetrics {
  activeTelemetryStreams: number | null;
  avgDwellSeconds: number | null;
  dwellTimeFormatted: string | null;
  rageClickRate: number | null;
  deadClickRate: number | null;
  ingestionLatencyMs: number;
  sessionPlaybackBaseUrl: string;
}

export interface ChannelPerformanceRow {
  id: string;
  name: string;
  connected: boolean;
  followers: number | null;
  postsInRange: number | null;
  engagementRate: number | null;
  websiteVisitors: number | null;
  leads: number | null;
  pipelineValueEur: number | null;
  pipelineValueUsd: number | null;
  trend: string | null;
  startDate: string;
  endDate: string;
  color?: string;
}

export interface OverviewMetrics {
  totalAudience: number;
  audienceGrowth: number | null;
  highIntentLeads: number;
  leadsGrowth: number | null;
  avgConversionRate: number;
  conversionGrowth: number | null;
  pipelineValueEur: number;
  pipelineValueUsd: number;
  pipelineGrowth: number | null;
  realtimeActiveVisitors: number | null;
  ingestionLatencyMs: number;
}

export interface IntegrationHealthStatus {
  id: string;
  name: string;
  status: 'HEALTHY' | 'DEGRADED' | 'DOWN';
  latencyMs: number;
  lastSync: string;
  message?: string;
}

export interface IIntegrationHealth {
  pingEndpoint(): Promise<{ status: 'HEALTHY' | 'DEGRADED' | 'DOWN'; latencyMs: number; lastSync: Date }>;
}

export interface PageScreenRow {
  pageTitle: string;
  views: number;
  activeUsers: number;
  eventCount: number;
  bounceRate: string;
}

export interface DimensionMetricRow {
  name: string;
  value: number;
}

export interface CityMetricRow {
  city: string;
  activeUsers: number;
}

export interface CountryHierarchyRow {
  country: string;
  activeUsers: number;
  cities: CityMetricRow[];
}

export interface ReportsSnapshotData {
  status?: 'healthy' | 'not_configured' | 'unavailable' | 'unsupported_domain' | 'error' | string;
  error?: string;
  domain?: string;
  summary: {
    activeUsers: number;
    newUsers: number;
    averageEngagementTimeSeconds: number;
    averageEngagementTimeFormatted: string;
    eventCount: number;
  } | null;
  topPages: PageScreenRow[];
  usersBySourceMedium: DimensionMetricRow[];
  sessionsBySourceMedium: DimensionMetricRow[];
  usersByCountry: DimensionMetricRow[];
  usersByCity: DimensionMetricRow[];
  geographicHierarchy: CountryHierarchyRow[];
  reportingPeriod: {
    startDate: string;
    endDate: string;
  };
}

export interface AiReferralRow {
  source: string;
  medium: string;
  landingPage: string;
  users: number;
  sessions: number;
  engagedSessions: number;
}

export interface AiReferralsResponse {
  status: 'healthy' | 'not_configured' | 'unsupported_domain' | 'error' | string;
  rows: AiReferralRow[];
  totals?: {
    users: number;
    sessions: number;
    engagedSessions: number;
  };
  error?: string;
  domain?: string;
  reportingPeriod?: {
    startDate: string;
    endDate: string;
  };
}

export interface IGa4Adapter {
  getRealtimeActiveUsers(domain?: string): Promise<{ activeUsers: number | null; byCountry: Record<string, number>; domain?: string; isConfigured?: boolean; status?: string; error?: string }>;
  getTotalActiveUsers(startDate: string, endDate: string, domain?: string): Promise<number | null>;
  getTrafficReport(startDate: string, endDate: string, domain?: string): Promise<TrafficMetricRow[]>;
  getCampaignYield(dateRange: string, domain?: string): Promise<CampaignYieldRow[]>;
  getReportsSnapshot(startDate?: string, endDate?: string, limit?: number, domain?: string, range?: string): Promise<ReportsSnapshotData>;
  getAiReferrals(range?: string, domain?: string, startDate?: string, endDate?: string): Promise<AiReferralsResponse>;
  getYouTubeWebsiteVisitors(range?: string): Promise<YouTubeWebsiteVisitors>;
  getLinkedInWebsiteVisitors(range?: string): Promise<LinkedInWebsiteVisitors>;
  getInstagramWebsiteVisitors(range?: string): Promise<InstagramWebsiteVisitors>;
  ping(): Promise<{ status: 'HEALTHY' | 'DEGRADED' | 'DOWN'; latencyMs: number }>;
}

export interface IGscAdapter {
  getTopSearchQueries(
    days?: number,
    limit?: number,
    domain?: string,
    startDate?: string,
    endDate?: string
  ): Promise<GscKeywordsResponse>;
  ping(): Promise<{ status: 'HEALTHY' | 'DEGRADED' | 'DOWN'; latencyMs: number }>;
}

export interface ClaritySessionRow {
  sessionId: string | null;
  playbackUrl: string | null;
  dwellSeconds: number | null;
  dwellTimeFormatted: string | null;
  rageClicks: number | null;
  rageClickRate: number | null;
  deadClicks: number | null;
  quickBack: boolean | null;
  device?: string | null;
  country?: string | null;
  city?: string | null;
  landingPage?: string;
  lead?: {
    name?: string | null;
    email?: string;
    form?: string | null;
  };
  timestamp: string;
}

export interface ClarityIngestResult {
  ingested: boolean;
  anomalyDetected: boolean;
  snapshotId?: string;
  sessionId?: string | null;
  playbackUrl?: string | null;
}

export interface ClarityNormalizedMetrics {
  websiteKey: string;
  websiteName: string;
  websiteUrl: string;
  projectId: string;
  totalSessions: number;
  distinctUsers: number | null;
  pagesPerSession: number | null;
  executiveDwellSeconds: number;
  executiveDwellFormatted: string;
  dwellBenchmarkMet: boolean;
  rageClickRatio: number;
  rageClickRatioFormatted: string;
  rageClickCount: number;
  deadClickRatio: number;
  deadClickCount: number;
  quickBackRatio: number;
  excessiveScrollRatio: number;
  averageScrollDepth: number | null;
  scriptErrorCount: number;
  popularPages: Array<{ url: string; visits: number }>;
  browsers: Array<{ name: string; sessions: number }>;
  devices: Array<{ name: string; sessions: number }>;
  operatingSystems: Array<{ name: string; sessions: number }>;
  countries: Array<{ name: string; sessions: number }>;
  cities: Array<{ name: string; sessions: number }>;
  anomalyDetected: boolean;
  anomalyMessage?: string;
  ingestionLatencyMs: number;
  cachedAt: string;
  isStale: boolean;
  isFallback?: boolean;
  status?: string;
  lastSyncAt?: string | null;
  /** Clarity's daily call limit is used up, so these numbers are the cached copy or the fallback. */
  quotaExceeded?: boolean;
  quotaStatus: {
    limitPerDay: number;
    remaining: number | null;
    status: string;
  };
}

export interface ClarityWebsiteStatus {
  websiteKey: string;
  websiteName: string;
  websiteUrl: string;
  projectId: string;
  hasToken: boolean;
  status: 'HEALTHY' | 'DEGRADED' | 'DOWN';
  latencyMs: number;
  lastSync: string | null;
  quotaStatus: string;
}

export interface IClarityAdapter {
  getUxTelemetryMetrics(websiteKey?: string): Promise<ClarityUxMetrics>;
  getLiveAnalytics(websiteKey?: string, forceRefresh?: boolean, numOfDays?: number): Promise<ClarityNormalizedMetrics>;
  getRecordings(websiteKey?: string, limit?: number): Promise<ClaritySessionRow[]>;
  getSessions(limit?: number, websiteKey?: string): Promise<ClaritySessionRow[]>;
  getWebsiteStatus(websiteKey?: string): Promise<ClarityWebsiteStatus>;
  getAllWebsitesStatus(): Promise<ClarityWebsiteStatus[]>;
  getSessionPlaybackUrl(sessionId: string, websiteKey?: string): string;
  ingestWebhookPayload(payload: any, websiteKey?: string): Promise<ClarityIngestResult>;
  ping(websiteKey?: string): Promise<{ status: 'HEALTHY' | 'DEGRADED' | 'DOWN'; latencyMs: number }>;
}

export interface ISovereignAdapter {
  getAttributedLeadsCount(startDateOrRange: string, endDate?: string, domain?: string): Promise<number>;
  getAttributedPipelineValue(startDateOrRange: string, endDate?: string, domain?: string): Promise<number>;
  getRecentFounderInbound(limit?: number, startDate?: string, endDate?: string, domain?: string): Promise<any[]>;
  getChannelAttribution(
    startDate: string,
    endDate: string,
    prevStartDate?: string | null,
    prevEndDate?: string | null,
    domain?: string
  ): Promise<
    Record<
      string,
      {
        leads: number;
        pipelineValueEur: number;
        pipelineValueUsd: number;
        prevLeads: number;
        prevPipelineValueEur: number;
        prevPipelineValueUsd: number;
      }
    >
  >;
}

export interface YouTubeVideoRow {
  videoId: string;
  title: string;
  description: string;
  thumbnail: string;
  publishedAt: string | null;
  viewCount: number;
  likeCount: number;
  commentCount: number;
  watchUrl: string;
}

export interface YouTubeVideoDetailRow {
  videoId: string;
  title: string;
  thumbnail: string;
  publishedAt: string | null;
  durationSeconds: number;
  viewCount: number;
  likeCount: number;
  commentCount: number;
  watchTimeMinutes: number | null;
  watchUrl: string;
}

export interface YouTubePlaylistRow {
  playlistId: string;
  title: string;
  thumbnail: string;
  itemCount: number;
  lastUpdated: string | null;
  viewCount: number | null;
}

export interface YouTubeWebsiteVisitors {
  range: string;
  startDate: string;
  endDate: string;
  total: number | null;
  bySite: Array<{
    domain: string;
    users: number | null;
  }>;
}

export interface YouTubeAnalyticsData {
  channelId: string;
  title: string;
  customUrl: string;
  description: string;
  thumbnail: string;
  subscriberCount: number;
  viewCount: number;
  videoCount: number;
  longVideoCount: number | null;
  shortsCount: number | null;
  engagementRate: number | null;
  engagementRateFormatted: string | null;
  recentVideos: YouTubeVideoRow[];
  websiteVisitors?: YouTubeWebsiteVisitors;
  cachedAt: string;
  isCached: boolean;
  isFallback: boolean;
  isStale?: boolean;
  error?: string;
}

export interface IYouTubeAdapter {
  getChannelAnalytics(forceRefresh?: boolean): Promise<YouTubeAnalyticsData>;
  getVideos(type?: 'videos' | 'shorts', forceRefresh?: boolean): Promise<YouTubeVideoDetailRow[]>;
  getPlaylists(forceRefresh?: boolean): Promise<YouTubePlaylistRow[]>;
  ping(): Promise<{ status: 'HEALTHY' | 'DEGRADED' | 'DOWN'; latencyMs: number }>;
}

export interface LinkedInWebsiteVisitors {
  range: string;
  startDate: string;
  endDate: string;
  total: number | null;
  bySite: Array<{
    domain: string;
    users: number | null;
  }>;
}

export interface LinkedInPostDetailRow {
  id: string;
  urn: string;
  title: string | null;
  text: string;
  publishedAt: string;
  mediaUrl: string | null;
  mediaType: string | null;
  impressions: number | null;
  clicks: number | null;
  reactions: number | null;
  comments: number | null;
  reposts: number | null;
  engagementRate: number | null;
  engagementRateFormatted: string | null;
  url: string | null;
}

export interface LinkedInAnalyticsData {
  organizationId: string | null;
  organizationUrn: string | null;
  name: string;
  vanityName: string | null;
  description: string | null;
  logoUrl: string | null;
  connected: boolean;
  followers: number | null;
  followerGrowth: number | null;
  followerGrowthFormatted: string | null;
  impressions: number | null;
  clicks: number | null;
  engagementRate: number | null;
  engagementRateFormatted: string | null;
  pageViews: number | null;
  uniquePageViews: number | null;
  postsInRange: number | null;
  recentPosts?: LinkedInPostDetailRow[];
  websiteVisitors?: LinkedInWebsiteVisitors;
  range: string;
  /** The period the page statistics cover: the range, or "last 12 months" when LinkedIn keeps less. */
  rangeLabel?: string | null;
  startDate: string;
  endDate: string;
  cachedAt: string;
  isCached: boolean;
  isFallback: boolean;
  isStale?: boolean;
  error?: string;
}

export interface ILinkedInAnalyticsAdapter {
  getCompanyAnalytics(range?: string, forceRefresh?: boolean): Promise<LinkedInAnalyticsData>;
  getPosts(forceRefresh?: boolean): Promise<LinkedInPostDetailRow[]>;
  getPersonalPosts?(forceRefresh?: boolean): Promise<LinkedInPostDetailRow[]>;
  ping(): Promise<{ status: 'HEALTHY' | 'DEGRADED' | 'DOWN'; latencyMs: number; message: string }>;
}

export interface InstagramWebsiteVisitors {
  range: string;
  startDate: string;
  endDate: string;
  total: number | null;
  bySite: Array<{
    domain: string;
    users: number | null;
  }>;
  totalVisitors?: number | null;
  leadersPerformance?: number | null;
  lionelEersteling?: number | null;
  conversions?: number;
  leads?: number;
  breakdown?: Array<{ landingPage: string; visitors: number }>;
}

export interface InstagramPostDetailRow {
  id: string;
  caption: string | null;
  mediaType: string;
  mediaUrl: string | null;
  thumbnailUrl: string | null;
  permalink: string | null;
  publishedAt: string | null;
  likes: number | null;
  comments: number | null;
  reach: number | null;
  impressions: number | null;
  saved: number | null;
  shares: number | null;
  engagementRate: number | null;
  engagementRateFormatted: string | null;
}

export interface InstagramAnalyticsData {
  accountId: string;
  username: string;
  name: string | null;
  profilePictureUrl: string | null;
  biography: string | null;
  connected: boolean;
  followers: number | null;
  followerGrowth: number | null;
  followerGrowthFormatted: string | null;
  reach: number | null;
  reachDays?: number | null;
  reachLabel?: string | null;
  impressions: number | null;
  impressionsLabel?: string | null;
  profileViews: number | null;
  profileViewsLabel?: string | null;
  engagementRate: number | null;
  engagementRateFormatted: string | null;
  postsCount: number | null;
  postsInRange: number | null;
  recentPosts?: InstagramPostDetailRow[];
  websiteVisitors?: InstagramWebsiteVisitors;
  range: string;
  startDate: string;
  endDate: string;
  cachedAt: string;
  isCached: boolean;
  isFallback: boolean;
  isStale?: boolean;
  error?: string;
}

export interface IInstagramAnalyticsAdapter {
  getAccountAnalytics(range?: string, forceRefresh?: boolean): Promise<InstagramAnalyticsData>;
  getPosts(forceRefresh?: boolean): Promise<InstagramPostDetailRow[]>;
  ping(): Promise<{ status: 'HEALTHY' | 'DEGRADED' | 'DOWN'; latencyMs: number; message: string }>;
}


