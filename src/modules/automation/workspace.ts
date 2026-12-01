import { splitChannelsCell } from './ingest/calendarParser';

/**
 * Which CRM workspace a content-calendar post belongs to:
 * - Instagram, TikTok, YouTube, and personal LinkedIn ("LinkedIn") belong to `lionel_eersteling`.
 * - "LinkedIn Business" (company page) and website/LP channels belong to `leaders_performance`.
 */
export type CrmWorkspace = 'leaders_performance' | 'lionel_eersteling';

const LIONEL_EERSTELING_PLATFORMS = ['INSTAGRAM', 'TIKTOK', 'YOUTUBE'];
const LP_LINKEDIN_BUSINESS_REGEX = /\b(business|company|page|leaders\s*performance|lp)\b/i;

export function workspaceForPlatform(
  platform: string | null | undefined,
  channelRaw?: string | null
): CrmWorkspace {
  const upperPlatform = String(platform || '').toUpperCase();
  const rawChannel = String(channelRaw || '').trim();

  if (LIONEL_EERSTELING_PLATFORMS.includes(upperPlatform)) {
    return 'lionel_eersteling';
  }

  if (upperPlatform === 'LINKEDIN' || upperPlatform === 'LINKEDIN_NEWSLETTER') {
    if (rawChannel && LP_LINKEDIN_BUSINESS_REGEX.test(rawChannel)) {
      return 'leaders_performance';
    }
    return 'lionel_eersteling';
  }

  if (rawChannel && /\blionel\b/i.test(rawChannel)) {
    return 'lionel_eersteling';
  }

  return 'leaders_performance';
}

/**
 * The post's brand, from the same source the calendar import stores in `workspace` (B44): the post's own
 * channel. A multi-channel row ("LinkedIn & LinkedIn Business") has one post per channel, so its row text
 * can't decide the brand; then the stored workspace, which the import set from the post's channel, is used.
 */
export function resolvePostWorkspace(post: {
  workspace?: string | null;
  platform?: string | null;
  contentItem?: { channelRaw?: string | null } | null;
  options?: any;
}): CrmWorkspace {
  const opts = typeof post.options === 'object' && post.options !== null ? post.options : {};
  const rowChannel = post.contentItem?.channelRaw || null;
  const channel =
    opts.channelToken ||
    opts.rawChannel ||
    (rowChannel && splitChannelsCell(rowChannel).length <= 1 ? rowChannel : null);

  if (channel) {
    return workspaceForPlatform(post.platform, channel);
  }

  if (post.workspace === 'lionel_eersteling' || post.workspace === 'leaders_performance') {
    return post.workspace;
  }

  return workspaceForPlatform(post.platform, rowChannel);
}
