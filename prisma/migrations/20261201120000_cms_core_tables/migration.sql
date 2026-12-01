-- CMS pages, sections, testimonials, FAQs, navigation and site settings.
-- Until now these tables were created at runtime by CmsRepository.ensureTables(); this migration replaces it with the
-- same definitions. Additive and idempotent: on a database that already has the tables nothing changes.

DO $$ BEGIN
  CREATE TYPE "CmsPageStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "cms_pages" (
  "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  "slug" TEXT UNIQUE NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "status" "CmsPageStatus" NOT NULL DEFAULT 'DRAFT',
  "version" INTEGER NOT NULL DEFAULT 1,
  "seo_title" TEXT,
  "meta_description" TEXT,
  "keywords" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "og_image" TEXT,
  "og_type" TEXT NOT NULL DEFAULT 'website',
  "canonical_url" TEXT,
  "schema_json" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "published_at" TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS "cms_page_sections" (
  "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  "page_id" TEXT NOT NULL REFERENCES "cms_pages"("id") ON DELETE CASCADE,
  "section_key" TEXT NOT NULL,
  "section_type" TEXT NOT NULL,
  "order" INTEGER NOT NULL DEFAULT 0,
  "is_enabled" BOOLEAN NOT NULL DEFAULT true,
  "content" JSONB NOT NULL,
  CONSTRAINT "uq_cms_page_section" UNIQUE ("page_id", "section_key")
);

CREATE TABLE IF NOT EXISTS "cms_testimonials" (
  "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  "name" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "company" TEXT,
  "avatar_url" TEXT NOT NULL,
  "short_text" TEXT NOT NULL,
  "full_text" TEXT[] NOT NULL,
  "category" TEXT NOT NULL DEFAULT 'general',
  "order" INTEGER NOT NULL DEFAULT 0,
  "is_featured" BOOLEAN NOT NULL DEFAULT false,
  "published" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "cms_faqs" (
  "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  "question" TEXT NOT NULL,
  "answer" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "order" INTEGER NOT NULL DEFAULT 0,
  "published" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "cms_navigation_menus" (
  "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  "location" TEXT UNIQUE NOT NULL,
  "title" TEXT NOT NULL,
  "items" JSONB NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "cms_site_settings" (
  "key" TEXT PRIMARY KEY,
  "value" JSONB NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "idx_cms_pages_slug_status" ON "cms_pages"("slug", "status");
CREATE INDEX IF NOT EXISTS "idx_cms_sections_page_order" ON "cms_page_sections"("page_id", "order");
CREATE INDEX IF NOT EXISTS "idx_cms_testimonials_cat_pub" ON "cms_testimonials"("category", "published");
CREATE INDEX IF NOT EXISTS "idx_cms_faqs_cat_pub" ON "cms_faqs"("category", "published");
