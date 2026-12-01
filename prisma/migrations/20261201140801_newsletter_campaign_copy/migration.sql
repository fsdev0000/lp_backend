-- Campaign copy approved with the campaign (preview text, body, A/B subject) and the A/B variant each recipient got
ALTER TABLE "public"."newsletter_campaigns" ADD COLUMN IF NOT EXISTS "preview_text" TEXT;
ALTER TABLE "public"."newsletter_campaigns" ADD COLUMN IF NOT EXISTS "body_text" TEXT;
ALTER TABLE "public"."newsletter_campaigns" ADD COLUMN IF NOT EXISTS "subject_variant" TEXT;
ALTER TABLE "public"."newsletter_campaign_recipients" ADD COLUMN IF NOT EXISTS "subject_variant" TEXT;
