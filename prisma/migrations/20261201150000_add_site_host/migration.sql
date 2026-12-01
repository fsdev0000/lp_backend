-- D8: the website host each visit, inquiry and scan was sent from (Origin, else Referer), so staging and laptop rows
-- can be left out of production numbers. NULL for older rows and server-side syncs. Neither table was created by a
-- migration, hence IF EXISTS.
ALTER TABLE IF EXISTS "public"."attribution_visits" ADD COLUMN IF NOT EXISTS "host" TEXT;
ALTER TABLE IF EXISTS "public"."pressure_scan_submissions" ADD COLUMN IF NOT EXISTS "host" TEXT;
