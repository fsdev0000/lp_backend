-- D27: Search Console keyword rows are kept per site. The two sites (leadersperformance.ae and lioneleersteling.com)
-- wrote the same (query, snapshot_date, country) key and overwrote each other.
-- Safe on a table with data: the new column has a default, existing rows are backfilled from their page URL, and the
-- unique index only gets wider (every existing row is already unique on the old key, so recreating it can't fail).
-- The table was created with db push, not by a migration, so everything is skipped when it does not exist.

ALTER TABLE IF EXISTS "search_console_keywords"
  ADD COLUMN IF NOT EXISTS "site_url" TEXT NOT NULL DEFAULT 'https://leadersperformance.ae/';

DO $$
BEGIN
  IF to_regclass('search_console_keywords') IS NOT NULL THEN
    -- The default is the default GSC site (GSC_SITE_URL); a row whose page is on lioneleersteling.com came from
    -- that site's property.
    UPDATE "search_console_keywords"
    SET "site_url" = 'https://lioneleersteling.com/'
    WHERE "target_page" ~* '^https?://(www\.)?lioneleersteling\.com([/?#:]|$)';

    -- Prisma creates @@unique as a unique index; the constraint form is dropped too in case it was made that way.
    ALTER TABLE "search_console_keywords" DROP CONSTRAINT IF EXISTS "uq_gsc_keyword_date_country";
    DROP INDEX IF EXISTS "uq_gsc_keyword_date_country";
    CREATE UNIQUE INDEX IF NOT EXISTS "uq_gsc_keyword_date_country"
      ON "search_console_keywords"("site_url", "query", "snapshot_date", "country");
  END IF;
END $$;
