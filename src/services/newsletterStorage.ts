import { getSupabaseClient } from './supabaseStorageService';

export const NEWSLETTER_BUCKET = 'news-letter';

/** A campaign key / issue month: YYYY-MM. */
export const NEWSLETTER_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * The PDF source of a campaign: its pdfPath, or its month key when the path is empty or only a month folder
 * ('2027/01'), which can't be signed.
 */
export function normalizeNewsletterPdfSource(pdfPath: string | null | undefined, campaignKey: string): string {
  const path = (pdfPath || '').trim();
  return !path || /^(news-letter\/)?\d{4}\/\d{2}\/?$/.test(path) ? campaignKey : path;
}

/**
 * Permanent link to a month's issue. The API redirects it to a fresh signed URL on every click, so links in
 * emails never expire (signed URLs last 30 days).
 */
export function getNewsletterIssueLink(month: string): string {
  const apiBase = (process.env.API_URL || process.env.FRONTEND_URL || '').replace(/\/$/, '');
  return `${apiBase}/api/v1/newsletter/pdf?month=${encodeURIComponent(month)}`;
}

/** The issue new subscribers get with the welcome and Issue #1 emails: NEWSLETTER_WELCOME_ISSUE (YYYY-MM). */
export function getWelcomeIssueMonth(): string {
  const configured = (process.env.NEWSLETTER_WELCOME_ISSUE || '').trim();
  return NEWSLETTER_MONTH_PATTERN.test(configured) ? configured : '2026-10';
}

/**
 * Resolves the Supabase Storage PDF path and generates a signed URL.
 * Automatically handles:
 * - Direct relative path (e.g. '2026/10/NEWSLETTER_DESKTOP_FINAL_REVISED.pdf')
 * - Bucket-prefixed path (e.g. 'news-letter/2026/10/NEWSLETTER_DESKTOP_FINAL_REVISED.pdf')
 * - Campaign key derivation (e.g. '2026-10' -> searches '2026/10')
 * With `exactMonth`, a campaign key resolves only to that month's own PDF: no earlier month, no default file
 * (a send or a month link must never get another issue).
 */
export async function getNewsletterPdfAttachmentUrl(
  pathOrCampaignKey?: string | null,
  options: { exactMonth?: boolean } = {}
): Promise<string | null> {
  try {
    const supabase = await getSupabaseClient();
    let targetPath = (pathOrCampaignKey || '').trim();

    // Strip bucket prefix if user provided 'news-letter/...'
    if (targetPath.startsWith(`${NEWSLETTER_BUCKET}/`)) {
      targetPath = targetPath.slice(`${NEWSLETTER_BUCKET}/`.length);
    }

    // If path is a full Supabase URL already, extract the object path or return it
    if (targetPath.startsWith('http://') || targetPath.startsWith('https://')) {
      const match = targetPath.match(new RegExp(`/storage/v1/object/(?:public|sign)/${NEWSLETTER_BUCKET}/([^?]+)`));
      if (match && match[1]) {
        targetPath = decodeURIComponent(match[1]);
      } else {
        // Return existing URL if external
        return targetPath;
      }
    }

    // If path is empty or a campaign key format like '2026-10'
    if (!targetPath || /^20\d\d-\d\d$/.test(targetPath)) {
      if (options.exactMonth && !targetPath) {
        return null;
      }
      const now = new Date();
      const defaultYear = now.getUTCFullYear();
      const defaultMonth = now.getUTCMonth() + 1;

      let targetYear = targetPath ? parseInt(targetPath.split('-')[0], 10) : defaultYear;
      let targetMonth = targetPath ? parseInt(targetPath.split('-')[1], 10) : defaultMonth;
      let resolvedFile: string | null = null;

      // Check target month; if empty, fall back to the latest available preceding month (up to 12 months)
      const monthsToSearch = options.exactMonth ? 1 : 12;
      for (let i = 0; i < monthsToSearch; i++) {
        const folderPath = `${targetYear}/${String(targetMonth).padStart(2, '0')}`;
        try {
          const { data: files, error } = await supabase.storage.from(NEWSLETTER_BUCKET).list(folderPath);

          if (!error && Array.isArray(files) && files.length > 0) {
            const pdfFile = files.find(
              (f) => f.name.toLowerCase().endsWith('.pdf') && f.name !== '.emptyFolderPlaceholder'
            );

            if (pdfFile) {
              resolvedFile = `${folderPath}/${pdfFile.name}`;
              break;
            }
          }
        } catch (_) {
          // Continue search in previous month
        }

        targetMonth--;
        if (targetMonth < 1) {
          targetMonth = 12;
          targetYear--;
        }
      }

      if (resolvedFile) {
        targetPath = resolvedFile;
      } else if (options.exactMonth) {
        return null;
      } else {
        // Fallback default convention
        targetPath = '2026/11/NEWSLETTER NOVEMBER.pdf';
      }
    }

    // Generate a secure signed URL (30 days) from private Supabase storage bucket
    const expiresInSeconds = 30 * 24 * 60 * 60; // 30 days
    const { data: signedData, error: signError } = await supabase.storage
      .from(NEWSLETTER_BUCKET)
      .createSignedUrl(targetPath, expiresInSeconds);

    if (signedData?.signedUrl) {
      return signedData.signedUrl;
    }

    if (signError) {
      console.warn(`[NewsletterStorage] Failed to create signed URL for private object ${targetPath}:`, signError.message);
    }

    return null;
  } catch (error: any) {
    console.error('[NewsletterStorage] Error resolving PDF attachment URL from Supabase Storage:', error?.message || error);
    return null;
  }
}
