import { SocialPost } from '@prisma/client';
import {
  ContentService,
  contentPrisma,
  isPublishingLive,
  approvedWhilePublishingOff,
  STALE_PUBLISHING_LOCK_MS,
} from '../services/content.service';
import { inboxService } from '../../automation/notifications/inbox.service';
import { getAppEnv } from '../../../config/appEnv';

const contentService = new ContentService();
const SCHEDULER_ACTOR = 'LinkedInSchedulerDaemon';

/** Content Studio's scheduler publishes these; each has its own switch and its own go-live record. */
const PLATFORMS = ['LINKEDIN', 'TIKTOK'] as const;
type Platform = (typeof PLATFORMS)[number];

/**
 * Where a platform's publishing on/off state is saved. Local, staging and production share the database, so the key
 * names the environment: a backend with publishing off never overwrites the live backend's record.
 */
function switchStateKey(platform: Platform): string {
  return `${platform.toLowerCase()}_publishing_switch_state:${getAppEnv()}`;
}

interface SwitchState {
  wasPublishingEnabled: boolean | null;
  publishingEnabledAt: Date | null;
}

export class LinkedInSchedulerJob {
  private static timer: NodeJS.Timeout | null = null;
  private static bootTimeout: NodeJS.Timeout | null = null;
  private static isRunning = false;
  private static intervalMs = 60 * 1000; // Check every 60 seconds
  private static switchState: Record<Platform, SwitchState> = {
    LINKEDIN: { wasPublishingEnabled: null, publishingEnabledAt: null },
    TIKTOK: { wasPublishingEnabled: null, publishingEnabledAt: null },
  };

  private static async loadPersistedState(platform: Platform): Promise<{ enabled: boolean; enabledAt?: string } | null> {
    try {
      if (typeof contentPrisma?.systemConfig?.findUnique !== 'function') {
        return null;
      }
      const row = await contentPrisma.systemConfig.findUnique({
        where: { key: switchStateKey(platform) },
      });
      if (row?.value) {
        return JSON.parse(row.value);
      }
    } catch (err: any) {
      console.warn('[LinkedInSchedulerJob] Notice: Failed to load publishing state from DB:', err?.message);
    }
    return null;
  }

  private static async persistState(
    platform: Platform,
    state: { enabled: boolean; enabledAt?: string; updatedAt: string }
  ): Promise<void> {
    try {
      if (typeof contentPrisma?.systemConfig?.upsert !== 'function') {
        return;
      }
      const key = switchStateKey(platform);
      await contentPrisma.systemConfig.upsert({
        where: { key },
        update: { value: JSON.stringify(state), updatedAt: new Date() },
        create: { key, value: JSON.stringify(state), updatedAt: new Date() },
      });
    } catch (err: any) {
      console.warn('[LinkedInSchedulerJob] Notice: Failed to persist publishing state to DB:', err?.message);
    }
  }

  public static start(intervalMs = 60 * 1000) {
    if (this.timer) {
      return;
    }

    // Safety guard: prevent local developer backend from auto-publishing to Lionel's live profile
    if (process.env.NODE_ENV !== 'production' && process.env.ENABLE_LOCAL_SCHEDULER !== 'true') {
      console.log(
        '[LinkedInSchedulerJob] Background scheduler disabled in local/development mode to prevent accidental live posting. Set ENABLE_LOCAL_SCHEDULER=true to override.'
      );
      return;
    }

    this.intervalMs = intervalMs;
    // NOTE: Do NOT reset the switch state here.
    // Preserving state across restarts (via in-memory and SystemConfig) ensures deploys do not falsely trigger "just went live".
    console.log(
      `[LinkedInSchedulerJob] Background scheduler initialized (polling interval: ${intervalMs / 1000}s, environment: ${getAppEnv()})`
    );

    // Run first tick after 5 seconds to allow server boot
    this.bootTimeout = setTimeout(() => {
      this.bootTimeout = null;
      this.tick();
      this.timer = setInterval(() => this.tick(), this.intervalMs);
    }, 5000);
  }

  public static stop() {
    if (this.bootTimeout) {
      clearTimeout(this.bootTimeout);
      this.bootTimeout = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      console.log('[LinkedInSchedulerJob] Background scheduler stopped');
    }
  }

  /**
   * Resets internal go-live transition tracking of every platform (useful in tests or when toggling the flag).
   */
  public static resetState(options?: {
    wasPublishingEnabled?: boolean | null;
    publishingEnabledAt?: Date | null;
  }) {
    for (const platform of PLATFORMS) {
      this.switchState[platform] = {
        wasPublishingEnabled: options?.wasPublishingEnabled !== undefined ? options.wasPublishingEnabled : null,
        publishingEnabledAt: options?.publishingEnabledAt !== undefined ? options.publishingEnabledAt : null,
      };
    }
    this.isRunning = false;
  }

  public static async tick() {
    if (this.isRunning) {
      return;
    }
    this.isRunning = true;

    try {
      const now = new Date();
      await this.releaseStalePublishingLocks(now);
      for (const platform of PLATFORMS) {
        // Item 1: Kill switch per platform — while its switch is off or the CRM's global dry run is on, send nothing
        let live: boolean;
        try {
          live = await isPublishingLive(platform);
        } catch (err: any) {
          // Unknown (flags unreadable): skip this platform this tick; its saved switch state is left as it is.
          console.warn(`[LinkedInSchedulerJob] ${platform}: publishing state unknown, skipped this tick:`, err?.message);
          continue;
        }
        await this.runPlatform(platform, live, now);
      }
    } catch (err: any) {
      console.error('[LinkedInSchedulerJob] Error in scheduler tick:', err?.message || err);
    } finally {
      this.isRunning = false;
    }
  }

  private static async runPlatform(platform: Platform, isPublishing: boolean, now: Date) {
    const state = this.switchState[platform];

    if (!isPublishing) {
      if (state.wasPublishingEnabled !== false) {
        state.wasPublishingEnabled = false;
        state.publishingEnabledAt = null;
        await this.persistState(platform, { enabled: false, updatedAt: now.toISOString() });
      }
      return;
    }

    // Publishing switch is currently ON
    // If wasPublishingEnabled is uninitialized (null on startup/restart), hydrate from SystemConfig
    if (state.wasPublishingEnabled === null) {
      const persisted = await this.loadPersistedState(platform);
      if (persisted) {
        state.wasPublishingEnabled = persisted.enabled;
        if (persisted.enabledAt) {
          state.publishingEnabledAt = new Date(persisted.enabledAt);
        }
      } else {
        // First boot with no record for this environment: publishing goes live now, so posts that are already
        // overdue are not published at once; they expire below and need approving again.
        state.wasPublishingEnabled = false;
      }
    }

    // Only "just went live" if transitioning from explicitly false (real change of the switch from off to on)
    const justWentLive = state.wasPublishingEnabled === false;
    state.wasPublishingEnabled = true;
    if (justWentLive || !state.publishingEnabledAt) {
      state.publishingEnabledAt = now;
      await this.persistState(platform, {
        enabled: true,
        enabledAt: now.toISOString(),
        updatedAt: now.toISOString(),
      });
    }
    const goLiveMs = state.publishingEnabledAt.getTime();

    // At go-live, every approval given while publishing was off expires at once, not one by one when each is due
    const candidates = await contentPrisma.socialPost.findMany({
      where: {
        platform,
        status: 'SCHEDULED',
        approvalSignature: { not: null },
        ...(justWentLive ? {} : { scheduledFor: { lte: now } }),
      },
      take: justWentLive ? 500 : 20,
      orderBy: { scheduledFor: 'asc' },
    });

    for (const post of candidates) {
      const scheduledTimeMs = post.scheduledFor ? new Date(post.scheduledFor).getTime() : 0;

      // Item 4: never auto-publish an approval given while publishing was off, nor a post whose time passed while it
      // was off (Issue 13: a normal restart is no go-live, so due posts are published then).
      if (approvedWhilePublishingOff(post)) {
        await this.expire(
          post,
          'STALE_APPROVAL_EXPIRED_AT_GOLIVE',
          'Approved while publishing was off, so it is not published on its own. Submit it for review and approve it again.'
        );
        continue;
      }
      if (justWentLive && scheduledTimeMs < goLiveMs) {
        await this.expire(
          post,
          'SCHEDULED_TIME_PASSED_WHILE_OFF',
          'Its scheduled time passed while publishing was off. Submit it for review and approve it again.'
        );
        continue;
      }
      if (scheduledTimeMs > now.getTime()) {
        continue; // not due yet (looked at only for the go-live expiry)
      }

      try {
        console.log(`[LinkedInSchedulerJob] Executing automated dispatch for post "${post.title}" (${post.id})...`);
        await contentService.publishPostNow(post.id, undefined, SCHEDULER_ACTOR);
        console.log(`[LinkedInSchedulerJob] Dispatched post ${post.id}`);
      } catch (postError: any) {
        const message = postError?.message || 'Unknown error';
        if (postError?.code === 'PUBLISHING_OFF') {
          console.log(`[LinkedInSchedulerJob] Skipped post ${post.id}: ${message}`);
          continue;
        }
        console.error(`[LinkedInSchedulerJob] Failed to auto-dispatch post ${post.id}:`, message);

        // Once it holds the lock, publishPostNow records the outcome itself (FAILED, or PUBLISHED when only saving
        // failed). A post that was published, is being published or changed meanwhile is left alone; only one it
        // refused while still SCHEDULED is failed here. Never back to SCHEDULED: no automatic retry.
        await contentPrisma.socialPost.updateMany({
          where: { id: post.id, status: 'SCHEDULED' },
          data: { status: 'FAILED', rejectionReason: `Auto-dispatch error: ${message}` },
        });
        const current = await contentPrisma.socialPost.findUnique({ where: { id: post.id } });
        if (current?.status !== 'FAILED') {
          console.log(`[LinkedInSchedulerJob] Post ${post.id} is ${current?.status ?? 'gone'}; nothing to mark.`);
          continue;
        }

        await contentService.logAudit({
          actor: SCHEDULER_ACTOR,
          action: 'AUTO_DISPATCH_FAILED',
          entity: `SocialPost #${post.id}`,
          details: `Auto-dispatch failed at scheduled time: ${message}`,
          metadata: { error: String(postError) },
          workspace: post.workspace,
        });
        this.notifyNotPublished(current, 'AUTO_DISPATCH_FAILED', current.rejectionReason || message);
      }
    }
  }

  /** Marks a scheduled post FAILED and clears its approval, if it is still scheduled, and tells the team. */
  private static async expire(post: SocialPost, action: string, reason: string) {
    console.warn(`[LinkedInSchedulerJob] Post "${post.title}" (${post.id}): ${reason} Marking FAILED.`);
    const res = await contentPrisma.socialPost.updateMany({
      where: { id: post.id, status: 'SCHEDULED' },
      data: {
        status: 'FAILED',
        approvalSignature: null,
        approvedAt: null,
        approvedBy: null,
        rejectionReason: reason,
      },
    });
    if (res.count === 0) return;

    await contentService.logAudit({
      actor: SCHEDULER_ACTOR,
      action,
      entity: `SocialPost #${post.id}`,
      details: `Post "${post.title}" scheduled for ${post.scheduledFor?.toISOString() ?? 'no time'}: ${reason}`,
      workspace: post.workspace,
    });
    this.notifyNotPublished(post, 'PUBLISH_FAILED', reason);
  }

  /**
   * A post still PUBLISHING long after its lock was taken never finished (the process died or hung). It becomes
   * FAILED, never SCHEDULED again: the platform may have it already, so someone checks before resubmitting.
   */
  private static async releaseStalePublishingLocks(now: Date) {
    const cutoff = new Date(now.getTime() - STALE_PUBLISHING_LOCK_MS);
    const stuck = await contentPrisma.socialPost.findMany({
      where: { status: 'PUBLISHING', updatedAt: { lt: cutoff } },
      take: 50,
    });
    for (const post of stuck) {
      const reason = `Publishing did not finish within ${STALE_PUBLISHING_LOCK_MS / 60000} minutes. It may still have reached ${post.platform}: check there before resubmitting.`;
      const res = await contentPrisma.socialPost.updateMany({
        where: { id: post.id, status: 'PUBLISHING', updatedAt: { lt: cutoff } },
        data: { status: 'FAILED', rejectionReason: reason },
      });
      if (res.count === 0) continue;

      console.warn(`[LinkedInSchedulerJob] Released stale publishing lock of post ${post.id}.`);
      await contentService.logAudit({
        actor: SCHEDULER_ACTOR,
        action: 'STALE_PUBLISHING_LOCK_RELEASED',
        entity: `SocialPost #${post.id}`,
        details: `Post "${post.title}": ${reason}`,
        workspace: post.workspace,
      });
      this.notifyNotPublished(post, 'PUBLISH_FAILED', reason);
    }
  }

  /** In-app notice to the approvers and the post's author that a post was not published. */
  private static notifyNotPublished(post: SocialPost, type: string, reason: string) {
    inboxService
      .notify({
        category: 'APPROVAL',
        type,
        title: 'Post Not Published',
        message: `${post.platform} · "${post.title}": ${reason}`,
        link: '/content',
        workspace: post.workspace,
        entityId: post.id,
        dedupeKey: `${type}:${post.id}:${Date.now()}`,
        roles: ['Approver', 'Marketing'],
        recipients: post.author ? [post.author] : undefined,
      })
      .catch((err) => console.warn('[LinkedInSchedulerJob] Inbox notify warning:', err?.message));
  }
}
