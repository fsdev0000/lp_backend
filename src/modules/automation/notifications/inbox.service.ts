import { automationPrisma } from '../state/transition';
import { loadRecipientLists, NotificationService } from './notification.service';
import { SseStreamManager } from '../../analytics/realtime/sseStreamManager';
import { AuthenticatedCrmUser } from '../../../middleware/crmRoleAuth';
import { crmUsersService } from '../../users/services/crmUsers.service';
import { isLiveProduction } from '../../../config/appEnv';

export type InboxCategory = 'LEAD' | 'APPROVAL' | 'SYSTEM';
export type InboxRole = 'Approver' | 'Marketing' | 'Advisor';

export interface EmailNotificationPayload {
  recipients?: string[];
  cc?: string[];
  subject: string;
  body: string;
  postId?: string | null;
}

export interface NotifyEventInput {
  category: InboxCategory;
  type: string;
  title: string;
  message: string;
  link?: string | null;
  workspace?: string | null;
  entityId?: string | null;
  dedupeKey: string;
  roles?: InboxRole[];
  recipients?: string[];
  email?: EmailNotificationPayload;
}

export class InboxService {
  private static instance: InboxService;
  private notificationService: NotificationService;

  private constructor() {
    this.notificationService = new NotificationService();
  }

  public static getInstance(): InboxService {
    if (!InboxService.instance) {
      InboxService.instance = new InboxService();
    }
    return InboxService.instance;
  }

  /**
   * Resolves list of recipient identifier strings (emails / user IDs)
   * based on the event's target roles and any explicit named recipients.
   * Roles come from Users & roles (active users with the event's brand); the fixed lists in the
   * notification settings are used only when that lookup fails or finds nobody.
   */
  public async resolveRecipients(input: NotifyEventInput): Promise<string[]> {
    const set = new Set<string>();

    if (input.recipients && input.recipients.length > 0) {
      for (const r of input.recipients) {
        if (r && r.trim()) set.add(r.trim().toLowerCase());
      }
    }

    if (input.roles && input.roles.length > 0) {
      // Only Super Admins and Managers can approve (checkCanApprovePostWorkspace); Admins still get system and lead items
      const approverRoles = input.category === 'APPROVAL' ? ['super_admin', 'manager'] : ['super_admin', 'admin', 'manager'];
      const roleMap: Record<InboxRole, string[]> = {
        Approver: approverRoles,
        Marketing: ['user', 'manager', 'admin', 'super_admin'],
        Advisor: ['admin', 'super_admin'],
      };

      // 1. Recipients from Users & Roles in Supabase Auth
      let matchedUsers = 0;
      try {
        const users = await crmUsersService.listUsers();
        for (const u of users) {
          if (u.status !== 'active') continue;

          // Brand/workspace isolation
          if (input.workspace && u.role !== 'super_admin') {
            const hasWs =
              !u.workspaces ||
              u.workspaces.includes('all') ||
              u.workspaces.includes(input.workspace);
            if (!hasWs) continue;
          }

          if (input.roles.some((role) => roleMap[role]?.includes(u.role))) {
            set.add(u.email.toLowerCase());
            matchedUsers++;
          }
        }
      } catch (err: any) {
        console.warn('[InboxService] Failed to load dynamic CRM users for notifications:', err?.message);
      }

      // 2. Fixed list fallback, only when Users & roles gave nobody
      if (matchedUsers === 0) {
        const lists = await loadRecipientLists();
        for (const role of input.roles) {
          if (role === 'Approver') {
            for (const email of lists.approver) set.add(email.toLowerCase());
            if (input.category !== 'APPROVAL') {
              for (const email of lists.admin) set.add(email.toLowerCase());
            }
          } else if (role === 'Marketing') {
            for (const email of lists.editors) set.add(email.toLowerCase());
          } else if (role === 'Advisor') {
            for (const email of lists.approver) set.add(email.toLowerCase());
            for (const email of lists.info) set.add(email.toLowerCase());
          }
        }
      }

      if (input.roles.includes('Approver') && !isLiveProduction()) set.add('developer');
    }

    return Array.from(set);
  }

  /**
   * Single backend entrypoint for all notifications:
   * 1. Resolves recipients.
   * 2. Writes one inbox row per recipient (skipping if recipient already has that dedupeKey).
   * 3. Queues email via NotificationService.enqueue() if email payload is provided.
   * 4. Dispatches SSE notifications_changed (empty payload) to connected CRM clients.
   */
  public async notify(input: NotifyEventInput): Promise<{
    createdCount: number;
    recipients: string[];
    emailQueued: boolean;
  }> {
    const recipients = await this.resolveRecipients(input);
    let createdCount = 0;

    for (const recipient of recipients) {
      try {
        // Same dedupeKey, or the same event (type + entity) still unread: some callers' keys contain
        // Date.now(), so a repeated call would otherwise add a new row every time
        const existing = await automationPrisma.crmInboxNotification.findFirst({
          where: {
            recipient,
            OR: [
              { dedupeKey: input.dedupeKey },
              ...(input.entityId ? [{ type: input.type, entityId: input.entityId, readAt: null }] : []),
            ],
          },
          select: { id: true },
        });

        if (!existing) {
          await automationPrisma.crmInboxNotification.create({
            data: {
              recipient,
              category: input.category,
              type: input.type,
              title: input.title,
              message: input.message,
              link: input.link ?? null,
              workspace: input.workspace ?? null,
              entityId: input.entityId ?? null,
              dedupeKey: input.dedupeKey,
              readAt: null,
            },
          });
          createdCount++;
        }
      } catch (err: any) {
        console.warn(`[InboxService] Error creating notification for recipient=${recipient}:`, err?.message || err);
      }
    }

    let emailQueued = false;
    if (input.email) {
      try {
        const lists = await loadRecipientLists();
        const emailRecipients = input.email.recipients && input.email.recipients.length > 0
          ? input.email.recipients
          : lists.approver;

        await this.notificationService.enqueue({
          type: input.type,
          postId: input.email.postId ?? input.entityId ?? null,
          recipients: emailRecipients,
          cc: input.email.cc ?? [],
          subject: input.email.subject,
          body: input.email.body,
          dedupeKey: input.dedupeKey,
        });
        emailQueued = true;
      } catch (err: any) {
        console.warn(`[InboxService] Error enqueuing email for dedupeKey=${input.dedupeKey}:`, err?.message || err);
      }
    }

    // Ping the CRM bell to refetch without sending personal details on the public stream
    if (createdCount > 0) {
      try {
        SseStreamManager.getInstance().broadcastNotificationsChanged();
      } catch (sseErr: any) {
        console.warn('[InboxService] Error broadcasting SSE notifications_changed:', sseErr?.message);
      }
    }

    return {
      createdCount,
      recipients,
      emailQueued,
    };
  }

  /**
   * Builds the candidate recipient keys matching the authenticated CRM user.
   */
  public getUserRecipientKeys(user: AuthenticatedCrmUser): string[] {
    const keys = new Set<string>();
    if (user.email) keys.add(user.email.toLowerCase().trim());
    if (user.id) keys.add(user.id.toLowerCase().trim());

    return Array.from(keys);
  }

  /**
   * Lists the caller's newest notifications with read/unread state.
   */
  public async listUserNotifications(
    user: AuthenticatedCrmUser,
    options: { limit?: number; category?: string } = {}
  ) {
    const limit = Math.min(Math.max(options.limit || 50, 1), 100);
    const recipientKeys = this.getUserRecipientKeys(user);

    const where: any = {
      recipient: { in: recipientKeys },
    };

    if (options.category && ['LEAD', 'APPROVAL', 'SYSTEM'].includes(options.category.toUpperCase())) {
      where.category = options.category.toUpperCase();
    }

    // Brand / workspace isolation: Managers and staff only see notifications belonging to their workspaces
    if (
      user.role !== 'super_admin' &&
      Array.isArray(user.workspaces) &&
      user.workspaces.length > 0 &&
      !user.workspaces.includes('all')
    ) {
      where.OR = [
        { workspace: null },
        { workspace: { in: user.workspaces } },
      ];
    }

    const items = await automationPrisma.crmInboxNotification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return items.map((item) => ({
      id: item.id,
      category: item.category,
      type: item.type,
      title: item.title,
      message: item.message,
      createdAt: item.createdAt.toISOString(),
      read: item.readAt !== null,
      link: item.link,
      workspace: item.workspace,
      entityId: item.entityId,
    }));
  }

  /**
   * Marks a single notification as read.
   * Returns true if updated; returns false if not found or belongs to another user.
   */
  public async markAsRead(id: string, user: AuthenticatedCrmUser): Promise<boolean> {
    const recipientKeys = this.getUserRecipientKeys(user);

    const item = await automationPrisma.crmInboxNotification.findFirst({
      where: {
        id,
        recipient: { in: recipientKeys },
      },
    });

    if (!item) return false;

    if (!item.readAt) {
      await automationPrisma.crmInboxNotification.update({
        where: { id: item.id },
        data: { readAt: new Date() },
      });
    }

    return true;
  }

  /**
   * Marks all unread notifications for the caller as read.
   */
  public async markAllAsRead(user: AuthenticatedCrmUser): Promise<number> {
    const recipientKeys = this.getUserRecipientKeys(user);

    const result = await automationPrisma.crmInboxNotification.updateMany({
      where: {
        recipient: { in: recipientKeys },
        readAt: null,
      },
      data: {
        readAt: new Date(),
      },
    });

    return result.count;
  }

  /**
   * Nightly cleanup job: deletes notifications older than 90 days.
   */
  public async deleteOldNotifications(retentionDays = 90): Promise<number> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - retentionDays);

    const result = await automationPrisma.crmInboxNotification.deleteMany({
      where: {
        createdAt: { lt: cutoff },
      },
    });

    console.log(`[InboxService] Cleaned up ${result.count} inbox notifications older than ${retentionDays} days.`);
    return result.count;
  }
}

export const inboxService = InboxService.getInstance();

export interface NotificationRetentionResult {
  skipped: boolean;
  inbox: number;
  outbox: number;
  usedPasswordTokens: number;
}

/**
 * Daily retention for notification data that otherwise only grows: CRM bell rows, sent/failed outbox
 * emails (crm_notifications; PENDING rows are kept) and used password-link markers (crm_used_pw_* in
 * SystemConfig; those Supabase links expire within a week, so old markers can't be replayed).
 * Runs only on the live backend, because every environment shares the database.
 */
export async function runNotificationRetention(retentionDays = 90): Promise<NotificationRetentionResult> {
  if (!isLiveProduction()) {
    return { skipped: true, inbox: 0, outbox: 0, usedPasswordTokens: 0 };
  }

  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

  const inbox = await inboxService.deleteOldNotifications(retentionDays);
  const outbox = await automationPrisma.notification.deleteMany({
    where: { createdAt: { lt: cutoff }, status: { not: 'PENDING' } },
  });
  const usedPasswordTokens = await automationPrisma.systemConfig.deleteMany({
    where: { key: { startsWith: 'crm_used_pw_' }, updatedAt: { lt: cutoff } },
  });

  console.log(
    `[NotificationRetention] Deleted ${outbox.count} outbox emails and ${usedPasswordTokens.count} used password-link markers older than ${retentionDays} days.`
  );
  return { skipped: false, inbox, outbox: outbox.count, usedPasswordTokens: usedPasswordTokens.count };
}

