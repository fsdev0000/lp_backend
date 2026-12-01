import { createHash, randomUUID } from 'crypto';
import { createClient } from '@supabase/supabase-js';
import {
  getSupabaseClient,
  getSupabaseUrl,
  getSupabaseServiceKey,
} from '../../../services/supabaseStorageService';
import {
  ALL_WORKSPACES,
  AuthenticatedCrmUser,
  CanonicalCrmRole,
  cleanWorkspacesForRole,
  hasCrmRole,
  isSupabaseUserDeactivated,
  mapEmailAndRoleToCrmRole,
  setLiveUserOverride,
  VerifiedSupabaseUser,
} from '../../../middleware/crmRoleAuth';
import {
  generateCrmSessionToken,
  restoreUserSessions,
  revokeUserSessions,
} from '../../../utils/sessionToken';
import { contentPrisma } from '../../content/services/content.service';
import { sendSmtpEmail } from '../../automation/notifications/smtpDispatcher';

export type CrmUserStatus = 'active' | 'invited' | 'deactivated';

export interface CrmManagedUser {
  id: string;
  email: string;
  name: string;
  role: CanonicalCrmRole;
  workspaces: string[];
  status: CrmUserStatus;
  lastSignInAt: string | null;
  invitedAt: string | null;
  createdAt: string;
}

const VALID_ROLES: CanonicalCrmRole[] = ['super_admin', 'admin', 'manager', 'user'];
const EMAIL_REGEX = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/** Single-use password link token hashes so a used link cannot set a password a second time. */
const usedPasswordTokenHashes = new Set<string>();

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

async function isPasswordTokenUsed(tokenHash: string): Promise<boolean> {
  if (usedPasswordTokenHashes.has(tokenHash)) return true;
  if (process.env.NODE_ENV === 'test') return false;
  try {
    const row = await contentPrisma.systemConfig.findUnique({
      where: { key: `crm_used_pw_${tokenHash}` },
    });
    if (row) {
      usedPasswordTokenHashes.add(tokenHash);
      return true;
    }
  } catch {}
  return false;
}

async function markPasswordTokenUsed(tokenHash: string): Promise<void> {
  usedPasswordTokenHashes.add(tokenHash);
  if (process.env.NODE_ENV === 'test') return;
  try {
    await contentPrisma.systemConfig.upsert({
      where: { key: `crm_used_pw_${tokenHash}` },
      update: { value: new Date().toISOString(), updatedAt: new Date() },
      create: { key: `crm_used_pw_${tokenHash}`, value: new Date().toISOString(), updatedAt: new Date() },
    });
  } catch {}
}

function escapeHtml(str?: string | null): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function createCrmHttpError(
  statusCode: number,
  message: string,
  code?: string
): Error & { statusCode: number; code?: string } {
  const err = new Error(message) as Error & { statusCode: number; code?: string };
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

/**
 * Base of the invitation and password-reset links: always the configured CRM (CRM_BASE_URL), never the request's
 * Origin, so a link can't be pointed at another site with the token in it. The argument is ignored.
 */
export function resolveCrmOrigin(_originHeader?: string): string {
  return (process.env.CRM_BASE_URL || 'https://social.leadersperformance.ae').trim().replace(/\/$/, '');
}

const USERS_CACHE_MS = 60_000;

const SUPER_ADMIN_LOCK_KEY = 'crm_super_admin_change_lock';
const SUPER_ADMIN_LOCK_TTL_MS = 30_000;
const SUPER_ADMIN_LOCK_WAIT_MS = 10_000;

/**
 * Runs a change that can remove an active Super Admin while holding a lock row in the shared database, so the
 * "at least one Super Admin" check and its write can't interleave with another such change on any instance.
 */
async function withSuperAdminChangeLock<T>(change: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === 'test') return change();
  const lockValue = `${Date.now() + SUPER_ADMIN_LOCK_TTL_MS}:${randomUUID()}`;
  const deadline = Date.now() + SUPER_ADMIN_LOCK_WAIT_MS;
  for (;;) {
    try {
      await contentPrisma.systemConfig.create({
        data: { key: SUPER_ADMIN_LOCK_KEY, value: lockValue, updatedAt: new Date() },
      });
      break;
    } catch (err: any) {
      if (err?.code !== 'P2002') {
        throw createCrmHttpError(503, 'Couldn’t check the Super Admins right now. Try again in a moment.');
      }
    }
    // Held by another change: take over a lock whose holder died, else wait for it.
    const held = await contentPrisma.systemConfig
      .findUnique({ where: { key: SUPER_ADMIN_LOCK_KEY } })
      .catch(() => null);
    if (held && Number(held.value.split(':')[0]) < Date.now()) {
      await contentPrisma.systemConfig
        .deleteMany({ where: { key: SUPER_ADMIN_LOCK_KEY, value: held.value } })
        .catch(() => {});
    } else if (Date.now() > deadline) {
      throw createCrmHttpError(409, 'Another access change is in progress. Try again in a moment.', 'CHANGE_IN_PROGRESS');
    } else if (held) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  try {
    return await change();
  } finally {
    await contentPrisma.systemConfig
      .deleteMany({ where: { key: SUPER_ADMIN_LOCK_KEY, value: lockValue } })
      .catch(() => {});
  }
}

export class CrmUsersService {
  private usersCache: { at: number; users: CrmManagedUser[] } | null = null;

  private forgetUsersCache(): void {
    this.usersCache = null;
  }

  /**
   * Maps a raw Supabase Auth user record into the CrmManagedUser contract.
   */
  public toManagedUser(u: VerifiedSupabaseUser): CrmManagedUser {
    const email = (u.email || '').trim().toLowerCase();
    const rawRole = String(u.app_metadata?.role || 'user');
    const roleVersion = u.app_metadata?.roleVersion;
    const role = mapEmailAndRoleToCrmRole(email, rawRole, roleVersion);
    const hasExplicitWorkspaces = Array.isArray(u.app_metadata?.workspaces);
    const workspaces = cleanWorkspacesForRole(
      role,
      u.app_metadata?.workspaces,
      !hasExplicitWorkspaces && roleVersion !== 2
    );

    const name =
      (u.app_metadata?.name as string) ||
      (u.user_metadata?.full_name as string) ||
      (u.user_metadata?.name as string) ||
      (u.user_metadata?.display_name as string) ||
      (email ? email.split('@')[0] : 'CRM User');

    let status: CrmUserStatus = 'active';
    if (isSupabaseUserDeactivated(u)) {
      status = 'deactivated';
    } else if (
      u.app_metadata?.status === 'invited' ||
      (!u.last_sign_in_at && u.invited_at && !u.app_metadata?.password_set)
    ) {
      status = 'invited';
    }

    const lastSignInAt = u.last_sign_in_at || null;
    const invitedAt = (u.app_metadata?.invitedAt as string) || u.invited_at || null;
    const createdAt = u.created_at || new Date().toISOString();

    const managed: CrmManagedUser = {
      id: u.id,
      email,
      name,
      role,
      workspaces,
      status,
      lastSignInAt,
      invitedAt,
      createdAt,
    };

    // Keep live override synchronized
    setLiveUserOverride({
      id: managed.id,
      email: managed.email,
      name: managed.name,
      role: managed.role,
      workspaces: managed.workspaces,
      status: managed.status,
    });

    return managed;
  }

  /**
   * Lists the CRM users (accounts with a CRM role) across all Supabase Auth pages. Read-only callers such as
   * notifications get a list up to a minute old; `fresh` reads Supabase now.
   */
  public async listUsers(fresh = false): Promise<CrmManagedUser[]> {
    if (!fresh && this.usersCache && Date.now() - this.usersCache.at < USERS_CACHE_MS) {
      return [...this.usersCache.users];
    }
    const supabase = await getSupabaseClient();
    const allRawUsers: VerifiedSupabaseUser[] = [];
    let page = 1;
    const perPage = 200;

    while (true) {
      const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
      if (error) {
        throw createCrmHttpError(500, `Failed to list users: ${error.message}`);
      }
      const batch = (data?.users || []) as VerifiedSupabaseUser[];
      allRawUsers.push(...batch);
      if (batch.length < perPage) break;
      page++;
    }

    const users = allRawUsers
      .filter((u) => Boolean(u.email) && hasCrmRole(u))
      .map((u) => this.toManagedUser(u))
      .sort((a, b) => {
        const rank: Record<CanonicalCrmRole, number> = {
          super_admin: 3,
          admin: 2,
          manager: 1,
          user: 0,
        };
        if (rank[b.role] !== rank[a.role]) return rank[b.role] - rank[a.role];
        return a.name.localeCompare(b.name);
      });
    this.usersCache = { at: Date.now(), users };
    return [...users];
  }

  /**
   * Fetches a single CRM user by ID from Supabase Auth.
   */
  public async getUserById(id: string): Promise<{ raw: VerifiedSupabaseUser; managed: CrmManagedUser }> {
    const supabase = await getSupabaseClient();
    const { data, error } = await supabase.auth.admin.getUserById(id);
    // Other accounts in the shared Supabase project aren't CRM users (B50).
    if (error || !data?.user || !hasCrmRole(data.user as VerifiedSupabaseUser)) {
      throw createCrmHttpError(404, 'User not found.');
    }
    const raw = data.user as VerifiedSupabaseUser;
    return { raw, managed: this.toManagedUser(raw) };
  }

  /**
   * Enforces role & self-modification rules:
   * 1. Only super_admin and admin may manage users (403).
   * 2. Nobody can edit or deactivate themselves (403).
   * 3. An admin cannot manage or assign super_admin (403).
   */
  private assertActorPermission(
    actor: AuthenticatedCrmUser,
    target: CrmManagedUser | null,
    newRole?: CanonicalCrmRole
  ): void {
    if (actor.role !== 'super_admin' && actor.role !== 'admin') {
      throw createCrmHttpError(403, 'Only Super Admins and Admins manage users.', 'FORBIDDEN_ROLE');
    }
    if (
      target &&
      (target.id === actor.id || target.email.toLowerCase() === actor.email.toLowerCase())
    ) {
      throw createCrmHttpError(
        403,
        'You can’t change your own access. Ask another admin.',
        'SELF_MODIFICATION_FORBIDDEN'
      );
    }
    if (
      actor.role === 'admin' &&
      (target?.role === 'super_admin' || newRole === 'super_admin')
    ) {
      throw createCrmHttpError(
        403,
        'Only a Super Admin can manage Super Admins.',
        'SUPER_ADMIN_REQUIRED'
      );
    }
  }

  private validateAndCleanWorkspaces(
    role: CanonicalCrmRole,
    rawWorkspaces: unknown
  ): string[] {
    if (role === 'super_admin' || role === 'admin') {
      return [...ALL_WORKSPACES];
    }
    const cleaned = cleanWorkspacesForRole(role, rawWorkspaces, false);
    if (cleaned.length === 0) {
      throw createCrmHttpError(400, 'Pick at least one workspace.', 'INVALID_WORKSPACES');
    }
    return cleaned;
  }

  private async countActiveSuperAdmins(): Promise<number> {
    const users = await this.listUsers(true);
    return users.filter((u) => u.role === 'super_admin' && u.status === 'active').length;
  }

  /**
   * Records a user management action in SocialAuditLog (shown on the CRM Activity Log page).
   */
  public async logUserActivity(params: {
    actor: string;
    action: string;
    entity: string;
    details: string;
    ipAddress?: string;
    metadata?: Record<string, any>;
  }): Promise<void> {
    try {
      await contentPrisma.socialAuditLog.create({
        data: {
          actor: params.actor,
          action: params.action,
          entity: params.entity,
          details: params.details,
          ipAddress: params.ipAddress || null,
          metadata: params.metadata || {},
        },
      });
    } catch (err: any) {
      console.warn('[CrmUsersService] Activity log notice:', err?.message);
    }
  }

  /**
   * Invites a new user to the Social CRM.
   */
  public async inviteUser(
    actor: AuthenticatedCrmUser,
    input: { email?: string; name?: string; role?: string; workspaces?: unknown },
    crmOrigin: string,
    ipAddress?: string
  ): Promise<CrmManagedUser> {
    const email = (input.email || '').trim().toLowerCase();
    if (!email || !EMAIL_REGEX.test(email)) {
      throw createCrmHttpError(400, 'Enter a valid email address.', 'INVALID_EMAIL');
    }

    const rawRole = (input.role || '').trim().toLowerCase() as CanonicalCrmRole;
    if (!VALID_ROLES.includes(rawRole)) {
      throw createCrmHttpError(400, 'Pick a role.', 'INVALID_ROLE');
    }

    this.assertActorPermission(actor, null, rawRole);
    const workspaces = this.validateAndCleanWorkspaces(rawRole, input.workspaces);
    const name = (input.name || '').trim() || email.split('@')[0];

    const existingUsers = await this.listUsers(true);
    if (existingUsers.some((u) => u.email.toLowerCase() === email)) {
      throw createCrmHttpError(409, `${email} already has an account.`, 'DUPLICATE_EMAIL');
    }

    const supabase = await getSupabaseClient();
    const redirectTo = `${crmOrigin}/set-password`;
    const nowIso = new Date().toISOString();

    let createdUser: VerifiedSupabaseUser | null = null;
    let emailSent = false;

    // 1. Try inviteUserByEmail
    const inviteRes = await supabase.auth.admin.inviteUserByEmail(email, {
      data: { name, full_name: name },
      redirectTo,
    });

    if (!inviteRes.error && inviteRes.data?.user) {
      createdUser = inviteRes.data.user as VerifiedSupabaseUser;
      emailSent = true;
    } else {
      // Fallback: if Supabase's built-in email limit was hit, generate the invite link and send via SMTP
      const linkRes = await supabase.auth.admin.generateLink({
        type: 'invite',
        email,
        options: {
          data: { name, full_name: name },
          redirectTo,
        },
      });

      if (linkRes.error || !linkRes.data?.user) {
        const msg = inviteRes.error?.message || linkRes.error?.message || 'Failed to invite user';
        if (msg.toLowerCase().includes('already')) {
          throw createCrmHttpError(409, `${email} already has an account.`, 'DUPLICATE_EMAIL');
        }
        throw createCrmHttpError(500, msg);
      }

      createdUser = linkRes.data.user as VerifiedSupabaseUser;
      const actionLink = linkRes.data.properties?.action_link;
      if (actionLink) {
        emailSent = await this.sendInviteEmailViaSmtp(email, name, rawRole, actionLink).catch(() => false);
      }
    }

    // 2. Persist authoritative app_metadata (role, workspaces, name, status: 'invited', roleVersion: 2)
    const { data: updatedData, error: updateErr } = await supabase.auth.admin.updateUserById(
      createdUser.id,
      {
        app_metadata: {
          ...(createdUser.app_metadata || {}),
          name,
          role: rawRole,
          workspaces,
          status: 'invited',
          deactivated: false,
          password_set: false,
          invitedAt: nowIso,
          roleVersion: 2,
        },
        user_metadata: {
          ...(createdUser.user_metadata || {}),
          name,
          full_name: name,
        },
      }
    );

    if (updateErr || !updatedData?.user) {
      throw createCrmHttpError(500, updateErr?.message || 'Failed to save user role metadata');
    }

    this.forgetUsersCache();
    const managed = this.toManagedUser(updatedData.user as VerifiedSupabaseUser);

    await this.logUserActivity({
      actor: `${actor.name} (${actor.email})`,
      action: 'USER_INVITED',
      entity: `${managed.name} (${managed.email})`,
      details: `Invited ${managed.name} (${managed.email}) as ${managed.role} for workspaces [${managed.workspaces.join(', ')}]`,
      ipAddress,
      metadata: {
        actorId: actor.id,
        targetUserId: managed.id,
        role: managed.role,
        workspaces: managed.workspaces,
      },
    });

    // The account is saved as invited (so "Resend invitation" works), but say that no email went out (B49).
    if (!emailSent) {
      throw createCrmHttpError(
        502,
        `${managed.email} is saved as invited, but the invitation email couldn’t be sent. Try “Resend invitation” in a moment.`,
        'INVITE_EMAIL_NOT_SENT'
      );
    }

    return managed;
  }

  /**
   * Changes a user's role and/or assigned workspaces.
   */
  public async updateUserAccess(
    actor: AuthenticatedCrmUser,
    targetId: string,
    input: { role?: string; workspaces?: unknown },
    ipAddress?: string
  ): Promise<CrmManagedUser> {
    const { raw, managed: target } = await this.getUserById(targetId);

    const newRole: CanonicalCrmRole =
      input.role !== undefined
        ? (String(input.role).trim().toLowerCase() as CanonicalCrmRole)
        : target.role;

    if (!VALID_ROLES.includes(newRole)) {
      throw createCrmHttpError(400, 'Pick a role.', 'INVALID_ROLE');
    }

    this.assertActorPermission(actor, target, newRole);

    const demotesActiveSuperAdmin =
      target.role === 'super_admin' &&
      newRole !== 'super_admin' &&
      target.status === 'active';

    const writeAccess = async () => {
      if (demotesActiveSuperAdmin) {
        const activeSupers = await this.countActiveSuperAdmins();
        if (activeSupers <= 1) {
          throw createCrmHttpError(
            409,
            'The CRM needs at least one active Super Admin.',
            'LAST_SUPER_ADMIN'
          );
        }
      }

      const newWorkspaces = this.validateAndCleanWorkspaces(
        newRole,
        input.workspaces !== undefined ? input.workspaces : target.workspaces
      );

      const supabase = await getSupabaseClient();
      return supabase.auth.admin.updateUserById(target.id, {
        app_metadata: {
          ...(raw.app_metadata || {}),
          role: newRole,
          workspaces: newWorkspaces,
          roleVersion: 2,
        },
      });
    };

    // The last-Super-Admin check and the write run under one lock (B61).
    const { data, error } = demotesActiveSuperAdmin
      ? await withSuperAdminChangeLock(writeAccess)
      : await writeAccess();

    if (error || !data?.user) {
      throw createCrmHttpError(500, error?.message || 'Failed to update user access');
    }

    this.forgetUsersCache();
    const updated = this.toManagedUser(data.user as VerifiedSupabaseUser);

    await this.logUserActivity({
      actor: `${actor.name} (${actor.email})`,
      action: 'USER_ACCESS_UPDATED',
      entity: `${updated.name} (${updated.email})`,
      details: `Changed access for ${updated.name} (${updated.email}): role ${target.role} → ${updated.role}; workspaces [${target.workspaces.join(', ')}] → [${updated.workspaces.join(', ')}]`,
      ipAddress,
      metadata: {
        actorId: actor.id,
        targetUserId: updated.id,
        oldRole: target.role,
        newRole: updated.role,
        oldWorkspaces: target.workspaces,
        newWorkspaces: updated.workspaces,
      },
    });

    return updated;
  }

  /**
   * Deactivates a user, bans their Supabase account ('876000h'), and immediately revokes all open sessions.
   */
  public async deactivateUser(
    actor: AuthenticatedCrmUser,
    targetId: string,
    ipAddress?: string
  ): Promise<CrmManagedUser> {
    const { raw, managed: target } = await this.getUserById(targetId);
    this.assertActorPermission(actor, target);

    const deactivatesActiveSuperAdmin = target.role === 'super_admin' && target.status === 'active';

    const writeDeactivation = async () => {
      if (deactivatesActiveSuperAdmin) {
        const activeSupers = await this.countActiveSuperAdmins();
        if (activeSupers <= 1) {
          throw createCrmHttpError(
            409,
            'The CRM needs at least one active Super Admin.',
            'LAST_SUPER_ADMIN'
          );
        }
      }

      const supabase = await getSupabaseClient();
      return supabase.auth.admin.updateUserById(target.id, {
        ban_duration: '876000h',
        app_metadata: {
          ...(raw.app_metadata || {}),
          role: target.role,
          workspaces: target.workspaces,
          status: 'deactivated',
          deactivated: true,
          roleVersion: 2,
        },
      });
    };

    // The last-Super-Admin check and the write run under one lock (B61).
    const { data, error } = deactivatesActiveSuperAdmin
      ? await withSuperAdminChangeLock(writeDeactivation)
      : await writeDeactivation();

    if (error || !data?.user) {
      throw createCrmHttpError(500, error?.message || 'Failed to deactivate user');
    }

    await revokeUserSessions(target.id, target.email);
    this.forgetUsersCache();
    const updated = this.toManagedUser(data.user as VerifiedSupabaseUser);

    await this.logUserActivity({
      actor: `${actor.name} (${actor.email})`,
      action: 'USER_DEACTIVATED',
      entity: `${updated.name} (${updated.email})`,
      details: `Deactivated ${updated.name} (${updated.email}) [role: ${updated.role}]`,
      ipAddress,
      metadata: {
        actorId: actor.id,
        targetUserId: updated.id,
        previousStatus: target.status,
      },
    });

    return updated;
  }

  /**
   * Reactivates a deactivated user ('ban_duration: none').
   */
  public async reactivateUser(
    actor: AuthenticatedCrmUser,
    targetId: string,
    ipAddress?: string
  ): Promise<CrmManagedUser> {
    const { raw, managed: target } = await this.getUserById(targetId);
    this.assertActorPermission(actor, target);

    const restoredStatus: CrmUserStatus =
      raw.last_sign_in_at || raw.app_metadata?.password_set ? 'active' : 'invited';

    const supabase = await getSupabaseClient();
    const { data, error } = await supabase.auth.admin.updateUserById(target.id, {
      ban_duration: 'none',
      app_metadata: {
        ...(raw.app_metadata || {}),
        role: target.role,
        workspaces: target.workspaces,
        status: restoredStatus,
        deactivated: false,
        roleVersion: 2,
      },
    });

    if (error || !data?.user) {
      throw createCrmHttpError(500, error?.message || 'Failed to reactivate user');
    }

    // Sessions come back only once Supabase has the account active again (B60).
    await restoreUserSessions(target.id, target.email);
    this.forgetUsersCache();
    const updated = this.toManagedUser(data.user as VerifiedSupabaseUser);

    await this.logUserActivity({
      actor: `${actor.name} (${actor.email})`,
      action: 'USER_REACTIVATED',
      entity: `${updated.name} (${updated.email})`,
      details: `Reactivated ${updated.name} (${updated.email}) [role: ${updated.role}, status: ${updated.status}]`,
      ipAddress,
      metadata: {
        actorId: actor.id,
        targetUserId: updated.id,
        restoredStatus: updated.status,
      },
    });

    return updated;
  }

  /**
   * Resends an invitation email to an invited user.
   */
  public async resendInvite(
    actor: AuthenticatedCrmUser,
    targetId: string,
    crmOrigin: string,
    ipAddress?: string
  ): Promise<CrmManagedUser> {
    const { raw, managed: target } = await this.getUserById(targetId);
    this.assertActorPermission(actor, target);

    if (target.status !== 'invited') {
      throw createCrmHttpError(409, 'Only invited people get a new invitation.', 'NOT_INVITED');
    }

    const supabase = await getSupabaseClient();
    const redirectTo = `${crmOrigin}/set-password`;
    const nowIso = new Date().toISOString();

    const inviteRes = await supabase.auth.admin.inviteUserByEmail(target.email, {
      data: { name: target.name, full_name: target.name },
      redirectTo,
    });
    let emailSent = !inviteRes.error;

    if (inviteRes.error) {
      // Generate fresh invite/magic link and send via SMTP
      const linkRes = await supabase.auth.admin.generateLink({
        type: 'invite',
        email: target.email,
        options: {
          data: { name: target.name, full_name: target.name },
          redirectTo,
        },
      });
      const actionLink = linkRes.data?.properties?.action_link;
      if (actionLink) {
        emailSent = await this.sendInviteEmailViaSmtp(
          target.email,
          target.name,
          target.role,
          actionLink
        ).catch(() => false);
      }
    }

    // No email went out: say so, and keep the previous invitation date (B49).
    if (!emailSent) {
      throw createCrmHttpError(
        502,
        `The invitation email to ${target.email} couldn’t be sent. Try again in a moment.`,
        'INVITE_EMAIL_NOT_SENT'
      );
    }

    const { data, error } = await supabase.auth.admin.updateUserById(target.id, {
      app_metadata: {
        ...(raw.app_metadata || {}),
        invitedAt: nowIso,
        status: 'invited',
        roleVersion: 2,
      },
    });

    if (error || !data?.user) {
      throw createCrmHttpError(500, error?.message || 'Failed to update invitation timestamp');
    }

    this.forgetUsersCache();
    const updated = this.toManagedUser(data.user as VerifiedSupabaseUser);

    await this.logUserActivity({
      actor: `${actor.name} (${actor.email})`,
      action: 'USER_INVITE_RESENT',
      entity: `${updated.name} (${updated.email})`,
      details: `Resent invitation email to ${updated.name} (${updated.email})`,
      ipAddress,
      metadata: {
        actorId: actor.id,
        targetUserId: updated.id,
        invitedAt: nowIso,
      },
    });

    return updated;
  }

  /**
   * Sends a password reset link ("Forgot password"). Always resolves without throwing
   * so unknown addresses do not reveal account existence.
   */
  public async sendForgotPasswordEmail(email: string, crmOrigin: string): Promise<void> {
    const cleanEmail = (email || '').trim().toLowerCase();
    if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) return;

    try {
      const users = await this.listUsers();
      const matched = users.find((u) => u.email.toLowerCase() === cleanEmail);
      if (!matched || matched.status === 'deactivated') {
        return;
      }

      const supabaseUrl = getSupabaseUrl();
      const serviceKey = await getSupabaseServiceKey();
      if (!supabaseUrl || !serviceKey) return;

      const redirectTo = `${crmOrigin}/set-password`;
      const isolatedClient = createClient(supabaseUrl, serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });

      const resetRes = await isolatedClient.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo,
      });

      if (resetRes.error) {
        const supabase = await getSupabaseClient();
        const linkRes = await supabase.auth.admin.generateLink({
          type: 'recovery',
          email: cleanEmail,
          options: { redirectTo },
        });
        const actionLink = linkRes.data?.properties?.action_link;
        const sent = actionLink
          ? await this.sendResetEmailViaSmtp(cleanEmail, matched.name, actionLink).catch(() => false)
          : false;
        // The caller always answers 200 (no account enumeration); log so a lost reset email can be traced.
        if (!sent) console.warn('[CrmUsersService] Password reset email could not be sent.');
      }
    } catch {
      // Never leak errors to caller
    }
  }

  /**
   * Validates password strength: at least 10 characters, containing at least 1 letter and 1 number.
   */
  public validatePasswordStrength(password?: string): string | null {
    if (!password || typeof password !== 'string' || password.length < 10) {
      return 'Password must be at least 10 characters long.';
    }
    if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
      return 'Password must include at least one letter and one number.';
    }
    return null;
  }

  /**
   * Sets a user's password using an invitation or recovery accessToken, activates an invited user,
   * and returns `{ user, token }` ready for immediate CRM sign-in.
   */
  public async setPasswordWithToken(
    input: { accessToken?: string; password?: string },
    ipAddress?: string
  ): Promise<{
    user: {
      id: string;
      email: string;
      name: string;
      role: CanonicalCrmRole;
      workspaces: string[];
      roleVersion: 2;
    };
    token: string;
  }> {
    const accessToken = (input.accessToken || '').trim();
    if (!accessToken) {
      throw createCrmHttpError(
        401,
        'This link has expired or was already used. Ask for a new one.',
        'INVALID_TOKEN'
      );
    }

    const pwError = this.validatePasswordStrength(input.password);
    if (pwError) {
      throw createCrmHttpError(400, pwError, 'WEAK_PASSWORD');
    }

    const tokenHash = hashToken(accessToken);
    const alreadyUsed = await isPasswordTokenUsed(tokenHash);
    if (alreadyUsed) {
      throw createCrmHttpError(
        401,
        'This link has expired or was already used. Ask for a new one.',
        'TOKEN_ALREADY_USED'
      );
    }

    const supabase = await getSupabaseClient();
    const { data: userData, error: userErr } = await supabase.auth.getUser(accessToken);
    if (userErr || !userData?.user) {
      throw createCrmHttpError(
        401,
        'This link has expired or was already used. Ask for a new one.',
        'INVALID_TOKEN'
      );
    }

    const rawUser = userData.user as VerifiedSupabaseUser;
    if (isSupabaseUserDeactivated(rawUser)) {
      throw createCrmHttpError(
        401,
        'This account is deactivated. Ask an admin to reactivate it.',
        'ACCOUNT_DEACTIVATED'
      );
    }

    // Only people invited through Users & roles (a CRM role is set) may set a CRM password (B16).
    if (!hasCrmRole(rawUser)) {
      throw createCrmHttpError(
        403,
        'This account isn’t set up for the Social CRM. Ask an admin to invite you.',
        'NOT_INVITED'
      );
    }

    // Allow set-password only for recovery or invite sessions (never normal login sessions)
    const parts = accessToken.split('.');
    if (parts.length === 3) {
      try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        const amr = payload.amr || [];
        const methods = Array.isArray(amr) ? amr.map((m: any) => (typeof m === 'string' ? m : m?.method)) : [];
        const isRecoveryOrInvite =
          methods.includes('recovery') ||
          methods.includes('invite') ||
          methods.includes('magiclink') ||
          methods.includes('email/otp');

        if (!isRecoveryOrInvite) {
          throw createCrmHttpError(
            400,
            'Standard login sessions cannot be used to set or reset passwords. Please use an invitation or password reset link.',
            'INVALID_TOKEN_TYPE'
          );
        }
      } catch (tokenParseErr: any) {
        if (tokenParseErr?.statusCode) throw tokenParseErr;
        throw createCrmHttpError(
          400,
          'Standard login sessions cannot be used to set or reset passwords. Please use an invitation or password reset link.',
          'INVALID_TOKEN_TYPE'
        );
      }
    } else if (accessToken.toLowerCase().includes('login') || accessToken.toLowerCase().includes('password')) {
      throw createCrmHttpError(
        400,
        'Standard login sessions cannot be used to set or reset passwords. Please use an invitation or password reset link.',
        'INVALID_TOKEN_TYPE'
      );
    }

    const managedBefore = this.toManagedUser(rawUser);

    const { data: updatedData, error: updateErr } = await supabase.auth.admin.updateUserById(
      rawUser.id,
      {
        password: input.password!,
        email_confirm: true,
        app_metadata: {
          ...(rawUser.app_metadata || {}),
          name: managedBefore.name,
          role: managedBefore.role,
          workspaces: managedBefore.workspaces,
          status: 'active',
          deactivated: false,
          password_set: true,
          roleVersion: 2,
        },
      }
    );

    if (updateErr || !updatedData?.user) {
      throw createCrmHttpError(500, updateErr?.message || 'Failed to update password');
    }

    await markPasswordTokenUsed(tokenHash);
    this.forgetUsersCache();
    const managed = this.toManagedUser(updatedData.user as VerifiedSupabaseUser);

    const sessionToken = generateCrmSessionToken({
      id: managed.id,
      email: managed.email,
      name: managed.name,
      role: managed.role,
      workspaces: managed.workspaces,
      roleVersion: 2,
    });

    await this.logUserActivity({
      actor: `${managed.name} (${managed.email})`,
      action: 'USER_PASSWORD_SET',
      entity: `${managed.name} (${managed.email})`,
      details: `Password set and account activated for ${managed.name} (${managed.email})`,
      ipAddress,
      metadata: {
        userId: managed.id,
        role: managed.role,
      },
    });

    return {
      user: {
        id: managed.id,
        email: managed.email,
        name: managed.name,
        role: managed.role,
        workspaces: managed.workspaces,
        roleVersion: 2,
      },
      token: sessionToken,
    };
  }

  private async sendInviteEmailViaSmtp(
    email: string,
    name: string,
    role: string,
    actionLink: string
  ): Promise<boolean> {
    const safeName = escapeHtml(name);
    return sendSmtpEmail({
      to: email,
      subject: 'You are invited to Leaders Performance Social CRM',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
          <h2 style="margin-top: 0;">Welcome to Leaders Performance Social CRM</h2>
          <p>Hello ${safeName},</p>
          <p>You have been invited to join the Leaders Performance Social CRM with the role <strong>${escapeHtml(role.replace('_', ' '))}</strong>.</p>
          <p style="margin: 24px 0;">
            <a href="${actionLink}" style="background-color: #111827; color: #ffffff; padding: 12px 20px; border-radius: 6px; text-decoration: none; font-weight: 600;">
              Set Your Password &amp; Sign In
            </a>
          </p>
          <p style="font-size: 12px; color: #6b7280;">If the button doesn't open, copy and paste this link: ${actionLink}</p>
        </div>
      `,
    });
  }

  private async sendResetEmailViaSmtp(
    email: string,
    name: string,
    actionLink: string
  ): Promise<boolean> {
    const safeName = escapeHtml(name);
    return sendSmtpEmail({
      to: email,
      subject: 'Reset your Leaders Performance Social CRM password',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
          <h2 style="margin-top: 0;">Reset Your Password</h2>
          <p>Hello ${safeName},</p>
          <p>Click the button below to choose a new password for your Leaders Performance Social CRM account.</p>
          <p style="margin: 24px 0;">
            <a href="${actionLink}" style="background-color: #111827; color: #ffffff; padding: 12px 20px; border-radius: 6px; text-decoration: none; font-weight: 600;">
              Choose a New Password
            </a>
          </p>
          <p style="font-size: 12px; color: #6b7280;">If you did not request a password reset, you can safely ignore this email.</p>
        </div>
      `,
    });
  }
}

export const crmUsersService = new CrmUsersService();
