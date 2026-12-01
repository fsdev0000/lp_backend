import { PrismaClient } from '@prisma/client';
import { Article, ArticleSummary, ParsedArticleInput } from '../validation/articles.validation';

const prisma = new PrismaClient();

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
        COALESCE(translations, '{}'::jsonb) AS translations,
        created_at, 
        updated_at
      FROM public.articles
      WHERE published = true
      ORDER BY created_at DESC;
    `);

    return rows.map((r) => {
      const translations = typeof r.translations === 'object' && r.translations !== null ? r.translations : {};
      const nl = translations.nl;
      const hasReviewableDutch = Boolean(
        nl &&
          (nl.status === 'completed' || nl.status === 'pending_review') &&
          Boolean(nl.title || nl.content)
      );
      // Production Review Gate: Dutch is served publicly ONLY when approved === true.
      // Staging Preview (allowUnapproved=true): serves pending_review translations for review without changing shared DB.
      const useDutch = isDutch && Boolean(nl) && (nl.approved === true || (allowUnapproved && hasReviewableDutch));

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
    const translations = typeof r.translations === 'object' && r.translations !== null ? r.translations : {};
    const nl = translations.nl;
    const hasReviewableDutch = Boolean(
      nl &&
        (nl.status === 'completed' || nl.status === 'pending_review') &&
        Boolean(nl.title || nl.content)
    );
    // Production Review Gate: Dutch is served publicly ONLY when approved === true.
    // Staging Preview (allowUnapproved=true): serves pending_review translations for review without changing shared DB.
    const useDutch = isDutch && Boolean(nl) && (nl.approved === true || (allowUnapproved && hasReviewableDutch));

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
   * Upserts an article by slug.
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
        published, 
        updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6::text[], $7, $8, $9::date, $10, $11, $12, $13, NOW()
      )
      ON CONFLICT (slug) DO UPDATE SET
        title = EXCLUDED.title,
        excerpt = EXCLUDED.excerpt,
        pillar = EXCLUDED.pillar,
        pillar_color = COALESCE(EXCLUDED.pillar_color, public.articles.pillar_color),
        keywords = COALESCE(EXCLUDED.keywords, public.articles.keywords),
        meta_title = EXCLUDED.meta_title,
        meta_description = EXCLUDED.meta_description,
        publish_date = COALESCE(EXCLUDED.publish_date, public.articles.publish_date),
        reading_time = COALESCE(EXCLUDED.reading_time, public.articles.reading_time),
        author = COALESCE(EXCLUDED.author, public.articles.author),
        content = EXCLUDED.content,
        published = COALESCE(EXCLUDED.published, public.articles.published),
        updated_at = NOW()
      RETURNING id, slug, title;
    `,
      input.slug,
      input.title,
      input.excerpt,
      input.pillar,
      input.pillar_color || 'hsl(122,31%,42%)',
      input.keywords || [],
      input.meta_title,
      input.meta_description,
      input.publish_date,
      input.reading_time,
      input.author || 'Lionel Eersteling',
      input.content,
      input.published !== undefined ? input.published : true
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
