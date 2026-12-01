import { SocialPost } from '@prisma/client';
import { prisma } from '../../../utils/prisma';
import { LinkedInAdapter } from '../../social/adapters/linkedin.adapter';
import { TikTokAdapter, isTikTokPublishingEnabled } from '../../social/adapters/tiktok.adapter';
import { generateAuthoritativeSignature } from '../../../utils/approvalSignature';
import { isLinkedInPublishingEnabled } from '../../social/config/linkedin.config';
import { inboxService } from '../../automation/notifications/inbox.service';
import { crmHealthService } from '../../automation/monitoring/crmHealth.service';
import { isContentMediaUrl } from '../../../services/supabaseStorageService';

export const contentPrisma = prisma;

export interface CreatePostDto {
  workspace?: string;
  title: string;
  hook?: string;
  body?: string;
  platform?: string;
  scheduledFor?: string;
  mediaUrl?: string;
  mediaType?: string;
  tags?: string[];
  author?: string;
  requireApproval?: boolean;
}

export interface PostFilterDto {
  workspace?: string | string[];
  platform?: string;
  status?: string;
  search?: string;
  page?: number;
  limit?: number;
}

/**
 * After these a post has left Content Studio and is never edited, resubmitted or sent again. SIMULATED: TikTok test
 * mode (`TIKTOK_LIVE_POST` off), nothing was sent. SENT_TO_INBOX: a TikTok draft upload, finished in the TikTok app.
 */
const SENT_STATUSES = ['PUBLISHED', 'SIMULATED', 'SENT_TO_INBOX'];

/** Publishing older than this never finished (the process died or hung): the scheduler releases the lock. */
export const STALE_PUBLISHING_LOCK_MS = 15 * 60 * 1000;

function createHttpError(message: string, statusCode: number, code?: string): Error & { statusCode: number; code?: string } {
  const err = new Error(message) as Error & { statusCode: number; code?: string };
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

/** A conditional update matched no row (Prisma P2025): the post changed meanwhile, e.g. it is being published. */
function changedMeanwhile(err: any): never {
  if (err?.code === 'P2025') {
    throw createHttpError('The post changed meanwhile. Reload it and try again.', 409);
  }
  throw err;
}

/**
 * Whether Content Studio may post to `platform` right now: that platform's own env switch is on and the CRM's global
 * dry run (`dryRunGlobal`) is off. When the flags can't be read it throws a 503 PUBLISHING_STATE_UNKNOWN instead of
 * answering "off", so a slow read can't make the scheduler expire due posts or tag an approval as given while off.
 */
export async function isPublishingLive(platform?: string | null): Promise<boolean> {
  const p = (platform || '').toUpperCase();
  const switchOn =
    p === 'LINKEDIN' ? isLinkedInPublishingEnabled() : p === 'TIKTOK' ? isTikTokPublishingEnabled() : false;
  if (!switchOn) return false;
  let flags;
  try {
    flags = await crmHealthService.getPublishingFlagsStrict();
  } catch {
    throw createHttpError('Could not read the publishing settings. Please try again.', 503, 'PUBLISHING_STATE_UNKNOWN');
  }
  return !flags.dryRunGlobal;
}

/** Approved while publishing to its platform was off (a test-era approval): it is never published without a new one. */
export function approvedWhilePublishingOff(post: Pick<SocialPost, 'metadata'>): boolean {
  const meta =
    post.metadata && typeof post.metadata === 'object' && !Array.isArray(post.metadata)
      ? (post.metadata as Record<string, any>)
      : {};
  return Boolean(meta.approvedWhilePublishingDisabled);
}

/**
 * The server reads an image or video at publish time and sends it to the platform, so only Content Studio's own
 * uploads are accepted; a link card is only passed on, so it just has to be an http(s) link.
 */
function assertSafeMediaUrl(mediaUrl: string | null | undefined, mediaType: string): void {
  if (!mediaUrl || !mediaUrl.trim()) return;
  if (mediaType === 'image' || mediaType === 'video') {
    if (!isContentMediaUrl(mediaUrl)) {
      throw createHttpError(
        'Images and videos must be uploaded through Content Studio; other media links are not accepted.',
        400
      );
    }
    return;
  }
  let protocol = '';
  try {
    protocol = new URL(mediaUrl.trim()).protocol;
  } catch {
    // not a URL
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw createHttpError('A link must be a full web address starting with https://.', 400);
  }
}

export class ContentService {
  private linkedin = new LinkedInAdapter();
  private tiktok = new TikTokAdapter();

  /**
   * Lists posts matching multi-platform filtering criteria directly from the database (no seed or memory fallback).
   */
  public async listPosts(filter: PostFilterDto) {
    const where: any = {};
    if (filter.workspace) {
      if (Array.isArray(filter.workspace)) {
        where.workspace = { in: filter.workspace };
      } else {
        where.workspace = filter.workspace;
      }
    }
    if (filter.platform && filter.platform !== 'ALL') {
      where.platform = filter.platform.toUpperCase();
    }
    if (filter.status && filter.status !== 'ALL') {
      where.status = filter.status.toUpperCase();
    }
    if (filter.search && filter.search.trim()) {
      const q = filter.search.trim();
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { hook: { contains: q, mode: 'insensitive' } },
        { body: { contains: q, mode: 'insensitive' } },
      ];
    }

    const page = Math.max(1, filter.page || 1);
    const limit = Math.min(1000, Math.max(1, filter.limit || 50));
    const skip = (page - 1) * limit;

    // countsWhere preserves workspace, platform and search filters, but computes counts across all statuses
    const countsWhere: any = {};
    if (where.workspace) countsWhere.workspace = where.workspace;
    if (where.platform) countsWhere.platform = where.platform;
    if (where.OR) countsWhere.OR = where.OR;

    const [
      total,
      posts,
      totalAllStatuses,
      draftCount,
      pendingCount,
      approvedCount,
      scheduledCount,
      publishedCount,
      rejectedCount,
      failedCount,
      publishingCount,
      simulatedCount,
      sentToInboxCount,
    ] = await Promise.all([
      contentPrisma.socialPost.count({ where }),
      contentPrisma.socialPost.findMany({
        where,
        orderBy: [{ scheduledFor: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      contentPrisma.socialPost.count({ where: countsWhere }),
      contentPrisma.socialPost.count({ where: { ...countsWhere, status: 'DRAFT' } }),
      contentPrisma.socialPost.count({ where: { ...countsWhere, status: 'PENDING_REVIEW' } }),
      contentPrisma.socialPost.count({ where: { ...countsWhere, status: 'APPROVED' } }),
      contentPrisma.socialPost.count({ where: { ...countsWhere, status: 'SCHEDULED' } }),
      contentPrisma.socialPost.count({ where: { ...countsWhere, status: 'PUBLISHED' } }),
      contentPrisma.socialPost.count({ where: { ...countsWhere, status: 'REJECTED' } }),
      contentPrisma.socialPost.count({ where: { ...countsWhere, status: 'FAILED' } }),
      contentPrisma.socialPost.count({ where: { ...countsWhere, status: 'PUBLISHING' } }),
      contentPrisma.socialPost.count({ where: { ...countsWhere, status: 'SIMULATED' } }),
      contentPrisma.socialPost.count({ where: { ...countsWhere, status: 'SENT_TO_INBOX' } }),
    ]);

    const counts = {
      all: totalAllStatuses,
      total: totalAllStatuses,
      draft: draftCount,
      drafts: draftCount + rejectedCount,
      pendingReview: pendingCount,
      review: pendingCount,
      approved: approvedCount,
      scheduled: scheduledCount,
      published: publishedCount,
      rejected: rejectedCount,
      failed: failedCount,
      publishing: publishingCount,
      simulated: simulatedCount,
      sentToInbox: sentToInboxCount,
      attention: failedCount + publishingCount,
      byStatus: {
        DRAFT: draftCount,
        PENDING_REVIEW: pendingCount,
        APPROVED: approvedCount,
        SCHEDULED: scheduledCount,
        PUBLISHING: publishingCount,
        PUBLISHED: publishedCount,
        SIMULATED: simulatedCount,
        SENT_TO_INBOX: sentToInboxCount,
        REJECTED: rejectedCount,
        FAILED: failedCount,
      },
    };

    return {
      posts,
      total,
      counts,
      statusCounts: counts,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Retrieves single post details from the database.
   */
  public async getPostById(id: string): Promise<SocialPost> {
    const post = await contentPrisma.socialPost.findUnique({ where: { id } });
    if (!post) {
      throw createHttpError(`Social post not found with ID: ${id}`, 404);
    }
    return post;
  }

  /**
   * Resolves and validates mediaType according to CRM requirements:
   * Accepts "image" | "video" | "article".
   * Defaults to "article" when only a link is given or when omitted.
   */
  public resolveMediaType(mediaType?: string, mediaUrl?: string): 'image' | 'video' | 'article' {
    if (mediaType && mediaType.trim()) {
      const normalized = mediaType.toLowerCase().trim();
      if (['image', 'video', 'article'].includes(normalized)) {
        return normalized as 'image' | 'video' | 'article';
      }
      throw createHttpError(
        `Invalid mediaType: "${mediaType}". Allowed values are "image", "video", or "article".`,
        400
      );
    }

    if (!mediaUrl || !mediaUrl.trim()) {
      return 'article';
    }

    const clean = mediaUrl.trim().toLowerCase().split('?')[0];
    if (clean.endsWith('.mp4')) {
      return 'video';
    }
    if (clean.endsWith('.jpg') || clean.endsWith('.jpeg') || clean.endsWith('.png') || clean.endsWith('.gif')) {
      return 'image';
    }

    // Default to "article" when only a link is given
    return 'article';
  }

  /**
   * Creates a new post in DRAFT or PENDING_REVIEW
   */
  public async createPost(dto: CreatePostDto, ipAddress?: string, actor?: string): Promise<SocialPost> {
    const status = dto.requireApproval ? 'PENDING_REVIEW' : 'DRAFT';
    const scheduledFor = dto.scheduledFor ? new Date(dto.scheduledFor) : null;
    const resolvedMediaType = this.resolveMediaType(dto.mediaType, dto.mediaUrl);
    assertSafeMediaUrl(dto.mediaUrl, resolvedMediaType);

    const post = await contentPrisma.socialPost.create({
      data: {
        workspace: dto.workspace || 'leaders_performance',
        title: dto.title,
        hook: dto.hook || null,
        body: dto.body || null,
        platform: (dto.platform || 'LINKEDIN').toUpperCase(),
        status,
        author: dto.author || actor || 'Unknown author',
        scheduledFor,
        mediaUrl: dto.mediaUrl || null,
        mediaType: resolvedMediaType,
        tags: dto.tags || [],
      },
    });

    await this.logAudit({
      actor: actor || dto.author || 'Unknown user',
      action: dto.requireApproval ? 'PENDING_REVIEW_REQUESTED' : 'DRAFT_CREATED',
      entity: `ContentPost #${post.id}`,
      details: `Created ${post.platform} post "${post.title}" with status ${status}.`,
      ipAddress,
      workspace: post.workspace,
    });

    return post;
  }

  /**
   * Updates an existing post.
   * Workflow rule (6c): Editing an APPROVED or SCHEDULED post (or any post with an approvalSignature)
   * clears its approval signature and sends it back to PENDING_REVIEW.
   * Published posts cannot be edited.
   */
  public async updatePost(
    id: string,
    updates: Partial<CreatePostDto>,
    ipAddress?: string,
    actor?: string
  ): Promise<SocialPost> {
    const existing = await this.getPostById(id);

    if (existing.status === 'PUBLISHED') {
      throw createHttpError('Cannot edit a post that has already been published.', 400);
    }
    if (existing.status === 'PUBLISHING') {
      throw createHttpError('Post is being published right now and cannot be edited.', 409);
    }
    if (SENT_STATUSES.includes(existing.status)) {
      throw createHttpError(`Cannot edit a post in "${existing.status}" status.`, 400);
    }

    let resolvedMediaType: string | undefined = undefined;
    if (updates.mediaType !== undefined) {
      resolvedMediaType = this.resolveMediaType(updates.mediaType, updates.mediaUrl ?? existing.mediaUrl ?? undefined);
    } else if (updates.mediaUrl !== undefined) {
      resolvedMediaType = this.resolveMediaType(undefined, updates.mediaUrl);
    }
    // Only a changed media link or type is checked, so posts saved before the check can still be edited.
    const nextMediaUrl = updates.mediaUrl !== undefined ? updates.mediaUrl : existing.mediaUrl;
    const nextMediaType = resolvedMediaType ?? existing.mediaType;
    if (nextMediaUrl !== existing.mediaUrl || nextMediaType !== existing.mediaType) {
      assertSafeMediaUrl(nextMediaUrl, nextMediaType || 'article');
    }

    const wasApprovedOrScheduled =
      existing.status === 'SCHEDULED' ||
      existing.status === 'APPROVED' ||
      Boolean(existing.approvalSignature);

    const post = await contentPrisma.socialPost.update({
      where: { id, status: existing.status },
      data: {
        ...(updates.title !== undefined ? { title: updates.title } : {}),
        ...(updates.hook !== undefined ? { hook: updates.hook } : {}),
        ...(updates.body !== undefined ? { body: updates.body } : {}),
        ...(updates.platform !== undefined ? { platform: updates.platform.toUpperCase() } : {}),
        ...(updates.scheduledFor !== undefined
          ? { scheduledFor: updates.scheduledFor ? new Date(updates.scheduledFor) : null }
          : {}),
        ...(updates.mediaUrl !== undefined ? { mediaUrl: updates.mediaUrl } : {}),
        ...(resolvedMediaType !== undefined ? { mediaType: resolvedMediaType } : {}),
        ...(updates.tags !== undefined ? { tags: updates.tags } : {}),
        ...(wasApprovedOrScheduled
          ? {
            status: 'PENDING_REVIEW',
            approvalSignature: null,
            approvedBy: null,
            approvedAt: null,
          }
          : {}),
      },
    }).catch(changedMeanwhile);

    await this.logAudit({
      actor: actor || 'Unknown user',
      action: wasApprovedOrScheduled ? 'POST_UPDATED_SENT_TO_REVIEW' : 'POST_UPDATED',
      entity: `ContentPost #${post.id}`,
      details: wasApprovedOrScheduled
        ? `Updated approved/scheduled post "${post.title}". Approval cleared and status reset to PENDING_REVIEW.`
        : `Updated fields on post "${post.title}".`,
      ipAddress,
      workspace: post.workspace,
    });

    return post;
  }

  /**
   * Deletes a post from CRM
   */
  public async deletePost(
    id: string,
    ipAddress?: string,
    actor?: string,
    userRole?: string,
    user?: any
  ): Promise<{ success: boolean }> {
    const post = await this.getPostById(id);

    if (post.status === 'PUBLISHING') {
      throw createHttpError('Post is being published right now and cannot be deleted.', 409);
    }

    // 1. Role is mandatory; deny when role is missing or invalid
    if (!userRole) {
      throw createHttpError('Forbidden: User role is required to delete posts.', 403);
    }

    // 2. User role: may only delete their own drafts
    if (userRole === 'user') {
      if (post.status !== 'DRAFT') {
        throw createHttpError('Forbidden: Users may only delete draft posts.', 403);
      }

      const postAuthor = (post.author || '').trim().toLowerCase();
      const userEmail = (user?.email || '').trim().toLowerCase();
      const userName = (user?.name || '').trim().toLowerCase();
      const userId = (user?.id || '').trim().toLowerCase();
      const actorName = (actor || '').trim().toLowerCase();

      const isAuthor = Boolean(
        postAuthor &&
          ((userEmail && postAuthor === userEmail) ||
            (userName && postAuthor === userName) ||
            (userId && postAuthor === userId) ||
            (actorName && postAuthor === actorName && actorName !== 'unknown user' && actorName !== 'api key'))
      );

      if (!isAuthor) {
        throw createHttpError('Forbidden: Users may only delete their own drafts.', 403);
      }
    } else if (['super_admin', 'admin', 'manager'].includes(userRole)) {
      // 3. Managers and above may delete any post, except posts already on the platform (published, or sent to the
      // TikTok inbox)
      if (post.status === 'PUBLISHED') {
        throw createHttpError('Cannot delete an already published post.', 400);
      }
      if (post.status === 'SENT_TO_INBOX') {
        throw createHttpError('Cannot delete a post already sent to the TikTok inbox.', 400);
      }
    } else {
      throw createHttpError('Forbidden: Insufficient permissions to delete posts.', 403);
    }

    await contentPrisma.socialPost.delete({ where: { id, status: post.status } }).catch(changedMeanwhile);

    await this.logAudit({
      actor: actor || 'Unknown user',
      action: 'POST_DELETED',
      entity: `ContentPost #${id}`,
      details: `Deleted post "${post.title}".`,
      ipAddress,
      workspace: post.workspace,
    });

    return { success: true };
  }

  /**
   * Requests executive approval, moving post to PENDING_REVIEW
   */
  public async requestApproval(id: string, ipAddress?: string, actor?: string): Promise<SocialPost> {
    const post = await this.getPostById(id);

    if (post.status === 'PUBLISHED') {
      throw createHttpError('Post is already published.', 400);
    }
    if (post.status === 'PUBLISHING') {
      throw createHttpError('Post is being published right now.', 409);
    }
    if (SENT_STATUSES.includes(post.status)) {
      throw createHttpError(`Cannot resubmit a post in "${post.status}" status.`, 400);
    }

    // A resubmitted post loses its old approval: it is approved again from review.
    const updated = await contentPrisma.socialPost.update({
      where: { id, status: post.status },
      data: {
        status: 'PENDING_REVIEW',
        rejectionReason: null,
        rejectedAt: null,
        approvalSignature: null,
        approvedBy: null,
        approvedAt: null,
      },
    }).catch(changedMeanwhile);

    await this.logAudit({
      actor: actor || post.author || 'Unknown user',
      action: 'DRAFT_SUBMITTED_FOR_REVIEW',
      entity: `ContentPost #${post.id}`,
      details: `Submitted post "${post.title}" for Mr. Lionel's executive sign-off.`,
      ipAddress,
      workspace: post.workspace,
    });

    // CRM in-app notification feed
    inboxService.notify({
      category: 'APPROVAL',
      type: 'REVIEW_REQUEST',
      title: 'Post Waiting for Review',
      message: `${post.platform} · "${post.title}" submitted for review by ${post.author || 'Editor'}`,
      link: '/approvals',
      workspace: post.workspace,
      entityId: post.id,
      // One per review round: a SocialPost has no revision, so the version (updatedAt) this submit wrote stands in
      dedupeKey: `REVIEW_REQUEST:${post.id}:${updated.status}:v${updated.updatedAt.getTime()}`,
      roles: ['Approver'],
    }).catch((err) => console.warn('[ContentService] Inbox notify warning:', err?.message));

    return updated;
  }

  /**
   * Mr. Lionel Executive Approval Gate
   * Workflow rules:
   * - Must be in PENDING_REVIEW status (Item 6a), and still the version the approver saw (`expectedUpdatedAt`).
   * - While publishing to the post's platform is off (its switch, or the global dry run), approve NEVER publishes
   *   (Item 1); it only marks the post SCHEDULED and tags metadata.approvedWhilePublishingDisabled = true (Item 4).
   */
  public async approvePost(
    id: string,
    approvalData: { signature?: string; approvedBy?: string; expectedUpdatedAt?: string },
    ipAddress?: string,
    actorName?: string
  ): Promise<SocialPost> {
    const post = await this.getPostById(id);

    if (post.status !== 'PENDING_REVIEW') {
      throw createHttpError(
        `Cannot approve post in "${post.status}" status. Only posts in "PENDING_REVIEW" status can be approved.`,
        400
      );
    }

    // The approver approves the version they saw: the CRM sends the post's `updatedAt` as it showed it.
    if (approvalData.expectedUpdatedAt !== undefined && approvalData.expectedUpdatedAt !== null) {
      const seen = new Date(approvalData.expectedUpdatedAt).getTime();
      if (Number.isNaN(seen)) {
        throw createHttpError('expectedUpdatedAt must be the post\'s updatedAt timestamp.', 400);
      }
      if (seen !== post.updatedAt.getTime()) {
        throw createHttpError('The post was changed after you opened it. Reload it and review the new version.', 409);
      }
    }

    // Item 4e: Authoritative digital signature is always generated on the server; client-supplied signatures are ignored
    const signature = generateAuthoritativeSignature({
      id: post.id,
      title: post.title,
      hook: post.hook,
      body: post.body,
      platform: post.platform,
      mediaUrl: post.mediaUrl,
    });
    const approvedBy = approvalData.approvedBy || 'Approver';
    const approvedAt = new Date();
    const publishingEnabled = await isPublishingLive(post.platform);

    const isImmediate = !post.scheduledFor || new Date(post.scheduledFor).getTime() <= Date.now();
    // Only a due LinkedIn post goes out on approval, and only while LinkedIn publishing is live
    const publishOnApproval = publishingEnabled && post.platform === 'LINKEDIN' && isImmediate;

    const existingMetadata =
      post.metadata && typeof post.metadata === 'object' && !Array.isArray(post.metadata)
        ? (post.metadata as Record<string, any>)
        : {};

    const updatedMetadata: Record<string, any> = {
      ...existingMetadata,
      approvedWhilePublishingDisabled: !publishingEnabled,
      approvedAtIso: approvedAt.toISOString(),
    };

    // Approve atomically, and only the version read above. A post that goes out now is locked as PUBLISHING first,
    // like Publish now, so a second click finds it taken and nothing is posted twice.
    const claimed = await contentPrisma.socialPost.updateMany({
      where: { id, status: 'PENDING_REVIEW', updatedAt: post.updatedAt },
      data: {
        status: publishOnApproval ? 'PUBLISHING' : 'SCHEDULED',
        updatedAt: approvedAt, // a PUBLISHING lock's age counts from here
        approvalSignature: signature,
        approvedBy,
        approvedAt,
        // A post approved without a time gets one, so the scheduler picks it up
        scheduledFor: publishOnApproval ? post.scheduledFor : post.scheduledFor ?? approvedAt,
        rejectionReason: null,
        rejectedAt: null,
        metadata: updatedMetadata,
      },
    });
    if (claimed.count === 0) {
      throw createHttpError('The post was changed, approved or rejected meanwhile. Reload it and try again.', 409);
    }

    let updated: SocialPost;
    if (publishOnApproval) {
      try {
        updated = await this.sendLockedPost(
          { ...post, approvalSignature: signature, approvedBy, approvedAt },
          ipAddress,
          actorName || approvedBy
        );
      } catch (err: any) {
        // Item 4h: the post is FAILED now (sendLockedPost recorded why); the approval itself stands
        console.warn(`[ContentService] Immediate LinkedIn dispatch failed: ${err?.message}`);
        updated = await this.getPostById(id);
      }
    } else {
      updated = await this.getPostById(id);
    }

    await this.logAudit({
      actor: actorName || approvedBy,
      action: 'CRYPTOGRAPHIC_APPROVAL_GRANTED',
      entity: `ContentPost #${post.id}`,
      details: `Generated digital token ${signature}. Status transitioned to ${updated.status} (publishingEnabled=${publishingEnabled}).`,
      ipAddress,
      workspace: post.workspace,
    });

    // CRM in-app notification feed
    inboxService.notify({
      category: 'APPROVAL',
      type: 'POST_APPROVED',
      title: 'Post Approved',
      message: `${post.platform} · "${post.title}" was approved by ${actorName || approvedBy}`,
      link: '/content',
      workspace: post.workspace,
      entityId: post.id,
      dedupeKey: `POST_APPROVED:${post.id}:APPROVED:v${approvedAt.getTime()}`,
      roles: ['Marketing'],
      recipients: post.author ? [post.author] : undefined,
    }).catch((err) => console.warn('[ContentService] Inbox notify warning:', err?.message));

    return updated;
  }

  /**
   * Rejects a post draft with feedback reason
   */
  public async rejectPost(id: string, reason: string, ipAddress?: string, actor?: string): Promise<SocialPost> {
    const post = await this.getPostById(id);

    if (post.status !== 'PENDING_REVIEW') {
      throw createHttpError(
        `Cannot reject post in "${post.status}" status. Only posts in "PENDING_REVIEW" status can be rejected.`,
        400
      );
    }

    // Only while still in review: an approve in the meantime wins
    const claimed = await contentPrisma.socialPost.updateMany({
      where: { id, status: 'PENDING_REVIEW' },
      data: {
        status: 'REJECTED',
        rejectionReason: reason,
        rejectedAt: new Date(),
        approvalSignature: null,
        approvedBy: null,
        approvedAt: null,
      },
    });
    if (claimed.count === 0) {
      throw createHttpError('The post was approved or changed meanwhile. Reload it and try again.', 409);
    }
    const updated = await this.getPostById(id);

    await this.logAudit({
      actor: actor || 'Approver',
      action: 'POST_REJECTED',
      entity: `ContentPost #${post.id}`,
      details: `Revisions requested: "${reason}".`,
      ipAddress,
      workspace: post.workspace,
    });

    // CRM in-app notification feed
    inboxService.notify({
      category: 'APPROVAL',
      type: 'CHANGES_REQUESTED',
      title: 'Changes Requested on Post',
      message: `${post.platform} · "${post.title}": ${reason}`,
      link: '/content',
      workspace: post.workspace,
      entityId: post.id,
      dedupeKey: `CHANGES_REQUESTED:${post.id}:${updated.status}:v${updated.updatedAt.getTime()}`,
      roles: ['Marketing'],
      recipients: post.author ? [post.author] : undefined,
    }).catch((err) => console.warn('[ContentService] Inbox notify warning:', err?.message));

    return updated;
  }

  /**
   * Forces immediate live broadcast to LinkedIn
   * Workflow rules:
   * - Returns 403 while publishing to the post's platform is off (its switch, or the global dry run) (Item 1).
   * - Never signs off by itself when a post has no approval (Item 6b), nor uses an approval given while publishing
   *   was off, nor one whose content changed since.
   * - Never marks YouTube/TikTok/unimplemented platforms as PUBLISHED without posting them (Item 6d).
   */
  public async publishPostNow(id: string, ipAddress?: string, actor?: string): Promise<SocialPost> {
    const post = await this.getPostById(id);

    if (post.status === 'PUBLISHED') {
      throw createHttpError('Post has already been published.', 400);
    }

    if (post.status === 'PUBLISHING') {
      throw createHttpError('Post is currently being published by another process. Please wait.', 409);
    }

    // Item 6b: Never self-sign when a post has no approval
    if (
      !post.approvalSignature ||
      !post.approvedBy ||
      (post.status !== 'SCHEDULED' && post.status !== 'APPROVED')
    ) {
      throw createHttpError(
        'Post cannot be published without executive approval. Please submit for review and approve first.',
        400
      );
    }

    if (approvedWhilePublishingOff(post)) {
      throw createHttpError(
        'This post was approved while publishing was off. Submit it for review and approve it again before publishing.',
        400
      );
    }

    const expectedSignature = generateAuthoritativeSignature({
      id: post.id,
      title: post.title,
      hook: post.hook,
      body: post.body,
      platform: post.platform,
      mediaUrl: post.mediaUrl,
    });
    if (post.approvalSignature !== expectedSignature) {
      throw createHttpError(
        'The post changed after it was approved. Submit it for review and approve it again.',
        409
      );
    }

    if (post.platform !== 'LINKEDIN' && post.platform !== 'TIKTOK') {
      throw createHttpError(
        `Live publishing is not supported for platform "${post.platform}". Only approved LINKEDIN and TIKTOK posts can be published via this endpoint.`,
        400
      );
    }

    if (!(await isPublishingLive(post.platform))) {
      throw createHttpError(
        `${post.platform} publishing is currently off (its publishing switch, or the CRM's global dry run). Nothing was sent.`,
        403,
        'PUBLISHING_OFF'
      );
    }

    // Issue 8 fix: Atomic lock to prevent race condition / double posting (and only on the version checked above)
    const lockResult = await contentPrisma.socialPost.updateMany({
      where: {
        id,
        status: { in: ['SCHEDULED', 'APPROVED'] },
        updatedAt: post.updatedAt,
      },
      data: {
        status: 'PUBLISHING',
        updatedAt: new Date(), // the lock's age counts from here (stale locks are released after a while)
      },
    });

    if (lockResult.count === 0) {
      throw createHttpError(
        'Concurrent publishing detected. Post is already being published or status was updated.',
        409
      );
    }

    return this.sendLockedPost(post, ipAddress, actor);
  }

  /**
   * Sends a post this process has locked as PUBLISHING and records the outcome. A failed post never goes back in the
   * queue: the platform may have received it anyway (a timeout), so it becomes FAILED and goes back through review.
   */
  private async sendLockedPost(post: SocialPost, ipAddress?: string, actor?: string): Promise<SocialPost> {
    let dispatch: { postUrn?: string | null; postUrl?: string | null; status?: string } | null = null;
    let sent: Record<string, any> = {};
    try {
      dispatch = post.platform === 'TIKTOK' ? await this.dispatchToTikTok(post) : await this.dispatchToLinkedIn(post);
      const status = dispatch.status || 'PUBLISHED';
      sent = {
        status,
        ...(status === 'PUBLISHED' ? { publishedAt: new Date() } : {}),
        platformPostId: dispatch.postUrn ?? null,
        platformPostUrl: dispatch.postUrl ?? null,
        rejectionReason: null,
      };

      const updated = await contentPrisma.socialPost.update({ where: { id: post.id }, data: sent });

      const outcome =
        status === 'SIMULATED'
          ? {
              action: `${post.platform}_PUBLISH_SIMULATED`,
              details: `Test mode (TIKTOK_LIVE_POST is off): nothing was sent to ${post.platform}.`,
            }
          : status === 'SENT_TO_INBOX'
            ? {
                action: `${post.platform}_SENT_TO_INBOX`,
                details: `Sent to the ${post.platform} inbox as a draft (publish id ${dispatch.postUrn || 'none'}); finish posting it in the app.`,
              }
            : {
                action: `${post.platform}_BROADCAST_DISPATCHED`,
                details: `Live post broadcast to ${post.platform} feed. URN: ${dispatch.postUrn || 'none'}`,
              };
      await this.logAudit({
        actor: actor || 'System Publisher',
        action: outcome.action,
        entity: `ContentPost #${post.id}`,
        details: outcome.details,
        ipAddress,
        metadata: { postUrl: dispatch.postUrl },
        workspace: post.workspace,
      });

      return updated;
    } catch (dispatchErr: any) {
      if (dispatch) {
        // The platform has the post and only saving that failed: try once more, never FAILED (a second post)
        await contentPrisma.socialPost.update({ where: { id: post.id }, data: sent }).catch(() => {});
      } else {
        await contentPrisma.socialPost
          .update({
            where: { id: post.id },
            data: {
              status: 'FAILED',
              rejectionReason: `Publishing failed: ${dispatchErr?.message || 'Upstream error'}. It may still have reached ${post.platform}: check there before resubmitting.`,
            },
          })
          .catch(() => {});
      }
      throw dispatchErr;
    }
  }

  /**
   * Internal helper to dispatch content to TikTok Content Posting API.
   * SAFETY GUARD: Simulates the publish flow unless TIKTOK_LIVE_POST=true is explicitly set,
   * guaranteeing no real video is ever posted to TikTok while testing or demo recording.
   * The result's `status` is what the post becomes: SIMULATED (test mode), SENT_TO_INBOX (a draft) or PUBLISHED.
   */
  private async dispatchToTikTok(post: SocialPost): Promise<{ postUrn: string | null; postUrl: string | null; status: string }> {
    const isLivePost = process.env.TIKTOK_LIVE_POST === 'true';

    if (!isLivePost) {
      console.log(`[ContentService] Safety Guard active: Simulating TikTok publish for post ${post.id}. No live post will be made.`);
      return { postUrn: null, postUrl: null, status: 'SIMULATED' };
    }

    const conn = await this.tiktok.getActiveConnection();
    if (!conn || !conn.accessToken) {
      throw createHttpError(
        'TikTok publishing account is not connected. Please connect TikTok in Integrations first.',
        400
      );
    }

    // Issue 7 fix: Do NOT substitute Google's sample video; require valid video mediaUrl
    if (!post.mediaUrl || !post.mediaUrl.trim()) {
      throw createHttpError(
        'TikTok publishing requires a valid video mediaUrl. Sample video fallback is forbidden.',
        400
      );
    }

    const videoUrl = post.mediaUrl.trim();
    const isDirect = (post.metadata as any)?.mode === 'DIRECT';
    
    // Issue 7 fix: Use complete text (body/title) as caption instead of only title
    const caption = (post.body ? `${post.title ? post.title + '\n\n' : ''}${post.body}` : post.title || 'New Video').trim();

    const result = await this.tiktok.publishVideo(conn.accessToken, {
      title: caption,
      videoUrl,
      mode: isDirect ? 'DIRECT' : 'DRAFT',
    });

    // publish_id names the upload, not a video, so it is no video link; a draft waits in the TikTok app's inbox
    if (result.mode === 'DRAFT') {
      return { postUrn: result.publishId, postUrl: null, status: 'SENT_TO_INBOX' };
    }
    const username = conn.accountName?.replace(/^@/, '') || process.env.TIKTOK_USERNAME || 'user';
    return { postUrn: result.publishId, postUrl: `https://www.tiktok.com/@${username}`, status: 'PUBLISHED' };
  }

  /**
   * Internal helper to dispatch content to LinkedIn API using the personal profile connection ('LINKEDIN').
   */
  private async dispatchToLinkedIn(post: SocialPost) {
    const conn =
      (await this.linkedin.ensureValidConnection('member').catch(() => null)) ||
      (await this.linkedin.getActiveConnection());
    if (!conn || !conn.accessToken || !conn.accountUrn) {
      throw createHttpError(
        'LinkedIn personal publishing account is not connected. Please connect LinkedIn first.',
        400
      );
    }

    return this.linkedin.publishPost(conn.accessToken, conn.accountUrn, {
      title: post.title,
      text: post.hook ? `${post.hook}\n\n${post.body || ''}` : post.body || post.title,
      mediaUrl: post.mediaUrl || undefined,
      mediaType: (post.mediaType || 'article').toLowerCase(),
    });
  }

  /**
   * Retrieves pending posts for the Approval Desk
   */
  public async getApprovalDeskPosts(workspace?: string | string[]) {
    const where: any = { status: 'PENDING_REVIEW' };
    if (Array.isArray(workspace)) {
      where.workspace = { in: workspace };
    } else if (workspace) {
      where.workspace = workspace;
    }
    return contentPrisma.socialPost.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Returns approval queue analytics
   */
  public async getApprovalStats(workspace?: string | string[]) {
    const baseWhere: any = {};
    if (Array.isArray(workspace)) {
      baseWhere.workspace = { in: workspace };
    } else if (workspace) {
      baseWhere.workspace = workspace;
    }
    const [pending, scheduled, approved, published, rejected, draft, failed, total, publishing, simulated, sentToInbox] = await Promise.all([
      contentPrisma.socialPost.count({ where: { ...baseWhere, status: 'PENDING_REVIEW' } }),
      contentPrisma.socialPost.count({ where: { ...baseWhere, status: 'SCHEDULED' } }),
      contentPrisma.socialPost.count({ where: { ...baseWhere, status: 'APPROVED' } }),
      contentPrisma.socialPost.count({ where: { ...baseWhere, status: 'PUBLISHED' } }),
      contentPrisma.socialPost.count({ where: { ...baseWhere, status: 'REJECTED' } }),
      contentPrisma.socialPost.count({ where: { ...baseWhere, status: 'DRAFT' } }),
      contentPrisma.socialPost.count({ where: { ...baseWhere, status: 'FAILED' } }),
      contentPrisma.socialPost.count({ where: baseWhere }),
      contentPrisma.socialPost.count({ where: { ...baseWhere, status: 'PUBLISHING' } }),
      contentPrisma.socialPost.count({ where: { ...baseWhere, status: 'SIMULATED' } }),
      contentPrisma.socialPost.count({ where: { ...baseWhere, status: 'SENT_TO_INBOX' } }),
    ]);

    return {
      pendingReview: pending,
      scheduled,
      approved,
      published,
      rejected,
      draft,
      failed,
      publishing,
      simulated,
      sentToInbox,
      total,
      counts: {
        pendingReview: pending,
        scheduled,
        approved,
        published,
        rejected,
        draft,
        failed,
        publishing,
        simulated,
        sentToInbox,
        total,
        byStatus: {
          PENDING_REVIEW: pending,
          SCHEDULED: scheduled,
          APPROVED: approved,
          PUBLISHING: publishing,
          PUBLISHED: published,
          SIMULATED: simulated,
          SENT_TO_INBOX: sentToInbox,
          REJECTED: rejected,
          DRAFT: draft,
          FAILED: failed,
        },
      },
    };
  }

  /**
   * Retrieves governance audit logs with pagination support.
   * `workspaces`: only entries recorded for one of these brands; omitted, every entry.
   */
  public async getAuditLogs(limit = 50, page = 1, cursor?: string, workspaces?: string[]) {
    const take = Math.min(1000, Math.max(1, limit));
    if (workspaces && workspaces.length === 0) {
      return { items: [], total: 0, page, limit: take, totalPages: 0, hasMore: false };
    }
    const where: any = workspaces
      ? { OR: workspaces.map((w) => ({ metadata: { path: ['workspace'], equals: w } })) }
      : {};
    // One row more than the page: whether it exists says if another page follows
    const query: any = {
      where,
      orderBy: { timestamp: 'desc' },
      take: take + 1,
    };
    if (cursor) {
      query.cursor = { id: cursor };
      query.skip = 1;
    } else if (page > 1) {
      query.skip = (page - 1) * take;
    }
    const [rows, totalCount] = await Promise.all([
      contentPrisma.socialAuditLog.findMany(query),
      contentPrisma.socialAuditLog.count({ where }).catch(() => 0),
    ]);
    const hasMore = rows.length > take;
    const items = hasMore ? rows.slice(0, take) : rows;
    const total = Math.max(totalCount, items.length);
    return {
      items,
      total,
      page,
      limit: take,
      totalPages: Math.ceil(total / take),
      hasMore,
    };
  }

  /**
   * Records a cryptographic or operational event in the audit trail
   */
  public async logAudit(params: {
    actor: string;
    action: string;
    entity: string;
    details: string;
    ipAddress?: string;
    metadata?: any;
    /** The post's brand, kept in metadata so the Activity log can be filtered by brand. */
    workspace?: string | null;
  }) {
    try {
      await contentPrisma.socialAuditLog.create({
        data: {
          actor: params.actor,
          action: params.action,
          entity: params.entity,
          details: params.details,
          ipAddress: params.ipAddress || null,
          metadata: params.workspace
            ? { ...(params.metadata || {}), workspace: params.workspace }
            : params.metadata || null,
        },
      });
    } catch (e: any) {
      console.warn('[ContentService] Audit log write notice:', e?.message);
    }
  }
}
