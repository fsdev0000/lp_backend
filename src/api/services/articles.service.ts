import crypto from 'crypto';
import { articlesRepository, ArticlesRepository } from '../repositories/articles.repository';
import { parseAndValidateArticleInput, Article, ArticleSummary, ParsedArticleInput } from '../validation/articles.validation';
import { getSecret } from '../../services/secrets';
import { normalizeArticleContent } from '../utils/articleContentNormalizer';
import {
  translationService,
  calculateSourceHash,
  articleSourceFields,
  resolveDutchOverrides,
} from '../../services/translation/translationService';

/**
 * Fingerprint of the translation a reviewer sees (GET /translation returns it as `review_hash`).
 * Approve must send it back, so a translation that changed after the review is never approved unseen.
 */
function calculateTranslationReviewHash(translation: any): string {
  const payload = JSON.stringify([
    translation?.title ?? '',
    translation?.excerpt ?? '',
    translation?.content ?? '',
    translation?.meta_title ?? '',
    translation?.meta_description ?? '',
    Array.isArray(translation?.keywords) ? translation.keywords : [],
    translation?.source_hash ?? '',
    translation?.translated_at ?? '',
  ]);
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export type ApproveTranslationResult = { ok: true } | { ok: false; status: number; error: string };

export class ArticlesService {
  private cachedArticlesList: Map<string, { data: ArticleSummary[]; timestamp: number }> = new Map();
  private cachedArticlesBySlug: Map<string, { data: Article; timestamp: number }> = new Map();
  private readonly CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

  constructor(private repo: ArticlesRepository = articlesRepository) {}

  /**
   * Clears in-memory cache when articles are updated or deleted.
   */
  public clearCache(slug?: string): void {
    this.cachedArticlesList.clear();
    if (slug) {
      const lower = slug.toLowerCase();
      this.cachedArticlesBySlug.delete(`en:prod:${lower}`);
      this.cachedArticlesBySlug.delete(`en:staging:${lower}`);
      this.cachedArticlesBySlug.delete(`nl:prod:${lower}`);
      this.cachedArticlesBySlug.delete(`nl:staging:${lower}`);
    } else {
      this.cachedArticlesBySlug.clear();
    }
  }

  /**
   * Verifies if the provided x-api-key matches ARTICLES_API_KEY from environment or Vault.
   */
  async verifyApiKey(providedKey?: string): Promise<boolean> {
    if (!providedKey) return false;
    // 1. Read directly from .env (e.g. VPS environment), fallback to Supabase Vault
    const expectedKey = process.env.ARTICLES_API_KEY || (await getSecret('ARTICLES_API_KEY'));
    if (!expectedKey) {
      console.warn('[articles.service] No ARTICLES_API_KEY configured in .env or Vault');
      return false;
    }
    // Constant-time compare (hashing first gives equal lengths)
    const provided = crypto.createHash('sha256').update(providedKey.trim()).digest();
    const expected = crypto.createHash('sha256').update(expectedKey.trim()).digest();
    return crypto.timingSafeEqual(provided, expected);
  }

  /**
   * Lists all published articles for the website.
   * If locale is 'nl', returns Dutch translations where available.
   * Cached in memory separately for production (approved-only) vs staging preview.
   */
  async listPublishedArticles(locale: string = 'en', allowUnapproved: boolean = false): Promise<ArticleSummary[]> {
    const locKey = locale.toLowerCase().startsWith('nl') ? 'nl' : 'en';
    const modeKey = allowUnapproved ? 'staging' : 'prod';
    const cacheKey = `${locKey}:${modeKey}`;
    const now = Date.now();
    const cached = this.cachedArticlesList.get(cacheKey);

    if (cached && now - cached.timestamp < this.CACHE_TTL_MS) {
      return cached.data;
    }

    const articles = await this.repo.findPublishedArticles(locKey, allowUnapproved);
    const normalized = articles.map((article: any) => {
      if (article.content) {
        return {
          ...article,
          content: normalizeArticleContent(article.content),
        };
      }
      return article;
    });

    this.cachedArticlesList.set(cacheKey, {
      data: normalized,
      timestamp: now,
    });

    return normalized;
  }

  /**
   * Returns a single published article by slug.
   * If locale is 'nl', returns Dutch translations where available.
   * Cached in memory separately for production (approved-only) vs staging preview.
   */
  async getPublishedArticleBySlug(
    slug: string,
    locale: string = 'en',
    allowUnapproved: boolean = false
  ): Promise<Article | null> {
    const locKey = locale.toLowerCase().startsWith('nl') ? 'nl' : 'en';
    const modeKey = allowUnapproved ? 'staging' : 'prod';
    const cacheKey = `${locKey}:${modeKey}:${slug.toLowerCase()}`;
    const now = Date.now();
    const cached = this.cachedArticlesBySlug.get(cacheKey);

    if (cached && now - cached.timestamp < this.CACHE_TTL_MS) {
      return cached.data;
    }

    const article = await this.repo.findArticleBySlug(slug, true, locKey, allowUnapproved);
    if (!article) return null;

    const normalized = {
      ...article,
      content: normalizeArticleContent(article.content),
    };

    this.cachedArticlesBySlug.set(cacheKey, {
      data: normalized,
      timestamp: now,
    });

    return normalized;
  }

  /**
   * Triggers background translation for an article (English -> Dutch).
   * Non-blocking, idempotent: skips when a translation of this exact English already exists, whatever its
   * review status, unless `force` (the retry endpoint).
   * Translates the saved row, not the request: fields left out of an upsert keep their saved values, and the
   * public review gate compares against the saved English.
   */
  public async triggerAutoTranslation(input: ParsedArticleInput, options: { force?: boolean } = {}): Promise<void> {
    const slug = input.slug;

    try {
      // 1. Check existing translation to avoid redundant API calls
      const existing = await this.repo.getArticleRaw(slug);
      if (!existing) {
        console.warn(`[Translation] Article "${slug}" not found; nothing to translate.`);
        return;
      }
      const fields = articleSourceFields(existing);
      const existingNl = existing.translations?.nl;
      const currentHash = calculateSourceHash(fields);

      if (!options.force && existingNl && existingNl.source_hash === currentHash && existingNl.content) {
        console.log(`[Translation] Skipping translation for "${slug}": source hash unchanged.`);
        return;
      }

      console.log(`[Translation] Starting automatic background translation for "${slug}"...`);

      // 2. Mark background translation as processing (does not wipe existing translations or status)
      await this.repo.updateArticleTranslation(slug, 'nl', {
        background_status: 'processing',
        translation_started_at: new Date().toISOString(),
      });

      // 3. Execute translation (reviewed overrides apply only if written for this English)
      const overrides = resolveDutchOverrides(existing.slug, existingNl, currentHash);
      const result = await translationService.translateArticle(fields, overrides);

      // 4. Save Dutch translation as pending_review (requires explicit human approval before going live).
      // The source hash is written only here, on success.
      await this.repo.updateArticleTranslation(slug, 'nl', {
        status: 'pending_review',
        approved: false,
        approved_at: null,
        approved_by: null,
        approved_source_hash: null,
        background_status: 'completed',
        title: result.title,
        excerpt: result.excerpt,
        content: result.content,
        meta_title: result.meta_title,
        meta_description: result.meta_description,
        keywords: result.keywords,
        source_hash: result.source_hash,
        translated_at: result.translated_at,
        provider: result.provider,
        providers: result.providers,
        ...(overrides ? { overrides } : {}),
        overrides_outdated: result.overrides_outdated,
        error: null,
      });

      this.clearCache(slug);
      console.log(`[Translation] Successfully completed Dutch translation for "${slug}".`);
    } catch (err: any) {
      console.error(`[Translation] Failed to translate article "${slug}":`, err.message);
      try {
        // Record failure state without deleting existing good translation
        await this.repo.updateArticleTranslation(slug, 'nl', {
          background_status: 'failed',
          error: err.message,
          translation_failed_at: new Date().toISOString(),
        });
      } catch (dbErr: any) {
        console.error(`[Translation] Failed to record error state in DB for "${slug}":`, dbErr.message);
      }
    }
  }

  /**
   * Approves a translation, marking it completed and approved for public serving.
   * Only a completed, complete translation of the current English, and only the version the reviewer saw
   * (`reviewHash` from GET /translation). Records who approved.
   */
  async approveTranslation(
    slug: string,
    locale: string = 'nl',
    review: { reviewHash?: string; approvedBy?: string } = {}
  ): Promise<ApproveTranslationResult> {
    const raw = await this.repo.getArticleRaw(slug);
    const translation = raw?.translations?.[locale];
    if (!raw || !translation) {
      return { ok: false, status: 404, error: 'Article or Dutch translation not found' };
    }

    const approvedBy = typeof review.approvedBy === 'string' ? review.approvedBy.trim() : '';
    if (!approvedBy || !review.reviewHash) {
      return {
        ok: false,
        status: 400,
        error: 'approved_by and review_hash (from GET /translation) are required',
      };
    }

    if (translation.background_status !== 'completed') {
      return {
        ok: false,
        status: 409,
        error: `Translation is ${translation.background_status || 'not completed'}; only a completed translation can be approved`,
      };
    }

    const requiredFields = ['title', 'excerpt', 'content', 'meta_title', 'meta_description'];
    if (requiredFields.some((field) => typeof translation[field] !== 'string' || !translation[field].trim())) {
      return { ok: false, status: 409, error: 'Translation is incomplete' };
    }

    const currentHash = calculateSourceHash(articleSourceFields(raw));
    if (translation.source_hash !== currentHash) {
      return {
        ok: false,
        status: 409,
        error: 'Translation is outdated: the English changed since it was made. Retry the translation first.',
      };
    }

    if (review.reviewHash !== calculateTranslationReviewHash(translation)) {
      return {
        ok: false,
        status: 409,
        error: 'Translation changed since it was reviewed. Reload it, review again and approve with the new review_hash.',
      };
    }

    const approved = await this.repo.approveTranslationIfUnchanged(
      slug,
      locale,
      translation.translated_at ?? null,
      currentHash,
      {
        status: 'completed',
        approved: true,
        approved_at: new Date().toISOString(),
        approved_by: approvedBy,
        approved_source_hash: currentHash,
      }
    );
    if (!approved) {
      return { ok: false, status: 409, error: 'Translation changed while approving. Reload and review again.' };
    }

    this.clearCache(slug);
    return { ok: true };
  }

  /**
   * Validates and upserts an article by slug.
   * Saves English immediately, and kicks off async background Dutch translation.
   */
  async upsertArticle(
    rawBody: any,
    headers: Record<string, any>,
    query: Record<string, any>
  ): Promise<{ success: boolean; error?: string; received?: any; article?: any }> {
    const validation = parseAndValidateArticleInput(rawBody, headers, query);
    if (!validation.valid || !validation.data) {
      return {
        success: false,
        error: validation.error,
        received: validation.received,
      };
    }

    const saved = await this.repo.upsertArticle(validation.data);
    this.clearCache(validation.data.slug);

    // Automatically trigger Dutch translation asynchronously in background (zero block on n8n)
    setImmediate(() => {
      this.triggerAutoTranslation(validation.data!).catch((err) => {
        console.error('[Translation] Async translation trigger uncaught error:', err);
      });
    });

    return {
      success: true,
      article: saved,
    };
  }

  /**
   * Retrieves translation status and raw payloads for an article.
   */
  async getArticleTranslationStatus(slug: string): Promise<any> {
    const raw = await this.repo.getArticleRaw(slug);
    if (!raw) return null;

    const nl = raw.translations?.nl;
    return {
      id: raw.id,
      slug: raw.slug,
      title: raw.title,
      translations: raw.translations || {},
      // For review: the hash of the current English (a translation with another source_hash is outdated),
      // and the fingerprint of this Dutch version, to send back on approve
      current_source_hash: calculateSourceHash(articleSourceFields(raw)),
      review_hash: nl ? calculateTranslationReviewHash(nl) : null,
    };
  }

  /**
   * Deletes an article by slug.
   */
  async deleteArticle(slug: string): Promise<boolean> {
    const deleted = await this.repo.deleteArticle(slug);
    if (deleted) {
      this.clearCache(slug);
    }
    return deleted;
  }
}

export const articlesService = new ArticlesService();
