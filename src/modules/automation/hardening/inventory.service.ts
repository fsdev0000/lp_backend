import path from 'path';
import fs from 'fs';
import { automationPrisma } from '../state/transition';
import {
  DEFAULT_FOLDER_RULES,
  resolveChannelAlias,
  resolveExpectedDrivePath,
  matchDriveFolderListing,
  DriveFileInput,
  DriveSubfolderInput,
  FolderRuleConfig,
} from '../ingest/folderMatcher';
import {
  splitChannelsCell,
  isRowMarkedSkipped,
  parseCalendarDateToYmd,
  parseCalendarTimeToHhMm,
} from '../ingest/calendarParser';
import { parseXlsxBuffer } from '../ingest/fileParsers';
import {
  getGoogleDriveClient,
  fetchCalendarSpreadsheetBuffer,
  parseAllCalendarSections,
  scanSocialMediaDriveFolders,
} from '../ingest/driveClient';
import { notificationService } from '../notifications/notification.service';

export interface InventoryCalendarRowInput {
  dateYmd: string;
  timeHhMm?: string;
  channelRaw: string;
  contentType?: string | null;
  subject?: string | null;
  tab?: string;
  rowNumber?: number;
}

export interface InventoryFolderListingInput {
  drivePath: string;
  folderFound?: boolean;
  files?: DriveFileInput[];
  subfolders?: DriveSubfolderInput[];
}

export interface MissingContentItem {
  dateYmd: string;
  channel: string;
  platform: string;
  contentType: string | null;
  subject: string | null;
  expectedDrivePath: string | null;
  reason: string;
}

export interface StreamCoverageItem {
  streamPath: string;
  platform: string;
  postKind: string;
  plannedRows: number;
  readyRows: number;
  readyUntil: string | null;
  daysReady: number;
  isUrgent: boolean; // ready for < 14 days
}

type InventoryStatus = 'HEALTHY' | 'LOW' | 'CRITICAL';

interface RawInventoryAsset {
  name: string;
  stream: string;
  folderPath: string;
  mimeType?: string;
}

export interface InventoryCheckResult {
  checkedFromDate: string;
  checkedToDate: string;
  totalPlannedPosts: number;
  totalReadyPosts: number;
  missingContent: MissingContentItem[];
  coveragePerStream: StreamCoverageItem[];
  calendarGaps: string[];
  emailQueued: boolean;
  notificationId?: string;
}

/**
 * Computes ISO 8601 week key `YYYY-Www` for weekly `INVENTORY_LOW` email deduplication (Plan Section 6 Flow 3 Step 5).
 */
export function getIsoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Automatically connects to Google Drive via Service Account to fetch:
 * 1. 30-day rows from Content Calendar spreadsheet
 * 2. Real-time folder listings in 07_Social_media
 */
async function fetchLiveCalendarRowsAndDriveFolders(
  checkedFromDate: string,
  checkedToDate: string
): Promise<{ rows: InventoryCalendarRowInput[]; folderListings: InventoryFolderListingInput[] }> {
  const ctx = getGoogleDriveClient();
  if (!ctx) {
    return { rows: [], folderListings: [] };
  }

  const calFileId = process.env.CALENDAR_FILE_ID || '1eb9XK1hvhX-ABd4nHjpmMBdtTH6cmMgL';
  const rootFolderId = process.env.DRIVE_ROOT_FOLDER_ID || '177ptcsSWKiBveriapQmPo1KQwFhsi44C';

  let rows: InventoryCalendarRowInput[] = [];
  let folderListings: InventoryFolderListingInput[] = [];

  try {
    console.log(`[InventoryCheck] Fetching calendar ${calFileId} from Google Drive...`);
    const calBuf = await fetchCalendarSpreadsheetBuffer(ctx.drive, calFileId);
    const sheets = parseXlsxBuffer(calBuf);
    const rawItems = parseAllCalendarSections(sheets, {
      fromDate: checkedFromDate,
      toDate: checkedToDate,
    });
    rows = rawItems.map((r) => ({
      dateYmd: r.dateYmd,
      timeHhMm: r.timeHhMm,
      channelRaw: r.channelRaw,
      contentType: r.contentType,
      subject: r.subject,
      tab: r.tab,
      rowNumber: r.rowNumber,
    }));
    console.log(`[InventoryCheck] Extracted ${rows.length} calendar rows between ${checkedFromDate} and ${checkedToDate} across all sheet sections.`);
  } catch (err: any) {
    console.error('[InventoryCheck] Failed to fetch/parse calendar from Google Drive:', err?.message);
  }

  try {
    console.log(`[InventoryCheck] Scanning Google Drive root ${rootFolderId} for 07_Social_media folders...`);
    folderListings = await scanSocialMediaDriveFolders(ctx.drive, rootFolderId);
    console.log(`[InventoryCheck] Found ${folderListings.length} matching date folders in Google Drive.`);
  } catch (err: any) {
    console.error('[InventoryCheck] Failed to scan Google Drive folders:', err?.message);
  }

  return { rows, folderListings };
}

export class InventoryService {
  /**
   * Flow 3 — Inventory Check (`POST /internal/inventory/check`).
   * Strictly read-only: never downloads, uploads, or modifies Post/ContentItem rows.
   * Evaluates 30-day calendar rows against Drive folder listings using Section 4 matching rules.
   */
  public async checkInventory(params: {
    rows: InventoryCalendarRowInput[];
    folderListings: InventoryFolderListingInput[];
    calendarGaps?: string[];
    now?: Date;
    daysAhead?: number;
    isManualRun?: boolean;
  }): Promise<InventoryCheckResult> {
    const now = params.now || new Date();
    const daysAhead =
      params.daysAhead ?? (Number(process.env.INVENTORY_DAYS_AHEAD) || 30);

    const startDay = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
    );
    const endDay = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysAhead)
    );

    const checkedFromDate = startDay.toISOString().slice(0, 10);
    const checkedToDate = endDay.toISOString().slice(0, 10);
    const socialRoot = (process.env.SOCIAL_FOLDER_NAME || '07_Social_media').replace(/\/+$/, '');

    // Load DB channel aliases, folder rules, and accounts (read-only)
    const dbAliases = await automationPrisma.channelAlias.findMany();
    const dbRules = await automationPrisma.folderRule.findMany({ where: { isActive: true } });
    const dbAccounts = await automationPrisma.socialAccount.findMany({ where: { isActive: true } });

    const rules: FolderRuleConfig[] = (
      dbRules.length > 0 ? dbRules : DEFAULT_FOLDER_RULES
    ).map((r) => {
      const defaultRule = DEFAULT_FOLDER_RULES.find(
        (def) => def.drivePath === r.drivePath
      );
      const mergedAliases = Array.from(
        new Set([
          ...(r.contentTypeAliases || []),
          ...(defaultRule ? defaultRule.contentTypeAliases : []),
        ])
      );
      return {
        drivePath: r.drivePath,
        platform: r.platform,
        postKind: r.postKind,
        contentTypeAliases: mergedAliases,
        mode: r.mode,
        expectedFiles: r.expectedFiles,
      };
    });

    let rows = params.rows || [];
    let folderListings = params.folderListings || [];

    if (rows.length === 0 || folderListings.length === 0) {
      console.log('[InventoryCheck] Querying live Google Drive & Content Calendar spreadsheet...');
      const live = await fetchLiveCalendarRowsAndDriveFolders(checkedFromDate, checkedToDate);
      if (rows.length === 0) rows = live.rows;
      if (folderListings.length === 0) folderListings = live.folderListings;
    }

    // Fallback: If rows is still empty (e.g. offline Drive), load from database
    if (rows.length === 0) {
      const dbPosts = await automationPrisma.post.findMany({
        where: {
          scheduledAt: { gte: startDay, lte: endDay },
        },
      });
      rows = dbPosts.map((p) => ({
        dateYmd: p.scheduledAt.toISOString().slice(0, 10),
        timeHhMm: p.scheduledAt.toISOString().slice(11, 16),
        channelRaw: p.platform,
        contentType: 'Post',
        subject: p.title || p.caption?.slice(0, 40) || 'Scheduled Post',
      }));
    }

    const listingsMap = new Map<string, InventoryFolderListingInput>();
    for (const item of folderListings) {
      const cleanPath = (item.drivePath || '').replace(/^\/+|\/+$/g, '');
      listingsMap.set(cleanPath, item);
    }

    const streamStats = new Map<
      string,
      {
        rule: FolderRuleConfig;
        plannedDates: string[];
        missingDates: Set<string>;
        plannedCount: number;
        readyCount: number;
      }
    >();

    for (const r of rules) {
      streamStats.set(r.drivePath, {
        rule: r,
        plannedDates: [],
        missingDates: new Set<string>(),
        plannedCount: 0,
        readyCount: 0,
      });
    }

    const missingContent: MissingContentItem[] = [];
    const calendarGaps: string[] = [...(params.calendarGaps || [])];

    const windowRows = rows.filter(
      (r) => r.dateYmd >= checkedFromDate && r.dateYmd <= checkedToDate
    );

    if (windowRows.length === 0) {
      calendarGaps.push(
        `No calendar rows planned between ${checkedFromDate} and ${checkedToDate}`
      );
    }

    let totalPlannedPosts = 0;
    let totalReadyPosts = 0;

    for (const row of windowRows) {
      if (
        isRowMarkedSkipped({
          subject: row.subject,
          contentType: row.contentType,
          channelRaw: row.channelRaw,
        }).skipped
      ) {
        continue;
      }

      const tokens = splitChannelsCell(row.channelRaw);
      for (const token of tokens) {
        const resolvedChannel = resolveChannelAlias(
          token,
          row.contentType,
          dbAliases,
          dbAccounts
        );
        if (!resolvedChannel.known) {
          continue;
        }

        // Plan Section 6 Flow 3: Manual channels with no Drive folder (Medium, INSPO, Website, X) are not checked;
        // 04_Newsletter_Article (LINKEDIN_NEWSLETTER) IS checked.
        if (
          resolvedChannel.platform === 'MEDIUM' ||
          resolvedChannel.platform === 'INSPO' ||
          resolvedChannel.platform === 'WEBSITE' ||
          resolvedChannel.platform === 'X'
        ) {
          continue;
        }

        totalPlannedPosts += 1;

        const pathResolution = resolveExpectedDrivePath({
          platform: resolvedChannel.platform,
          contentType: row.contentType,
          dateYmd: row.dateYmd,
          folderRules: rules,
          socialRootName: socialRoot,
        });

        if (!pathResolution.drivePath || !pathResolution.rule) {
          missingContent.push({
            dateYmd: row.dateYmd,
            channel: token,
            platform: resolvedChannel.platform,
            contentType: row.contentType ?? null,
            subject: row.subject ?? null,
            expectedDrivePath: null,
            reason:
              pathResolution.blockedReason ||
              `Cannot map content type "${row.contentType || ''}" to a Drive folder`,
          });
          continue;
        }

        const expectedPath = pathResolution.drivePath.replace(/^\/+|\/+$/g, '');
        const stat = streamStats.get(pathResolution.rule.drivePath);
        if (stat) {
          stat.plannedCount += 1;
          stat.plannedDates.push(row.dateYmd);
        }

        const listing = listingsMap.get(expectedPath);
        const folderFound = Boolean(listing && listing.folderFound !== false);

        const matchResult = matchDriveFolderListing({
          platform: resolvedChannel.platform,
          contentType: row.contentType,
          subject: row.subject,
          drivePath: expectedPath,
          folderFound,
          files: listing?.files || [],
          subfolders: listing?.subfolders || [],
        });

        // Flow 3 Step 3: "rows whose date folder is missing, empty, has no usable media, has no caption .docx, or matches ambiguously"
        if (!matchResult.matched || matchResult.missingCaptionDocx) {
          const reason = !matchResult.matched
            ? matchResult.blockedReason || 'Missing or ambiguous media'
            : `Missing caption .docx in ${expectedPath}`;

          missingContent.push({
            dateYmd: row.dateYmd,
            channel: token,
            platform: resolvedChannel.platform,
            contentType: row.contentType ?? null,
            subject: row.subject ?? null,
            expectedDrivePath: expectedPath,
            reason,
          });
          if (stat) {
            stat.missingDates.add(row.dateYmd);
          }
        } else {
          totalReadyPosts += 1;
          if (stat) {
            stat.readyCount += 1;
          }
        }
      }
    }

    const coveragePerStream: StreamCoverageItem[] = [];
    for (const [streamPath, stat] of streamStats.entries()) {
      const sortedPlanned = Array.from(new Set(stat.plannedDates)).sort();
      let readyUntil: string | null = checkedToDate;

      if (stat.plannedCount === 0) {
        readyUntil = null;
      } else if (stat.missingDates.size > 0) {
        const firstMissingDate = Array.from(stat.missingDates).sort()[0];
        const readyBeforeFirstMissing = sortedPlanned.filter((d) => d < firstMissingDate);
        readyUntil =
          readyBeforeFirstMissing.length > 0
            ? readyBeforeFirstMissing[readyBeforeFirstMissing.length - 1]
            : null;
      } else {
        readyUntil = sortedPlanned[sortedPlanned.length - 1] || checkedToDate;
      }

      const daysReady = readyUntil
        ? Math.max(
            0,
            Math.ceil(
              (new Date(`${readyUntil}T00:00:00Z`).getTime() - now.getTime()) /
                (24 * 60 * 60 * 1000)
            )
          )
        : 0;

      // Plan Section 6 Flow 3 Step 4: "Any stream that is ready for less than 14 days is marked URGENT"
      const isUrgent = stat.plannedCount > 0 && stat.missingDates.size > 0 && daysReady < 14;

      coveragePerStream.push({
        streamPath: `${socialRoot}/${streamPath}`,
        platform: stat.rule.platform,
        postKind: stat.rule.postKind,
        plannedRows: stat.plannedCount,
        readyRows: stat.readyCount,
        readyUntil,
        daysReady,
        isUrgent,
      });
    }

    let emailQueued = false;
    let notificationId: string | undefined;

    const hasGaps = missingContent.length > 0 || calendarGaps.length > 0;
    if (hasGaps) {
      const dedupeSuffix = params.isManualRun
        ? `manual-${Date.now()}`
        : getIsoWeekKey(now);

      // Links point at the CRM only; without CRM_BASE_URL the email has no link rather than one to the
      // website or staging (B141)
      const base = (process.env.CRM_BASE_URL || '').trim().replace(/\/+$/, '');
      if (!base) {
        console.warn('[InventoryCheck] CRM_BASE_URL is not set; the inventory email has no CRM link');
      }

      const summaryLine = `${missingContent.length} of ${totalPlannedPosts} posts for the next ${daysAhead} days are not ready`;
      const urgentStreams = coveragePerStream.filter((s) => s.isUrgent);

      const subject = `${
        urgentStreams.length > 0 ? '[URGENT Inventory Low]' : '[Inventory Check]'
      } ${summaryLine}`;

      const bodyLines: string[] = [
        summaryLine,
        '',
        'Coverage per stream:',
        ...coveragePerStream.map(
          (s) =>
            `- ${s.isUrgent ? '[URGENT <14d] ' : ''}${s.streamPath} (${s.platform} ${
              s.postKind
            }): ${s.readyRows}/${s.plannedRows} ready · Ready until: ${
              s.readyUntil || 'none'
            }`
        ),
      ];

      if (missingContent.length > 0) {
        bodyLines.push(
          '',
          'Missing / Incomplete rows:',
          ...missingContent.map(
            (m) =>
              `- ${m.dateYmd} · ${m.platform} (${m.contentType || 'Post'}) · "${
                m.subject || 'Untitled'
              }" -> Expected path: ${m.expectedDrivePath || 'unmapped'} (${m.reason})`
          )
        );
      }

      if (calendarGaps.length > 0) {
        bodyLines.push('', 'Calendar gaps:', ...calendarGaps.map((g) => `- ${g}`));
      }

      if (base) {
        bodyLines.push('', `Inspect in Social CRM (Blocked & Failed): ${base}/blocked`);
      }

      // Sent by the outbox dispatcher, which applies the dry-run rules and retries failures (B56)
      const queued = await notificationService.queueInventoryLow({
        dedupeSuffix,
        subject,
        body: bodyLines.join('\n'),
      });
      emailQueued = queued.created;
      notificationId = queued.notification.id;
    }

    return {
      checkedFromDate,
      checkedToDate,
      totalPlannedPosts,
      totalReadyPosts,
      missingContent,
      coveragePerStream,
      calendarGaps,
      emailQueued,
      notificationId,
    };
  }

  /**
   * Two-Tier Inventory Model (Task 7):
   * available_stock = raw_unscheduled + date_scheduled.
   * Scans /Raw_Inventory/<stream>/ folders in Google Drive + active calendar-scheduled posts in DB.
   * A number that can't be read is null, never a stand-in (B138): no invented assets, counts or burn rate.
   * The Drive scan is cached for INVENTORY_CACHE_MINUTES (default 15).
   */
  public async getTwoTierInventory(options?: {
    daysAhead?: number;
    now?: Date;
  }): Promise<{
    summary: {
      totalAvailableStock: number | null;
      dateScheduledCount: number | null;
      rawUnscheduledCount: number | null;
      burnRatePerWeek: number | null;
      daysOfCoverage: number | null;
      status: InventoryStatus | null;
    };
    byStream: Array<{
      stream: string;
      platform: string;
      dateScheduled: number | null;
      rawUnscheduled: number | null;
      totalAvailable: number | null;
      burnRatePerWeek: number | null;
      daysOfCoverage: number | null;
      status: InventoryStatus | null;
    }>;
    rawAssets: Array<{
      name: string;
      stream: string;
      folderPath: string;
      mimeType?: string;
    }>;
  }> {
    const now = options?.now || new Date();
    const daysAhead = options?.daysAhead || 30;
    const endDay = new Date(now.getTime() + daysAhead * 24 * 3600 * 1000);
    const burnWindowDays = 28;

    // 1. Calculate Tier 1: date_scheduled from DB (posts ready/scheduled in the window)
    let scheduledPosts: Array<{ platform: string }> | null = null;
    try {
      scheduledPosts = await automationPrisma.post.findMany({
        where: {
          scheduledAt: { gte: now, lte: endDay },
          status: { in: ['PENDING_REVIEW', 'APPROVED', 'CHANGES_REQUESTED'] },
        },
        select: { platform: true },
      });
    } catch (err: any) {
      console.warn('[InventoryService] Scheduled posts query failed:', err?.message);
    }

    // Burn rate: posts actually published over the last 4 weeks
    let publishedPosts: Array<{ platform: string }> | null = null;
    try {
      publishedPosts = await automationPrisma.post.findMany({
        where: {
          status: { in: ['PUBLISHED', 'MANUAL_DONE'] },
          publishedAt: { gte: new Date(now.getTime() - burnWindowDays * 24 * 3600 * 1000), lte: now },
        },
        select: { platform: true },
      });
    } catch (err: any) {
      console.warn('[InventoryService] Published posts query failed:', err?.message);
    }

    // 2. Calculate Tier 2: raw_unscheduled assets from /Raw_Inventory/<stream>/
    const rawAssets = await this.scanRawInventoryCached();

    const perWeek = (count: number) => Number(((count / burnWindowDays) * 7).toFixed(2));
    const coverage = (stock: number | null, burnRatePerWeek: number | null) =>
      stock === null || !burnRatePerWeek ? null : Math.round(stock / (burnRatePerWeek / 7));
    const statusFor = (days: number | null): InventoryStatus | null =>
      days === null ? null : days >= 14 ? 'HEALTHY' : days >= 7 ? 'LOW' : 'CRITICAL';

    const dateScheduledCount = scheduledPosts ? scheduledPosts.length : null;
    const rawUnscheduledCount = rawAssets ? rawAssets.length : null;
    const totalAvailableStock =
      dateScheduledCount === null || rawUnscheduledCount === null
        ? null
        : dateScheduledCount + rawUnscheduledCount;
    const burnRatePerWeek = publishedPosts ? perWeek(publishedPosts.length) : null;
    const daysOfCoverage = coverage(totalAvailableStock, burnRatePerWeek);

    // Per-stream breakdown
    const streamDefs = [
      { stream: 'STREAM_A', platform: 'YOUTUBE', label: 'Stream A (YouTube)' },
      { stream: 'STREAM_B', platform: 'INSTAGRAM', label: 'Stream B (Instagram)' },
      { stream: 'STREAM_C', platform: 'LINKEDIN', label: 'Stream C (LinkedIn)' },
      { stream: 'STREAM_D', platform: 'TIKTOK', label: 'Stream D (TikTok)' },
    ];

    const byStream = streamDefs.map((def) => {
      const scheduledInStream = scheduledPosts
        ? scheduledPosts.filter((p) => (p.platform || '').toUpperCase() === def.platform).length
        : null;
      const rawInStream = rawAssets
        ? rawAssets.filter((a) => a.stream.toUpperCase().includes(def.stream)).length
        : null;
      const totalStreamStock =
        scheduledInStream === null || rawInStream === null ? null : scheduledInStream + rawInStream;
      const streamBurnRate = publishedPosts
        ? perWeek(publishedPosts.filter((p) => (p.platform || '').toUpperCase() === def.platform).length)
        : null;
      const streamDays = coverage(totalStreamStock, streamBurnRate);

      return {
        stream: def.label,
        platform: def.platform,
        dateScheduled: scheduledInStream,
        rawUnscheduled: rawInStream,
        totalAvailable: totalStreamStock,
        burnRatePerWeek: streamBurnRate,
        daysOfCoverage: streamDays,
        status: statusFor(streamDays),
      };
    });

    return {
      summary: {
        totalAvailableStock,
        dateScheduledCount,
        rawUnscheduledCount,
        burnRatePerWeek,
        daysOfCoverage,
        status: statusFor(daysOfCoverage),
      },
      byStream,
      rawAssets: rawAssets || [],
    };
  }

  private rawInventoryCache: { at: number; assets: RawInventoryAsset[] } | null = null;

  /**
   * The /Raw_Inventory/<stream>/ files in Drive, or null when Drive isn't configured or the scan failed.
   * A successful scan is reused for INVENTORY_CACHE_MINUTES so the endpoint doesn't scan Drive on every call.
   */
  private async scanRawInventoryCached(): Promise<RawInventoryAsset[] | null> {
    const ttlMs = (Number(process.env.INVENTORY_CACHE_MINUTES) || 15) * 60 * 1000;
    if (this.rawInventoryCache && Date.now() - this.rawInventoryCache.at < ttlMs) {
      return this.rawInventoryCache.assets;
    }

    const ctx = getGoogleDriveClient();
    if (!ctx || !ctx.drive) {
      return null;
    }

    const rawAssets: RawInventoryAsset[] = [];
    try {
      const rootFolderId = process.env.DRIVE_ROOT_FOLDER_ID || '177ptcsSWKiBveriapQmPo1KQwFhsi44C';
      const rootChildren = await ctx.drive.files.list({
        q: `'${rootFolderId}' in parents and trashed = false`,
        fields: 'files(id, name, mimeType)',
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });

      const rawRootFolders = (rootChildren.data.files || []).filter(
        (f) => f.name && /raw.*inventory|inventory.*raw/i.test(f.name)
      );

      for (const rawFolder of rawRootFolders) {
        if (!rawFolder.id) continue;
        const streamFolders = await ctx.drive.files.list({
          q: `'${rawFolder.id}' in parents and trashed = false`,
          fields: 'files(id, name, mimeType)',
          supportsAllDrives: true,
          includeItemsFromAllDrives: true,
        });

        for (const sFolder of streamFolders.data.files || []) {
          if (!sFolder.id || !sFolder.name) continue;
          const files = await ctx.drive.files.list({
            q: `'${sFolder.id}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`,
            fields: 'files(id, name, mimeType, size)',
            supportsAllDrives: true,
            includeItemsFromAllDrives: true,
          });

          for (const file of files.data.files || []) {
            if (file.name) {
              rawAssets.push({
                name: file.name,
                stream: sFolder.name,
                folderPath: `${rawFolder.name}/${sFolder.name}`,
                mimeType: file.mimeType || undefined,
              });
            }
          }
        }
      }
    } catch (err: any) {
      console.warn('[InventoryService] Live Google Drive Raw_Inventory scan error:', err?.message);
      return null;
    }

    this.rawInventoryCache = { at: Date.now(), assets: rawAssets };
    return rawAssets;
  }
}

export const inventoryService = new InventoryService();
