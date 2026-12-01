import { Request, Response } from 'express';
import { z } from 'zod';
import { articlesRepository } from '../../../api/repositories/articles.repository';
import { articlesService } from '../../../api/services/articles.service';
import {
  articleSourceFields,
  calculateSourceHash,
  resolveDutchOverrides,
  translationService,
} from '../../../services/translation/translationService';

function formatSummaryDto(r: any) {
  const translations = typeof r.translations === 'object' && r.translations !== null ? r.translations : {};
  const nl = translations.nl || null;
  const nlExists = Boolean(nl && (nl.title || nl.content));
  const nlStatus: string = nlExists
    ? nl.approved === true
      ? 'approved'
      : nl.status || 'pending_review'
    : 'missing';

  return {
    id: String(r.id),
    slug: String(r.slug),
    title: String(r.title || ''),
    excerpt: String(r.excerpt || ''),
    pillar: String(r.pillar || ''),
    pillarColor: r.pillar_color || null,
    publishDate: r.publish_date
      ? typeof r.publish_date === 'string'
        ? r.publish_date.slice(0, 10)
        : new Date(r.publish_date).toISOString().slice(0, 10)
      : null,
    readingTime: typeof r.reading_time === 'number' ? r.reading_time : null,
    author: String(r.author || 'Lionel Eersteling'),
    published: Boolean(r.published),
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    nl: {
      exists: nlExists,
      status: nlStatus,
      approved: nl?.approved === true,
      approvedAt: nl?.approved_at || null,
      approvedBy: nl?.approved_by || null,
      provider: nl?.provider || null,
      title: nl?.title || '',
      translatedAt: nl?.translated_at || null,
      error: nl?.error || null,
    },
  };
}

function formatDetailDto(r: any) {
  const summary = formatSummaryDto(r);
  const translations = typeof r.translations === 'object' && r.translations !== null ? r.translations : {};
  const nl = translations.nl || {};

  return {
    ...summary,
    en: {
      title: String(r.title || ''),
      excerpt: String(r.excerpt || ''),
      metaTitle: String(r.meta_title || ''),
      metaDescription: String(r.meta_description || ''),
      keywords: Array.isArray(r.keywords) ? r.keywords.map(String) : [],
      content: String(r.content || ''),
    },
    nl: {
      ...summary.nl,
      title: String(nl.title || ''),
      excerpt: String(nl.excerpt || ''),
      metaTitle: String(nl.meta_title || ''),
      metaDescription: String(nl.meta_description || ''),
      keywords: Array.isArray(nl.keywords) ? nl.keywords.map(String) : [],
      content: String(nl.content || ''),
      editedBy: nl.edited_by || null,
      editedAt: nl.edited_at || null,
    },
  };
}

const localeFieldsSchema = z.object({
  title: z.string().trim().min(1, 'Title cannot be empty').max(300).optional(),
  excerpt: z.string().trim().max(1500).optional(),
  metaTitle: z.string().trim().max(300).optional(),
  metaDescription: z.string().trim().max(500).optional(),
  keywords: z.array(z.string().trim().min(1)).max(30).optional(),
  content: z.string().optional(),
});

const updateArticleSchema = z.object({
  published: z.boolean().optional(),
  pillar: z.string().trim().min(1).max(120).optional(),
  author: z.string().trim().min(1).max(120).optional(),
  readingTime: z.number().int().min(1).max(120).optional(),
  en: localeFieldsSchema.optional(),
  nl: localeFieldsSchema.optional(),
  nlApproved: z.boolean().optional(),
});

const approveSchema = z.object({
  approved: z.boolean().default(true),
});

function isAllowedCorporateWorkspace(req: Request): boolean {
  const raw = String(req.query?.workspace || req.body?.workspace || '').trim().toLowerCase();
  if (!raw) return true;
  return raw === 'leaders_performance' || raw === 'corporate' || raw === 'leadersperformance.ae';
}

export class CmsArticlesAdminController {
  /**
   * GET /api/v1/cms/admin/articles
   * Lists all articles (published & unpublished) with EN + NL review status.
   * Scoped strictly to the leadersperformance.ae (leaders_performance) workspace.
   */
  listArticles = async (req: Request, res: Response) => {
    try {
      if (!isAllowedCorporateWorkspace(req)) {
        return res.status(403).json({
          success: false,
          error: 'Knowledge articles are only managed under the Leaders Performance (leadersperformance.ae) workspace.',
        });
      }
      const rows = await articlesRepository.findAllArticlesAdmin();
      const data = rows.map(formatSummaryDto);
      return res.status(200).json({ success: true, data });
    } catch (error: any) {
      console.error('[cms.articles] list error:', error?.message || error);
      return res.status(500).json({ success: false, error: 'Failed to load articles.' });
    }
  };

  /**
   * GET /api/v1/cms/admin/articles/:slug
   * Returns full EN + NL article payload for editing.
   */
  getArticle = async (req: Request, res: Response) => {
    try {
      if (!isAllowedCorporateWorkspace(req)) {
        return res.status(403).json({
          success: false,
          error: 'Knowledge articles are only managed under the Leaders Performance (leadersperformance.ae) workspace.',
        });
      }
      const slug = String(req.params.slug || '').trim();
      if (!slug) {
        return res.status(400).json({ success: false, error: 'Missing article slug.' });
      }
      const raw = await articlesRepository.getArticleRaw(slug);
      if (!raw) {
        return res.status(404).json({ success: false, error: 'Article not found.' });
      }
      return res.status(200).json({ success: true, data: formatDetailDto(raw) });
    } catch (error: any) {
      console.error('[cms.articles] get error:', error?.message || error);
      return res.status(500).json({ success: false, error: 'Failed to load article.' });
    }
  };

  /**
   * PUT /api/v1/cms/admin/articles/:slug
   * Updates English and/or Dutch fields and optional approval state.
   */
  updateArticle = async (req: Request, res: Response) => {
    try {
      if (!isAllowedCorporateWorkspace(req)) {
        return res.status(403).json({
          success: false,
          error: 'Knowledge articles are only managed under the Leaders Performance (leadersperformance.ae) workspace.',
        });
      }
      const slug = String(req.params.slug || '').trim();
      if (!slug) {
        return res.status(400).json({ success: false, error: 'Missing article slug.' });
      }

      const parsed = updateArticleSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.issues.map((i) => i.message),
        });
      }

      const existing = await articlesRepository.getArticleRaw(slug);
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Article not found.' });
      }

      const actorEmail = (req as any).cmsAdmin?.email || 'cms-admin';
      const payload = parsed.data;

      // 1. Update English / article metadata fields if supplied
      const enUpdate: Record<string, any> = {};
      if (payload.published !== undefined) enUpdate.published = payload.published;
      if (payload.pillar !== undefined) enUpdate.pillar = payload.pillar;
      if (payload.author !== undefined) enUpdate.author = payload.author;
      if (payload.readingTime !== undefined) enUpdate.reading_time = payload.readingTime;
      if (payload.en) {
        if (payload.en.title !== undefined) enUpdate.title = payload.en.title;
        if (payload.en.excerpt !== undefined) enUpdate.excerpt = payload.en.excerpt;
        if (payload.en.metaTitle !== undefined) enUpdate.meta_title = payload.en.metaTitle;
        if (payload.en.metaDescription !== undefined) enUpdate.meta_description = payload.en.metaDescription;
        if (payload.en.keywords !== undefined) enUpdate.keywords = payload.en.keywords;
        if (payload.en.content !== undefined) enUpdate.content = payload.en.content;
      }

      if (Object.keys(enUpdate).length > 0) {
        await articlesRepository.updateArticleEnglishFields(slug, enUpdate);
      }

      // 2. Update Dutch translation fields / approval state if supplied
      const nlUpdate: Record<string, any> = {};
      if (payload.nl) {
        if (payload.nl.title !== undefined) nlUpdate.title = payload.nl.title;
        if (payload.nl.excerpt !== undefined) nlUpdate.excerpt = payload.nl.excerpt;
        if (payload.nl.metaTitle !== undefined) nlUpdate.meta_title = payload.nl.metaTitle;
        if (payload.nl.metaDescription !== undefined) nlUpdate.meta_description = payload.nl.metaDescription;
        if (payload.nl.keywords !== undefined) nlUpdate.keywords = payload.nl.keywords;
        if (payload.nl.content !== undefined) nlUpdate.content = payload.nl.content;
        nlUpdate.edited_by = actorEmail;
        nlUpdate.edited_at = new Date().toISOString();
        if (!existing.translations?.nl?.status) {
          nlUpdate.status = 'pending_review';
        }
        if (!existing.translations?.nl?.provider) {
          nlUpdate.provider = 'manual';
        }
      }

      if (payload.nlApproved !== undefined) {
        nlUpdate.approved = payload.nlApproved;
        nlUpdate.status = payload.nlApproved ? 'completed' : 'pending_review';
        nlUpdate.approved_at = payload.nlApproved ? new Date().toISOString() : null;
        nlUpdate.approved_by = payload.nlApproved ? actorEmail : null;
      }

      if (Object.keys(nlUpdate).length > 0) {
        // Sync source_hash with latest EN text if EN was edited or hash missing
        const freshEn = {
          title: enUpdate.title ?? existing.title ?? '',
          excerpt: enUpdate.excerpt ?? existing.excerpt ?? '',
          content: enUpdate.content ?? existing.content ?? '',
          meta_title: enUpdate.meta_title ?? existing.meta_title ?? '',
          meta_description: enUpdate.meta_description ?? existing.meta_description ?? '',
          keywords: enUpdate.keywords ?? existing.keywords ?? [],
        };
        nlUpdate.source_hash = calculateSourceHash(freshEn);
        await articlesRepository.updateArticleTranslation(slug, 'nl', nlUpdate);
      }

      articlesService.clearCache(slug);
      const updated = await articlesRepository.getArticleRaw(slug);
      return res.status(200).json({ success: true, data: formatDetailDto(updated) });
    } catch (error: any) {
      console.error('[cms.articles] update error:', error?.message || error);
      return res.status(500).json({ success: false, error: 'Failed to save article changes.' });
    }
  };

  /**
   * POST /api/v1/cms/admin/articles/:slug/approve
   * Approves or unapproves the Dutch translation for public serving.
   */
  setDutchApproval = async (req: Request, res: Response) => {
    try {
      if (!isAllowedCorporateWorkspace(req)) {
        return res.status(403).json({
          success: false,
          error: 'Knowledge articles are only managed under the Leaders Performance (leadersperformance.ae) workspace.',
        });
      }
      const slug = String(req.params.slug || '').trim();
      if (!slug) {
        return res.status(400).json({ success: false, error: 'Missing article slug.' });
      }

      const parsed = approveSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: 'Invalid approval payload.' });
      }

      const existing = await articlesRepository.getArticleRaw(slug);
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Article not found.' });
      }

      const existingNl = existing.translations?.nl;
      if (parsed.data.approved && (!existingNl || (!existingNl.title && !existingNl.content))) {
        return res.status(400).json({
          success: false,
          error: 'Cannot approve Dutch translation before Dutch content exists.',
        });
      }

      const actorEmail = (req as any).cmsAdmin?.email || 'cms-admin';
      const approved = parsed.data.approved;

      await articlesRepository.updateArticleTranslation(slug, 'nl', {
        approved,
        status: approved ? 'completed' : 'pending_review',
        approved_at: approved ? new Date().toISOString() : null,
        approved_by: approved ? actorEmail : null,
      });

      articlesService.clearCache(slug);
      const updated = await articlesRepository.getArticleRaw(slug);
      return res.status(200).json({ success: true, data: formatDetailDto(updated) });
    } catch (error: any) {
      console.error('[cms.articles] approve error:', error?.message || error);
      return res.status(500).json({ success: false, error: 'Failed to update Dutch approval status.' });
    }
  };

  /**
   * POST /api/v1/cms/admin/articles/:slug/retranslate
   * Re-translates the English article into Dutch via Gemini/DeepL and saves as pending_review.
   */
  retranslateArticle = async (req: Request, res: Response) => {
    try {
      if (!isAllowedCorporateWorkspace(req)) {
        return res.status(403).json({
          success: false,
          error: 'Knowledge articles are only managed under the Leaders Performance (leadersperformance.ae) workspace.',
        });
      }
      const slug = String(req.params.slug || '').trim();
      if (!slug) {
        return res.status(400).json({ success: false, error: 'Missing article slug.' });
      }

      const existing = await articlesRepository.getArticleRaw(slug);
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Article not found.' });
      }

      // Same as the automatic translation: the reviewed Dutch overrides (canonical titles, meta texts) are kept when
      // they were written for this English, and stored with the result.
      const fields = articleSourceFields(existing);
      const overrides = resolveDutchOverrides(existing.slug, existing.translations?.nl, calculateSourceHash(fields));
      const result = await translationService.translateArticle(fields, overrides);

      await articlesRepository.updateArticleTranslation(slug, 'nl', {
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

      articlesService.clearCache(slug);
      const updated = await articlesRepository.getArticleRaw(slug);
      return res.status(200).json({ success: true, data: formatDetailDto(updated) });
    } catch (error: any) {
      console.error('[cms.articles] retranslate error:', error?.message || error);
      return res.status(502).json({
        success: false,
        error: error?.message || 'Failed to translate article into Dutch.',
      });
    }
  };
}

export const cmsArticlesAdminController = new CmsArticlesAdminController();
