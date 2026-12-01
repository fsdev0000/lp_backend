import fs from 'fs';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { randomUUID, createHash } from 'crypto';
import { Platform, PostStatus } from '@prisma/client';
import {
  automationPrisma,
  transition,
  InvalidTransitionError,
} from '../state/transition';
import {
  IStorageService,
  storageService as defaultStorageService,
  buildStorageObjectKey,
  normalizeFileNameNfc,
} from '../storage/storage.service';
import { MediaProbeStream } from '../storage/mediaStream';
import {
  notificationService,
  formatDualTimezone,
} from '../notifications/notification.service';
import { reminderService } from '../notifications/reminder.service';
import {
  probeMediaBuffer,
  validateMediaForPlatform,
  extractDocxText,
} from '../ingest/fileParsers';
import { PLATFORM_LIMITS } from './geminiDraft.service';
import { buildFullPostCaption } from '../publisher/adapters/base.adapter';
import {
  AuthenticatedCrmUser,
  checkCanApprovePostWorkspace,
  checkCanAccessPostWorkspace,
} from '../../../middleware/crmRoleAuth';
import { resolvePostWorkspace } from '../workspace';

export interface ListPostsQuery {
  workspace?: string;
  status?: string;
  platform?: string;
  from?: string;
  to?: string;
  search?: string;
  page?: number;
  limit?: number;
}

/**
 * Computes a concise human-readable diff between two revisions for the Post detail screen and REVISION_READY email.
 */
export function computeRevisionDiffSummary(
  prev: { title?: string | null; caption?: string | null; mediaSnapshot?: any } | null,
  curr: { title?: string | null; caption?: string | null; mediaSnapshot?: any }
): string {
  if (!prev) return 'Initial draft staged';
  const changes: string[] = [];

  if ((prev.title || '') !== (curr.title || '')) {
    changes.push(`Title changed ("${prev.title || 'none'}" -> "${curr.title || 'none'}")`);
  }

  if ((prev.caption || '') !== (curr.caption || '')) {
    const prevLen = (prev.caption || '').length;
    const currLen = (curr.caption || '').length;
    changes.push(`Caption updated (${prevLen} -> ${currLen} chars)`);
  }

  const prevMediaSig = JSON.stringify(prev.mediaSnapshot || []);
  const currMediaSig = JSON.stringify(curr.mediaSnapshot || []);
  if (prevMediaSig !== currMediaSig) {
    changes.push('Media assets updated');
  }

  return changes.length > 0 ? changes.join('; ') : 'Resubmitted without text changes';
}

/** Statuses whose text, options and files may still change; any other status is being published or is final. */
const EDITABLE_STATUSES = new Set<string>([
  'BLOCKED',
  'PENDING_REVIEW',
  'CHANGES_REQUESTED',
  'APPROVED',
  'FAILED',
  'MISSED',
]);
/** Statuses where an edit is a new revision that needs (re-)approval; BLOCKED and CHANGES_REQUESTED are drafts. */
const REVIEWED_STATUSES = new Set<string>(['PENDING_REVIEW', 'APPROVED', 'FAILED', 'MISSED']);
const UPLOAD_MEDIA_ROLES = ['MAIN', 'THUMBNAIL', 'COVER'];
/** Channels the publisher posts to, and so cuts at their limit. */
const AUTO_PUBLISHED_PLATFORMS = new Set<string>(['LINKEDIN', 'INSTAGRAM', 'TIKTOK', 'YOUTUBE']);

function assertEditable(post: { id: string; status: string; processingRef?: string | null }) {
  if (post.status === 'APPROVED' && post.processingRef) {
    throw new InvalidTransitionError(`Post ${post.id} is being published; it can't be edited now`);
  }
  if (!EDITABLE_STATUSES.has(post.status)) {
    throw new InvalidTransitionError(`Post ${post.id} is ${post.status}; it can't be edited`);
  }
}

/** The publisher cuts the text at the channel's limit, hashtags first: refuse to approve text that would be cut. */
function assertWithinPlatformLimits(post: {
  platform: string;
  mode: string;
  title?: string | null;
  caption?: string | null;
  hashtags?: string[] | null;
}) {
  if (post.mode !== 'AUTO' || !AUTO_PUBLISHED_PLATFORMS.has(post.platform)) return;
  const limits = PLATFORM_LIMITS[post.platform] || PLATFORM_LIMITS.DEFAULT;
  // TikTok posts the title when there is no caption (tiktok.adapter).
  const source = post.platform === 'TIKTOK' ? post.caption || post.title : post.caption;
  const fullText = buildFullPostCaption(source, post.hashtags || []);
  if (fullText.length > limits.maxCaptionLength) {
    throw new InvalidTransitionError(
      `The ${post.platform} text is ${fullText.length} characters with its hashtags; the limit is ${limits.maxCaptionLength}. Shorten it before approving.`
    );
  }
  if (post.platform === 'YOUTUBE' && post.title && post.title.length > limits.maxTitleLength) {
    throw new InvalidTransitionError(
      `The YouTube title is ${post.title.length} characters; the limit is ${limits.maxTitleLength}. Shorten it before approving.`
    );
  }
}

/**
 * Item 29: calendar actions in the CRM's Activity log (social_audit_logs), next to the post's own review history.
 * Never blocks the action itself.
 */
async function logCalendarActivity(
  actor: AuthenticatedCrmUser,
  action: string,
  post: { id: string; platform: string; title?: string | null; workspace?: string | null; options?: any },
  details: string
) {
  try {
    await automationPrisma.socialAuditLog.create({
      data: {
        actor: actor.name || actor.email,
        action,
        entity: `CalendarPost #${post.id}`,
        details: `${post.platform} "${post.title || 'Untitled'}": ${details}`,
        // The post's brand (as its access check resolves it): the Activity log is filtered by it
        metadata: { workspace: resolvePostWorkspace(post) },
      },
    });
  } catch (err: any) {
    console.warn('[CrmPostsService] Activity log write failed:', err?.message);
  }
}

export class CrmPostsService {
  constructor(private readonly storage: IStorageService = defaultStorageService) {}

  private async enrichMediaWithSignedUrls(
    mediaRows: Array<{
      postId: string;
      assetId: string;
      position: number;
      role: string;
      revision: number;
      asset: any;
    }>
  ) {
    const out = [];
    for (const m of mediaRows) {
      let signedUrl: string | null = null;
      if (m.asset.objectKey && process.env.NODE_ENV !== 'test') {
        try {
          signedUrl = await this.storage.signedUrl(
            m.asset.objectKey,
            3600,
            m.asset.bucket
          );
        } catch {
          signedUrl = null;
        }
      }
      out.push({
        postId: m.postId,
        assetId: m.assetId,
        position: m.position,
        role: m.role,
        revision: m.revision,
        asset: {
          ...m.asset,
          sizeBytes: Number(m.asset.sizeBytes || 0),
          signedUrl,
        },
      });
    }
    return out;
  }

  /**
   * GET /posts — Paginated list with filters (status, platform, date range, search).
   */
  public async listPosts(query: ListPostsQuery) {
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(query.limit) || 25, 1), 100);
    const skip = (page - 1) * limit;

    const where: Record<string, any> = {};

    if (query.workspace) {
      where.workspace = query.workspace;
    }

    if (query.status) {
      const statuses = query.status
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean) as PostStatus[];
      if (statuses.length === 1) {
        where.status = statuses[0];
      } else if (statuses.length > 1) {
        where.status = { in: statuses };
      }
    }

    if (query.platform) {
      const platforms = query.platform
        .split(',')
        .map((p) => p.trim().toUpperCase())
        .filter(Boolean) as Platform[];
      if (platforms.length === 1) {
        where.platform = platforms[0];
      } else if (platforms.length > 1) {
        where.platform = { in: platforms };
      }
    } else {
      // By default hide manual channels (X, INSPO, MEDIUM, WEBSITE) from CRM feeds, but keep posts blocked for
      // an unknown channel (ingest stores them as WEBSITE) so the team sees the calendar typo.
      where.AND = [
        {
          OR: [
            { platform: { notIn: ['X', 'INSPO', 'MEDIUM', 'WEBSITE'] } },
            { blockedReason: { startsWith: 'unknown channel' } },
          ],
        },
      ];
    }

    if (query.from || query.to) {
      where.scheduledAt = {};
      if (query.from) where.scheduledAt.gte = new Date(query.from);
      if (query.to) where.scheduledAt.lte = new Date(query.to);
    }

    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { caption: { contains: q, mode: 'insensitive' } },
        { blockedReason: { contains: q, mode: 'insensitive' } },
      ];
    }

    const items = await automationPrisma.post.findMany({
      where,
      orderBy: { scheduledAt: 'asc' },
      take: limit,
      skip,
      include: {
        contentItem: true,
        account: {
          select: {
            id: true,
            platform: true,
            label: true,
            externalId: true,
            isActive: true,
          },
        },
        media: {
          include: { asset: true },
          orderBy: { position: 'asc' },
        },
      },
    });

    const total = await automationPrisma.post.count({ where });
    const nowMs = Date.now();

    const enriched = [];
    for (const p of items) {
      const tz = formatDualTimezone(p.scheduledAt);
      const currentMedia = p.media.filter((m) => m.revision === p.revision);
      const mediaWithUrls = await this.enrichMediaWithSignedUrls(currentMedia);
      const timeLeftMinutes = Math.round((p.scheduledAt.getTime() - nowMs) / 60000);

      const primaryMedia = mediaWithUrls.find((m) => m.role === 'MAIN') || mediaWithUrls[0] || null;
      let mediaUrl: string | null = primaryMedia?.asset?.signedUrl || null;
      if (!mediaUrl && primaryMedia?.asset?.driveFileId) {
        mediaUrl = `https://drive.google.com/file/d/${primaryMedia.asset.driveFileId}/view`;
      }
      let mediaType: 'video' | 'image' | 'article' = 'article';
      if (primaryMedia) {
        const mime = (primaryMedia.asset?.mimeType || '').toLowerCase();
        const fn = (primaryMedia.asset?.fileName || '').toLowerCase();
        if (mime.startsWith('video/') || fn.endsWith('.mp4') || fn.endsWith('.mov')) {
          mediaType = 'video';
        } else if (mime.startsWith('image/') || fn.endsWith('.jpg') || fn.endsWith('.png') || fn.endsWith('.jpeg')) {
          mediaType = 'image';
        }
      }

      enriched.push({
        ...p,
        mediaUrl,
        mediaType,
        scheduledAtAmsterdam: tz.amsterdam,
        scheduledAtDubai: tz.dubai,
        timeLeftMinutes,
        isUrgent: timeLeftMinutes > 0 && timeLeftMinutes <= 7 * 24 * 60,
        media: mediaWithUrls,
      });
    }

    return {
      items: enriched,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * GET /posts/:id — Full post detail with revision history + diff, comment thread, dual timezones, and signed media URLs.
   */
  public async getPostDetail(postId: string, actor?: AuthenticatedCrmUser) {
    const post = await automationPrisma.post.findUnique({
      where: { id: postId },
      include: {
        contentItem: true,
        account: {
          select: {
            id: true,
            platform: true,
            label: true,
            externalId: true,
            isActive: true,
          },
        },
        media: {
          include: { asset: true },
          orderBy: [{ revision: 'desc' }, { position: 'asc' }],
        },
        revisions: {
          orderBy: { revision: 'asc' },
        },
        reviewEvents: {
          orderBy: { createdAt: 'asc' },
        },
        attempts: {
          orderBy: { attemptNo: 'asc' },
        },
      },
    });

    if (!post) {
      const err = new Error(`Post ${postId} not found`) as Error & { statusCode: number; code: string };
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    if (actor) {
      await this.assertCanAccessPostWorkspace(post, actor);
    }

    const tz = formatDualTimezone(post.scheduledAt);
    const mediaWithUrls = await this.enrichMediaWithSignedUrls(post.media);
    const limits = PLATFORM_LIMITS[post.platform] || PLATFORM_LIMITS.DEFAULT;

    const primaryMedia = mediaWithUrls.find((m) => m.role === 'MAIN') || mediaWithUrls[0] || null;
    let mediaUrl: string | null = primaryMedia?.asset?.signedUrl || null;
    if (!mediaUrl && primaryMedia?.asset?.driveFileId) {
      mediaUrl = `https://drive.google.com/file/d/${primaryMedia.asset.driveFileId}/view`;
    }
    let mediaType: 'video' | 'image' | 'article' = 'article';
    if (primaryMedia) {
      const mime = (primaryMedia.asset?.mimeType || '').toLowerCase();
      const fn = (primaryMedia.asset?.fileName || '').toLowerCase();
      if (mime.startsWith('video/') || fn.endsWith('.mp4') || fn.endsWith('.mov')) {
        mediaType = 'video';
      } else if (mime.startsWith('image/') || fn.endsWith('.jpg') || fn.endsWith('.png') || fn.endsWith('.jpeg')) {
        mediaType = 'image';
      }
    }

    const revisionsWithDiff = post.revisions.map((rev, idx) => {
      const prev = idx > 0 ? post.revisions[idx - 1] : null;
      return {
        ...rev,
        diffSummary: computeRevisionDiffSummary(prev, rev),
      };
    });

    return {
      ...post,
      mediaUrl,
      mediaType,
      scheduledAtAmsterdam: tz.amsterdam,
      scheduledAtDubai: tz.dubai,
      characterCount: (post.caption || '').length,
      maxCaptionLength: limits.maxCaptionLength,
      maxTitleLength: limits.maxTitleLength,
      maxHashtags: limits.maxHashtags,
      media: mediaWithUrls,
      revisions: revisionsWithDiff,
    };
  }

  /**
   * A new revision keeps the previous revision's files (except `replacing`, the slot a new upload fills).
   * Returns the files carried forward.
   */
  private async carryMediaToRevision(
    post: {
      id: string;
      revision: number;
      media: Array<{ assetId: string; role: string; position: number; revision: number; asset: any }>;
    },
    newRevision: number,
    replacing?: { role: string; position: number }
  ) {
    const prevRevMedia = post.media.filter(
      (m) =>
        m.revision === post.revision &&
        !(replacing && m.role === replacing.role && m.position === replacing.position)
    );
    for (const pm of prevRevMedia) {
      await automationPrisma.postMedia.upsert({
        where: {
          postId_assetId_role_revision: {
            postId: post.id,
            assetId: pm.assetId,
            role: pm.role,
            revision: newRevision,
          },
        },
        update: { position: pm.position },
        create: {
          postId: post.id,
          assetId: pm.assetId,
          role: pm.role,
          position: pm.position,
          revision: newRevision,
        },
      });
    }
    return prevRevMedia;
  }

  /**
   * PATCH /posts/:id — Editor/Admin updates caption, title, hashtags, options, or scheduledAt.
   * Enforces:
   * - No edits while the post is being published, or once it is final
   * - A content change (text or options) after drafting is a new revision that needs (re-)approval: APPROVED and
   *   FAILED go back to PENDING_REVIEW, a PENDING_REVIEW post gets a new revision, a MISSED post loses its approval
   * - Setting a new scheduledAt on a MISSED post transitions via RESCHEDULE
   */
  public async updatePost(
    postId: string,
    updates: {
      title?: string | null;
      caption?: string | null;
      hashtags?: string[];
      options?: Record<string, any>;
      scheduledAt?: string | Date;
    },
    actor: AuthenticatedCrmUser
  ) {
    const existing = await automationPrisma.post.findUnique({
      where: { id: postId },
      include: {
        contentItem: true,
        media: { include: { asset: true } },
      },
    });

    if (!existing) {
      throw new Error(`Post ${postId} not found`);
    }

    await this.assertCanAccessPostWorkspace(existing, actor);
    assertEditable(existing);

    const nextTitle = updates.title !== undefined ? updates.title : existing.title;
    const nextCaption = updates.caption !== undefined ? updates.caption : existing.caption;
    const nextHashtags = updates.hashtags !== undefined ? updates.hashtags : existing.hashtags;
    const currentOpts =
      typeof existing.options === 'object' && existing.options !== null
        ? (existing.options as Record<string, any>)
        : {};
    const nextOptions =
      updates.options !== undefined ? { ...currentOpts, ...updates.options } : currentOpts;
    const nextScheduledAt = updates.scheduledAt
      ? new Date(updates.scheduledAt)
      : existing.scheduledAt;

    const textChanged =
      (nextTitle || '') !== (existing.title || '') ||
      (nextCaption || '') !== (existing.caption || '') ||
      JSON.stringify(nextHashtags) !== JSON.stringify(existing.hashtags);
    // Options decide how the post goes out (LinkedIn author, TikTok/YouTube privacy, playlist): they are content.
    const optionsChanged =
      typeof updates.options === 'object' &&
      updates.options !== null &&
      Object.keys(updates.options).some(
        (key) => JSON.stringify(updates.options![key]) !== JSON.stringify(currentOpts[key])
      );
    const contentChanged = textChanged || optionsChanged;

    const scheduleChanged = nextScheduledAt.getTime() !== existing.scheduledAt.getTime();

    // Saved together with the state change, in one conditional write: nothing is saved if the post moved on
    // meanwhile (e.g. the publisher locked it), and an approved post never holds unapproved text.
    const postData = {
      title: nextTitle,
      caption: nextCaption,
      hashtags: nextHashtags,
      options: nextOptions,
      scheduledAt: nextScheduledAt,
      // Marks a person's edit, which the Gemini draft step must not overwrite.
      ...(textChanged ? { captionSource: 'CRM_EDIT' } : {}),
    };

    let updatedPost;
    if (existing.status === 'MISSED' && scheduleChanged) {
      // Edge Case #17: Rescheduling a MISSED post
      updatedPost = await transition(postId, 'RESCHEDULE', {
        actorId: actor.email,
        newScheduledAt: nextScheduledAt,
        contentChanged,
        comment: `Rescheduled by ${actor.email}`,
        postData,
        expectedRevision: existing.revision,
      });
    } else if (contentChanged && REVIEWED_STATUSES.has(existing.status)) {
      // Plan Section 8 Rule 6 & Edge Case #18: any content change after drafting needs (re-)approval
      updatedPost = await transition(postId, 'EDIT_CONTENT', {
        actorId: actor.email,
        comment:
          existing.status === 'PENDING_REVIEW'
            ? `Edited during review by ${actor.email}`
            : `Edited after approval by ${actor.email}; re-approval required`,
        postData,
        expectedRevision: existing.revision,
      });
    } else {
      const saved = await automationPrisma.post.updateMany({
        where: { id: postId, status: existing.status, revision: existing.revision },
        data: postData,
      });
      if (saved.count === 0) {
        throw new InvalidTransitionError(`Post ${postId} changed meanwhile; reload it and try again`);
      }
      updatedPost = await automationPrisma.post.findUniqueOrThrow({ where: { id: postId } });
    }

    if (updatedPost.revision !== existing.revision) {
      // Carry PostMedia links forward to the new revision and snapshot it
      const prevRevMedia = await this.carryMediaToRevision(existing, updatedPost.revision);

      await automationPrisma.postRevision.create({
        data: {
          postId,
          revision: updatedPost.revision,
          title: nextTitle,
          caption: nextCaption,
          mediaSnapshot: prevRevMedia.map((m) => ({
            assetId: m.assetId,
            role: m.role,
            position: m.position,
            fileName: m.asset.fileName,
            objectKey: m.asset.objectKey,
          })),
          createdById: actor.email,
        },
      });

      // Queue REVISION_READY when the post needs a fresh approval
      if (updatedPost.status === 'PENDING_REVIEW' && existing.status !== 'PENDING_REVIEW') {
        const changeSummary = [
          textChanged
            ? computeRevisionDiffSummary(
                { title: existing.title, caption: existing.caption },
                { title: nextTitle, caption: nextCaption }
              )
            : null,
          optionsChanged ? 'Publishing options changed' : null,
        ]
          .filter(Boolean)
          .join('; ');

        await notificationService.queueRevisionReady({
          post: {
            id: updatedPost.id,
            platform: updatedPost.platform,
            scheduledAt: updatedPost.scheduledAt,
            title: updatedPost.title,
            caption: updatedPost.caption,
            revision: updatedPost.revision,
          },
          editorActor: actor.email,
          changeSummary,
        });
      }
    }

    return this.getPostDetail(postId);
  }

  /**
   * POST /posts/:id/media — Editor uploads a replacement media file straight to StorageService.
   * On a reviewed post this is a new revision that keeps the other files and needs (re-)approval.
   */
  public async replacePostMedia(
    postId: string,
    input: {
      fileName: string;
      mimeType: string;
      /** The file itself (multipart upload); `base64Data` is the JSON alternative. */
      data?: Buffer;
      /** The file on disk (multipart temp file): a MAIN file is streamed from it, never read into memory whole (B89). */
      filePath?: string;
      base64Data?: string;
      role?: string;
      position?: number;
      skipStoragePut?: boolean;
    },
    actor: AuthenticatedCrmUser
  ) {
    const post = await automationPrisma.post.findUnique({
      where: { id: postId },
      include: { contentItem: true, media: { include: { asset: true } } },
    });
    if (!post) {
      throw new Error(`Post ${postId} not found`);
    }

    await this.assertCanAccessPostWorkspace(post, actor);
    assertEditable(post);

    const role = input.role || 'MAIN';
    if (!UPLOAD_MEDIA_ROLES.includes(role)) {
      throw new InvalidTransitionError(`role must be one of ${UPLOAD_MEDIA_ROLES.join(', ')}`);
    }
    const position = input.position ?? 0;
    if (!Number.isInteger(position) || position < 0) {
      throw new InvalidTransitionError('position must be a whole number, 0 or more');
    }

    const normalizedName = normalizeFileNameNfc(input.fileName || 'upload.bin');
    let mimeType = input.mimeType;

    // A MAIN file on disk is never read into memory whole (B89): its size comes from the disk, and its md5 and the
    // probe sample from one read of the file. A thumbnail or cover (2 MB at most) is read whole.
    const streamFromDisk = Boolean(input.filePath) && role === 'MAIN';
    let buffer: Buffer | null = null;
    let sizeBytes: number;
    let checksumMd5: string;
    let probeSample: Buffer;
    if (streamFromDisk) {
      sizeBytes = (await fs.promises.stat(input.filePath!)).size;
      const md5 = createHash('md5');
      const probe = new MediaProbeStream();
      await pipeline(
        fs.createReadStream(input.filePath!),
        probe,
        new Writable({
          write: (chunk, _encoding, done) => {
            md5.update(chunk);
            done();
          },
        })
      );
      checksumMd5 = md5.digest('hex');
      probeSample = probe.sample();
    } else {
      // A thumbnail or cover over 2 MB is refused from its size on disk, before it is read into memory
      if (input.filePath && (await fs.promises.stat(input.filePath)).size > 2 * 1024 * 1024) {
        throw new InvalidTransitionError(`${role} must be 2 MB or smaller (YouTube's thumbnail limit)`);
      }
      buffer =
        input.data ??
        (input.filePath ? await fs.promises.readFile(input.filePath) : Buffer.from(input.base64Data || '', 'base64'));
      sizeBytes = buffer.length;
      checksumMd5 = createHash('md5').update(buffer).digest('hex');
      probeSample = buffer;
    }

    const probed = probeMediaBuffer(probeSample, input.mimeType, normalizedName);
    if (role === 'MAIN') {
      const check = validateMediaForPlatform({
        platform: post.platform,
        mimeType: input.mimeType,
        fileName: normalizedName,
        sizeBytes,
        width: probed.width,
        height: probed.height,
        durationSec: probed.durationSec,
      });
      if (!check.valid) {
        throw new InvalidTransitionError(
          check.invalidReason || 'Uploaded file failed platform validation'
        );
      }
    } else {
      // A thumbnail or cover goes to YouTube or Instagram as an image: checked on its bytes, not its name.
      const image = buffer!; // always read whole (above)
      const isJpeg = image.length > 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff;
      const isPng =
        image.length > 8 &&
        image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      if (post.platform === 'INSTAGRAM' ? !isJpeg : !isJpeg && !isPng) {
        throw new InvalidTransitionError(
          `${role} must be a ${post.platform === 'INSTAGRAM' ? 'JPEG' : 'JPEG or PNG'} image`
        );
      }
      if (image.length > 2 * 1024 * 1024) {
        throw new InvalidTransitionError(`${role} must be 2 MB or smaller (YouTube's thumbnail limit)`);
      }
      mimeType = isJpeg ? 'image/jpeg' : 'image/png';
    }

    const assetUuid = randomUUID();
    const objectKey = buildStorageObjectKey(assetUuid, normalizedName);

    if (!input.skipStoragePut && process.env.NODE_ENV !== 'test') {
      const data = buffer ?? fs.createReadStream(input.filePath!);
      try {
        await this.storage.put({
          bucket: this.storage.defaultBucket,
          objectKey,
          data,
          contentType: mimeType,
        });
      } finally {
        // A failed upload may stop reading the file: close it
        if (!Buffer.isBuffer(data)) data.destroy();
      }
    }

    const asset = await automationPrisma.mediaAsset.create({
      data: {
        id: assetUuid,
        driveFileId: `crm-upload-${assetUuid}`,
        checksumMd5,
        fileName: normalizedName,
        mimeType,
        sizeBytes: BigInt(sizeBytes),
        width: probed.width ?? null,
        height: probed.height ?? null,
        durationSec: probed.durationSec ?? null,
        storageProvider: this.storage.provider,
        bucket: this.storage.defaultBucket,
        objectKey,
        status: 'READY',
      },
    });

    let targetRevision = post.revision;
    let transitioned: Awaited<ReturnType<typeof transition>> | null = null;

    // On a reviewed post (APPROVED, PENDING_REVIEW, FAILED, MISSED) a new file is a new revision that keeps the
    // other files and needs (re-)approval
    if (REVIEWED_STATUSES.has(post.status)) {
      transitioned = await transition(postId, 'EDIT_CONTENT', {
        actorId: actor.email,
        comment: `Replaced ${role} media (${normalizedName})${post.status === 'PENDING_REVIEW' ? '' : ' after approval'}`,
        expectedRevision: post.revision,
      });
      targetRevision = transitioned.revision;
      await this.carryMediaToRevision(post, targetRevision, { role, position });
    }

    // Remove previous asset in the same role & position for targetRevision, then attach the new asset
    await automationPrisma.postMedia.deleteMany({
      where: {
        postId,
        role,
        position,
        revision: targetRevision,
      },
    });

    await automationPrisma.postMedia.create({
      data: {
        postId,
        assetId: asset.id,
        role,
        position,
        revision: targetRevision,
      },
    });

    if (transitioned) {
      const revisionMedia = await automationPrisma.postMedia.findMany({
        where: { postId, revision: targetRevision },
        include: { asset: true },
        orderBy: { position: 'asc' },
      });
      await automationPrisma.postRevision.create({
        data: {
          postId,
          revision: targetRevision,
          title: transitioned.title,
          caption: transitioned.caption,
          mediaSnapshot: revisionMedia.map((m) => ({
            assetId: m.assetId,
            role: m.role,
            position: m.position,
            fileName: m.asset.fileName,
            objectKey: m.asset.objectKey,
          })),
          createdById: actor.email,
        },
      });

      if (transitioned.status === 'PENDING_REVIEW' && post.status !== 'PENDING_REVIEW') {
        await notificationService.queueRevisionReady({
          post: {
            id: transitioned.id,
            platform: transitioned.platform,
            scheduledAt: transitioned.scheduledAt,
            title: transitioned.title,
            caption: transitioned.caption,
            revision: transitioned.revision,
          },
          editorActor: actor.email,
          changeSummary: `${role} file replaced (${normalizedName})`,
        });
      }
    }

    return this.getPostDetail(postId);
  }

  /**
   * POST /posts/:id/submit — Editor clicks Resubmit (or submits a resolved BLOCKED post).
   * Increments revision on CHANGES_REQUESTED -> PENDING_REVIEW, writes PostRevision, and queues REVISION_READY email.
   */
  public async submitForReview(
    postId: string,
    actor: AuthenticatedCrmUser,
    comment?: string
  ) {
    const post = await automationPrisma.post.findUnique({
      where: { id: postId },
      include: {
        contentItem: true,
        media: { include: { asset: true } },
        revisions: { orderBy: { revision: 'desc' }, take: 1 },
      },
    });

    if (!post) {
      throw new Error(`Post ${postId} not found`);
    }

    await this.assertCanAccessPostWorkspace(post, actor);

    const prevRevisionRow = post.revisions[0] || null;
    const prevRevisionNumber = post.revision;

    let updatedPost;
    if (post.status === 'CHANGES_REQUESTED') {
      updatedPost = await transition(postId, 'RESUBMIT', {
        actorId: actor.email,
        comment: comment || `Resubmitted by ${actor.email}`,
      });
    } else if (post.status === 'BLOCKED') {
      updatedPost = await transition(postId, 'FILE_RESOLVED', {
        actorId: actor.email,
        comment: comment || `Blocked issue fixed and submitted by ${actor.email}`,
      });
    } else {
      throw new InvalidTransitionError(
        `Cannot submit post in status "${post.status}". Only CHANGES_REQUESTED or BLOCKED posts can be submitted.`
      );
    }

    // Carry PostMedia links forward to the new revision if revision incremented
    const currentMedia = post.media.filter((m) => m.revision === prevRevisionNumber);
    if (updatedPost.revision !== prevRevisionNumber) {
      for (const pm of currentMedia) {
        await automationPrisma.postMedia.upsert({
          where: {
            postId_assetId_role_revision: {
              postId,
              assetId: pm.assetId,
              role: pm.role,
              revision: updatedPost.revision,
            },
          },
          update: { position: pm.position },
          create: {
            postId,
            assetId: pm.assetId,
            role: pm.role,
            position: pm.position,
            revision: updatedPost.revision,
          },
        });
      }
    }

    const mediaSnapshot = currentMedia.map((m) => ({
      assetId: m.assetId,
      role: m.role,
      position: m.position,
      fileName: m.asset.fileName,
      objectKey: m.asset.objectKey,
    }));

    await automationPrisma.postRevision.create({
      data: {
        postId,
        revision: updatedPost.revision,
        title: updatedPost.title,
        caption: updatedPost.caption,
        mediaSnapshot,
        createdById: actor.email,
      },
    });

    const changeSummary = computeRevisionDiffSummary(prevRevisionRow, {
      title: updatedPost.title,
      caption: updatedPost.caption,
      mediaSnapshot,
    });

    await notificationService.queueRevisionReady({
      post: {
        id: updatedPost.id,
        platform: updatedPost.platform,
        scheduledAt: updatedPost.scheduledAt,
        title: updatedPost.title,
        caption: updatedPost.caption,
        revision: updatedPost.revision,
      },
      editorActor: actor.email,
      changeSummary: comment ? `${changeSummary} (Note: ${comment})` : changeSummary,
    });
    await logCalendarActivity(actor, 'CALENDAR_SUBMITTED', updatedPost, comment ? `Sent for review. Note: ${comment}` : 'Sent for review.');

    return this.getPostDetail(postId);
  }

  /**
   * Verifies that `actor` is allowed to view or modify `postId` based on workspace assignment.
   * (Super Admin & Admin anywhere; Manager & User only in their assigned workspaces).
   */
  public async assertCanAccessPostWorkspace(
    postIdOrPost: string | any,
    actor?: AuthenticatedCrmUser
  ): Promise<any> {
    if (!actor) {
      const err = new Error('Authentication required.') as Error & { statusCode: number; code: string };
      err.statusCode = 401;
      err.code = 'UNAUTHORIZED';
      throw err;
    }

    let post = postIdOrPost;
    if (typeof postIdOrPost === 'string' || !postIdOrPost.platform) {
      const id = typeof postIdOrPost === 'string' ? postIdOrPost : postIdOrPost.id;
      post = await automationPrisma.post.findUnique({
        where: { id },
        include: { contentItem: true },
      });
      if (!post) {
        const err = new Error(`Post ${id} not found`) as Error & { statusCode: number; code: string };
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
    }

    const postWorkspace = resolvePostWorkspace(post);
    const check = checkCanAccessPostWorkspace(actor, postWorkspace);
    if (!check.allowed) {
      const err = new Error(check.error) as Error & { statusCode: number; code: string };
      err.statusCode = check.statusCode;
      err.code = check.code;
      throw err;
    }
    return post;
  }

  /**
   * Verifies that `actor` is allowed to approve/reject/request-changes/publish `postId`
   * (Super Admin anywhere; Manager only in their assigned workspaces; Admin & User forbidden).
   */
  public async assertCanApprovePost(postId: string, actor: AuthenticatedCrmUser): Promise<void> {
    const post = await automationPrisma.post.findUnique({
      where: { id: postId },
      include: { contentItem: true },
    });
    if (!post) {
      throw new Error(`Post ${postId} not found`);
    }
    const postWorkspace = resolvePostWorkspace(post);
    const check = checkCanApprovePostWorkspace(actor, postWorkspace);
    if (!check.allowed) {
      const err = new Error(check.error) as Error & { statusCode: number; code: string };
      err.statusCode = check.statusCode;
      err.code = check.code;
      throw err;
    }
  }

  /**
   * POST /posts/:id/approve — Super Admin or assigned Manager approves a PENDING_REVIEW post.
   * `expectedRevision` is the revision the approver saw: if the post changed since, nothing is approved.
   */
  public async approvePost(
    postId: string,
    actor: AuthenticatedCrmUser,
    comment?: string,
    expectedRevision?: number
  ) {
    await this.assertCanApprovePost(postId, actor);
    const post = await automationPrisma.post.findUnique({ where: { id: postId } });
    if (!post) {
      throw new Error(`Post ${postId} not found`);
    }
    if (expectedRevision !== undefined && expectedRevision !== post.revision) {
      throw new InvalidTransitionError(
        `The post changed since you opened it (now revision ${post.revision}, not ${expectedRevision}); reload it and review again`
      );
    }
    assertWithinPlatformLimits(post);
    // Approves exactly the revision checked above (compare-and-set in transition()).
    const updatedPost = await transition(postId, 'APPROVE', {
      actorId: actor.email,
      comment,
      expectedRevision: post.revision,
    });

    // Auto-resolve pending SLA reminders upon executive action
    await reminderService.resolveRemindersForPost(postId, 'APPROVED');
    await logCalendarActivity(actor, 'CALENDAR_APPROVED', updatedPost, comment ? `Approved. Note: ${comment}` : 'Approved.');

    await notificationService.queueApproved({
      id: updatedPost.id,
      platform: updatedPost.platform,
      scheduledAt: updatedPost.scheduledAt,
      title: updatedPost.title,
      caption: updatedPost.caption,
      revision: updatedPost.revision,
    });

    return this.getPostDetail(postId);
  }

  /**
   * POST /posts/:id/request-changes — Super Admin or assigned Manager requests changes (comment required).
   */
  public async requestChanges(
    postId: string,
    actor: AuthenticatedCrmUser,
    comment: string
  ) {
    await this.assertCanApprovePost(postId, actor);
    const updatedPost = await transition(postId, 'REQUEST_CHANGES', {
      actorId: actor.email,
      comment,
    });

    // Auto-resolve pending SLA reminders upon executive action
    await reminderService.resolveRemindersForPost(postId, 'CHANGES_REQUESTED');
    await logCalendarActivity(actor, 'CALENDAR_CHANGES_REQUESTED', updatedPost, `Changes requested: "${comment.trim()}"`);

    await notificationService.queueChangesRequestedOrRejected({
      type: 'CHANGES_REQUESTED',
      post: {
        id: updatedPost.id,
        platform: updatedPost.platform,
        scheduledAt: updatedPost.scheduledAt,
        title: updatedPost.title,
        caption: updatedPost.caption,
        revision: updatedPost.revision,
      },
      comment: comment.trim(),
    });

    return this.getPostDetail(postId);
  }

  /**
   * POST /posts/:id/reject — Super Admin or assigned Manager rejects a post (comment required).
   */
  public async rejectPost(
    postId: string,
    actor: AuthenticatedCrmUser,
    comment: string
  ) {
    await this.assertCanApprovePost(postId, actor);
    const updatedPost = await transition(postId, 'REJECT', {
      actorId: actor.email,
      comment,
    });

    // Auto-resolve pending SLA reminders upon executive action
    await reminderService.resolveRemindersForPost(postId, 'REJECTED');
    await logCalendarActivity(actor, 'CALENDAR_REJECTED', updatedPost, `Rejected: "${comment.trim()}"`);

    await notificationService.queueChangesRequestedOrRejected({
      type: 'REJECTED',
      post: {
        id: updatedPost.id,
        platform: updatedPost.platform,
        scheduledAt: updatedPost.scheduledAt,
        title: updatedPost.title,
        caption: updatedPost.caption,
        revision: updatedPost.revision,
      },
      comment: comment.trim(),
    });

    return this.getPostDetail(postId);
  }

  /**
   * POST /posts/:id/comments — Adds a comment to the post's ReviewEvent thread.
   */
  public async addComment(
    postId: string,
    actor: AuthenticatedCrmUser,
    comment: string
  ) {
    const clean = (comment || '').trim();
    if (!clean) {
      throw new InvalidTransitionError('Comment text cannot be empty');
    }

    const post = await this.assertCanAccessPostWorkspace(postId, actor);

    const event = await automationPrisma.reviewEvent.create({
      data: {
        postId,
        revision: post.revision,
        action: 'COMMENT',
        comment: clean,
        actorId: actor.email,
      },
    });

    console.log(`[CrmPosts] postId=${postId} action=COMMENT actor=${actor.email}`);
    return event;
  }

  /**
   * POST /posts/:id/retry — Admin retries a FAILED post (FAILED -> APPROVED, attemptCount = 0).
   */
  public async adminRetryPost(
    postId: string,
    actor: AuthenticatedCrmUser,
    comment?: string
  ) {
    await this.assertCanAccessPostWorkspace(postId, actor);
    const retried = await transition(postId, 'ADMIN_RETRY', {
      actorId: actor.email,
      comment,
    });
    await logCalendarActivity(actor, 'CALENDAR_RETRY', retried, 'Failed post set to approved again for another publish attempt.');

    return this.getPostDetail(postId, actor);
  }

  /**
   * POST /posts/:id/manual-done — Editor/Admin marks an APPROVED MANUAL post as MANUAL_DONE with live URL.
   */
  public async markManualDone(
    postId: string,
    actor: AuthenticatedCrmUser,
    url: string,
    comment?: string
  ) {
    await this.assertCanAccessPostWorkspace(postId, actor);
    const done = await transition(postId, 'MARK_MANUAL_DONE', {
      actorId: actor.email,
      platformUrl: url,
      comment,
    });
    await logCalendarActivity(actor, 'CALENDAR_POSTED_BY_HAND', done, `Marked as posted by hand: ${url}`);

    return this.getPostDetail(postId, actor);
  }

  /**
   * GET /posts/:id/caption-file-content
   * Loads and extracts text content from the post's caption or attached document file. Changes nothing.
   */
  public async getCaptionFileContent(postId: string, assetId?: string, actor?: AuthenticatedCrmUser) {
    const post = await automationPrisma.post.findUnique({
      where: { id: postId },
      include: {
        contentItem: true,
        media: {
          include: { asset: true },
          orderBy: { position: 'asc' },
        },
      },
    });

    if (!post) {
      throw new Error(`Post ${postId} not found`);
    }

    if (actor) {
      await this.assertCanAccessPostWorkspace(post, actor);
    }

    // 1. If post already has non-empty caption text and no specific alternative asset requested
    if (post.caption && post.caption.trim() && !assetId) {
      const captionMedia = post.media.find((m) => m.role === 'CAPTION_SOURCE') || post.media[0];
      return {
        caption: post.caption.trim(),
        source: post.captionSource || 'DATABASE',
        fileName: captionMedia?.asset?.fileName || 'Caption',
        mimeType: captionMedia?.asset?.mimeType || 'text/plain',
        sizeBytes: Number(captionMedia?.asset?.sizeBytes || 0),
        signedUrl: captionMedia?.asset?.objectKey
          ? await this.storage.signedUrl(captionMedia.asset.objectKey, 3600, captionMedia.asset.bucket).catch(() => null)
          : null,
      };
    }

    // 2. Locate targeted asset or CAPTION_SOURCE asset
    let targetMedia = post.media.find(
      (m) =>
        assetId &&
        (m.assetId === assetId ||
          m.asset.id === assetId ||
          m.asset.fileName === assetId ||
          m.asset.fileName?.toLowerCase() === assetId.toLowerCase())
    );
    if (!targetMedia) {
      targetMedia = post.media.find((m) => m.role === 'CAPTION_SOURCE');
    }
    if (!targetMedia) {
      targetMedia = post.media.find(
        (m) =>
          m.asset.fileName?.toLowerCase().includes('caption') ||
          m.asset.fileName?.toLowerCase().endsWith('.docx') ||
          m.asset.fileName?.toLowerCase().endsWith('.txt') ||
          m.asset.fileName?.toLowerCase().endsWith('.md') ||
          m.asset.mimeType?.includes('word') ||
          m.asset.mimeType?.includes('document') ||
          m.asset.mimeType?.startsWith('text/')
      );
    }
    if (!targetMedia && assetId) {
      targetMedia = post.media.find(
        (m) => m.assetId === assetId || m.asset.id === assetId || m.asset.fileName === assetId
      );
    }

    if (!targetMedia || !targetMedia.asset?.objectKey) {
      return {
        caption: post.caption || null,
        source: 'EMPTY',
        fileName: targetMedia?.asset?.fileName || null,
        mimeType: targetMedia?.asset?.mimeType || null,
        sizeBytes: 0,
        signedUrl: null,
      };
    }

    const asset = targetMedia.asset;
    const objectKey = asset.objectKey;
    if (!objectKey) {
      return {
        caption: post.caption || null,
        source: 'EMPTY',
        fileName: asset.fileName,
        mimeType: asset.mimeType,
        sizeBytes: 0,
        signedUrl: null,
      };
    }

    let extractedText: string | null = null;

    // B127: only caption-type files are read, and only small ones, so an asset id pointing at a video can't pull
    // the whole file into memory. Other files still get their signed link below.
    const CAPTION_FILE_MAX_BYTES = 5 * 1024 * 1024;
    const looksLikeCaptionFile =
      targetMedia.role === 'CAPTION_SOURCE' ||
      /\.(docx|txt|md|rtf)$/i.test(asset.fileName || '') ||
      /word|document|^text\//i.test(asset.mimeType || '');
    const declaredSize = Number(asset.sizeBytes || 0);

    try {
      const buf =
        looksLikeCaptionFile && declaredSize <= CAPTION_FILE_MAX_BYTES
          ? await this.storage.get(objectKey, asset.bucket)
          : null;
      if (buf && buf.length > 0 && buf.length <= CAPTION_FILE_MAX_BYTES) {
        // Try docx parsing first (validates zip structure)
        try {
          extractedText = extractDocxText(buf);
        } catch {
          // If not docx, check if plain text, markdown, or RTF
          const str = buf.toString('utf8');
          if (!/[\x00-\x08\x0E-\x1F]/.test(str.slice(0, 200))) {
            if (str.startsWith('{\\rtf')) {
              extractedText = str
                .replace(/\\par[d]?/g, '\n')
                .replace(/\\[a-zA-Z0-9]+[ ]?/g, '')
                .replace(/[{}]/g, '')
                .trim();
            } else {
              extractedText = str.trim();
            }
          }
        }
      }
    } catch (err: any) {
      console.warn(`[getCaptionFileContent] failed to read buffer for asset ${asset.id}:`, err?.message);
    }

    // Read-only: the file's text is returned, never saved as the caption. Changing the caption goes through an
    // edit, which sends a reviewed post back for approval.

    let signedUrl: string | null = null;
    try {
      signedUrl = await this.storage.signedUrl(objectKey, 3600, asset.bucket);
    } catch {
      signedUrl = null;
    }

    if (extractedText && extractedText.length > 20000) extractedText = extractedText.slice(0, 20000);

    return {
      caption: extractedText?.trim() || post.caption || null,
      source: extractedText ? 'FILE_EXTRACTED' : 'UNEXTRACTED',
      fileName: asset.fileName,
      mimeType: asset.mimeType,
      sizeBytes: Number(asset.sizeBytes || 0),
      signedUrl,
    };
  }
}

export const crmPostsService = new CrmPostsService();

