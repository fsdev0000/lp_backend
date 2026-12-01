-- Attach update_articles_updated_at() (20261127160000) to public.articles. The trigger was created by hand on the
-- shared DB, so it is created here only when no trigger on articles calls that function (or has this name).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = 'public.articles'::regclass
      AND NOT t.tgisinternal
      AND (p.proname = 'update_articles_updated_at' OR t.tgname = 'articles_updated_at')
  ) THEN
    CREATE TRIGGER articles_updated_at
      BEFORE UPDATE ON public.articles
      FOR EACH ROW
      EXECUTE FUNCTION update_articles_updated_at();
  END IF;
END
$$;
