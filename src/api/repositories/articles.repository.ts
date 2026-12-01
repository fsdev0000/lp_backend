import { prisma } from '../../utils/prisma';
import { Article, ArticleSummary, ParsedArticleInput } from '../validation/articles.validation';
import { calculateSourceHash, articleSourceFields } from '../../services/translation/translationService';

/**
 * Review gate: the Dutch translation of a row that may be served publicly, or null.
 * Only an approved, complete translation made from the row's current English: after an English edit the old
 * Dutch is no longer served, even while it is still marked approved.
 */
function servableDutch(row: any): any | null {
  const translations = typeof row.translations === 'object' && row.translations !== null ? row.translations : {};
  const nl = translations.nl;
  if (!nl || nl.approved !== true || !nl.title || !nl.excerpt || !nl.content) {
    return null;
  }
  return nl.source_hash === calculateSourceHash(articleSourceFields(row)) ? nl : null;
}

/**
 * Staging preview only: a completed or pending_review Dutch translation with text, approved or not, so reviewers can
 * read it on staging without approving it in the shared database.
 */
function previewableDutch(row: any): any | null {
  const translations = typeof row.translations === 'object' && row.translations !== null ? row.translations : {};
  const nl = translations.nl;
  if (!nl || !(nl.status === 'completed' || nl.status === 'pending_review') || !(nl.title || nl.content)) {
    return null;
  }
  return nl;
}

export class ArticlesRepository {
  /**
   * Retrieves all published articles ordered by created_at descending.
   * If locale is 'nl' and a Dutch translation exists:
   * - Production (allowUnapproved=false): served ONLY when approved === true.
   * - Staging preview (allowUnapproved=true): also serves pending_review translations.
   */
  async findPublishedArticles(locale: string = 'en', allowUnapproved: boolean = false): Promise<ArticleSummary[]> {
    const isDutch = locale.toLowerCase().startsWith('nl');

    const rows = await prisma.$queryRawUnsafe<any[]>(`
      SELECT 
        id, 
        slug, 
        title, 
        excerpt, 
        pillar, 
        pillar_color, 
        keywords, 
        meta_title, 
        meta_description, 
        to_char(publish_date, 'YYYY-MM-DD') AS publish_date, 
        reading_time, 
        author, 
        published, 
        ${isDutch ? 'content,' : ''}
        COALESCE(translations, '{}'::jsonb) AS translations,
        created_at, 
        updated_at
      FROM public.articles
      WHERE published = true
      ORDER BY created_at DESC;
    `);

    return rows.map((r) => {
      // Review gate: production serves only approved Dutch made from the current English (servableDutch). The staging
      // preview (allowUnapproved) also serves completed or pending_review Dutch so it can be reviewed there.
      const nl = isDutch ? servableDutch(r) || (allowUnapproved ? previewableDutch(r) : null) : null;
      const useDutch = Boolean(nl);

      return {
        id: r.id,
        slug: r.slug,
        title: useDutch && nl.title ? nl.title : r.title,
        excerpt: useDutch && nl.excerpt ? nl.excerpt : r.excerpt,
        pillar: r.pillar,
        pillar_color: r.pillar_color,
        keywords: useDutch && Array.isArray(nl.keywords) && nl.keywords.length > 0 ? nl.keywords : (Array.isArray(r.keywords) ? r.keywords : []),
        meta_title: useDutch && nl.meta_title ? nl.meta_title : r.meta_title,
        meta_description: useDutch && nl.meta_description ? nl.meta_description : r.meta_description,
        publish_date: r.publish_date,
        reading_time: r.reading_time,
        author: r.author,
        published: r.published,
        locale: useDutch ? 'nl' : 'en',
        created_at: r.created_at,
      };
    });
  }

  /**
   * Retrieves a single article by slug.
   * If onlyPublished is true, unpublished articles will not be returned.
   * If locale is 'nl' and a Dutch translation exists:
   * - Production (allowUnapproved=false): served ONLY when approved === true.
   * - Staging preview (allowUnapproved=true): also serves pending_review translations.
   */
  async findArticleBySlug(
    slug: string,
    onlyPublished = true,
    locale: string = 'en',
    allowUnapproved: boolean = false
  ): Promise<Article | null> {
    const condition = onlyPublished ? 'AND published = true' : '';
    const isDutch = locale.toLowerCase().startsWith('nl');

    const rows = await prisma.$queryRawUnsafe<any[]>(
      `
      SELECT 
        id, 
        slug, 
        title, 
        excerpt, 
        pillar, 
        pillar_color, 
        keywords, 
        meta_title, 
        meta_description, 
        to_char(publish_date, 'YYYY-MM-DD') AS publish_date, 
        reading_time, 
        author, 
        content, 
        published, 
        COALESCE(translations, '{}'::jsonb) AS translations,
        created_at, 
        updated_at
      FROM public.articles
      WHERE LOWER(slug) = LOWER($1) ${condition}
      LIMIT 1;
    `,
      slug
    );

    if (!rows || rows.length === 0) {
      return null;
    }

    const r = rows[0];
    // Review gate: production serves only approved Dutch made from the current English (servableDutch). The staging
    // preview (allowUnapproved) also serves completed or pending_review Dutch so it can be reviewed there.
    const nl = isDutch ? servableDutch(r) || (allowUnapproved ? previewableDutch(r) : null) : null;
    const useDutch = Boolean(nl);

    return {
      id: r.id,
      slug: r.slug,
      title: useDutch && nl.title ? nl.title : r.title,
      excerpt: useDutch && nl.excerpt ? nl.excerpt : r.excerpt,
      pillar: r.pillar,
      pillar_color: r.pillar_color,
      keywords: useDutch && Array.isArray(nl.keywords) && nl.keywords.length > 0 ? nl.keywords : (Array.isArray(r.keywords) ? r.keywords : []),
      meta_title: useDutch && nl.meta_title ? nl.meta_title : r.meta_title,
      meta_description: useDutch && nl.meta_description ? nl.meta_description : r.meta_description,
      publish_date: r.publish_date,
      reading_time: r.reading_time,
      author: r.author,
      content: useDutch && nl.content ? nl.content : r.content,
      published: r.published,
      locale: useDutch ? 'nl' : 'en',
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  /**
   * Retrieves an article strictly in raw format with its translations JSON.
   */
  async getArticleRaw(slug: string): Promise<any | null> {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT *, COALESCE(translations, '{}'::jsonb) AS translations FROM public.articles WHERE LOWER(slug) = LOWER($1) LIMIT 1;`,
      slug
    );
    return rows && rows.length > 0 ? rows[0] : null;
  }

  /**
   * Retrieves all articles (published and draft/unpublished) for CRM Website CMS admin view.
   */
  async findAllArticlesAdmin(): Promise<any[]> {
    return prisma.$queryRawUnsafe<any[]>(`
      SELECT
        id,
        slug,
        title,
        excerpt,
        pillar,
        pillar_color,
        keywords,
        meta_title,
        meta_description,
        to_char(publish_date, 'YYYY-MM-DD') AS publish_date,
        reading_time,
        author,
        published,
        COALESCE(translations, '{}'::jsonb) AS translations,
        created_at,
        updated_at
      FROM public.articles
      ORDER BY created_at DESC;
    `);
  }

  /**
   * Updates English article fields from CRM Website CMS admin editor.
   */
  async updateArticleEnglishFields(
    slug: string,
    fields: {
      title?: string;
      excerpt?: string;
      content?: string;
      meta_title?: string;
      meta_description?: string;
      keywords?: string[];
      pillar?: string;
      author?: string;
      reading_time?: number;
      published?: boolean;
    }
  ): Promise<boolean> {
    const setClauses: string[] = [];
    const params: any[] = [];
    let idx = 1;

    const pushField = (column: string, value: any, cast?: string) => {
      if (value !== undefined) {
        setClauses.push(`${column} = $${idx}${cast || ''}`);
        params.push(value);
        idx++;
      }
    };

    pushField('title', fields.title);
    pushField('excerpt', fields.excerpt);
    pushField('content', fields.content);
    pushField('meta_title', fields.meta_title);
    pushField('meta_description', fields.meta_description);
    pushField('keywords', fields.keywords, '::text[]');
    pushField('pillar', fields.pillar);
    pushField('author', fields.author);
    pushField('reading_time', fields.reading_time);
    pushField('published', fields.published);

    if (setClauses.length === 0) return true;

    setClauses.push('updated_at = NOW()');
    params.push(slug);

    const result = await prisma.$executeRawUnsafe(
      `UPDATE public.articles SET ${setClauses.join(', ')} WHERE LOWER(slug) = LOWER($${idx});`,
      ...params
    );
    return result > 0;
  }

  /**
   * Retrieves all published articles with their raw fields and translations (for backfill).
   */
  async findAllPublishedForTranslation(): Promise<any[]> {
    return prisma.$queryRawUnsafe<any[]>(
      `SELECT id, slug, title, excerpt, content, meta_title, meta_description, keywords, COALESCE(translations, '{}'::jsonb) AS translations FROM public.articles WHERE published = true ORDER BY created_at ASC;`
    );
  }

  /**
   * Updates an article's specific locale translation in the JSONB column.
   * Merges fields into existing translation so background status/error updates never wipe content.
   * Does NOT touch updated_at (preserves original article publishing and modification timestamp).
   */
  async updateArticleTranslation(
    slug: string,
    locale: string,
    translationData: Record<string, any>
  ): Promise<boolean> {
    const jsonStr = JSON.stringify(translationData);
    const result = await prisma.$executeRawUnsafe(
      `
      UPDATE public.articles
      SET translations = jsonb_set(
        COALESCE(translations, '{}'::jsonb),
        ARRAY[$1],
        COALESCE(translations->$1, '{}'::jsonb) || $2::jsonb,
        true
      )
      WHERE LOWER(slug) = LOWER($3);
      `,
      locale,
      jsonStr,
      slug
    );
    return result > 0;
  }

  /**
   * Marks a translation approved, only if it is still the one that was reviewed: same translation run
   * (`translated_at`), same English (`source_hash`), and completed. Returns false when it changed meanwhile.
   */
  async approveTranslationIfUnchanged(
    slug: string,
    locale: string,
    expectedTranslatedAt: string | null,
    expectedSourceHash: string,
    approvalData: Record<string, any>
  ): Promise<boolean> {
    const result = await prisma.$executeRawUnsafe(
      `
      UPDATE public.articles
      SET translations = jsonb_set(
        COALESCE(translations, '{}'::jsonb),
        ARRAY[$1],
        COALESCE(translations->$1, '{}'::jsonb) || $2::jsonb,
        true
      )
      WHERE LOWER(slug) = LOWER($3)
        AND (translations->$1->>'translated_at') IS NOT DISTINCT FROM $4::text
        AND (translations->$1->>'source_hash') = $5::text
        AND (translations->$1->>'background_status') = 'completed';
      `,
      locale,
      JSON.stringify(approvalData),
      slug,
      expectedTranslatedAt,
      expectedSourceHash
    );
    return result > 0;
  }

  /**
   * Upserts an article by slug.
   * Optional fields left out of the request keep their saved values (new articles get the defaults).
   * updated_at is left to the articles trigger, which changes it only when the content changes.
   */
  async upsertArticle(input: ParsedArticleInput): Promise<{ id: string; slug: string; title: string }> {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `
      INSERT INTO public.articles (
        slug, 
        title, 
        excerpt, 
        pillar, 
        pillar_color, 
        keywords, 
        meta_title, 
        meta_description, 
        publish_date, 
        reading_time, 
        author, 
        content, 
        published
      ) VALUES (
        $1, $2, $3, $4,
        COALESCE($5::text, 'hsl(122,31%,42%)'),
        COALESCE($6::text[], '{}'::text[]),
        $7, $8,
        COALESCE($9::date, CURRENT_DATE),
        COALESCE($10::int, 5),
        COALESCE($11::text, 'Lionel Eersteling'),
        $12,
        COALESCE($13::boolean, true)
      )
      ON CONFLICT (slug) DO UPDATE SET
        title = EXCLUDED.title,
        excerpt = EXCLUDED.excerpt,
        pillar = EXCLUDED.pillar,
        pillar_color = COALESCE($5::text, public.articles.pillar_color),
        keywords = COALESCE($6::text[], public.articles.keywords),
        meta_title = EXCLUDED.meta_title,
        meta_description = EXCLUDED.meta_description,
        publish_date = COALESCE($9::date, public.articles.publish_date),
        reading_time = COALESCE($10::int, public.articles.reading_time),
        author = COALESCE($11::text, public.articles.author),
        content = EXCLUDED.content,
        published = COALESCE($13::boolean, public.articles.published)
      RETURNING id, slug, title;
    `,
      input.slug,
      input.title,
      input.excerpt,
      input.pillar,
      input.pillar_color ?? null,
      input.keywords ?? null,
      input.meta_title,
      input.meta_description,
      input.publish_date ?? null,
      input.reading_time ?? null,
      input.author ?? null,
      input.content,
      input.published ?? null
    );

    return {
      id: rows[0].id,
      slug: rows[0].slug,
      title: rows[0].title,
    };
  }

  /**
   * Deletes an article by slug.
   */
  async deleteArticle(slug: string): Promise<boolean> {
    const result = await prisma.$executeRawUnsafe(
      `DELETE FROM public.articles WHERE LOWER(slug) = LOWER($1);`,
      slug
    );
    return result > 0;
  }
}

export const articlesRepository = new ArticlesRepository();
