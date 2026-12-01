import { Readable, Writable, pipeline } from 'stream';
import { pipeline as pipelineAsync } from 'stream/promises';
import { workspaceForPlatform, resolvePostWorkspace } from '../workspace';
import { Platform, PublishMode, Prisma } from '@prisma/client';
import {
  automationPrisma,
  computeTransition,
  transition,
  FINAL_POST_STATUSES,
  PostStatusType,
  InvalidTransitionError,
} from '../state/transition';
import {
  IStorageService,
  storageService as defaultStorageService,
  buildStorageObjectKey,
  readStorageStream,
} from '../storage/storage.service';
import { MediaProbeStream } from '../storage/mediaStream';
import {
  RawCalendarRowInput,
  parseAndFilterCalendarRows,
  selectCurrentAndNextMonthTabs,
  normalizeTextForKey,
  splitChannelsCell,
  localDateTimeToUtc,
  addDaysToYmd,
} from './calendarParser';
import {
  resolveChannelAlias,
  resolveAccountForChannel,
  resolveExpectedDrivePath,
  matchDriveFolderListing,
  DriveFileInput,
  DriveSubfolderInput,
  FolderRuleConfig,
} from './folderMatcher';
import {
  parseXlsxBuffer,
  extractDocxText,
  probeMediaBuffer,
  validateMediaForPlatform,
} from './fileParsers';
import {
  getGoogleDriveClient,
  fetchCalendarSpreadsheetBuffer,
  scanSocialMediaDriveFolders,
  openDriveFileStream,
  DriveFolderListing,
} from './driveClient';
import { notificationService } from '../notifications/notification.service';

type ContentItemWithPosts = Prisma.ContentItemGetPayload<{ include: { posts: true } }>;

// Statuses in which a post's content may change in place; any later status needs a new review first.
const PRE_APPROVAL_STATUSES = new Set<string>(['BLOCKED', 'PENDING_REVIEW', 'CHANGES_REQUESTED']);
// A post being published is never edited, blocked or cancelled by an import.
const IN_FLIGHT_STATUSES = new Set<string>(['PUBLISHING', 'PROCESSING']);
// Known manual channels that get no calendar post (see the token loop in ingestRows).
const NO_POST_PLATFORMS = new Set<string>(['X', 'INSPO', 'MEDIUM', 'WEBSITE']);
// A caption .docx is unzipped in memory, so a larger one is not read.
const MAX_CAPTION_DOCX_BYTES = 50 * 1024 * 1024;
// Most advanced first: the order in which a row's older posts are matched to its channel.
const POST_STATUS_RANK = [
  'PUBLISHED',
  'MANUAL_DONE',
  'PROCESSING',
  'PUBLISHING',
  'APPROVED',
  'PENDING_REVIEW',
  'CHANGES_REQUESTED',
  'MISSED',
  'FAILED',
  'BLOCKED',
  'SKIPPED',
  'REJECTED',
  'CANCELLED',
];

/** A post's key: its content item, platform and channel token (B120/B122). */
function channelPostKey(contentItemId: string, platform: string, normalizedAlias: string): string {
  return `${contentItemId}|${platform}|ch:${normalizedAlias}`;
}

/** Keys made before the channel token was in the key were `contentItemId|platform|accountId-or-default`. */
function isAccountPostKey(key: string, contentItemId: string, platform: string): boolean {
  const prefix = `${contentItemId}|${platform}|`;
  return key.startsWith(prefix) && !key.slice(prefix.length).startsWith('ch:');
}

function isCrmUpload(media: { asset: { driveFileId: string } }): boolean {
  return String(media.asset.driveFileId || '').startsWith('crm-upload-');
}

function postOptions(post: { options: unknown }): Record<string, any> {
  return typeof post.options === 'object' && post.options !== null
    ? (post.options as Record<string, any>)
    : {};
}

/**
 * The SocialAccount a calendar post publishes from, resolved when it is published (B120/B121) from the
 * post's channel and the current aliases and active accounts. Null when no single account fits; the
 * publisher must then fail the post rather than fall back to a stored or arbitrary account.
 */
export async function resolvePublishAccountId(post: {
  platform: Platform;
  workspace?: string | null;
  options?: unknown;
  contentItem?: { channelRaw?: string | null; contentType?: string | null } | null;
}): Promise<string | null> {
  const opts = postOptions({ options: post.options ?? null });
  const rowChannel = post.contentItem?.channelRaw || '';
  const channelToken: string | null =
    opts.channelToken || (splitChannelsCell(rowChannel).length === 1 ? rowChannel : null);
  const activeAccounts = await automationPrisma.socialAccount.findMany({ where: { isActive: true } });

  if (channelToken) {
    const dbAliases = await automationPrisma.channelAlias.findMany();
    const resolved = resolveChannelAlias(channelToken, post.contentItem?.contentType, dbAliases, activeAccounts);
    if (resolved.known && resolved.platform === post.platform) {
      return resolved.accountId;
    }
  }
  return resolveAccountForChannel(post.platform, channelToken, activeAccounts, resolvePostWorkspace(post));
}

export interface IngestRowsInput {
  sheetId?: string;
  tab?: string;
  rows?: RawCalendarRowInput[];
  xlsxBase64?: string;
  referenceDate?: string | Date;
  dumpDaysBefore?: number;
  windowStartYmd?: string;
  windowEndYmd?: string;
  timeZone?: string;
  markUnseenRows?: boolean;
}

export interface PostNeedingFolder {
  postId: string;
  contentItemId: string;
  platform: Platform;
  mode: PublishMode;
  status: string;
  scheduledAt: string;
  dateYmd: string;
  contentType: string | null;
  subject: string | null;
  drivePath: string;
}

export interface IngestRowsResult {
  windowStartYmd: string;
  windowEndYmd: string;
  stagedRowCount: number;
  outOfWindowCount: number;
  skippedNoiseCount: number;
  postsCreated: number;
  postsUpdated: number;
  postsSkipped: number;
  postsBlocked: number;
  postsCancelled: number;
  postsUnchanged: number;
  postsNeedingFolders: PostNeedingFolder[];
  warnings: string[];
}

export interface FolderListingItemInput {
  postId: string;
  drivePath: string;
  folderFound: boolean;
  files?: DriveFileInput[];
  subfolders?: DriveSubfolderInput[];
}

export interface FolderListingProcessResult {
  postId: string;
  drivePath: string;
  status: string;
  blockedReason: string | null;
  unchanged: boolean;
  uploadsNeeded: Array<{
    mediaAssetId: string;
    driveFileId: string;
    fileName: string;
    mimeType: string;
    role: string;
    position: number;
    sizeBytes: number;
    bucket: string;
    objectKey: string;
    signedUploadUrl: string;
    uploadToken?: string;
  }>;
  reusedAssetsCount: number;
  /** Why a Drive change or gap was not applied to the post (it is past review, or being published). */
  warning?: string;
  /** The listing could not be processed; other listings in the batch still were (B123). */
  error?: string;
}

export class IngestService {
  constructor(private readonly storage: IStorageService = defaultStorageService) { }

  /**
   * Step 6 of Flow 1: Upserts ContentItems and Posts from calendar rows,
   * applies channel/type aliases, handles SKIPPED/CANCELLED/edited rows,
   * and returns the list of posts that need Drive folder listings.
   */
  public async ingestRows(input: IngestRowsInput): Promise<IngestRowsResult> {
    const sheetId =
      (input.sheetId || process.env.CALENDAR_FILE_ID || '1eb9XK1hvhX-ABd4nHjpmMBdtTH6cmMgL').trim();
    const defaultTab = (input.tab || process.env.CALENDAR_SHEET_NAME || 'Master Content Calendar').trim();
    const refDate = input.referenceDate ? new Date(input.referenceDate) : new Date();
    const timeZone = input.timeZone || process.env.CALENDAR_TZ || 'Europe/Amsterdam';
    const dumpDaysBefore =
      input.dumpDaysBefore ?? (Number(process.env.DUMP_DAYS_BEFORE) || 14);

    let rawRows: RawCalendarRowInput[] = input.rows ? [...input.rows] : [];
    const warnings: string[] = [];

    // Support direct .xlsx base64 parsing when CALENDAR_SOURCE=xlsx
    if (input.xlsxBase64) {
      const buf = Buffer.from(input.xlsxBase64, 'base64');
      const sheets = parseXlsxBuffer(buf);
      const tabSelection = selectCurrentAndNextMonthTabs(
        sheets.map((s) => s.name),
        refDate,
        timeZone
      );
      warnings.push(...tabSelection.warnings);

      for (const tabName of tabSelection.selectedTabs) {
        const sheet = sheets.find((s) => s.name === tabName);
        if (!sheet) continue;
        for (const r of sheet.rows) {
          rawRows.push({
            rowNumber: r.rowNumber,
            tab: sheet.name,
            cells: r.cells,
          });
        }
      }
    }

    const parsed = parseAndFilterCalendarRows({
      sheetId,
      defaultTab,
      rows: rawRows,
      referenceDate: refDate,
      dumpDaysBefore,
      windowStartYmd: input.windowStartYmd,
      windowEndYmd: input.windowEndYmd,
      timeZone,
    });
    warnings.push(...parsed.warnings);

    // Load DB config sequentially to avoid cold-start connection spikes on Supabase PgBouncer
    const dbRules = await automationPrisma.folderRule.findMany({ where: { isActive: true } });
    const dbAliases = await automationPrisma.channelAlias.findMany();
    const activeAccounts = await automationPrisma.socialAccount.findMany({ where: { isActive: true } });

    const folderRules: FolderRuleConfig[] = dbRules.map((r) => ({
      drivePath: r.drivePath,
      platform: r.platform,
      postKind: r.postKind,
      contentTypeAliases: r.contentTypeAliases,
      mode: r.mode,
      expectedFiles: r.expectedFiles,
    }));

    const now = new Date();
    let postsCreated = 0;
    let postsUpdated = 0;
    let postsSkipped = 0;
    let postsBlocked = 0;
    let postsCancelled = 0;
    let postsUnchanged = 0;
    let rowErrors = 0;
    const postsNeedingFolders: PostNeedingFolder[] = [];
    const seenContentItemIds = new Set<string>();
    const rowLabel = (row: { sheetTab: string; rowNumber: number }) =>
      `Tab "${row.sheetTab}" row ${row.rowNumber}`;

    // Deduplicate stagedRows by rowKey within the same payload (Edge Case #4: boundary week in both month tabs)
    const uniqueRowsByKey = new Map<string, (typeof parsed.stagedRows)[number]>();
    for (const row of parsed.stagedRows) {
      if (!uniqueRowsByKey.has(row.rowKey)) {
        uniqueRowsByKey.set(row.rowKey, row);
      }
    }
    const rows = Array.from(uniqueRowsByKey.values());

    // Pass 1: each row's ContentItem by its key, or by the key it was created with under the earlier formula
    const itemByRowKey = new Map<string, ContentItemWithPosts>();
    const claimedItemIds = new Set<string>();
    const failedRowKeys = new Set<string>();
    for (const row of rows) {
      try {
        let item = await automationPrisma.contentItem.findUnique({
          where: { rowKey: row.rowKey },
          include: { posts: true },
        });
        if (!item && row.legacyRowKeys.length > 0) {
          item = await automationPrisma.contentItem.findFirst({
            where: { rowKey: { in: row.legacyRowKeys } },
            include: { posts: true },
          });
        }
        if (item && !claimedItemIds.has(item.id)) {
          itemByRowKey.set(row.rowKey, item);
          claimedItemIds.add(item.id);
        }
      } catch (err: any) {
        failedRowKeys.add(row.rowKey);
        rowErrors++;
        warnings.push(`ROW_FAILED: ${rowLabel(row)}: ${err?.message}`);
      }
    }

    // Pass 2 (B31): a row whose date, channel or subject was edited in place keeps its ContentItem, found by its
    // place in the sheet, so the edit updates the existing posts instead of adding a second set. Only an item
    // that no row of this import owns and that is dated inside the import window can be taken.
    const windowStartUtc = localDateTimeToUtc(parsed.windowStartYmd, '00:00', timeZone);
    const windowEndUtc = localDateTimeToUtc(addDaysToYmd(parsed.windowEndYmd, 1), '00:00', timeZone);
    for (const row of rows) {
      if (itemByRowKey.has(row.rowKey) || failedRowKeys.has(row.rowKey)) continue;
      try {
        const item = await automationPrisma.contentItem.findFirst({
          where: {
            sheetId: row.sheetId,
            sheetTab: row.sheetTab,
            rowNumber: row.rowNumber,
            id: { notIn: Array.from(claimedItemIds) },
            scheduledAt: { gte: windowStartUtc, lt: windowEndUtc },
          },
          include: { posts: true },
          orderBy: { lastSeenAt: 'desc' },
        });
        if (item) {
          itemByRowKey.set(row.rowKey, item);
          claimedItemIds.add(item.id);
        }
      } catch (err: any) {
        failedRowKeys.add(row.rowKey);
        rowErrors++;
        warnings.push(`ROW_FAILED: ${rowLabel(row)}: ${err?.message}`);
      }
    }

    // Errors are caught per row, so one bad row no longer stops every row after it (B122)
    for (const row of rows) {
      if (failedRowKeys.has(row.rowKey)) continue;
      try {
        const existingItem = itemByRowKey.get(row.rowKey) || null;
        let contentItem: ContentItemWithPosts;
        let rowHashChanged = false;
        let subjectChanged = false;

        if (!existingItem) {
          contentItem = await automationPrisma.contentItem.create({
            data: {
              sheetId: row.sheetId,
              sheetTab: row.sheetTab,
              rowNumber: row.rowNumber,
              rowKey: row.rowKey,
              rowHash: row.rowHash,
              scheduledAt: row.scheduledAtUtc,
              channelRaw: row.channelRaw,
              contentType: row.contentType,
              subject: row.subject,
              fileLocation: row.fileLocation,
              rawRow: row.rawRow,
              category: row.category,
              lastSeenAt: now,
              unseenRuns: 0,
            },
            include: { posts: true },
          });
        } else {
          // A hash stored under an earlier formula for the same values is not an edit
          rowHashChanged =
            existingItem.rowHash !== row.rowHash && !row.legacyRowHashes.includes(existingItem.rowHash);
          subjectChanged =
            rowHashChanged && normalizeTextForKey(existingItem.subject) !== normalizeTextForKey(row.subject);
          contentItem = await automationPrisma.contentItem.update({
            where: { id: existingItem.id },
            data: {
              lastSeenAt: now,
              unseenRuns: 0,
              // Moves items found by an older key or by position to the current key and hash, and keeps the
              // position current for pass 2
              rowKey: row.rowKey,
              rowHash: row.rowHash,
              sheetTab: row.sheetTab,
              rowNumber: row.rowNumber,
              ...(rowHashChanged
                ? {
                  scheduledAt: row.scheduledAtUtc,
                  channelRaw: row.channelRaw,
                  contentType: row.contentType,
                  subject: row.subject,
                  fileLocation: row.fileLocation,
                  rawRow: row.rawRow,
                  ...(row.category ? { category: row.category } : {}),
                }
                : {}),
            },
            include: { posts: true },
          });
        }

        seenContentItemIds.add(contentItem.id);
        const posts = [...contentItem.posts];
        const claimedPostIds = new Set<string>();
        const rowPlatforms = new Set<string>();
        const trackNewPost = (created: (typeof posts)[number]) => {
          posts.push(created);
          claimedPostIds.add(created.id);
        };

        // Process each channel from the row (e.g. "LinkedIn & YouTube" -> 2 posts)
        for (const channelToken of row.channels) {
          const resolved = resolveChannelAlias(
            channelToken,
            row.contentType,
            dbAliases,
            activeAccounts
          );

          // Hide / Skip manual posting channels (X, INSPO, MEDIUM, WEBSITE) from automated post creation.
          // Only known ones: an unknown channel also resolves to WEBSITE, and it must reach the BLOCKED branch
          // below so a typo in the calendar shows up in the CRM instead of disappearing.
          if (resolved.known && NO_POST_PLATFORMS.has(resolved.platform)) {
            continue;
          }

          // One post per channel token: "LinkedIn & LinkedIn Business" gives two posts (B122), and the key no
          // longer depends on which account is active (B120)
          const idempotencyKey = resolved.known
            ? channelPostKey(contentItem.id, resolved.platform, resolved.normalizedAlias)
            : `${contentItem.id}|UNKNOWN:${resolved.normalizedAlias}|none`;
          const tokenWorkspace = workspaceForPlatform(resolved.platform, channelToken || row.channelRaw);

          let existingPost = posts.find((p) => p.idempotencyKey === idempotencyKey);
          if (existingPost && claimedPostIds.has(existingPost.id)) {
            continue; // the same channel twice in one row
          }
          if (!existingPost && resolved.known && !rowPlatforms.has(resolved.platform)) {
            // Posts made before the key held the channel were keyed by account id, and only the row's first
            // channel of a platform could make them. That channel takes the most advanced one and re-keys it;
            // any other is a duplicate left by an account change and is flagged below.
            const older = posts
              .filter(
                (p) =>
                  !claimedPostIds.has(p.id) &&
                  p.platform === resolved.platform &&
                  isAccountPostKey(p.idempotencyKey, contentItem.id, resolved.platform)
              )
              .sort((a, b) => POST_STATUS_RANK.indexOf(a.status) - POST_STATUS_RANK.indexOf(b.status));
            if (older.length > 0) {
              const legacy = older[0];
              existingPost = await automationPrisma.post.update({
                where: { id: legacy.id },
                data: {
                  idempotencyKey,
                  ...(IN_FLIGHT_STATUSES.has(legacy.status)
                    ? {}
                    : { workspace: tokenWorkspace, options: { ...postOptions(legacy), channelToken } }),
                },
              });
              posts[posts.indexOf(legacy)] = existingPost;
            }
          }
          if (resolved.known) rowPlatforms.add(resolved.platform);
          if (existingPost) claimedPostIds.add(existingPost.id);

          // 1. Handle SKIPPED rows ("No video posted", "Geen post online gegaan", "No post scheduled")
          if (row.isSkipped) {
            if (!existingPost) {
              const tempId = 'new-post';
              const tr = computeTransition(
                {
                  id: tempId,
                  status: null,
                  mode: resolved.mode,
                  scheduledAt: row.scheduledAtUtc,
                  revision: 1,
                  attemptCount: 0,
                },
                'INGEST_SKIPPED',
                { actorId: 'ingest-bot', comment: `Skipped: ${row.skipReason}` }
              );
              const created = await automationPrisma.post.create({
                data: {
                  contentItemId: contentItem.id,
                  accountId: resolved.accountId,
                  platform: resolved.platform,
                  workspace: tokenWorkspace,
                  mode: resolved.mode,
                  status: tr.nextStatus,
                  scheduledAt: row.scheduledAtUtc,
                  title: row.subject,
                  options: { usedDefaultTime: row.usedDefaultTime, skipReason: row.skipReason, channelToken },
                  idempotencyKey,
                },
              });
              trackNewPost(created);
              if (tr.reviewEvent) {
                await automationPrisma.reviewEvent.create({
                  data: { ...tr.reviewEvent, postId: created.id },
                });
              }
              console.log(
                `[Ingest] postId=${created.id} event=INGEST_SKIPPED status=SKIPPED reason="${row.skipReason}"`
              );
              postsCreated++;
              postsSkipped++;
            } else {
              postsUnchanged++;
            }
            continue;
          }

          // 2. Handle UNKNOWN channel (Edge Case #8)
          if (!resolved.known) {
            const blockedReason = `unknown channel: "${channelToken}"`;
            if (!existingPost) {
              const tr = computeTransition(
                {
                  id: 'new-post',
                  status: null,
                  mode: 'MANUAL',
                  scheduledAt: row.scheduledAtUtc,
                  revision: 1,
                  attemptCount: 0,
                },
                'INGEST_BLOCKED',
                { actorId: 'ingest-bot', blockedReason }
              );
              const created = await automationPrisma.post.create({
                data: {
                  contentItemId: contentItem.id,
                  accountId: null,
                  platform: 'WEBSITE',
                  workspace: workspaceForPlatform('WEBSITE', channelToken || row.channelRaw),
                  mode: 'MANUAL',
                  status: tr.nextStatus,
                  blockedReason,
                  scheduledAt: row.scheduledAtUtc,
                  title: row.subject,
                  options: { rawChannel: channelToken, usedDefaultTime: row.usedDefaultTime },
                  idempotencyKey,
                },
              });
              trackNewPost(created);
              if (tr.reviewEvent) {
                await automationPrisma.reviewEvent.create({
                  data: { ...tr.reviewEvent, postId: created.id },
                });
              }
              console.log(
                `[Ingest] postId=${created.id} event=INGEST_BLOCKED status=BLOCKED reason="${blockedReason}"`
              );
              postsCreated++;
              postsBlocked++;
            } else {
              postsUnchanged++;
            }
            continue;
          }

          // 3. Resolve Drive path for known channel
          const pathInfo = resolveExpectedDrivePath({
            platform: resolved.platform,
            contentType: row.contentType,
            dateYmd: row.dateYmd,
            folderRules,
          });

          if (!existingPost) {
            // Brand-new post
            if (pathInfo.blockedReason) {
              const tr = computeTransition(
                {
                  id: 'new-post',
                  status: null,
                  mode: resolved.mode,
                  scheduledAt: row.scheduledAtUtc,
                  revision: 1,
                  attemptCount: 0,
                },
                'INGEST_BLOCKED',
                { actorId: 'ingest-bot', blockedReason: pathInfo.blockedReason }
              );
              const created = await automationPrisma.post.create({
                data: {
                  contentItemId: contentItem.id,
                  accountId: resolved.accountId,
                  platform: resolved.platform,
                  workspace: tokenWorkspace,
                  mode: resolved.mode,
                  status: tr.nextStatus,
                  blockedReason: pathInfo.blockedReason,
                  scheduledAt: row.scheduledAtUtc,
                  title: row.subject,
                  options: { usedDefaultTime: row.usedDefaultTime, channelToken },
                  idempotencyKey,
                },
              });
              trackNewPost(created);
              if (tr.reviewEvent) {
                await automationPrisma.reviewEvent.create({
                  data: { ...tr.reviewEvent, postId: created.id },
                });
              }
              postsCreated++;
              postsBlocked++;
              continue;
            }

            if (!pathInfo.requiresDriveFolder) {
              // Manual channel with no Drive folder (e.g. Medium, INSPO) -> straight to PENDING_REVIEW
              const tr = computeTransition(
                {
                  id: 'new-post',
                  status: null,
                  mode: resolved.mode,
                  scheduledAt: row.scheduledAtUtc,
                  revision: 1,
                  attemptCount: 0,
                },
                'INGEST_VALID',
                { actorId: 'ingest-bot', comment: 'Staged manual channel task from calendar' }
              );
              const created = await automationPrisma.post.create({
                data: {
                  contentItemId: contentItem.id,
                  accountId: resolved.accountId,
                  platform: resolved.platform,
                  workspace: tokenWorkspace,
                  mode: resolved.mode,
                  status: tr.nextStatus,
                  scheduledAt: row.scheduledAtUtc,
                  title: row.subject,
                  caption: row.subject || row.fileLocation || '',
                  captionSource: 'CALENDAR',
                  options: { usedDefaultTime: row.usedDefaultTime, channelToken },
                  idempotencyKey,
                },
              });
              trackNewPost(created);
              if (tr.reviewEvent) {
                await automationPrisma.reviewEvent.create({
                  data: { ...tr.reviewEvent, postId: created.id },
                });
              }
              postsCreated++;
              continue;
            }

            // Post needs Drive folder inspection: create initially as BLOCKED ("awaiting folder listing")
            // until step 7 (/internal/ingest/folder-listing) runs in the same Flow 1 execution.
            const initialBlockedReason = `folder missing: ${pathInfo.drivePath}`;
            const tr = computeTransition(
              {
                id: 'new-post',
                status: null,
                mode: pathInfo.rule?.mode || resolved.mode,
                scheduledAt: row.scheduledAtUtc,
                revision: 1,
                attemptCount: 0,
              },
              'INGEST_BLOCKED',
              { actorId: 'ingest-bot', blockedReason: initialBlockedReason }
            );

            const created = await automationPrisma.post.create({
              data: {
                contentItemId: contentItem.id,
                accountId: resolved.accountId,
                platform: resolved.platform,
                workspace: tokenWorkspace,
                mode: pathInfo.rule?.mode || resolved.mode,
                status: tr.nextStatus,
                blockedReason: initialBlockedReason,
                scheduledAt: row.scheduledAtUtc,
                title: row.subject,
                options: {
                  usedDefaultTime: row.usedDefaultTime,
                  expectedDrivePath: pathInfo.drivePath,
                  postKind: pathInfo.rule?.postKind || null,
                  channelToken,
                },
                idempotencyKey,
              },
            });
            trackNewPost(created);

            if (tr.reviewEvent) {
              await automationPrisma.reviewEvent.create({
                data: { ...tr.reviewEvent, postId: created.id },
              });
            }

            console.log(
              `[Ingest] postId=${created.id} created status=${created.status} drivePath=${pathInfo.drivePath}`
            );
            postsCreated++;
            postsNeedingFolders.push({
              postId: created.id,
              contentItemId: contentItem.id,
              platform: created.platform,
              mode: created.mode,
              status: created.status,
              scheduledAt: created.scheduledAt.toISOString(),
              dateYmd: row.dateYmd,
              contentType: row.contentType,
              subject: row.subject,
              drivePath: pathInfo.drivePath!,
            });
          } else {
            // Existing post: handle rowHash edits (Edge Case #6)
            const isFinal = FINAL_POST_STATUSES.has(existingPost.status as PostStatusType);
            const inFlight = IN_FLIGHT_STATUSES.has(existingPost.status);
            let currentStatus: string = existingPost.status;
            if (rowHashChanged && !isFinal) {
              // A calendar edit is a content change (B26): a post being published is left alone, and an approved,
              // failed or missed post goes back to review, with its media, before the new values are written.
              const reopened = inFlight
                ? null
                : await this.reopenForEdit(
                  existingPost,
                  'calendar-ingest',
                  'Calendar row edited after approval; moved back to PENDING_REVIEW',
                  () => true
                );
              if (!reopened) {
                warnings.push(
                  `ROW_EDIT_NOT_APPLIED: ${rowLabel(row)} changed, but post ${existingPost.id} is ${existingPost.status}; change it in the CRM`
                );
                postsUnchanged++;
              } else {
                currentStatus = reopened.status;
                await automationPrisma.post.update({
                  where: { id: existingPost.id },
                  data: {
                    scheduledAt: row.scheduledAtUtc,
                    // Only a subject edit replaces the title, so a title changed in the CRM survives other edits (B31)
                    ...(subjectChanged ? { title: row.subject ?? existingPost.title } : {}),
                  },
                });
                if (reopened.revision !== existingPost.revision) {
                  await this.ensureRevisionSnapshot(existingPost.id, 'calendar-ingest');
                }
                postsUpdated++;
              }
            } else {
              postsUnchanged++;
            }

            // The account follows the channel, so a new or reconnected account is picked up (B120)
            if (resolved.accountId && resolved.accountId !== existingPost.accountId && !isFinal && !inFlight) {
              await automationPrisma.post.update({
                where: { id: existingPost.id },
                data: { accountId: resolved.accountId },
              });
            }

            if (pathInfo.requiresDriveFolder && pathInfo.drivePath && !isFinal) {
              postsNeedingFolders.push({
                postId: existingPost.id,
                contentItemId: contentItem.id,
                platform: existingPost.platform,
                mode: existingPost.mode,
                status: currentStatus,
                scheduledAt: row.scheduledAtUtc.toISOString(),
                dateYmd: row.dateYmd,
                contentType: row.contentType,
                subject: row.subject,
                drivePath: pathInfo.drivePath,
              });
            }
          }
        }

        // Posts of this row that no channel in it claims (B31): their channel was removed from the row, or they
        // duplicate a channel's post after an account change (B120). They are blocked, not cancelled, so a
        // channel put back is picked up again; posts past review or being published are only reported.
        for (const p of posts) {
          if (claimedPostIds.has(p.id) || FINAL_POST_STATUSES.has(p.status as PostStatusType)) continue;
          if (NO_POST_PLATFORMS.has(p.platform) && !p.idempotencyKey.includes('|UNKNOWN:')) continue;
          const duplicate =
            rowPlatforms.has(p.platform) && isAccountPostKey(p.idempotencyKey, contentItem.id, p.platform);
          const reason = duplicate
            ? `duplicate: another ${p.platform} post exists for this calendar row`
            : `channel removed from calendar row (now "${row.channelRaw}")`;
          if (p.status === 'BLOCKED' && p.blockedReason === reason) continue;
          if (p.status !== 'BLOCKED' && p.status !== 'PENDING_REVIEW' && p.status !== 'APPROVED') {
            warnings.push(`POST_NOT_IN_ROW: ${rowLabel(row)}: post ${p.id} (${p.platform}, ${p.status}) ${reason}`);
            continue;
          }
          await transition(p.id, 'INGEST_BLOCKED', { actorId: 'ingest-bot', blockedReason: reason });
          warnings.push(`POST_BLOCKED: ${rowLabel(row)}: post ${p.id} (${p.platform}) ${reason}`);
          postsBlocked++;
        }
      } catch (err: any) {
        rowErrors++;
        console.error(`[Ingest] ${rowLabel(row)} failed:`, err?.message);
        warnings.push(`ROW_FAILED: ${rowLabel(row)}: ${err?.message}`);
      }
    }

    // Edge Case #7: Row deleted from sheet -> after 2 ingests unseen -> CANCELLED (if not published).
    // Only items dated between the first and last row this import read are checked, and nothing is when it read
    // no rows or a row failed, so an empty or garbled sheet or a missing month tab cancels nothing (B33).
    if (input.markUnseenRows) {
      const stagedDates = rows.map((r) => r.dateYmd).sort();
      if (stagedDates.length === 0 || rowErrors > 0) {
        warnings.push(
          'UNSEEN_CHECK_SKIPPED: the import read no rows or had row errors, so no deleted rows were looked for'
        );
      } else {
        const fromUtc = localDateTimeToUtc(stagedDates[0], '00:00', timeZone);
        const toUtc = localDateTimeToUtc(addDaysToYmd(stagedDates[stagedDates.length - 1], 1), '00:00', timeZone);
        const unseenItems = await automationPrisma.contentItem.findMany({
          where: {
            sheetId,
            id: { notIn: Array.from(seenContentItemIds) },
            scheduledAt: { gte: fromUtc, lt: toUtc },
          },
          include: { posts: true },
        });

        for (const item of unseenItems) {
          try {
            const nextUnseen = item.unseenRuns + 1;
            await automationPrisma.contentItem.update({
              where: { id: item.id },
              data: { unseenRuns: nextUnseen },
            });

            if (nextUnseen >= 2) {
              for (const p of item.posts) {
                if (FINAL_POST_STATUSES.has(p.status as PostStatusType)) continue;
                if (IN_FLIGHT_STATUSES.has(p.status)) {
                  warnings.push(`POST_NOT_CANCELLED: post ${p.id} lost its calendar row but is ${p.status}`);
                  continue;
                }
                await transition(p.id, 'CALENDAR_ROW_DELETED', {
                  actorId: 'ingest-bot',
                  comment: `Calendar row unseen for ${nextUnseen} consecutive ingest runs`,
                });
                postsCancelled++;
              }
            }
          } catch (err: any) {
            warnings.push(`UNSEEN_CHECK_FAILED: content item ${item.id}: ${err?.message}`);
          }
        }
      }
    }

    const todayYmd =
      input.windowStartYmd ||
      new Intl.DateTimeFormat('en-CA', { timeZone }).format(refDate);
    const endDate = new Date(refDate.getTime() + dumpDaysBefore * 86400 * 1000);
    const endYmd =
      input.windowEndYmd ||
      new Intl.DateTimeFormat('en-CA', { timeZone }).format(endDate);

    return {
      windowStartYmd: todayYmd,
      windowEndYmd: endYmd,
      stagedRowCount: uniqueRowsByKey.size,
      outOfWindowCount: parsed.outOfWindowCount,
      skippedNoiseCount: parsed.skippedNoiseCount,
      postsCreated,
      postsUpdated,
      postsSkipped,
      postsBlocked,
      postsCancelled,
      postsUnchanged,
      postsNeedingFolders,
      warnings,
    };
  }

  /**
   * Gets a post ready for a content change. A post before approval changes in place. An approved post (and a
   * failed or missed one, once the state machine allows it) first goes back to PENDING_REVIEW with a new
   * revision, and the current revision's media that `carryMedia` accepts are copied into it (B37).
   * Returns null when the post can't go back to review, so the caller must leave it unchanged.
   */
  private async reopenForEdit(
    post: { id: string; status: string; revision: number },
    actorId: string,
    comment: string,
    carryMedia: (media: { asset: { driveFileId: string } }) => boolean
  ): Promise<{ status: string; revision: number } | null> {
    if (PRE_APPROVAL_STATUSES.has(post.status)) {
      return { status: post.status, revision: post.revision };
    }
    if (post.status !== 'APPROVED' && post.status !== 'FAILED' && post.status !== 'MISSED') {
      return null;
    }

    let updated: Awaited<ReturnType<typeof transition>>;
    try {
      updated = await transition(post.id, 'EDIT_CONTENT', { actorId, comment });
    } catch (err) {
      if (err instanceof InvalidTransitionError) return null;
      throw err;
    }

    const media = await automationPrisma.postMedia.findMany({
      where: { postId: post.id, revision: post.revision },
      include: { asset: true },
    });
    const carried = media.filter(carryMedia).map((m) => ({
      postId: m.postId,
      assetId: m.assetId,
      role: m.role,
      position: m.position,
      revision: updated.revision,
    }));
    if (carried.length > 0) {
      await automationPrisma.postMedia.createMany({ data: carried, skipDuplicates: true });
    }
    return { status: updated.status, revision: updated.revision };
  }

  /**
   * Writes the PostRevision snapshot of the post's current revision once all its media are READY,
   * if it has none yet (B37).
   */
  private async ensureRevisionSnapshot(postId: string, createdById: string): Promise<void> {
    const post = await automationPrisma.post.findUnique({ where: { id: postId } });
    if (!post) return;
    const existingRev = await automationPrisma.postRevision.findFirst({
      where: { postId, revision: post.revision },
    });
    if (existingRev) return;
    const media = await automationPrisma.postMedia.findMany({
      where: { postId, revision: post.revision },
      include: { asset: true },
    });
    if (media.length === 0 || !media.every((m) => m.asset.status === 'READY')) return;
    await automationPrisma.postRevision.create({
      data: {
        postId,
        revision: post.revision,
        title: post.title,
        caption: post.caption,
        mediaSnapshot: media.map((m) => ({
          assetId: m.assetId,
          role: m.role,
          position: m.position,
          fileName: m.asset.fileName,
          objectKey: m.asset.objectKey,
        })),
        createdById,
      },
    });
  }

  /**
   * Blocks a post over a file problem only while it waits for files or review. A post that is approved,
   * past review or being published is left as it is (B123/B124).
   */
  private async blockIfAllowed(postId: string, blockedReason: string, actorId: string): Promise<boolean> {
    const post = await automationPrisma.post.findUnique({ where: { id: postId } });
    if (!post || (post.status !== 'BLOCKED' && post.status !== 'PENDING_REVIEW')) {
      console.warn(`[Ingest] postId=${postId} not blocked (status=${post?.status || 'missing'}): ${blockedReason}`);
      return false;
    }
    if (post.status === 'BLOCKED' && post.blockedReason === blockedReason) {
      return false;
    }
    await transition(postId, 'INGEST_BLOCKED', { actorId, blockedReason });
    return true;
  }

  /**
   * Step 7 of Flow 1: Applies the 11 folder matching rules from Plan Section 4,
   * deduplicates MediaAssets by checksumMd5, detects replaced Drive files on APPROVED posts,
   * and returns signed upload URLs or transitions to BLOCKED / PENDING_REVIEW.
   */
  public async processFolderListings(params: {
    listings: FolderListingItemInput[];
    allDateFoldersInDrive?: string[];
  }): Promise<{
    results: FolderListingProcessResult[];
    orphanFolders: string[];
  }> {
    const results: FolderListingProcessResult[] = [];
    const activeDrivePaths = new Set<string>();

    for (const item of params.listings) {
      activeDrivePaths.add(item.drivePath);
      // One listing that fails (a post in a status that can't be blocked, a missing post) no longer fails
      // the whole batch (B123)
      try {
        results.push(await this.processOneFolderListing(item));
      } catch (err: any) {
        console.error(`[IngestFolderListing] postId=${item.postId} failed:`, err?.message);
        results.push({
          postId: item.postId,
          drivePath: item.drivePath,
          status: 'ERROR',
          blockedReason: null,
          unchanged: true,
          uploadsNeeded: [],
          reusedAssetsCount: 0,
          error: err?.message || 'Failed to process folder listing',
        });
      }
    }

    // Rule 10: Date folders in Drive with no matching calendar row in the window
    const orphanFolders = (params.allDateFoldersInDrive || []).filter(
      (folderPath) => !activeDrivePaths.has(folderPath)
    );

    return { results, orphanFolders };
  }

  private async processOneFolderListing(item: FolderListingItemInput): Promise<FolderListingProcessResult> {
    const post = await automationPrisma.post.findUnique({
      where: { id: item.postId },
      include: {
        contentItem: true,
        media: {
          include: { asset: true },
        },
      },
    });

    if (!post) {
      throw new Error(`[IngestFolderListing] postId=${item.postId} Post not found`);
    }

    const leaveUnchanged = (warning?: string): FolderListingProcessResult => ({
      postId: post.id,
      drivePath: item.drivePath,
      status: post.status,
      blockedReason: post.status === 'BLOCKED' ? post.blockedReason : null,
      unchanged: true,
      uploadsNeeded: [],
      reusedAssetsCount: 0,
      ...(warning ? { warning } : {}),
    });

    // A published, cancelled or in-flight post is never changed by a Drive listing
    if (FINAL_POST_STATUSES.has(post.status as PostStatusType) || IN_FLIGHT_STATUSES.has(post.status)) {
      return leaveUnchanged();
    }

    const matchResult = matchDriveFolderListing({
      platform: post.platform,
      contentType: post.contentItem.contentType,
      subject: post.contentItem.subject,
      drivePath: item.drivePath,
      folderFound: item.folderFound,
      files: item.files || [],
      subfolders: item.subfolders || [],
    });

    if (!matchResult.matched) {
      const blockedReason = matchResult.blockedReason || `blocked: ${item.drivePath}`;

      // A missing, empty or ambiguous folder blocks only a post still waiting for files or review. An approved
      // post keeps its approval and media: a Drive listing gap is not a reason to stop it (B123/B124).
      if (post.status !== 'BLOCKED' && post.status !== 'PENDING_REVIEW') {
        console.warn(
          `[IngestFolderListing] postId=${post.id} status=${post.status} not blocked: ${blockedReason}`
        );
        return leaveUnchanged(`Drive folder problem not applied to a ${post.status} post: ${blockedReason}`);
      }

      const currentOpts = postOptions(post);

      // Idempotent check: if already BLOCKED with the exact same reason & candidates, do not write duplicate audit events
      const sameBlocked =
        post.status === 'BLOCKED' &&
        post.blockedReason === blockedReason &&
        JSON.stringify(currentOpts.candidates || null) ===
        JSON.stringify(matchResult.candidates || null);

      if (!sameBlocked) {
        await transition(post.id, 'INGEST_BLOCKED', {
          actorId: 'ingest-bot',
          blockedReason,
        });
        await automationPrisma.post.update({
          where: { id: post.id },
          data: {
            options: {
              ...currentOpts,
              expectedDrivePath: item.drivePath,
              candidates: matchResult.candidates || null,
            },
          },
        });
      }

      return {
        postId: post.id,
        drivePath: item.drivePath,
        status: 'BLOCKED',
        blockedReason,
        unchanged: sameBlocked,
        uploadsNeeded: [],
        reusedAssetsCount: 0,
      };
    }

    // Check if existing PostMedia for the current revision already match the exact selected assets (Rule 8 & 9).
    // A file replaced in the CRM keeps its slot: Drive neither duplicates nor reverts it.
    const currentRevMedia = post.media.filter((m) => m.revision === post.revision);
    const driveRevMedia = currentRevMedia.filter((m) => !isCrmUpload(m));
    const crmSlots = new Set(currentRevMedia.filter(isCrmUpload).map((m) => `${m.role}:${m.position}`));
    const selectedAssets = matchResult.selectedAssets.filter((a) => !crmSlots.has(`${a.role}:${a.position}`));

    const currentSignature = driveRevMedia
      .map((m) => `${m.role}:${m.position}:${m.asset.checksumMd5}:${m.asset.status}`)
      .sort()
      .join('|');
    const incomingSignature = selectedAssets
      .map((a) => `${a.role}:${a.position}:${a.checksumMd5}:READY`)
      .sort()
      .join('|');

    if (
      currentRevMedia.length > 0 &&
      currentSignature === incomingSignature &&
      post.status !== 'BLOCKED'
    ) {
      // Second run with identical ready files -> 100% no-op!
      console.log(
        `[IngestFolderListing] postId=${post.id} unchanged=true status=${post.status} (all ${currentRevMedia.length} assets match checksumMd5)`
      );
      return {
        postId: post.id,
        drivePath: item.drivePath,
        status: post.status,
        blockedReason: null,
        unchanged: true,
        uploadsNeeded: [],
        reusedAssetsCount: currentRevMedia.length,
      };
    }

    // Rule 9 & Edge Case #13: a changed or added Drive file on an approved post sends it back to PENDING_REVIEW
    // (revision + 1), also when the approved revision had no media yet (B39)
    let activeRevision = post.revision;
    let currentStatus = post.status as PostStatusType;

    const currentMd5Sig = driveRevMedia
      .map((m) => `${m.role}:${m.position}:${m.asset.checksumMd5}`)
      .sort()
      .join('|');
    const incomingMd5Sig = selectedAssets
      .map((a) => `${a.role}:${a.position}:${a.checksumMd5}`)
      .sort()
      .join('|');
    const driveFilesChanged = currentMd5Sig !== incomingMd5Sig;

    if (driveFilesChanged && !PRE_APPROVAL_STATUSES.has(post.status)) {
      // The new revision keeps the CRM-uploaded files; the Drive files are attached below
      const reopened = await this.reopenForEdit(
        post,
        'drive-ingest',
        'File replaced or changed in Google Drive; re-approval required',
        isCrmUpload
      );
      if (!reopened) {
        return leaveUnchanged(`Drive files changed but a ${post.status} post can't go back to review; change it in the CRM`);
      }
      activeRevision = reopened.revision;
      currentStatus = reopened.status as PostStatusType;
    }

    const uploadsNeeded: FolderListingProcessResult['uploadsNeeded'] = [];
    let reusedAssetsCount = 0;
    let allAssetsReady = true;
    const selectedLinks = new Set<string>();

    for (const candidate of selectedAssets) {
      // Rule 8 & Edge Case #12: Check if exact driveFileId + checksumMd5 exists,
      // or if any READY MediaAsset with the same checksumMd5 already exists in Storage
      let mediaAsset = await automationPrisma.mediaAsset.findUnique({
        where: {
          driveFileId_checksumMd5: {
            driveFileId: candidate.driveFileId,
            checksumMd5: candidate.checksumMd5,
          },
        },
      });

      if (!mediaAsset) {
        const sameMd5Ready = await automationPrisma.mediaAsset.findFirst({
          where: {
            checksumMd5: candidate.checksumMd5,
            status: 'READY',
            objectKey: { not: null },
          },
        });

        if (sameMd5Ready) {
          // Reuse the stored objectKey without uploading again!
          mediaAsset = await automationPrisma.mediaAsset.create({
            data: {
              driveFileId: candidate.driveFileId,
              checksumMd5: candidate.checksumMd5,
              fileName: candidate.fileName,
              mimeType: candidate.mimeType,
              sizeBytes: BigInt(candidate.sizeBytes),
              width: sameMd5Ready.width,
              height: sameMd5Ready.height,
              durationSec: sameMd5Ready.durationSec,
              storageProvider: sameMd5Ready.storageProvider,
              bucket: sameMd5Ready.bucket,
              objectKey: sameMd5Ready.objectKey,
              status: 'READY',
            },
          });
        } else {
          mediaAsset = await automationPrisma.mediaAsset.create({
            data: {
              driveFileId: candidate.driveFileId,
              checksumMd5: candidate.checksumMd5,
              fileName: candidate.fileName,
              mimeType: candidate.mimeType,
              sizeBytes: BigInt(candidate.sizeBytes),
              storageProvider: this.storage.provider,
              bucket: this.storage.defaultBucket,
              status: 'PENDING_UPLOAD',
            },
          });

          const objectKey = buildStorageObjectKey(mediaAsset.id, candidate.fileName);
          mediaAsset = await automationPrisma.mediaAsset.update({
            where: { id: mediaAsset.id },
            data: { objectKey },
          });
        }
      }

      if (mediaAsset.status === 'READY') {
        reusedAssetsCount++;
      } else {
        allAssetsReady = false;
        const objectKey =
          mediaAsset.objectKey || buildStorageObjectKey(mediaAsset.id, candidate.fileName);
        if (!mediaAsset.objectKey) {
          mediaAsset = await automationPrisma.mediaAsset.update({
            where: { id: mediaAsset.id },
            data: { objectKey },
          });
        }

        let signedUploadUrl = `/internal/media/${mediaAsset.id}/complete`;
        let uploadToken: string | undefined;
        try {
          const signed = await this.storage.signedUploadUrl(objectKey, mediaAsset.bucket);
          signedUploadUrl = signed.signedUrl;
          uploadToken = signed.token;
        } catch {
          // Fallback when running offline or before bucket creation
        }

        uploadsNeeded.push({
          mediaAssetId: mediaAsset.id,
          driveFileId: candidate.driveFileId,
          fileName: candidate.fileName,
          mimeType: candidate.mimeType,
          role: candidate.role,
          position: candidate.position,
          sizeBytes: candidate.sizeBytes,
          bucket: mediaAsset.bucket,
          objectKey,
          signedUploadUrl,
          uploadToken,
        });
      }

      await automationPrisma.postMedia.upsert({
        where: {
          postId_assetId_role_revision: {
            postId: post.id,
            assetId: mediaAsset.id,
            role: candidate.role,
            revision: activeRevision,
          },
        },
        update: {
          position: candidate.position,
        },
        create: {
          postId: post.id,
          assetId: mediaAsset.id,
          role: candidate.role,
          position: candidate.position,
          revision: activeRevision,
        },
      });
      selectedLinks.add(`${mediaAsset.id}:${candidate.role}`);
    }

    // A Drive file replaced before approval no longer stays attached next to its replacement (B83)
    if (activeRevision === post.revision) {
      const staleMedia = driveRevMedia.filter((m) => !selectedLinks.has(`${m.assetId}:${m.role}`));
      for (const m of staleMedia) {
        await automationPrisma.postMedia.delete({
          where: {
            postId_assetId_role_revision: {
              postId: post.id,
              assetId: m.assetId,
              role: m.role,
              revision: m.revision,
            },
          },
        });
      }
    }

    const currentOpts = postOptions(post);

    await automationPrisma.post.update({
      where: { id: post.id },
      data: {
        options: {
          ...currentOpts,
          expectedDrivePath: item.drivePath,
          mediaType: matchResult.mediaType,
          missingCaptionDocx: matchResult.missingCaptionDocx,
          candidates: null,
        },
        ...(matchResult.missingCaptionDocx && !post.captionSource
          ? {
            captionSource: 'CALENDAR',
            caption: post.caption || post.contentItem.subject || '',
          }
          : {}),
      },
    });

    if (allAssetsReady && currentStatus === 'BLOCKED') {
      const transitioned = await transition(post.id, 'FILE_RESOLVED', {
        actorId: 'ingest-bot',
        comment: 'All required Drive assets matched and ready',
      });
      currentStatus = transitioned.status as PostStatusType;
    }
    if (allAssetsReady) {
      await this.ensureRevisionSnapshot(post.id, 'ingest-bot');
    }

    return {
      postId: post.id,
      drivePath: item.drivePath,
      status: currentStatus,
      blockedReason: currentStatus === 'BLOCKED' ? post.blockedReason : null,
      unchanged: false,
      uploadsNeeded,
      reusedAssetsCount,
    };
  }

  /**
   * Step 8 of Flow 1: Completes a MediaAsset upload, probes media dimensions/duration or extracts .docx text,
   * validates against platform rules, and transitions linked posts to PENDING_REVIEW when all assets are READY.
   */
  public async completeMediaUpload(
    mediaId: string,
    payload: {
      base64Data?: string;
      buffer?: Buffer;
      /** The file as a stream (Drive import): stored as it is read; only a probe sample is kept in memory. */
      stream?: Readable;
      /** Size cap for `stream`: a larger file makes the asset INVALID. */
      maxBytes?: number;
      width?: number;
      height?: number;
      durationSec?: number;
      sizeBytes?: number;
      skipStoragePut?: boolean;
    } = {}
  ) {
    const asset = await automationPrisma.mediaAsset.findUnique({
      where: { id: mediaId },
      include: {
        postMedia: {
          include: {
            post: {
              include: { contentItem: true },
            },
          },
        },
      },
    });

    if (!asset) {
      throw new Error(`MediaAsset ${mediaId} not found`);
    }

    const objectKey = asset.objectKey || buildStorageObjectKey(asset.id, asset.fileName);
    const lowerName = asset.fileName.toLowerCase();
    const isDocx =
      asset.mimeType ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      asset.mimeType === 'application/vnd.google-apps.document' ||
      lowerName.endsWith('.docx');

    // Only links of each post's current revision count; older revisions are history
    const currentLinks = asset.postMedia.filter((pm) => pm.revision === pm.post.revision);

    let fileBuffer: Buffer | null = null;
    // The whole file's size: from a stream, fileBuffer holds only the probe sample
    let fileBytes = 0;

    // A failed storage write (or an upload that never arrived) throws, so the asset stays PENDING_UPLOAD and
    // the next run retries it instead of marking a file READY that storage doesn't have (B37)
    if (payload.buffer || payload.base64Data) {
      fileBuffer = payload.buffer ?? Buffer.from(payload.base64Data || '', 'base64');
      fileBytes = fileBuffer.length;
      if (!payload.skipStoragePut) {
        await this.storage.put({
          bucket: asset.bucket,
          objectKey,
          data: fileBuffer,
          contentType: asset.mimeType,
        });
      }
    } else {
      // Streamed from Drive straight into storage, or read back from storage: only what the probe or the .docx
      // parser needs stays in memory (B89, B128)
      const maxBytes = isDocx
        ? Math.min(payload.maxBytes ?? MAX_CAPTION_DOCX_BYTES, MAX_CAPTION_DOCX_BYTES)
        : payload.maxBytes;
      const probe = new MediaProbeStream({ keepAll: isDocx, maxBytes });
      try {
        if (payload.stream) {
          await this.storage.put({
            bucket: asset.bucket,
            objectKey,
            data: pipeline(payload.stream, probe, () => undefined),
            contentType: asset.mimeType,
          });
        } else {
          await pipelineAsync(
            await readStorageStream(this.storage, objectKey, asset.bucket),
            probe,
            new Writable({ write: (_chunk, _encoding, done) => done() })
          );
        }
      } catch (err: any) {
        if (probe.tooLarge && maxBytes !== undefined) {
          const invalidReason = `File "${asset.fileName}" is too large to import (limit ${Math.round(maxBytes / 1048576)} MB)`;
          const updatedAsset = await automationPrisma.mediaAsset.update({
            where: { id: asset.id },
            data: { status: 'INVALID', invalidReason },
          });
          for (const pm of currentLinks) {
            await this.blockIfAllowed(pm.postId, invalidReason, 'media-validator');
          }
          return { asset: updatedAsset, extractedCaption: null, transitionedPosts: [] };
        }
        if (payload.stream) throw err;
        throw new Error(`MediaAsset ${asset.id}: uploaded file could not be read from storage: ${err?.message}`);
      }
      fileBuffer = probe.sample();
      fileBytes = probe.bytes;
    }

    let extractedCaption: string | null = null;
    let width = payload.width ?? asset.width ?? undefined;
    let height = payload.height ?? asset.height ?? undefined;
    let durationSec = payload.durationSec ?? asset.durationSec ?? undefined;
    // A streamed Drive file's measured size counts like a size the caller passes
    const sizeBytes =
      payload.sizeBytes ?? (payload.stream ? fileBytes : Number(asset.sizeBytes || fileBytes || 0));

    if (isDocx) {
      if (fileBuffer && fileBuffer.length > 0) {
        try {
          extractedCaption = extractDocxText(fileBuffer);
        } catch (err: any) {
          const invalidReason = `Invalid .docx caption file "${asset.fileName}": ${err?.message}`;
          const updatedAsset = await automationPrisma.mediaAsset.update({
            where: { id: asset.id },
            data: { status: 'INVALID', invalidReason, objectKey },
          });
          for (const pm of currentLinks) {
            await this.blockIfAllowed(pm.postId, invalidReason, 'media-validator');
          }
          return { asset: updatedAsset, extractedCaption: null, transitionedPosts: [] };
        }
      }
    } else {
      if (fileBuffer && fileBuffer.length > 0) {
        const probed = probeMediaBuffer(fileBuffer, asset.mimeType, asset.fileName);
        width = width ?? probed.width;
        height = height ?? probed.height;
        durationSec = durationSec ?? probed.durationSec;
      }

      // Validate media against every linked post's platform (Edge Case #14)
      for (const pm of currentLinks) {
        if (pm.role === 'MAIN') {
          const check = validateMediaForPlatform({
            platform: pm.post.platform,
            mimeType: asset.mimeType,
            fileName: asset.fileName,
            sizeBytes,
            width,
            height,
            durationSec,
          });
          if (!check.valid) {
            const invalidReason = check.invalidReason || 'Media failed platform validation';
            const updatedAsset = await automationPrisma.mediaAsset.update({
              where: { id: asset.id },
              data: {
                status: 'INVALID',
                invalidReason,
                objectKey,
                width: width ?? null,
                height: height ?? null,
                durationSec: durationSec ?? null,
              },
            });
            await this.blockIfAllowed(pm.postId, invalidReason, 'media-validator');
            return { asset: updatedAsset, extractedCaption: null, transitionedPosts: [] };
          }
        }
      }
    }

    const updatedAsset = await automationPrisma.mediaAsset.update({
      where: { id: asset.id },
      data: {
        status: 'READY',
        invalidReason: null,
        objectKey,
        sizeBytes: BigInt(sizeBytes),
        width: width ?? null,
        height: height ?? null,
        durationSec: durationSec ?? null,
      },
    });

    const transitionedPosts: string[] = [];

    for (const pm of currentLinks) {
      const post = pm.post;

      // The caption from a Drive .docx is written only before approval (B39); an approved post's
      // caption changes only through a new review
      if (extractedCaption !== null && pm.role === 'CAPTION_SOURCE' && PRE_APPROVAL_STATUSES.has(post.status)) {
        await automationPrisma.post.update({
          where: { id: post.id },
          data: {
            caption: extractedCaption,
            captionSource: 'DRIVE_FILE',
          },
        });
      }

      // Check if all PostMedia for this post's current revision are now READY
      const allPostMedia = await automationPrisma.postMedia.findMany({
        where: { postId: post.id, revision: post.revision },
        include: { asset: true },
      });

      const allReady =
        allPostMedia.length > 0 &&
        allPostMedia.every((m) => m.asset.status === 'READY');

      if (allReady) {
        const freshPost = await automationPrisma.post.findUnique({
          where: { id: post.id },
        });
        if (freshPost && freshPost.status === 'BLOCKED') {
          await transition(post.id, 'FILE_RESOLVED', {
            actorId: 'ingest-bot',
            comment: 'All media and caption assets uploaded and validated',
          });
          transitionedPosts.push(post.id);
        }

        // Save the PostRevision snapshot, also for a revision made when Drive files changed after approval
        if (freshPost && !FINAL_POST_STATUSES.has(freshPost.status as PostStatusType)) {
          await this.ensureRevisionSnapshot(post.id, 'ingest-bot');
        }
      }
    }

    return {
      asset: {
        ...updatedAsset,
        sizeBytes: Number(updatedAsset.sizeBytes),
      },
      extractedCaption,
      transitionedPosts,
    };
  }

  /**
   * Marks an asset INVALID before it is downloaded (too large to import) and blocks the posts waiting for it.
   */
  private async markAssetInvalid(assetId: string, invalidReason: string): Promise<void> {
    const asset = await automationPrisma.mediaAsset.update({
      where: { id: assetId },
      data: { status: 'INVALID', invalidReason },
      include: { postMedia: { include: { post: true } } },
    });
    for (const pm of asset.postMedia) {
      if (pm.revision !== pm.post.revision) continue;
      await this.blockIfAllowed(pm.postId, invalidReason, 'media-validator');
    }
  }

  /**
   * Autonomous Flow 1 Dump:
   * 1. Fetches Content Calendar from Google Drive via service_account.json
   * 2. Upserts ContentItems & Posts in the window
   * 3. Scans 07_Social_media date folders for ready assets (.mp4, .mov, .jpg, .png, Caption.docx)
   * 4. Downloads matched files and saves to Storage, probing metadata & extracting docx captions
   * 5. Automatically transitions posts with complete assets to PENDING_REVIEW
   * 6. Queues the approval request emails in the notification outbox for its dispatcher
   */
  public async dumpFromDrive(options?: {
    sheetId?: string;
    referenceDate?: string | Date;
    daysAhead?: number;
    windowStartYmd?: string;
    windowEndYmd?: string;
    timeZone?: string;
    sendNotification?: boolean;
    async?: boolean;
    jobRunId?: string;
    concurrency?: number;
  }): Promise<{
    windowStartYmd: string;
    windowEndYmd: string;
    totalCalendarRows: number;
    postsCreated: number;
    postsUpdated: number;
    postsNeedingFolders: number;
    downloadedAssetsCount: number;
    transitionedToReview: string[];
    notificationsQueued: number;
    status?: string;
    warnings: string[];
  }> {
    console.log('[DumpFromDrive] Starting autonomous content dump from Google Drive...');
    const ctx = getGoogleDriveClient();
    if (!ctx) {
      throw new Error('Google service account credentials not found in candidate paths');
    }

    const sheetId = options?.sheetId || process.env.CALENDAR_FILE_ID || '1eb9XK1hvhX-ABd4nHjpmMBdtTH6cmMgL';
    console.log(`[DumpFromDrive] Fetching calendar sheet ${sheetId}...`);
    const calBuf = await fetchCalendarSpreadsheetBuffer(ctx.drive, sheetId);
    const sheets = parseXlsxBuffer(calBuf);

    // The raw sheet rows (all columns, no default time) go through the same parser as /internal/ingest/rows,
    // so both give a row the same key and hash (B126)
    const rawRows: RawCalendarRowInput[] = [];
    for (const sheet of sheets) {
      if (!sheet.name.toLowerCase().includes('calendar')) continue;
      for (const r of sheet.rows) {
        rawRows.push({ rowNumber: r.rowNumber, tab: sheet.name, cells: r.cells });
      }
    }

    // markUnseenRows: a post whose row left the sheet is cancelled after 2 runs here too (B31), within the
    // bounds ingestRows sets for that check (B33)
    const ingestResult = await this.ingestRows({
      sheetId,
      rows: rawRows,
      referenceDate: options?.referenceDate,
      dumpDaysBefore: options?.daysAhead ?? 14,
      windowStartYmd: options?.windowStartYmd,
      windowEndYmd: options?.windowEndYmd,
      timeZone: options?.timeZone,
      markUnseenRows: true,
    });
    const totalCalendarRows = ingestResult.stagedRowCount + ingestResult.outOfWindowCount;
    const warnings = [...ingestResult.warnings];

    console.log(
      `[DumpFromDrive] Ingest completed: rows=${totalCalendarRows}, created=${ingestResult.postsCreated}, updated=${ingestResult.postsUpdated}, needingFolders=${ingestResult.postsNeedingFolders.length}`
    );

    console.log('[DumpFromDrive] Scanning Google Drive folders for ready assets...');
    const failedPaths: string[] = [];
    const folderListings = await scanSocialMediaDriveFolders(ctx.drive, undefined, {
      fromDate: ingestResult.windowStartYmd,
      toDate: ingestResult.windowEndYmd,
      failedPaths,
    });
    const listingsMap = new Map<string, DriveFolderListing>();
    for (const fl of folderListings) {
      const clean = (fl.drivePath || '').replace(/^\/+|\/+$/g, '');
      listingsMap.set(clean, fl);
    }
    const underFailedListing = (path: string) =>
      failedPaths.some((fp) => path === fp || path.startsWith(`${fp}/`));

    const folderListingInputs: FolderListingItemInput[] = [];
    for (const p of ingestResult.postsNeedingFolders) {
      const clean = p.drivePath.replace(/^\/+|\/+$/g, '');
      const shortClean = clean.replace(/^07_Social_media\//, '');
      // A folder Drive failed to list is unknown, not missing: its posts are left as they are (B124)
      if (underFailedListing(clean) || underFailedListing(shortClean)) {
        warnings.push(`DRIVE_LISTING_FAILED: ${clean} could not be listed; post ${p.postId} left unchanged`);
        continue;
      }
      const found = listingsMap.get(clean) || listingsMap.get(shortClean);
      folderListingInputs.push({
        postId: p.postId,
        drivePath: p.drivePath,
        folderFound: Boolean(found && found.folderFound !== false),
        files: found?.files || [],
        subfolders: found?.subfolders || [],
      });
    }

    const folderProcResult = await this.processFolderListings({
      listings: folderListingInputs,
    });
    for (const res of folderProcResult.results) {
      if (res.error) warnings.push(`FOLDER_LISTING_FAILED: post ${res.postId}: ${res.error}`);
      if (res.warning) warnings.push(`FOLDER_LISTING_NOT_APPLIED: post ${res.postId}: ${res.warning}`);
    }

    const allUploads: Array<{
      mediaAssetId: string;
      driveFileId: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
    }> = [];
    for (const res of folderProcResult.results) {
      for (const upl of res.uploadsNeeded) {
        allUploads.push(upl);
      }
    }

    const candidatePostIds = Array.from(
      new Set(ingestResult.postsNeedingFolders.map((p) => p.postId))
    );

    const recordJobRun = async (data: { stats?: Record<string, any>; error: string | null }) => {
      if (!options?.jobRunId) return;
      try {
        // JobRun has no status column: a run is finished by finishedAt and failed when error is set (B133)
        await automationPrisma.jobRun.update({
          where: { id: options.jobRunId },
          data: {
            finishedAt: new Date(),
            ...(data.stats ? { stats: data.stats } : {}),
            error: data.error,
          },
        });
      } catch (jobErr: any) {
        console.error(`[DumpFromDrive] Failed to record JobRun ${options.jobRunId}:`, jobErr?.message);
      }
    };

    const runDownloads = async () => {
      try {
        let downloadedAssetsCount = 0;
        const allTransitioned = new Set<string>();
        const failedDownloads: string[] = [];

        // The request can't raise concurrency, a file over the size cap is never downloaded, and large files are
        // not downloaded side by side (B128)
        const concurrency = Math.min(Math.max(Math.floor(Number(options?.concurrency) || 4), 1), 4);
        const maxFileBytes = (Number(process.env.DRIVE_MAX_DOWNLOAD_MB) || 1024) * 1024 * 1024;
        const batchBytes = (Number(process.env.DRIVE_DOWNLOAD_BATCH_MB) || 512) * 1024 * 1024;

        const batches: Array<typeof allUploads> = [];
        let batch: typeof allUploads = [];
        let batchSize = 0;
        for (const upl of allUploads) {
          const size = upl.sizeBytes || 0;
          if (batch.length > 0 && (batch.length >= concurrency || batchSize + size > batchBytes)) {
            batches.push(batch);
            batch = [];
            batchSize = 0;
          }
          batch.push(upl);
          batchSize += size;
        }
        if (batch.length > 0) batches.push(batch);

        console.log(
          `[DumpFromDrive] Processing ${allUploads.length} uploads in ${batches.length} batches (concurrency<=${concurrency})...`
        );

        for (const current of batches) {
          await Promise.all(
            current.map(async (upl) => {
              try {
                if (upl.sizeBytes > maxFileBytes) {
                  const reason = `File "${upl.fileName}" is too large to import (${Math.round(upl.sizeBytes / 1048576)} MB, limit ${Math.round(maxFileBytes / 1048576)} MB)`;
                  await this.markAssetInvalid(upl.mediaAssetId, reason);
                  failedDownloads.push(reason);
                  return;
                }
                console.log(`[DumpFromDrive] Downloading asset "${upl.fileName}" (${upl.driveFileId})...`);
                // Streamed from Drive into storage under the size cap, never held in memory whole (B128)
                const fileStream = await openDriveFileStream(ctx.drive, upl.driveFileId, upl.mimeType);
                const completed = await this.completeMediaUpload(upl.mediaAssetId, {
                  stream: fileStream,
                  maxBytes: maxFileBytes,
                }).finally(() => fileStream.destroy());
                downloadedAssetsCount++;
                for (const pid of completed.transitionedPosts) {
                  allTransitioned.add(pid);
                }
              } catch (dlErr: any) {
                failedDownloads.push(`"${upl.fileName}": ${dlErr?.message}`);
                console.error(
                  `[DumpFromDrive] Failed to download/complete asset "${upl.fileName}" (${upl.driveFileId}):`,
                  dlErr?.message
                );
              }
            })
          );
        }

        // Identify all posts that are now in PENDING_REVIEW
        const checkPostIds = Array.from(
          new Set([...Array.from(allTransitioned), ...candidatePostIds])
        );

        const pendingPosts = await automationPrisma.post.findMany({
          where: {
            id: { in: checkPostIds },
            status: 'PENDING_REVIEW',
          },
        });

        // Review requests go through the outbox only: its dispatcher sends them, applies the dry-run rules and
        // retries failures (B56)
        let notificationsQueued = 0;
        if (options?.sendNotification !== false) {
          for (const p of pendingPosts) {
            try {
              const queued = await notificationService.queueReviewRequest({
                id: p.id,
                platform: p.platform,
                scheduledAt: p.scheduledAt,
                title: p.title,
                caption: p.caption,
                revision: p.revision,
              });
              if (queued.created) {
                notificationsQueued++;
              }
            } catch (notifErr: any) {
              console.warn(`[DumpFromDrive] Failed to queue review request for post ${p.id}:`, notifErr?.message);
            }
          }
        }

        console.log(
          `[DumpFromDrive] Completed download/review cycle: downloaded=${downloadedAssetsCount} assets, failed=${failedDownloads.length}, transitioned=${allTransitioned.size} posts, notificationsQueued=${notificationsQueued}.`
        );

        await recordJobRun({
          stats: {
            windowStartYmd: ingestResult.windowStartYmd,
            windowEndYmd: ingestResult.windowEndYmd,
            totalCalendarRows,
            postsCreated: ingestResult.postsCreated,
            postsUpdated: ingestResult.postsUpdated,
            downloadedAssetsCount,
            failedDownloadsCount: failedDownloads.length,
            transitionedToReview: Array.from(allTransitioned),
            notificationsQueued,
            warnings,
          },
          error:
            failedDownloads.length > 0
              ? `${failedDownloads.length} asset download(s) failed: ${failedDownloads.slice(0, 10).join('; ')}`
              : null,
        });

        return {
          downloadedAssetsCount,
          transitionedToReview: Array.from(allTransitioned),
          notificationsQueued,
        };
      } catch (runErr: any) {
        await recordJobRun({ error: `Dump download run failed: ${runErr?.message}` });
        throw runErr;
      }
    };

    if (options?.async) {
      console.log('[DumpFromDrive] Async mode requested. Running download tasks in background.');
      setImmediate(() => {
        runDownloads().catch((err) => {
          console.error('[DumpFromDrive] Async background run error:', err?.message);
        });
      });

      return {
        windowStartYmd: ingestResult.windowStartYmd,
        windowEndYmd: ingestResult.windowEndYmd,
        totalCalendarRows,
        postsCreated: ingestResult.postsCreated,
        postsUpdated: ingestResult.postsUpdated,
        postsNeedingFolders: ingestResult.postsNeedingFolders.length,
        downloadedAssetsCount: 0,
        transitionedToReview: [],
        notificationsQueued: 0,
        status: 'PROCESSING_IN_BACKGROUND',
        warnings,
      };
    }

    const runResult = await runDownloads();

    return {
      windowStartYmd: ingestResult.windowStartYmd,
      windowEndYmd: ingestResult.windowEndYmd,
      totalCalendarRows,
      postsCreated: ingestResult.postsCreated,
      postsUpdated: ingestResult.postsUpdated,
      postsNeedingFolders: ingestResult.postsNeedingFolders.length,
      downloadedAssetsCount: runResult.downloadedAssetsCount,
      transitionedToReview: runResult.transitionedToReview,
      notificationsQueued: runResult.notificationsQueued,
      status: 'SUCCESS',
      warnings,
    };
  }
}

export const ingestService = new IngestService();
